//! Personal file destinations and deliberate imports from earlier desktop profiles.

use std::collections::btree_map::Entry;
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{Manager as _, Window};
use tauri_plugin_dialog::{DialogExt as _, MessageDialogButtons};
use ts_rs::TS;

use super::database_collection::{library, paths};
use super::file_collection::{
    file_dialog, lock_collection, parse_collection, pick_folder, picker_path, publish_collection,
    read_list, refresh_backup,
};
use super::welcome::expect_new_player;
use super::{AccountConnection, CollectionEntry, Response};

const NIGHTLY: &str = "io.github.echo8134.zobrist.nightly";
const TEST_PREFIX: &str = "io.github.echo8134.zobrist-test.";
pub(super) const FOLDER: &str = "library-folder.json";
const UNAVAILABLE: &str =
    "Library folder unavailable. Reconnect it or choose a folder in Settings.";

/// The only folders the app creates inside the visible library.
#[derive(Clone, Copy, Deserialize, TS)]
pub enum LibraryFolder {
    /// Native collections.
    Databases,
    /// Personal PGNs.
    Games,
    /// Opening files.
    Repertoires,
    /// Saved analysis files.
    Analyses,
    /// Exchange files.
    Exports,
    /// Explicit database copies.
    Backups,
}

/// Player actions, with no free-form path supplied by the view.
#[derive(Deserialize, TS)]
pub enum LibraryAction {
    /// Inspect the current destination.
    Location,
    /// Show the system folder picker.
    Choose,
    /// Forget the custom location.
    Default,
    /// Open the library or one of its subfolders.
    Open(Option<LibraryFolder>),
    /// Open the folder with the app's own data.
    OpenData,
    /// Look for previous installations on request.
    PreviousProfiles,
    /// Add missing database and PGN registrations.
    Merge(String),
    /// Show the account name for separate confirmation.
    ReviewLichess(String),
    /// Import the reviewed grant if neither side changed.
    ImportLichess(String),
}

/// Metadata shown before the player makes a choice.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PreviousProfile {
    identifier: String,
    databases: Option<usize>,
    files: Option<usize>,
    account_file: bool,
}

/// The view receives neither account files nor grant material.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum LibraryResult {
    /// Where new files are suggested.
    Location {
        /// The embedded build identity.
        profile: String,
        /// The destination, if known.
        folder: Option<PathBuf>,
        /// The player has chosen a location.
        custom: bool,
        /// The chosen folder could not be used.
        warning: Option<String>,
        /// Where the app keeps its own data, even when the library is unavailable.
        data: PathBuf,
    },
    /// Candidate sources, excluding the current profile.
    Sources {
        /// Counts are absent when the corresponding list is unreadable.
        profiles: Vec<PreviousProfile>,
    },
    /// Confirmation of the separate account action.
    Confirm {
        /// Display name only.
        name: String,
    },
    /// Import outcome.
    Message {
        /// Report additions and conflicts.
        text: String,
    },
}

fn configured(directory: &Path) -> io::Result<Option<PathBuf>> {
    read_list(
        &directory.join(FOLDER),
        "the library location",
        "Choose another folder in Settings.",
        |bytes| {
            let path: Option<PathBuf> = serde_json::from_slice(bytes)?;
            if path.as_ref().is_some_and(|path| !path.is_absolute()) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            Ok(path)
        },
    )
}

fn documents(directory: &Path) -> Option<PathBuf> {
    // No other app can reach the folder of an app on a phone, and it needs no permission.
    if cfg!(mobile) {
        return Some(directory.to_owned());
    }
    // A test build must never create a folder in the player's Documents.
    if directory.file_name()? != NIGHTLY || cfg!(feature = "webdriver") {
        return None;
    }
    dirs::document_dir().filter(|path| path.is_absolute() && path.is_dir())
}

fn ensure_folder(directory: PathBuf) -> io::Result<PathBuf> {
    match fs::create_dir(&directory) {
        Ok(()) => Ok(directory),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists && directory.is_dir() => {
            Ok(directory)
        }
        Err(_) => Err(io::Error::other(UNAVAILABLE)),
    }
}

