package io.github.echo8134.zobrist.nightly

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.IOException
import kotlin.concurrent.thread

@InvokeArg
class PickedFile {
  lateinit var address: String
}

@InvokeArg
class PickedCopy {
  lateinit var address: String
  lateinit var path: String
}

@InvokeArg
class SharedFile {
  lateinit var path: String
}

/** Reads and writes what the player picked. Android gives an address for it, which only its resolver knows. */
@TauriPlugin
class PickedFiles(private val activity: Activity) : Plugin(activity) {
  @Command
  fun name(invoke: Invoke) = answer(invoke) {
    val address = Uri.parse(invoke.parseArgs(PickedFile::class.java).address)
    val columns = arrayOf(OpenableColumns.DISPLAY_NAME)
    val name = activity.contentResolver.query(address, columns, null, null, null)?.use { row ->
      if (row.moveToFirst()) row.getString(0) else null
    }
    JSObject().put("name", name ?: "")
  }

  @Command
  fun copy(invoke: Invoke) = answer(invoke) {
    val copy = invoke.parseArgs(PickedCopy::class.java)
    val source = activity.contentResolver.openInputStream(Uri.parse(copy.address))
      ?: throw IOException("The file cannot be opened.")
    source.use { from -> File(copy.path).outputStream().use { to -> from.copyTo(to) } }
    null
  }

  @Command
  fun save(invoke: Invoke) = answer(invoke) {
    val copy = invoke.parseArgs(PickedCopy::class.java)
    val address = Uri.parse(copy.address)
    try {
      // Without "t" a shorter text would keep the end of the file that it replaces.
      val target = activity.contentResolver.openOutputStream(address, "wt")
        ?: throw IOException("The file cannot be opened.")
      target.use { to -> File(copy.path).inputStream().use { from -> from.copyTo(to) } }
    } catch (error: Exception) {
      // Half a file would look like a whole one.
      runCatching { DocumentsContract.deleteDocument(activity.contentResolver, address) }
      throw error
    }
    null
  }

  @Command
  fun share(invoke: Invoke) = answer(invoke) {
    val file = File(invoke.parseArgs(SharedFile::class.java).path)
    // The provider comes with the project that Tauri makes. It opens this one file to the other app.
    val address = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
    val message = Intent(Intent.ACTION_SEND)
      .setType("application/x-chess-pgn")
      .putExtra(Intent.EXTRA_STREAM, address)
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    // Zobrist takes PGN files as well. As the only such app it would get its own file at once.
    val others = Intent.createChooser(message, file.name)
      .putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, arrayOf(activity.componentName))
    activity.startActivity(others)
    null
  }

  /** Works beside the thread that draws the app, because the file can come from a slow network. */
  private fun answer(invoke: Invoke, work: () -> JSObject?) {
    thread {
      try {
        val result = work()
        if (result == null) invoke.resolve() else invoke.resolve(result)
      } catch (error: Exception) {
        invoke.reject(error.message ?: error.toString())
      }
    }
  }
}
