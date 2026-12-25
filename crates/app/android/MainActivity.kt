package io.github.echo8134.zobrist.nightly

import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.os.Bundle
import android.view.View
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/** Keeps the page clear of the system bars, the camera and the keyboard, on every WebView version. */
class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    val dark = SystemBarStyle.dark(Color.TRANSPARENT)
    enableEdgeToEdge(dark, dark)
    // Android brings an ended app back with the intent that once opened it. A file that came with it
    // is already in a database.
    val seen = intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
    if (seen || savedInstanceState != null) intent = Intent(Intent.ACTION_MAIN)
    super.onCreate(savedInstanceState)
    // The page has one layout so far, for a phone that stands upright.
    requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
    val content = findViewById<View>(android.R.id.content)
    content.setBackgroundColor(Color.parseColor("#14181b"))
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val covered = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime(),
      )
      view.setPadding(covered.left, covered.top, covered.right, covered.bottom)
      WindowInsetsCompat.CONSUMED
    }
  }
}