pub(super) fn suggested_folder(documents: Option<&Path>) -> Option<PathBuf> {
    ensure_folder(documents?.join("Zobrist")).ok()
}

/// The library folder itself, before anything is created in it.
#[derive(Debug, PartialEq, Eq)]
enum LibraryRoot {
    /// A folder that a save dialog can show.
    Ready(PathBuf),
    /// The default folder before its first use.
    Missing(PathBuf),
}

fn library_root(directory: &Path, documents: Option<&Path>) -> Option<LibraryRoot> {
    // A missing disk must not prevent Save As to a different location.
    if let Some(custom) = configured(directory).ok()? {
        return custom.is_dir().then_some(LibraryRoot::Ready(custom));
    }
    let default = documents?.join("Zobrist");
    Some(if default.is_dir() {
        LibraryRoot::Ready(default)
    } else {
        LibraryRoot::Missing(default)
    })
}

/// The folder for databases in an existing library.
fn databases_folder(library: PathBuf) -> PathBuf {
    // A library that cannot hold the folder must not prevent Save As to a different location.
    ensure_folder(library.join("Databases")).unwrap_or(library)
}

/// Where the save dialog for a converted PGN opens.
pub(super) fn conversion_folder(window: &Window, directory: &Path) -> io::Result<Option<PathBuf>> {
    match library_root(directory, documents(directory).as_deref()) {
        Some(LibraryRoot::Ready(folder)) => Ok(Some(databases_folder(folder))),
        // The system dialog cannot open in a missing folder, so the player decides beforehand.
        Some(LibraryRoot::Missing(folder)) => {
            let question = window
                .dialog()
                .message(format!("Create {} for your databases?", folder.display()))
                .title("Convert to database")
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Create folder".to_owned(),
                    "Choose another folder".to_owned(),
                ));
            #[cfg(desktop)]
            let question = question.parent(window);
            if question.blocking_show() {
                ensure_folder(folder).map(databases_folder).map(Some)
            } else {
                Ok(folder.parent().map(Path::to_owned))
            }
        }
        // Without a folder the GTK dialog may open in the working directory of the app.
        None => Ok(dirs::home_dir()),
    }
}

fn location(directory: &Path) -> LibraryResult {
    let (folder, custom, warning) = match configured(directory) {
        Ok(Some(path)) => {
            let warning = (!path.is_dir()).then(|| UNAVAILABLE.to_owned());
            (Some(path), true, warning)
        }
        Ok(None) => (
            documents(directory).map(|path| path.join("Zobrist")),
            false,
            None,
        ),
        Err(error) => (None, false, Some(error.to_string())),
    };
    LibraryResult::Location {
        profile: directory
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        folder,
        custom,
        warning,
        data: directory.to_owned(),
    }
}

pub(super) fn choose(directory: &Path, path: Option<&Path>) -> io::Result<()> {
    if let Some(path) = path {
        if !path.is_absolute() || !path.is_dir() {
            return Err(io::Error::other(UNAVAILABLE));
        }
        fs::read_dir(path).map_err(|_| io::Error::other(UNAVAILABLE))?;
    }
    let _lock = lock_collection(directory, "library-folder.lock")?;
    publish_collection(&directory.join(FOLDER), &path)
}

fn destination(directory: &Path, folder: Option<LibraryFolder>) -> io::Result<PathBuf> {
    let root = match configured(directory)? {
        Some(path) if path.is_dir() => path,
        Some(_) => return Err(io::Error::other(UNAVAILABLE)),
        None => suggested_folder(documents(directory).as_deref())
            .ok_or_else(|| io::Error::other(UNAVAILABLE))?,
    };
    let Some(folder) = folder else {
        return Ok(root);
    };
    let name = match folder {
        LibraryFolder::Databases => "Databases",
        LibraryFolder::Games => "Games",
        LibraryFolder::Repertoires => "Repertoires",
        LibraryFolder::Analyses => "Analyses",
        LibraryFolder::Exports => "Exports",
        LibraryFolder::Backups => "Backups",
    };
    ensure_folder(root.join(name))
}

impl LibraryFolder {
    pub(super) fn destination(self, directory: &Path) -> Option<PathBuf> {
        // A missing disk must not prevent Save As to a different location.
        destination(directory, Some(self)).ok()
    }
}

