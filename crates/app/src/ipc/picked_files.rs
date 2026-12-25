//! Files that the player picks on Android, which names them by an address and not by a path.
//!
//! The app copies such a file into its cache, because an import reads its source by path. The copy
//! is gone once the import ends. The app also deletes it when it starts, in case it was stopped.
//!
//! A PGN on its way out is complete in the cache before anyone else gets it. For another app it
//! stays there until the next export or start, because nobody says when that app has read it.

use std::collections::VecDeque;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use tauri::Url;

use super::file_collection::{allowed_name, check_database_source};

const PICKED: &str = "picked";
const EXPORTED: &str = "exported";

/// The turn to use the folder of the exports.
static EXPORT: Mutex<()> = Mutex::new(());

/// Deletes the copy of the last picked file.
pub(crate) fn clear(cache: &Path) -> io::Result<()> {
    delete(&cache.join(PICKED))
}

fn delete(folder: &Path) -> io::Result<()> {
    match std::fs::remove_dir_all(folder) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Makes room for a copy of the file with this name. The name comes from another app.
fn place(cache: &Path, name: &str) -> io::Result<PathBuf> {
    let name = allowed_name(name);
    check_database_source(Path::new(&name))?;
    Ok(emptied(cache, PICKED)?.join(name))
}

/// The place for the PGN of this database, and the turn to use the folder. The next export waits
/// for the end of that turn, because it would delete the file.
fn place_for_export(
    cache: &Path,
    database: &Path,
) -> io::Result<(MutexGuard<'static, ()>, PathBuf)> {
    let turn = EXPORT.lock().unwrap_or_else(PoisonError::into_inner);
    let name = database.with_extension("pgn");
    let name = name.file_name().ok_or(ErrorKind::InvalidInput)?;
    Ok((turn, emptied(cache, EXPORTED)?.join(name)))
}

fn emptied(cache: &Path, folder: &str) -> io::Result<PathBuf> {
    let folder = cache.join(folder);
    delete(&folder)?;
    std::fs::create_dir_all(&folder)?;
    Ok(folder)
}

/// The files that other apps gave to this one, until the page asks for them.
#[derive(Default)]
struct Received(Mutex<VecDeque<Url>>);

impl Received {
    /// Any app can send any address. One of a path could name a private file of this app.
    fn add(&self, addresses: Vec<Url>) {
        let content = addresses
            .into_iter()
            .filter(|address| address.scheme() == "content");
        self.files().extend(content);
    }

    fn next(&self) -> Option<Url> {
        self.files().pop_front()
    }

    fn files(&self) -> MutexGuard<'_, VecDeque<Url>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(target_os = "android")]
mod android {
    use serde::Deserialize;
    use serde_json::json;
    use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
    use tauri::{AppHandle, Manager as _, Url, Window, Wry};

    use super::{EXPORTED, Path, PathBuf, Received, clear, delete, io, place, place_for_export};
    use crate::ipc::Response;
    use crate::ipc::database_collection::{PgnReceiver, write_pgn};
    use crate::ipc::file_collection::file_dialog;

    /// The Kotlin class of the same name.
    struct PickedFiles(PluginHandle<Wry>);

    #[derive(Deserialize)]
    struct Name {
        name: String,
    }

    pub(crate) fn plugin() -> TauriPlugin<Wry> {
        Builder::new("picked-files")
            .setup(|app, api| {
                let cache = app.path().app_cache_dir()?;
                clear(&cache)?;
                delete(&cache.join(EXPORTED))?;
                let class = api
                    .register_android_plugin("io.github.echo8134.zobrist.nightly", "PickedFiles")?;
                app.manage(PickedFiles(class));
                app.manage(Received::default());
                Ok(())
            })
            .build()
    }

    /// Keeps what another app gave to this one and tells the page, which may not be there yet.
    pub(crate) fn receive(app: &AppHandle, addresses: Vec<Url>) {
        app.state::<Received>().add(addresses);
        if let Some(window) = app.get_webview_window("main") {
            // A page that is not there asks when it starts.
            window.eval("dispatchEvent(new Event('filereceived'))").ok();
        }
    }

    /// Answers with a copy of the next file that another app gave to this one.
    pub(crate) fn take_received(window: &Window) -> io::Result<Response> {
        let address = window.state::<Received>().next();
        let path = address.map(|address| copy(window, &address)).transpose()?;
        Ok(Response::TakeReceivedFile { path })
    }

    /// Copies the picked file if a database can be made from it.
    pub(crate) fn copy(window: &Window, address: &Url) -> io::Result<PathBuf> {
        let files = window.state::<PickedFiles>();
        let Name { name } = files
            .0
            .run_mobile_plugin("name", json!({ "address": address }))
            .map_err(io::Error::other)?;
        let cache = window.path().app_cache_dir().map_err(io::Error::other)?;
        let path = place(&cache, &name)?;
        files
            .0
            .run_mobile_plugin::<()>("copy", json!({ "address": address, "path": path }))
            .map_err(|error| io::Error::other(format!("Could not read {name}. {error}")))?;
        Ok(path)
    }

    /// Writes the whole database as PGN for the place or the app that the player picks. Answers
    /// with the number of games, or with none if the player picks no place.
    pub(crate) fn export(
        window: &Window,
        database: &Path,
        receiver: PgnReceiver,
    ) -> io::Result<Response> {
        let files = window.state::<PickedFiles>();
        let cache = window.path().app_cache_dir().map_err(io::Error::other)?;
        let (_turn, path) = place_for_export(&cache, database)?;
        let games = write_pgn(database, &path)?;
        match receiver {
            PgnReceiver::App => files
                .0
                .run_mobile_plugin::<()>("share", json!({ "path": path }))
                .map_err(io::Error::other)?,
            PgnReceiver::File => {
                let mut dialog = file_dialog(window);
                if let Some(name) = path.file_name() {
                    dialog = dialog.set_file_name(name.to_string_lossy());
                }
                let address = dialog.blocking_save_file();
                let saved = address.as_ref().map(|address| {
                    files.0.run_mobile_plugin::<()>(
                        "save",
                        json!({ "address": address.to_string(), "path": path }),
                    )
                });
                // The file is at its place or nowhere, and the next start deletes a copy that stayed.
                delete(&cache.join(EXPORTED)).ok();
                match saved {
                    None => return Ok(Response::ExportDatabase { games: None }),
                    Some(saved) => saved.map_err(|error| {
                        io::Error::other(format!("Could not save the PGN file. {error}"))
                    })?,
                }
            }
        }
        Ok(Response::ExportDatabase { games: Some(games) })
    }
}
#[cfg(target_os = "android")]
pub(crate) use android::{copy, export, plugin, receive, take_received};

#[cfg(test)]
mod tests {
    use std::time::Duration;
    use std::{fs, thread};

    use super::*;

    #[test]
    fn a_picked_file_stays_in_its_folder_and_makes_room_for_the_next_one() -> io::Result<()> {
        let cache = tempfile::tempdir()?;
        let cache = cache.path();
        let first = place(cache, "Club.pgn")?;
        assert_eq!(first, cache.join("picked").join("Club.pgn"));
        fs::write(&first, "1. e4 *")?;
        assert_eq!(
            place(cache, "../../databases/Lines.pgn.zst")?,
            cache.join("picked").join("..-..-databases-Lines.pgn.zst")
        );
        assert!(!first.exists());
        clear(cache)?;
        clear(cache)?;
        assert_eq!(cache.read_dir()?.count(), 0);
        Ok(())
    }

    #[test]
    fn an_export_has_the_name_of_its_database_and_replaces_the_last_one() -> io::Result<()> {
        let cache = tempfile::tempdir()?;
        let cache = cache.path();
        let (turn, first) = place_for_export(cache, Path::new("/x/Club 2.zobrist"))?;
        assert_eq!(first, cache.join("exported").join("Club 2.pgn"));
        fs::write(&first, "1. e4 *")?;
        drop(turn);
        let (_turn, second) = place_for_export(cache, Path::new("/x/vs. Ada.zobrist"))?;
        assert_eq!(second, cache.join("exported").join("vs. Ada.pgn"));
        assert!(!first.exists());
        Ok(())
    }

    #[test]
    fn an_export_waits_until_the_one_before_has_passed_on_its_file() -> io::Result<()> {
        let folder = tempfile::tempdir()?;
        let cache = folder.path().to_path_buf();
        let (turn, first) = place_for_export(&cache, Path::new("/x/Club.zobrist"))?;
        fs::write(&first, "1. e4 *")?;
        let next = thread::spawn(move || {
            place_for_export(&cache, Path::new("/x/Team.zobrist")).map(|(_, path)| path)
        });
        thread::sleep(Duration::from_millis(100));
        assert!(first.exists());
        drop(turn);
        assert!(next.join().unwrap()?.ends_with("Team.pgn"));
        assert!(!first.exists());
        Ok(())
    }

    #[test]
    fn each_received_file_is_taken_once_and_no_path_is_accepted() {
        let received = Received::default();
        assert_eq!(received.next(), None);
        let addresses = [
            "content://mail/1",
            "file:///data/user/0/zobrist/databases.json",
            "https://example.org/club.pgn",
            "content://files/club.pgn",
        ];
        received.add(addresses.map(|address| address.parse().unwrap()).into());
        assert_eq!(received.next().unwrap().as_str(), "content://mail/1");
        assert_eq!(
            received.next().unwrap().as_str(),
            "content://files/club.pgn"
        );
        assert_eq!(received.next(), None);
    }

    #[test]
    fn a_picture_is_refused_before_it_is_copied() {
        let cache = Path::new("/no/such/folder");
        for name in ["board.png", "pgn", "", ".."] {
            assert_eq!(
                place(cache, name).unwrap_err().to_string(),
                "Choose a .pgn, .zip or .pgn.zst file."
            );
        }
    }
}