impl LibraryAction {
    pub(super) fn answer(self, window: &Window, directory: &Path) -> io::Result<Response> {
        let confirm = matches!(self, Self::ImportLichess(_));
        let result = match self {
            Self::Location => location(directory),
            Self::Choose => {
                let mut dialog = file_dialog(window);
                if let Ok(Some(folder)) = configured(directory)
                    && folder.is_dir()
                {
                    dialog = dialog.set_directory(folder);
                }
                if let Some(folder) = picker_path(pick_folder(dialog))? {
                    choose(directory, Some(&folder))?;
                }
                location(directory)
            }
            Self::Default => {
                choose(directory, None)?;
                location(directory)
            }
            Self::Open(folder) => {
                let path = destination(directory, folder)?;
                open::that_detached(path).map_err(|_| io::Error::other(UNAVAILABLE))?;
                location(directory)
            }
            Self::OpenData => {
                open::that_detached(directory)
                    .map_err(|_| io::Error::other("Could not open the file manager."))?;
                location(directory)
            }
            Self::PreviousProfiles => LibraryResult::Sources {
                profiles: previous(directory)?,
            },
            Self::Merge(identifier) => {
                let (source, _lock) = source_profile(directory, &identifier)?;
                merge(&source, directory)?
            }
            Self::ReviewLichess(identifier) | Self::ImportLichess(identifier) => {
                let (source, _lock) = source_profile(directory, &identifier)?;
                window
                    .state::<AccountConnection>()
                    .import(&source, directory, confirm)?
            }
        };
        Ok(Response::LocalLibrary { result })
    }
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn permitted(directory: &Path, candidate: &str) -> bool {
    let Some(current) = directory.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let Some(legacy) = current.strip_suffix(".nightly") else {
        return false;
    };
    if current != NIGHTLY && !legacy.strip_prefix(TEST_PREFIX).is_some_and(valid_name) {
        return false;
    }
    candidate == legacy
        || candidate
            .strip_prefix(current)
            .and_then(|tail| tail.strip_prefix('.'))
            .is_some_and(valid_name)
}

// A sibling must be a real profile, never a link into another namespace.
pub(super) fn plain(path: &Path, directory: bool) -> io::Result<bool> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(value) => value,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt as _;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err(io::Error::other("Cannot import a redirected profile."));
        }
    }
    if (directory && !metadata.is_dir()) || (!directory && !metadata.is_file()) {
        return Err(io::Error::other("Cannot import a linked profile or file."));
    }
    Ok(true)
}

/// Open the per-user desktop profile and hold its OS lock until the file drops.
/// A running owner keeps exclusive access, including during an import.
/// A folder that is not there yet belongs to a new player.
pub fn lock_profile(directory: &Path) -> io::Result<Option<File>> {
    let path = directory.join("app.lock");
    // A personal profile may already be on a relocated volume. Previews and
    // imports must never follow a link into that profile.
    if directory.file_name().is_none_or(|name| name != NIGHTLY) {
        plain(directory, true)?;
        plain(&path, false)?;
    }
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(0o700);
    }
    let new = !directory.try_exists()?;
    builder.recursive(true).create(directory)?;
    let lock = File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    match lock.try_lock() {
        Ok(()) => {
            if new {
                expect_new_player(directory)?;
            }
            Ok(Some(lock))
        }
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(error)) => Err(error),
    }
}

fn source_profile(directory: &Path, identifier: &str) -> io::Result<(PathBuf, File)> {
    let source = directory.with_file_name(identifier);
    if !permitted(directory, identifier) || !plain(&source, true)? {
        return Err(io::Error::other(
            "Choose a previous profile from this installation.",
        ));
    }
    let lock = lock_profile(&source)?.ok_or_else(|| {
        io::Error::other("Another Zobrist is using that profile. Close it before importing.")
    })?;
    Ok((source, lock))
}

fn files(directory: &Path) -> io::Result<Vec<CollectionEntry>> {
    let path = directory.join("files.json");
    if !plain(&path, false)? && directory.join("files.last-good.json").try_exists()? {
        return Err(io::Error::other(
            "The file list is missing. Restore the last good copy first.",
        ));
    }
    read_list(
        &path,
        "the list of files",
        "Recover the list before importing.",
        parse_collection,
    )
}

fn databases(directory: &Path) -> io::Result<std::collections::BTreeSet<PathBuf>> {
    let catalog = directory.join("databases.json");
    plain(&catalog, false)?;
    paths(&catalog)
}

fn previous(directory: &Path) -> io::Result<Vec<PreviousProfile>> {
    let mut profiles = Vec::new();
    let parent = directory.parent().ok_or(io::ErrorKind::InvalidInput)?;
    for item in fs::read_dir(parent)? {
        let item = item?;
        let Ok(identifier) = item.file_name().into_string() else {
            continue;
        };
        let source = item.path();
        if !permitted(directory, &identifier) || !plain(&source, true).unwrap_or(false) {
            continue;
        }
        let databases = databases(&source).ok().map(|list| list.len());
        let files = files(&source).ok().map(|list| list.len());
        let account_file = plain(&source.join("accounts.json"), false).unwrap_or(false);
        if account_file || databases != Some(0) || files != Some(0) {
            profiles.push(PreviousProfile {
                identifier,
                databases,
                files,
                account_file,
            });
        }
    }
    profiles.sort_by(|left, right| left.identifier.cmp(&right.identifier));
    Ok(profiles)
}

fn merge(source: &Path, directory: &Path) -> io::Result<LibraryResult> {
    let incoming = databases(source)?;
    let incoming_files = files(source)?;
    plain(&source.join("library.json"), false)?;
    let incoming_cards = library::read(source)?;
    let _database_lock = lock_collection(directory, "databases.lock")?;
    let _file_lock = lock_collection(directory, "files.lock")?;
    let mut registered = databases(directory)?;
    let mut entries = files(directory)?;
    let mut cards = library::read(directory)?;
    let mut conflicts = 0;
    let mut added_cards = 0;
    for (path, card) in incoming_cards {
        if incoming.contains(&path) {
            match cards.entry(path) {
                Entry::Vacant(slot) => {
                    slot.insert(card);
                    added_cards += 1;
                }
                Entry::Occupied(slot) => conflicts += usize::from(slot.get() != &card),
            }
        }
    }
    let before = registered.len() + entries.len();
    let previous_count = registered.len();
    registered.extend(incoming);
    let file_count = entries.len();
    for file in incoming_files {
        if let Some(existing) = entries.iter().find(|entry| entry.path == file.path) {
            conflicts += usize::from(existing.kind != file.kind);
        } else {
            entries.push(file);
        }
    }
    // Each publication is additive. A retry completes any missing steps.
    let publish = || -> io::Result<()> {
        if registered.len() != previous_count {
            publish_collection(&directory.join("databases.json"), &registered)?;
        }
        if added_cards > 0 {
            library::publish(directory, &cards)?;
        }
        if entries.len() != file_count {
            let paths: Vec<_> = entries
                .iter()
                .map(|entry| (entry.kind, &entry.path))
                .collect();
            publish_collection(&directory.join("files.json"), &paths)?;
            refresh_backup(
                &directory.join("files.last-good.json"),
                &serde_json::to_vec(&paths)?,
            );
        }
        Ok(())
    };
    publish().map_err(|error| io::Error::new(error.kind(),
        "Import incomplete. Check write access and retry. Existing entries and the source are safe."))?;
    let added = registered.len() + entries.len() - before;
    Ok(LibraryResult::Message {
        text: format!(
            "References added · {added}. Database cards added · {added_cards}. Conflicts kept in this profile · {conflicts}. Reopen Files to see changes."
        ),
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::ipc::accounts::explorer_token;

    fn fixture(name: &str) -> io::Result<PathBuf> {
        let root =
            std::env::temp_dir().join(format!("zobrist-library-{name}-{}", std::process::id()));
        fs::create_dir(&root)?;
        fs::create_dir(root.join(NIGHTLY))?;
        Ok(root)
    }

    #[test]
    fn only_create_requested_folders_and_never_recreate_a_missing_custom_root() -> io::Result<()> {
        let root = fixture("folders")?;
        let directory = root.join(NIGHTLY);
        let visible = root.join("My games");
        fs::create_dir(&visible)?;
        choose(&directory, Some(&visible))?;
        assert_eq!(destination(&directory, None)?, visible);
        assert_eq!(fs::read_dir(&visible)?.count(), 0);
        for (folder, name) in [
            (LibraryFolder::Games, "Games"),
            (LibraryFolder::Databases, "Databases"),
            (LibraryFolder::Repertoires, "Repertoires"),
            (LibraryFolder::Analyses, "Analyses"),
            (LibraryFolder::Exports, "Exports"),
            (LibraryFolder::Backups, "Backups"),
        ] {
            assert_eq!(folder.destination(&directory), Some(visible.join(name)));
            assert!(visible.join(name).is_dir());
        }
        assert_eq!(fs::read_dir(&visible)?.count(), 6);
        fs::rename(&visible, root.join("disconnected"))?;
        assert!(LibraryFolder::Games.destination(&directory).is_none());
        assert!(!visible.try_exists()?);
        assert!(choose(&directory, Some(Path::new("relative"))).is_err());
        assert_eq!(configured(&directory)?, Some(visible));
        choose(&directory, None)?;
        assert_eq!(configured(&directory)?, None);
        fs::remove_dir_all(root)
    }

    #[test]
    fn the_data_folder_stays_known_while_the_library_is_unavailable() -> io::Result<()> {
        let root = fixture("data-folder")?;
        let directory = root.join(NIGHTLY);
        let visible = root.join("My games");
        fs::create_dir(&visible)?;
        choose(&directory, Some(&visible))?;
        fs::remove_dir(&visible)?;
        assert_eq!(
            json!(location(&directory)),
            json!({
                "type": "Location",
                "profile": "io.github.echo8134.zobrist.nightly",
                "folder": visible,
                "custom": true,
                "warning": "Library folder unavailable. Reconnect it or choose a folder in Settings.",
                "data": root.join("io.github.echo8134.zobrist.nightly"),
            })
        );
        fs::remove_dir_all(root)
    }

    #[test]
    fn finding_the_library_creates_nothing_in_it() -> io::Result<()> {
        let root = fixture("conversion")?;
        let directory = root.join(NIGHTLY);
        let documents = root.join("Dokumente");
        fs::create_dir(&documents)?;
        let default = documents.join("Zobrist");
        assert_eq!(library_root(&directory, None), None);
        assert_eq!(
            library_root(&directory, Some(&documents)),
            Some(LibraryRoot::Missing(default.clone()))
        );
        assert_eq!(fs::read_dir(&documents)?.count(), 0);
        fs::create_dir(&default)?;
        assert_eq!(
            library_root(&directory, Some(&documents)),
            Some(LibraryRoot::Ready(default.clone()))
        );
        let custom = root.join("My games");
        fs::create_dir(&custom)?;
        choose(&directory, Some(&custom))?;
        assert_eq!(
            library_root(&directory, Some(&documents)),
            Some(LibraryRoot::Ready(custom.clone()))
        );
        assert_eq!(fs::read_dir(&custom)?.count(), 0);
        assert_eq!(fs::read_dir(&default)?.count(), 0);
        fs::remove_dir(&custom)?;
        assert_eq!(library_root(&directory, Some(&documents)), None);
        assert!(!custom.try_exists()?);
        fs::remove_dir_all(root)
    }

    #[test]
    fn a_conversion_starts_in_databases_or_in_a_library_that_cannot_hold_it() -> io::Result<()> {
        let root = fixture("conversion-databases")?;
        let library = root.join("My games");
        fs::create_dir(&library)?;
        let databases = library.join("Databases");
        assert_eq!(databases_folder(library.clone()), databases);
        assert!(databases.is_dir());
        assert_eq!(databases_folder(library.clone()), databases);
        fs::remove_dir(&databases)?;
        fs::write(&databases, b"a file")?;
        assert_eq!(databases_folder(library.clone()), library);
        assert_eq!(fs::read(&databases)?, b"a file");
        fs::remove_dir_all(root)
    }

    #[test]
    fn recovery_is_additive_after_a_partial_publication_and_keeps_conflicts() -> io::Result<()> {
        let root = fixture("recovery")?;
        let directory = root.join(NIGHTLY);
        let original = "io.github.echo8134.zobrist";
        let source = root.join(original);
        fs::create_dir(&source)?;
        let paths: Vec<_> = (1..=26)
            .map(|number| root.join(format!("{number}.zobrist")))
            .collect();
        let card = |title| json!({"title":title,"favorite":true,"role":"General","searches":[]});
        let listed = |title| json!({"title":title,"favorite":true,"uses":[],"searches":[]});
        publish_collection(
            &source.join("databases.json"),
            &json!([paths[23], paths[24], paths[25]]),
        )?;
        publish_collection(&directory.join("databases.json"), &paths[..24].to_vec())?;
        let incoming = json!({ (paths[23].to_string_lossy()): card("Old"), (paths[24].to_string_lossy()): card("Missing disk") });
        let saved = json!({ (paths[23].to_string_lossy()): card("Keep") });
        publish_collection(&source.join("library.json"), &incoming)?;
        publish_collection(&directory.join("library.json"), &saved)?;
        let entries = json!([
            ["File", root.join("club.pgn")],
            ["Folder", root.join("offline")]
        ]);
        publish_collection(&source.join("files.json"), &entries)?;
        let (source, lock) = source_profile(&directory, original)?;
        assert!(source_profile(&directory, original).is_err());
        drop(lock);
        let (_source, lock) = source_profile(&directory, original)?;
        fs::write(directory.join("files.json"), b"[")?;
        assert!(merge(&source, &directory).is_err());
        assert_eq!(databases(&directory)?.len(), 24);
        assert_eq!(fs::read(directory.join("files.json"))?, b"[");
        fs::write(directory.join("files.json"), b"[]")?;
        fs::create_dir(directory.join("library.tmp"))?;
        assert!(merge(&source, &directory).is_err());
        assert_eq!(databases(&directory)?.len(), 26);
        assert_eq!(
            fs::read(directory.join("library.json"))?,
            serde_json::to_vec(&saved)?
        );
        fs::remove_dir(directory.join("library.tmp"))?;
        assert_eq!(
            json!(merge(&source, &directory)?),
            json!({"type":"Message","text":"References added · 2. Database cards added · 1. Conflicts kept in this profile · 1. Reopen Files to see changes."})
        );
        assert_eq!(
            json!(merge(&source, &directory)?),
            json!({"type":"Message","text":"References added · 0. Database cards added · 0. Conflicts kept in this profile · 1. Reopen Files to see changes."})
        );
        assert_eq!(databases(&directory)?.len(), 26);
        assert_eq!(
            json!(library::read(&directory)?),
            json!({ (paths[23].to_string_lossy()):listed("Keep"), (paths[24].to_string_lossy()):listed("Missing disk") })
        );
        assert_eq!(
            fs::read(directory.join("files.last-good.json"))?,
            serde_json::to_vec(&entries)?
        );
        assert_eq!(
            fs::read(source.join("library.json"))?,
            serde_json::to_vec(&incoming)?
        );
        drop(lock);
        fs::remove_dir_all(root)
    }

    #[cfg(unix)]
    #[test]
    fn a_relocated_personal_profile_still_owns_its_lock_but_is_never_an_import_source()
    -> io::Result<()> {
        use std::os::unix::fs::symlink;
        let root = fixture("linked")?;
        let personal = root.join(NIGHTLY);
        let disk = root.join("disk");
        fs::rename(&personal, &disk)?;
        symlink(&disk, &personal)?;
        let owner = lock_profile(&personal)?;
        assert!(owner.is_some());
        assert!(lock_profile(&disk)?.is_none());
        let preview = format!("{NIGHTLY}.preview");
        symlink(&disk, root.join(&preview))?;
        assert!(source_profile(&personal, &preview).is_err());
        drop(owner);
        fs::remove_dir_all(root)
    }

    #[test]
    fn a_legacy_name_does_not_block_import_and_is_preserved() -> io::Result<()> {
        let root = fixture("legacy-name")?;
        let directory = root.join(NIGHTLY);
        let source = root.join("io.github.echo8134.zobrist");
        fs::create_dir(&source)?;
        let target = directory.join("accounts.json");
        fs::write(&target, br#"{"lichessUsername":"OldName"}"#)?;
        fs::write(
            source.join("accounts.json"),
            br#"{"lichess":{"id":"fixture","username":"Rook","token":"fixture-only"}}"#,
        )?;
        let connection = AccountConnection::default();
        assert_eq!(
            json!(connection.import(&source, &directory, false)?),
            json!({"type":"Confirm","name":"Rook"})
        );
        assert_eq!(fs::read(&target)?, br#"{"lichessUsername":"OldName"}"#);
        connection.import(&source, &directory, true)?;
        let saved: serde_json::Value = serde_json::from_slice(&fs::read(&target)?)?;
        assert_eq!(saved["lichessUsername"], "OldName");
        assert_eq!(saved["lichess"]["username"], "Rook");
        fs::remove_dir_all(root)
    }

    #[test]
    fn isolate_test_builds_and_confirm_the_specific_grant_even_after_a_retry() -> io::Result<()> {
        let root = fixture("accounts")?;
        let directory = root.join(NIGHTLY);
        let test = root.join("io.github.echo8134.zobrist-test.one.nightly");
        fs::create_dir(&test)?;
        let first = format!("{NIGHTLY}.lichess-e8b66de");
        let second = format!("{NIGHTLY}.lichess-filters");
        let grant =
            |name| json!({"lichess":{"id":"fixture","username":name,"token":"fixture-only"}});
        for name in [&first, &second] {
            fs::create_dir(root.join(name))?;
            publish_collection(&root.join(name).join("accounts.json"), &grant("Rook"))?;
        }
        assert_eq!(previous(&test)?.len(), 0);
        assert!(source_profile(&test, &first).is_err());
        assert!(source_profile(&root.join(&first), NIGHTLY).is_err());
        assert!(source_profile(&directory, "../elsewhere").is_err());
        assert!(source_profile(&directory, NIGHTLY).is_err());
        assert_eq!(
            json!(previous(&directory)?),
            json!([
                {"identifier":first,"databases":0,"files":0,"accountFile":true},
                {"identifier":second,"databases":0,"files":0,"accountFile":true}
            ])
        );
        let connection = AccountConnection::default();
        let source = root.join(&second);
        merge(&source, &directory)?;
        assert!(connection.import(&source, &directory, true).is_err());
        assert_eq!(
            json!(connection.import(&source, &directory, false)?),
            json!({"type":"Confirm","name":"Rook"})
        );
        assert!(
            connection
                .import(&root.join(&first), &directory, true)
                .is_err()
        );
        connection.import(&source, &directory, false)?;
        publish_collection(&source.join("accounts.json"), &grant("Bishop"))?;
        assert!(connection.import(&source, &directory, true).is_err());
        assert!(!directory.join("accounts.json").try_exists()?);
        connection.import(&source, &directory, false)?;
        fs::create_dir(directory.join("accounts.tmp"))?;
        assert!(connection.import(&source, &directory, true).is_err());
        assert!(!directory.join("accounts.json").try_exists()?);
        fs::remove_dir(directory.join("accounts.tmp"))?;
        connection.import(&source, &directory, false)?;
        let answer = connection.import(&source, &directory, true)?;
        assert!(!json!(answer).to_string().contains("fixture-only"));
        assert!(matches!(
            explorer_token(&directory)?.as_deref(),
            Some("fixture-only")
        ));
        assert!(
            connection
                .import(&root.join(first), &directory, false)
                .is_err()
        );
        assert!(explorer_token(&test)?.is_none());
        assert_eq!(
            fs::read(source.join("accounts.json"))?.as_slice(),
            serde_json::to_vec(&grant("Bishop"))?.as_slice()
        );
        assert_eq!(
            fs::read(directory.join("accounts.json"))?.as_slice(),
            br#"{"lichess":{"id":"fixture","username":"Bishop","token":"fixture-only"}}"#
        );
        fs::remove_dir_all(root)
    }
}
