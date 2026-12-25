//! The player's collection of PGN files and folders at their original locations.

mod recent_files;

use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{Manager as _, Window};
use tauri_plugin_dialog::{DialogExt as _, FileDialogBuilder, FilePath};
use ts_rs::TS;
use zobrist_store::{PgnHistory, pgn_states, prepare_pgn_restore, restore_pgn_state};

use super::local_library::{LibraryAction, LibraryFolder, conversion_folder};
use super::{
    EngineAction, PgnFile, PgnFileAnswer, RefusalReason, Response, TablebaseFilesAction, pgn_file,
};

/// A request about a desktop collection or its file picker.
#[derive(Deserialize, TS)]
#[serde(tag = "type")]
pub enum CollectionRequest {
    /// Manage the folder for new files and recover older registrations.
    LocalLibrary {
        /// What the player chose in Files or Settings.
        action: LibraryAction,
    },
    /// Inspect, choose or forget the folder with tablebase files.
    TablebaseFiles {
        /// What the player chose in Settings.
        action: TablebaseFilesAction,
    },
    /// Stop the tablebase download and delete what it fetched.
    CancelTablebaseDownload,
    /// Check the tablebase download without reading the folder.
    PollTablebaseDownload,
    /// Choose a local engine program.
    PickEnginePath,
    /// Ask the two official projects about stable releases.
    CheckEngineUpdates,
    /// Cancel the download before it publishes any files.
    CancelEngineDownload,
    /// Check the current engine download without touching the inventory.
    PollEngineDownload,
    /// Read or change the registered local engines.
    EngineInventory {
        /// The requested inventory operation.
        action: EngineAction,
    },
    /// Choose an existing file, a folder, or a destination for a new PGN.
    PickPgnPath {
        /// Which dialog to show.
        choice: PickerChoice,
        /// The selected folder, when choosing a new file.
        folder: Option<PathBuf>,
    },
    /// Choose a file to open in place or import into a new database.
    PickCollectionFile,
    /// Choose a native database to add to the Databases page.
    PickDatabasePath,
    /// Choose a PGN or compressed game collection for import only.
    PickDatabaseSource,
    /// Read the counts of an active PGN import.
    PollDatabaseImport {
        /// The pending collection's path.
        destination: PathBuf,
    },
    /// Stop a PGN import before publication.
    CancelDatabaseImport {
        /// The pending collection's path.
        destination: PathBuf,
    },
    /// Read the latest analysis of selected games, running or ended.
    PollGameAnalysis,
    /// End the analysis of selected games and keep the finished ones.
    StopGameAnalysis,
    /// Drop the finished games that could not be saved.
    DiscardAnalysedGames,
    /// Choose a CBH or 2CBH header and keep its companion files in place.
    PickChessBaseSource,
    /// Stop a pending CBH or 2CBH import without affecting other tasks.
    CancelChessBaseImport {
        /// Destination of the conversion shown in this dialog.
        destination: PathBuf,
    },
    /// Choose a destination for a collection imported from PGN.
    PickNewDatabasePath {
        /// A copy for safekeeping belongs with backups.
        #[ts(optional)]
        backup: Option<bool>,
        /// The PGN to convert. It names the suggested database and never its folder.
        #[ts(optional)]
        source: Option<PathBuf>,
        /// The name to suggest without its ending, unless a source gives one.
        #[ts(optional)]
        name: Option<String>,
    },
    /// Open the print dialog of the system for the pages that the window shows.
    PrintPages {
        /// The paper that the pages were laid out for.
        paper: super::Paper,
    },
    /// Load the references the player has kept.
    GetFileCollection,
    /// Recover the collection after the player chooses its last good copy.
    RecoverFileCollection,
    /// Load the most recently opened PGN files, newest first.
    GetRecentFiles,
    /// Open a PGN selected in a list on Files or Home.
    OpenListedPgnFile {
        /// The absolute path of the selected file.
        path: PathBuf,
    },
    /// List the states retained for one PGN.
    ListPgnStates {
        /// The selected PGN.
        path: PathBuf,
    },
    /// Verify the chosen state and identify the current bytes for confirmation.
    PreparePgnRestore {
        /// The selected PGN.
        path: PathBuf,
        /// The stable number of the chosen state.
        #[ts(type = "number")]
        number: u64,
    },
    /// Restore a state the player confirmed.
    RestorePgnState {
        /// The selected PGN.
        path: PathBuf,
        /// The stable number of the chosen state.
        #[ts(type = "number")]
        number: u64,
        /// The stamp returned for the confirmation.
        stamp: String,
    },
    /// Open or create the chosen item and keep it in the collection.
    AddPgnPath {
        /// Which picker supplied the path.
        choice: PickerChoice,
        /// The folder selected when the dialog opened.
        folder: Option<PathBuf>,
        /// Absolute path returned by the desktop picker.
        path: PathBuf,
    },
    /// Open one PGN or folder dropped on the window and keep it in the collection.
    DropPgnPaths {
        /// Absolute paths, with a missing value when an OS path cannot be represented as text.
        paths: Vec<Option<PathBuf>>,
    },
    /// Read the immediate children of a folder.
    ReadPgnFolder {
        /// The folder to list.
        path: PathBuf,
    },
}

/// A durable state of the selected PGN.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct EarlierState {
    #[ts(type = "number")]
    number: u64,
    details: Option<StateDetails>,
}

impl From<zobrist_store::PgnState> for EarlierState {
    fn from(state: zobrist_store::PgnState) -> Self {
        Self {
            number: state.number,
            details: state.details.map(|details| StateDetails {
                seconds: details.captured_at,
                bytes: details.length,
            }),
        }
    }
}

/// Capture time and size from a readable state header.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
struct StateDetails {
    #[ts(type = "number")]
    seconds: u64,
    #[ts(type = "number")]
    bytes: u64,
}

pub(super) fn history_at(root: &Path) -> PgnHistory<'_> {
    #[cfg(feature = "webdriver")]
    if let Some(captured_at) = std::env::var("ZOBRIST_TEST_HISTORY_TIME")
        .ok()
        .and_then(|value| value.parse().ok())
    {
        return PgnHistory { root, captured_at };
    }
    PgnHistory {
        root,
        captured_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs(),
    }
}

/// The kind of system dialog the player asked for.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, TS)]
pub enum PickerChoice {
    /// Open an existing PGN file.
    File,
    /// Open an existing folder.
    Folder,
    /// Choose a destination for a new PGN.
    New,
}

/// A selection from the Files dialog, before opening or importing anything.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct CollectionFile {
    path: PathBuf,
    kind: CollectionFileKind,
}

impl CollectionFile {
    fn pick(window: &Window) -> io::Result<Response> {
        let extensions: &[&str] = if cfg!(windows) {
            &["zobrist", "pgn", "zip", "zst", "cbh", "2cbh"]
        } else {
            &["zobrist", "pgn", "zip", "zst"]
        };
        let dialog = file_dialog(window).add_filter("Databases and PGN files", extensions);
        // Linux file filters can hide mixed-case extensions.
        #[cfg(target_os = "linux")]
        let dialog = dialog.add_filter("All files", &["*"]);
        collection_file(dialog.blocking_pick_file())
    }
}

/// The format that determines which action follows the file selection.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub enum CollectionFileKind {
    /// Open an existing native database.
    Zobrist,
    /// Edit a plain PGN in place.
    Pgn,
    /// Choose a PGN member before importing.
    Zip,
    /// Import a compressed PGN.
    Zstandard,
    /// Convert a CBH or 2CBH header with its companions on Windows.
    ChessBase,
}

/// The kind of item shown in the file collection.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize, TS)]
pub enum EntryKind {
    /// A folder the player can expand.
    Folder,
    /// A PGN file the player can open.
    File,
}

/// A named item in the player's collection or in an expanded folder.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
pub struct CollectionEntry {
    pub(super) kind: EntryKind,
    pub(super) path: PathBuf,
    name: String,
}

/// The collection or the recovery options available for its current files.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum FileCollection {
    /// The collection was read successfully.
    Ready {
        /// The entries in their saved order.
        entries: Vec<CollectionEntry>,
    },
    /// The live collection could not be loaded or recovered.
    Unavailable {
        /// Describes the problem and what the player can do.
        message: String,
        /// The last good copy can be used to retry recovery.
        recoverable: bool,
    },
}

impl FileCollection {
    fn load(directory: &Path, recover: bool) -> Self {
        let lock = lock_collection(directory, "files.lock").ok();
        match read_collection(directory, lock.as_ref(), recover) {
            Ok(entries) => Self::Ready { entries },
            Err((error, recoverable)) => Self::Unavailable {
                message: error.to_string(),
                recoverable,
            },
        }
    }
}

/// What the Assistant learns about an entry of Files that is no database.
#[derive(Serialize)]
pub(super) struct FileSetup {
    kind: EntryKind,
    name: String,
}

pub(super) fn setup(directory: &Path) -> io::Result<Vec<FileSetup>> {
    match FileCollection::load(directory, false) {
        FileCollection::Ready { entries } => Ok(entries
            .into_iter()
            .map(|CollectionEntry { kind, name, .. }| FileSetup { kind, name })
            .collect()),
        FileCollection::Unavailable { message, .. } => Err(io::Error::other(message)),
    }
}

impl CollectionEntry {
    fn new(kind: EntryKind, path: PathBuf) -> io::Result<Self> {
        if !path.is_absolute() {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "Choose an absolute path.",
            ));
        }
        if kind == EntryKind::File && !is_pgn(&path) {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "Choose a PGN file.",
            ));
        }
        let text = path.to_str().ok_or_else(|| {
            io::Error::new(
                ErrorKind::InvalidData,
                "The path cannot be displayed as text.",
            )
        })?;
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(text)
            .to_owned();
        Ok(Self { kind, path, name })
    }
}

impl CollectionRequest {
    /// Answers on a blocking thread. A dialog or a folder read never takes the game lock.
    pub fn answer(
        self,
        window: &Window,
        write: Option<&super::RunningWrite>,
    ) -> io::Result<Response> {
        let data_directory = || window.path().app_local_data_dir().map_err(io::Error::other);
        let games = || window.state::<super::SharedGames>();
        match self {
            Self::LocalLibrary { action } => action.answer(window, &data_directory()?),
            Self::TablebaseFiles { action } => action.answer(window, &data_directory()?, write),
            Self::CancelTablebaseDownload => Ok(games().cancel_tablebase_download()),
            Self::PollTablebaseDownload => Ok(games().poll_tablebase_download()),
            Self::PickEnginePath => Ok(Response::PickEnginePath {
                path: picker_path(file_dialog(window).blocking_pick_file())?,
            }),
            Self::EngineInventory { action } => action.answer(&data_directory()?, write),
            Self::CheckEngineUpdates => Ok(super::engine_catalog::check_updates()),
            Self::CancelEngineDownload => Ok(Response::CancelEngineDownload {
                abandoned: games().cancel_engine_download(),
            }),
            Self::PollEngineDownload => Ok(super::engine_catalog::poll_download()),
            Self::PickPgnPath { choice, folder } => Ok(Response::PickPgnPath {
                path: choice.pick(window, folder)?,
            }),
            Self::PickCollectionFile => CollectionFile::pick(window),
            Self::PickDatabasePath => Ok(Response::PickDatabasePath {
                path: picker_path(database_dialog(window).blocking_pick_file())?,
            }),
            Self::PickDatabaseSource => Ok(Response::PickDatabaseSource {
                path: pick_database_source(window)?,
            }),
            Self::PollDatabaseImport { destination } => {
                Ok(games().poll_database_import(&destination))
            }
            Self::CancelDatabaseImport { destination } => Ok(Response::CancelDatabaseImport {
                abandoned: games().cancel_database_import(&destination),
            }),
            Self::PollGameAnalysis => Ok(games().poll_game_analysis()),
            Self::StopGameAnalysis => Ok(games().stop_game_analysis()),
            Self::DiscardAnalysedGames => Ok(games().discard_analysed_games()),
            Self::PickChessBaseSource => Ok(Response::PickChessBaseSource {
                path: picker_path(
                    file_dialog(window)
                        .add_filter("ChessBase databases", &["cbh", "2cbh"])
                        .blocking_pick_file(),
                )?,
            }),
            Self::CancelChessBaseImport { destination } => Ok(Response::CancelChessBaseImport {
                running: games().cancel_chess_base_import(&destination),
            }),
            Self::PickNewDatabasePath {
                backup,
                source,
                name,
            } => Ok(Response::PickNewDatabasePath {
                path: pick_new_database(window, source.as_deref(), backup, name.as_deref())?,
            }),
            Self::PrintPages { paper } => super::printing::print(window, paper),
            Self::GetFileCollection => Ok(Response::GetFileCollection {
                collection: FileCollection::load(&data_directory()?, false),
            }),
            Self::RecoverFileCollection => Ok(Response::RecoverFileCollection {
                collection: FileCollection::load(&data_directory()?, true),
            }),
            Self::GetRecentFiles => Ok(Response::GetRecentFiles {
                entries: recent_files::list(&data_directory()?)?,
            }),
            Self::OpenListedPgnFile { path } => Ok(Response::OpenListedPgnFile {
                answer: open_listed(data_directory(), path)?,
            }),
            Self::ListPgnStates { path } => {
                let states = pgn_states(&path, &data_directory()?)?
                    .into_iter()
                    .map(EarlierState::from)
                    .collect();
                Ok(Response::ListPgnStates { states })
            }
            Self::PreparePgnRestore { path, number } => Ok(Response::PreparePgnRestore {
                stamp: prepare_pgn_restore(&path, &data_directory()?, number)?,
            }),
            Self::RestorePgnState {
                path,
                number,
                stamp,
            } => {
                restore_pgn_state(&path, history_at(&data_directory()?), number, &stamp)?;
                Ok(Response::RestorePgnState)
            }
            Self::AddPgnPath {
                choice,
                path,
                folder,
            } => Ok(Response::AddPgnPath {
                answer: add(&data_directory()?, choice, &path, folder.as_deref())?,
            }),
            Self::DropPgnPaths { paths } => Ok(Response::DropPgnPaths {
                answer: drop_paths(data_directory(), &paths)?,
            }),
            Self::ReadPgnFolder { path } => Ok(Response::ReadPgnFolder {
                entries: children(&path)?,
            }),
        }
    }
}

/// The selection and collection shown after opening or creating an item.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum AddedPgnPath {
    /// The selected PGN with its games.
    File {
        /// File name and location.
        entry: CollectionEntry,
        /// The root entries of the collection.
        entries: Vec<CollectionEntry>,
        /// The refreshed parent when the new file belongs to the selected folder.
        parent: Option<FolderListing>,
        /// The contents read from or written to the PGN file.
        file: PgnFile,
    },
    /// The selected folder with its immediate children.
    Folder {
        /// Folder name and location.
        entry: CollectionEntry,
        /// The root entries of the collection.
        entries: Vec<CollectionEntry>,
        /// The folders and PGNs directly below the selected folder.
        children: Vec<CollectionEntry>,
    },
    /// The file could not be opened or created.
    Refusal {
        /// The reason to show to the player.
        reason: RefusalReason,
        /// What the system said.
        system: Option<String>,
    },
}

/// The children of a folder after a new file was added.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct FolderListing {
    path: PathBuf,
    entries: Vec<CollectionEntry>,
}

fn drop_paths(
    directory: io::Result<PathBuf>,
    paths: &[Option<PathBuf>],
) -> io::Result<AddedPgnPath> {
    let (reason, system) = match paths {
        [Some(path)] => match path.metadata() {
            Ok(metadata) if metadata.is_dir() => {
                return add(&directory?, PickerChoice::Folder, path, None);
            }
            _ if !is_pgn(path) => (RefusalReason::NotPgn, None),
            Ok(metadata) if metadata.is_file() => {
                return add(&directory?, PickerChoice::File, path, None);
            }
            Ok(_) => (RefusalReason::CannotRead, None),
            Err(error) => (RefusalReason::CannotRead, Some(error.to_string())),
        },
        [None] => (
            RefusalReason::CannotRead,
            Some("The path cannot be displayed as text.".into()),
        ),
        _ => (RefusalReason::OneFileAtATime, None),
    };
    Ok(AddedPgnPath::Refusal { reason, system })
}

fn add(
    directory: &Path,
    choice: PickerChoice,
    path: &Path,
    folder: Option<&Path>,
) -> io::Result<AddedPgnPath> {
    let answer = match choice {
        PickerChoice::Folder => {
            let entry = CollectionEntry::new(EntryKind::Folder, path.to_owned())?;
            let children = children(path)?;
            let entries = remember(directory, &entry)?;
            return Ok(AddedPgnPath::Folder {
                entry,
                entries,
                children,
            });
        }
        PickerChoice::File => {
            CollectionEntry::new(EntryKind::File, path.to_owned())?;
            pgn_file::opened(path)
        }
        PickerChoice::New => {
            if !path.is_absolute() {
                return Ok(AddedPgnPath::Refusal {
                    reason: RefusalReason::CannotCreate,
                    system: Some("Choose a destination folder.".to_owned()),
                });
            }
            let mut path = path.to_owned();
            if !is_pgn(&path) {
                path.add_extension("pgn");
            }
            pgn_file::created(&path)
        }
    };
    let file = match answer {
        PgnFileAnswer::File(file) => file,
        PgnFileAnswer::Refusal { reason, system } => {
            return Ok(AddedPgnPath::Refusal { reason, system });
        }
    };
    let entry = CollectionEntry::new(EntryKind::File, PathBuf::from(&file.path))?;
    let parent =
        folder.filter(|folder| choice == PickerChoice::New && entry.path.parent() == Some(*folder));
    let result = match parent {
        Some(folder) => collection(directory).and_then(|entries| {
            Ok((
                entries,
                Some(FolderListing {
                    path: folder.to_owned(),
                    entries: children(folder)?,
                }),
            ))
        }),
        None => remember(directory, &entry).map(|entries| (entries, None)),
    };
    let (entries, parent) = result.map_err(|error| {
        if choice == PickerChoice::New {
            io::Error::new(
                error.kind(),
                format!(
                    "Created {}. The list of files could not be updated. {error}",
                    file.path
                ),
            )
        } else {
            error
        }
    })?;
    if choice == PickerChoice::File {
        recent_files::record(directory, &entry.path);
    }
    Ok(AddedPgnPath::File {
        entry,
        entries,
        parent,
        file,
    })
}

fn open_listed(directory: io::Result<PathBuf>, path: PathBuf) -> io::Result<PgnFileAnswer> {
    let entry = CollectionEntry::new(EntryKind::File, path)?;
    let answer = pgn_file::opened(&entry.path);
    if matches!(answer, PgnFileAnswer::File(_))
        && let Ok(directory) = directory
    {
        recent_files::record(&directory, &entry.path);
    }
    Ok(answer)
}

/// A dialog for files and folders that belongs to the window. A phone shows one app at a time, so
/// there the dialog has no parent.
pub(super) fn file_dialog(window: &Window) -> FileDialogBuilder<tauri::Wry> {
    let dialog = window.dialog().file();
    #[cfg(desktop)]
    let dialog = dialog.set_parent(window);
    dialog
}

/// Asks for a folder. A phone has no folders to choose, so there the answer is the same as when the
/// player closes the dialog.
pub(super) fn pick_folder(dialog: FileDialogBuilder<tauri::Wry>) -> Option<FilePath> {
    #[cfg(desktop)]
    return dialog.blocking_pick_folder();
    #[cfg(mobile)]
    {
        drop(dialog);
        None
    }
}

fn database_dialog(window: &Window) -> FileDialogBuilder<tauri::Wry> {
    file_dialog(window).add_filter("Zobrist databases", &["zobrist"])
}

fn database_name(source: &Path) -> String {
    let name = source.file_stem().unwrap_or("Database".as_ref());
    format!("{}.zobrist", name.to_string_lossy())
}

fn pick_conversion(
    window: &Window,
    directory: &Path,
    source: &Path,
) -> io::Result<Option<PathBuf>> {
    let mut dialog = database_dialog(window).set_file_name(database_name(source));
    if let Some(folder) = conversion_folder(window, directory)? {
        dialog = dialog.set_directory(folder);
    }
    picker_path(dialog.blocking_save_file())
}

/// The name with a dash for each character that no file name can hold everywhere.
pub(super) fn allowed_name(name: &str) -> String {
    // Windows refuses these characters, and a slash would lead into another folder.
    name.replace(
        |letter: char| letter.is_control() || r#"<>:"/\|?*"#.contains(letter),
        "-",
    )
}

/// The file name for a database that the player named. It is not taken in the folder.
pub(super) fn new_database_name(folder: Option<&Path>, name: &str) -> String {
    let name = allowed_name(&name.replace(": ", " - "));
    // Most systems refuse a file name of more than 255 bytes, which 100 emoji exceed.
    let name = name[..name.floor_char_boundary(200)].trim();
    let taken = |name: &str| folder.is_some_and(|folder| folder.join(name).exists());
    let mut suggestion = format!("{name}.zobrist");
    let mut number = 2;
    while taken(&suggestion) {
        suggestion = format!("{name} {number}.zobrist");
        number += 1;
    }
    suggestion
}

/// The path of a new database in the library of a phone, named after its source if it has one.
fn new_phone_database(folder: &Path, source: Option<&Path>, name: Option<&str>) -> PathBuf {
    let stem = |file: &Path| file.file_stem().map(PathBuf::from);
    let source = source.and_then(stem).map(|name| {
        // The name of a compressed PGN has two endings.
        let inner = is_pgn(&name).then(|| stem(&name)).flatten();
        inner.unwrap_or(name).to_string_lossy().into_owned()
    });
    let name = source.as_deref().or(name).unwrap_or("Database");
    folder.join(new_database_name(Some(folder), name))
}

fn pick_new_database(
    window: &Window,
    source: Option<&Path>,
    backup: Option<bool>,
    name: Option<&str>,
) -> io::Result<Option<PathBuf>> {
    let directory = window
        .path()
        .app_local_data_dir()
        .map_err(io::Error::other)?;
    // A phone has no dialog that gives a path.
    if cfg!(mobile) {
        let folder = LibraryFolder::Databases
            .destination(&directory)
            .ok_or_else(|| io::Error::other("Could not create the folder for databases."))?;
        return Ok(Some(new_phone_database(&folder, source, name)));
    }
    if let Some(source) = source {
        return pick_conversion(window, &directory, source);
    }
    let folder = if backup == Some(true) {
        LibraryFolder::Backups
    } else {
        LibraryFolder::Databases
    }
    .destination(&directory);
    let name = name.unwrap_or("Database");
    let mut dialog =
        database_dialog(window).set_file_name(new_database_name(folder.as_deref(), name));
    if let Some(folder) = folder {
        dialog = dialog.set_directory(folder);
    }
    picker_path(dialog.blocking_save_file())
}

fn save_dialog(
    mut dialog: tauri_plugin_dialog::FileDialogBuilder<tauri::Wry>,
    folder: Option<PathBuf>,
    window: &Window,
    suggestion: LibraryFolder,
) -> Option<tauri_plugin_dialog::FilePath> {
    if let Some(directory) =
        folder.or_else(|| suggestion.destination(&window.path().app_local_data_dir().ok()?))
    {
        dialog = dialog.set_directory(directory);
    }
    dialog.blocking_save_file()
}

impl PickerChoice {
    fn pick(self, window: &Window, folder: Option<PathBuf>) -> io::Result<Option<PathBuf>> {
        let dialog = file_dialog(window);
        let selected = match self {
            Self::Folder => pick_folder(dialog),
            Self::File => dialog
                .add_filter("PGN files", &["pgn"])
                .blocking_pick_file(),
            Self::New => save_dialog(
                dialog
                    .add_filter("PGN files", &["pgn"])
                    .set_file_name("Untitled.pgn"),
                folder,
                window,
                LibraryFolder::Games,
            ),
        };
        let path = picker_path(selected)?;
        if self == Self::File && path.as_deref().is_some_and(|file| !is_pgn(file)) {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "Choose a PGN file.",
            ));
        }
        Ok(path)
    }
}

fn pick_database_source(window: &Window) -> io::Result<Option<PathBuf>> {
    let dialog = file_dialog(window);
    // Android often does not know the type of a PGN and would not let the player choose it.
    #[cfg(desktop)]
    let dialog = dialog.add_filter("PGN files", &["pgn", "zip", "zst"]);
    let selected = dialog.blocking_pick_file();
    #[cfg(target_os = "android")]
    if let Some(FilePath::Url(address)) = &selected {
        return super::picked_files::copy(window, address).map(Some);
    }
    let path = picker_path(selected)?;
    if let Some(file) = &path {
        check_database_source(file)?;
    }
    Ok(path)
}

pub(super) fn check_database_source(file: &Path) -> io::Result<()> {
    if is_database_source(file) {
        return Ok(());
    }
    Err(io::Error::new(
        ErrorKind::InvalidInput,
        "Choose a .pgn, .zip or .pgn.zst file.",
    ))
}

fn collection_file(selected: Option<tauri_plugin_dialog::FilePath>) -> io::Result<Response> {
    let Some(path) = picker_path(selected)? else {
        return Ok(Response::PickCollectionFile { file: None });
    };
    let kind = collection_kind(&path).ok_or_else(|| {
        io::Error::new(
            ErrorKind::InvalidInput,
            if cfg!(windows) {
                "Choose a .zobrist, .pgn, .zip, .pgn.zst, .cbh or .2cbh file."
            } else {
                "Choose a .zobrist, .pgn, .zip or .pgn.zst file."
            },
        )
    })?;
    if kind == CollectionFileKind::ChessBase && !cfg!(windows) {
        return Err(io::Error::other(CHESS_BASE_UNAVAILABLE));
    }
    Ok(Response::PickCollectionFile {
        file: Some(CollectionFile { path, kind }),
    })
}

fn collection_kind(file: &Path) -> Option<CollectionFileKind> {
    let extension = file.extension().unwrap_or_default();
    if is_pgn(file) {
        Some(CollectionFileKind::Pgn)
    } else if extension.eq_ignore_ascii_case("zip") {
        Some(CollectionFileKind::Zip)
    } else if extension.eq_ignore_ascii_case("zst")
        && file.file_stem().is_some_and(|stem| is_pgn(Path::new(stem)))
    {
        Some(CollectionFileKind::Zstandard)
    } else if extension.eq_ignore_ascii_case("zobrist") {
        Some(CollectionFileKind::Zobrist)
    } else if is_chess_base(file) {
        Some(CollectionFileKind::ChessBase)
    } else {
        None
    }
}

/// What a player reads who picks a `.cbh` or `.2cbh` file in an app without the converter.
pub(super) const CHESS_BASE_UNAVAILABLE: &str = "This version cannot open ChessBase databases yet. Export them as PGN in ChessBase and open that file.";

pub(super) fn is_chess_base(file: &Path) -> bool {
    let extension = file.extension().unwrap_or_default();
    extension.eq_ignore_ascii_case("cbh") || extension.eq_ignore_ascii_case("2cbh")
}

fn is_database_source(file: &Path) -> bool {
    matches!(
        collection_kind(file),
        Some(CollectionFileKind::Pgn | CollectionFileKind::Zip | CollectionFileKind::Zstandard)
    )
}

pub(super) fn picker_path(
    selected: Option<tauri_plugin_dialog::FilePath>,
) -> io::Result<Option<PathBuf>> {
    selected
        .map(|file| file.into_path().map_err(io::Error::other))
        .transpose()
}

fn is_pgn(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("pgn"))
}

fn children(path: &Path) -> io::Result<Vec<CollectionEntry>> {
    let mut entries = Vec::new();
    for child in fs::read_dir(path)? {
        let child = child?;
        let file_type = child.file_type()?;
        let path = child.path();
        let kind = if file_type.is_dir() {
            EntryKind::Folder
        } else if is_pgn(&path)
            && (file_type.is_file() || (file_type.is_symlink() && path.is_file()))
        {
            EntryKind::File
        } else {
            continue;
        };
        entries.push(CollectionEntry::new(kind, path)?);
    }
    entries.sort_by(|a, b| (a.kind, &a.name).cmp(&(b.kind, &b.name)));
    Ok(entries)
}

fn collection(directory: &Path) -> io::Result<Vec<CollectionEntry>> {
    let lock = lock_collection(directory, "files.lock").ok();
    read_collection(directory, lock.as_ref(), false).map_err(|(error, _)| error)
}

pub(super) fn parse_collection(bytes: &[u8]) -> io::Result<Vec<CollectionEntry>> {
    let paths: Vec<(EntryKind, PathBuf)> = serde_json::from_slice(bytes)?;
    paths
        .into_iter()
        .map(|(kind, path)| CollectionEntry::new(kind, path))
        .collect()
}

fn read_collection(
    directory: &Path,
    lock: Option<&File>,
    recover: bool,
) -> Result<Vec<CollectionEntry>, (io::Error, bool)> {
    let list = directory.join("files.json");
    let backup = directory.join("files.last-good.json");
    let untouched = "Your existing PGN files are untouched.";
    let mut damaged = None;
    let problem = match read_list(&list, "the list of files", untouched, |bytes| {
        let entries = parse_collection(bytes).inspect_err(|_| {
            if recover {
                damaged = Some(bytes.to_vec());
            }
        })?;
        if lock.is_some() {
            refresh_backup(&backup, bytes);
        }
        Ok(entries)
    }) {
        Ok(entries) => return Ok(entries),
        Err(error) => error,
    };
    let kind = problem.kind();
    let copy = read_list(&backup, "the last good copy", untouched, |bytes| {
        Ok(Some((parse_collection(bytes)?, bytes.to_vec())))
    });
    let (entries, bytes) = match copy {
        Ok(Some(copy)) => copy,
        unavailable => {
            let manual = format!(
                "{problem} Restore the list from a backup or move it aside, then reopen Files."
            );
            let message = if unavailable.is_err() {
                format!(
                    "{manual} The last good copy at {} could not be read.",
                    backup.display()
                )
            } else {
                manual
            };
            return Err((io::Error::new(kind, message), false));
        }
    };
    if !recover {
        return Err((
            io::Error::new(
                kind,
                format!("{problem} Choose Recover file list to restore the last good copy."),
            ),
            true,
        ));
    }
    let recovery_error = |error: io::Error, action: &str| {
        (
            io::Error::new(
                error.kind(),
                format!(
                    "Could not {action} at {}. Your existing PGN files are untouched. Allow writing to the app data folder and try again.",
                    list.display()
                ),
            ),
            true,
        )
    };
    let preserve_error = |error| recovery_error(error, "preserve the damaged list");
    if lock.is_none() {
        return Err(preserve_error(ErrorKind::PermissionDenied.into()));
    }
    let damaged = damaged.ok_or_else(|| preserve_error(problem))?;
    preserve_damaged(directory, &damaged).map_err(preserve_error)?;
    publish_bytes(&list, &bytes)
        .map_err(|error| recovery_error(error, "restore the list of files"))?;
    Ok(entries)
}

fn preserve_damaged(directory: &Path, bytes: &[u8]) -> io::Result<()> {
    for number in 1_u64.. {
        let path = directory.join(format!("files.damaged-{number}.json"));
        let mut file = match File::create_new(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        };
        let result = file.write_all(bytes).and_then(|()| file.sync_all());
        drop(file);
        if result.is_err() {
            fs::remove_file(path).ok();
        }
        return result;
    }
    Err(io::Error::other("No unused damaged list name."))
}

pub(super) fn refresh_backup(path: &Path, bytes: &[u8]) {
    if !fs::read(path).is_ok_and(|previous| previous == bytes) {
        // The valid live list stays usable even if the backup folder cannot be written.
        publish_bytes(path, bytes).ok();
    }
}

fn remember(directory: &Path, entry: &CollectionEntry) -> io::Result<Vec<CollectionEntry>> {
    let lock = lock_collection(directory, "files.lock")?;
    let mut entries = read_collection(directory, Some(&lock), false).map_err(|(error, _)| error)?;
    if let Some(previous) = entries
        .iter_mut()
        .find(|previous| previous.path == entry.path)
    {
        if previous.kind == entry.kind {
            return Ok(entries);
        }
        previous.clone_from(entry);
    } else {
        entries.push(entry.clone());
    }
    let paths: Vec<_> = entries
        .iter()
        .map(|entry| (entry.kind, &entry.path))
        .collect();
    let bytes = serde_json::to_vec(&paths)?;
    publish_bytes(&directory.join("files.json"), &bytes)?;
    refresh_backup(&directory.join("files.last-good.json"), &bytes);
    Ok(entries)
}

pub(super) fn list_recovery(untouched: &str, page: &str) -> String {
    format!(
        "Your {untouched} are untouched. Restore the list from a backup or move it aside, then reopen {page}."
    )
}

pub(super) fn read_list<T: Default>(
    path: &Path,
    description: &str,
    recovery: &str,
    parse: impl FnOnce(&[u8]) -> io::Result<T>,
) -> io::Result<T> {
    let result = match fs::read(path) {
        Ok(bytes) => parse(&bytes),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(T::default()),
        Err(error) => Err(error),
    };
    result.map_err(|error| {
        io::Error::new(
            error.kind(),
            format!(
                "Could not read {description} at {}. {recovery}",
                path.display()
            ),
        )
    })
}

pub(super) fn lock_collection(directory: &Path, filename: &str) -> io::Result<File> {
    let lock = collection_lock_file(directory, filename)?;
    lock.lock()?;
    Ok(lock)
}

fn collection_lock_file(directory: &Path, filename: &str) -> io::Result<File> {
    fs::create_dir_all(directory)?;
    // Separate app windows and processes may add to the same collection.
    File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join(filename))
}

pub(super) fn publish_collection(path: &Path, contents: &impl Serialize) -> io::Result<()> {
    publish_bytes(path, &serde_json::to_vec(contents)?)
}

fn publish_bytes(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let staged = path.with_extension("tmp");
    // Writers hold the collection lock. A leftover staging file may be a link.
    if let Err(error) = fs::remove_file(&staged)
        && error.kind() != ErrorKind::NotFound
    {
        return Err(error);
    }
    let mut options = File::options();
    #[cfg(unix)]
    if path.file_name() == Some("accounts.json".as_ref()) {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.write(true).create_new(true).open(&staged)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(staged, path)
}

#[cfg(test)]
mod tests {
    use std::{env, process, thread};

    use serde_json::json;

    use super::*;

    #[test]
    fn collection_picker_identifies_the_source_without_opening_it() -> io::Result<()> {
        assert!(matches!(
            serde_json::from_value(json!({"type":"PickCollectionFile"}))?,
            super::super::DesktopRequest::Collection(CollectionRequest::PickCollectionFile)
        ));
        assert_eq!(
            json!(collection_file(None)?),
            json!({"type":"PickCollectionFile","file":null})
        );
        for (name, kind) in [
            ("Club.Zobrist", "Zobrist"),
            ("Final.PGN", "Pgn"),
            ("Archive.Zip", "Zip"),
            ("League.pGn.ZST", "Zstandard"),
            ("Games.CBH", "ChessBase"),
            ("Season.2cbh", "ChessBase"),
        ] {
            let path = env::temp_dir().join(name);
            let picked = collection_file(Some(path.clone().into()));
            if kind == "ChessBase" && !cfg!(windows) {
                assert_eq!(
                    picked.unwrap_err().to_string(),
                    "This version cannot open ChessBase databases yet. Export them as PGN in ChessBase and open that file."
                );
            } else {
                assert_eq!(
                    json!(picked?),
                    json!({"type":"PickCollectionFile","file":{"path":path,"kind":kind}})
                );
            }
        }
        for name in ["events.json.zst", "games.pgn.bak", "games.cbg"] {
            let path = env::temp_dir().join(name);
            assert_eq!(
                collection_file(Some(path.into())).unwrap_err().kind(),
                ErrorKind::InvalidInput
            );
        }
        Ok(())
    }

    #[test]
    fn compressed_game_files_are_only_for_database_import() -> io::Result<()> {
        assert!(matches!(
            serde_json::from_value(json!({"type":"PickDatabaseSource"}))?,
            CollectionRequest::PickDatabaseSource
        ));
        for path in ["weekly.ZIP", "lichess.PGN.zst"].map(Path::new) {
            assert!(is_database_source(path));
            assert!(!is_pgn(path));
        }
        assert!(is_database_source(Path::new("league.pgn")));
        assert!(!is_database_source(Path::new("events.json.zst")));
        Ok(())
    }

    #[test]
    fn a_converted_pgn_suggests_a_database_with_its_own_name() -> io::Result<()> {
        for (source, name) in [
            ("Lines/Example-Lines.pgn", "Example-Lines.zobrist"),
            ("Season 2024.Round 1.PGN", "Season 2024.Round 1.zobrist"),
            ("Eröffnungen.pgn", "Eröffnungen.zobrist"),
        ] {
            assert_eq!(database_name(&env::temp_dir().join(source)), name);
        }
        let path = env::temp_dir().join("Example-Lines.pgn");
        assert!(matches!(
            serde_json::from_value(json!({"type":"PickNewDatabasePath","source":path}))?,
            CollectionRequest::PickNewDatabasePath { backup: None, source: Some(source), name: None } if source == path
        ));
        assert!(matches!(
            serde_json::from_value(json!({"type":"PickNewDatabasePath"}))?,
            CollectionRequest::PickNewDatabasePath {
                backup: None,
                source: None,
                name: None
            }
        ));
        assert!(matches!(
            serde_json::from_value(json!({"type":"PickNewDatabasePath","backup":true,"name":"Lines backup 2026-12-24"}))?,
            CollectionRequest::PickNewDatabasePath {
                backup: Some(true),
                source: None,
                name: Some(name)
            } if name == "Lines backup 2026-12-24"
        ));
        Ok(())
    }

    #[test]
    fn a_phone_names_a_database_after_its_pgn_and_keeps_it_in_the_library() -> io::Result<()> {
        let folder = tempfile::tempdir()?;
        let folder = folder.path();
        let named = |source: &str| new_phone_database(folder, Some(Path::new(source)), None);
        assert_eq!(named("/cache/Club.pgn"), folder.join("Club.zobrist"));
        fs::write(folder.join("Club.zobrist"), "")?;
        assert_eq!(named("/cache/Club.pgn"), folder.join("Club 2.zobrist"));
        assert_eq!(named("/cache/Lines.PGN.zst"), folder.join("Lines.zobrist"));
        assert_eq!(
            named("/cache/Round 1.2.zip"),
            folder.join("Round 1.2.zobrist")
        );
        assert_eq!(
            new_phone_database(folder, None, Some("../My games")),
            folder.join("..-My games.zobrist")
        );
        assert_eq!(
            new_phone_database(folder, None, None),
            folder.join("Database.zobrist")
        );
        Ok(())
    }

    #[test]
    fn a_new_database_suggests_a_name_that_is_not_taken() -> io::Result<()> {
        let folder = env::temp_dir().join(format!("zobrist-new-database-{}", process::id()));
        fs::create_dir(&folder)?;
        let suggest = |name| new_database_name(Some(&folder), name);
        assert_eq!(suggest("Lines copy"), "Lines copy.zobrist");
        fs::write(folder.join("Lines copy.zobrist"), "")?;
        assert_eq!(suggest("Lines copy"), "Lines copy 2.zobrist");
        fs::write(folder.join("Lines copy 2.zobrist"), "")?;
        assert_eq!(suggest("Lines copy"), "Lines copy 3.zobrist");
        assert_eq!(
            new_database_name(None, "1.e4 / 1.d4: main? copy"),
            "1.e4 - 1.d4 - main- copy.zobrist"
        );
        assert_eq!(
            new_database_name(None, &"♞".repeat(100)),
            format!("{}.zobrist", "♞".repeat(66))
        );
        fs::remove_dir_all(folder)
    }

    #[test]
    fn a_drop_with_a_path_that_cannot_be_shown_as_text_reports_a_refusal() -> io::Result<()> {
        let request = json!({"type":"DropPgnPaths", "paths":[null]});
        let CollectionRequest::DropPgnPaths { paths } = serde_json::from_value(request)? else {
            unreachable!();
        };
        let directory = Err(io::Error::other(
            "No data directory needed to refuse this drop",
        ));
        assert_eq!(
            json!(drop_paths(directory, &paths)?),
            json!({"type":"Refusal", "reason":"cannotRead", "system":"The path cannot be displayed as text."})
        );
        Ok(())
    }

    #[test]
    fn a_dropped_file_opens_its_games_and_moves_to_the_front_of_recent_files() -> io::Result<()> {
        let work = env::temp_dir().join(format!("zobrist-file-drop-{}", process::id()));
        let data = work.join("data");
        let club = work.join("Club").join("Final.PGN");
        let league = work.join("League.pgn");
        fs::create_dir_all(work.join("Club"))?;
        fs::write(&club, "[White \"Ada\"]\n[Black \"Bo\"]\n\n1. e4 1-0\n")?;
        fs::write(&league, "")?;

        let (_, _, version) = zobrist_store::list_pgn_games(&club)?;
        let club_entry = json!({"kind":"File","path":club,"name":"Final.PGN"});
        let league_entry = json!({"kind":"File","path":league,"name":"League.pgn"});
        assert_eq!(
            json!(drop_paths(Ok(data.clone()), &[Some(club.clone())])?),
            json!({"type":"File","entry":club_entry,"entries":[club_entry],"parent":null,
            "file":{"path":club,"version":version,"problems":0,"rows":[
                {"number":1,"white":"Ada","black":"Bo","result":"1-0","date":"?","event":"?"}
            ]}})
        );
        add(&data, PickerChoice::File, &league, None)?;
        assert_eq!(
            json!(recent_files::list(&data)?),
            json!([league_entry, club_entry])
        );
        drop_paths(Ok(data.clone()), &[Some(club)])?;
        assert_eq!(json!(collection(&data)?), json!([club_entry, league_entry]));
        assert_eq!(
            json!(recent_files::list(&data)?),
            json!([club_entry, league_entry])
        );
        fs::remove_dir_all(work)
    }

    #[test]
    fn a_dropped_folder_opens_like_one_from_the_picker() -> io::Result<()> {
        let work = tempfile::tempdir()?;
        let folder = work.path().join("Tournaments");
        fs::create_dir(&folder)?;
        fs::write(folder.join("Final.pgn"), "1. e4 *\n")?;
        let entry = json!({"kind":"Folder","name":"Tournaments","path":folder});
        assert_eq!(
            json!(drop_paths(
                Ok(work.path().join("data")),
                &[Some(folder.clone())]
            )?),
            json!({"type":"Folder","entry":entry,"entries":[entry],"children":[
                {"kind":"File","name":"Final.pgn","path":folder.join("Final.pgn")}
            ]})
        );
        assert_eq!(
            json!(collection(&work.path().join("data"))?),
            json!([entry])
        );
        Ok(())
    }

    #[test]
    fn refused_drops_leave_the_collection_and_recent_files_alone() -> io::Result<()> {
        let work = env::temp_dir().join(format!("zobrist-refused-drop-{}", process::id()));
        let data = work.join("data");
        let folder = work.join("Archive.pgn");
        fs::create_dir_all(&folder)?;
        let game = folder.join("A.pgn");
        let second = work.join("B.pgn");
        let notes = work.join("notes.txt");
        let missing = work.join("Missing.pgn");
        for file in [&game, &second, &notes] {
            fs::write(file, "1. e4 *\n")?;
        }
        for (paths, reason) in [
            (vec![Some(game.clone()), Some(second)], "oneFileAtATime"),
            (vec![Some(game), Some(notes.clone())], "oneFileAtATime"),
            (vec![Some(notes)], "notPgn"),
        ] {
            assert_eq!(
                json!(drop_paths(Ok(data.clone()), &paths)?),
                json!({"type":"Refusal","reason":reason,"system":null})
            );
        }
        let system = fs::metadata(&missing).unwrap_err().to_string();
        assert_eq!(
            json!(drop_paths(Ok(data.clone()), &[Some(missing)])?),
            json!({"type":"Refusal","reason":"cannotRead","system":system})
        );
        assert_eq!(json!(collection(&data)?), json!([]));
        assert_eq!(json!(recent_files::list(&data)?), json!([]));
        fs::remove_dir_all(work)
    }

    #[test]
    fn lists_the_folder_and_its_pgn_files_in_name_order() -> io::Result<()> {
        let folder = env::temp_dir().join(format!("zobrist-tournaments-{}", process::id()));
        fs::create_dir(&folder)?;
        fs::create_dir(folder.join("Archive"))?;
        fs::write(folder.join("round 2.PGN"), "")?;
        fs::write(folder.join("round 1.pgn"), "")?;
        fs::write(folder.join("schedule.txt"), "")?;
        fs::write(folder.join("Archive/final.pgn"), "")?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(&folder, folder.join("loop"))?;

        assert_eq!(
            json!(children(&folder)?),
            json!([
                {"kind":"Folder", "name":"Archive", "path":folder.join("Archive")},
                {"kind":"File", "name":"round 1.pgn", "path":folder.join("round 1.pgn")},
                {"kind":"File", "name":"round 2.PGN", "path":folder.join("round 2.PGN")},
            ])
        );
        fs::remove_dir_all(folder)
    }

    #[test]
    fn a_new_pgn_appears_in_its_selected_folder_and_an_external_pgn_stays_at_its_location()
    -> io::Result<()> {
        let work = env::temp_dir().join(format!("zobrist-file-picker-{}", process::id()));
        let data = work.join("app");
        let folder = work.join("Tournaments");
        fs::create_dir_all(&folder)?;
        let expected_folder = json!({"kind":"Folder", "name":"Tournaments", "path":folder});
        assert_eq!(
            json!(add(&data, PickerChoice::Folder, &folder, None)?),
            json!({"type":"Folder", "entry":expected_folder, "entries":[expected_folder], "children":[]})
        );

        assert_eq!(
            json!(add(&data, PickerChoice::New, Path::new("test"), None)?),
            json!({"type":"Refusal","reason":"cannotCreate","system":"Choose a destination folder."})
        );
        let path = folder.join("test.pgn");
        let expected_file = json!({"kind":"File", "name":"test.pgn", "path":path});
        assert_eq!(
            json!(add(
                &data,
                PickerChoice::New,
                &folder.join("test"),
                Some(&folder)
            )?),
            json!({"type":"File", "entry":expected_file, "entries":[expected_folder],
                "parent":{"path":folder,"entries":[expected_file]},
                "file":{"path":path,"rows":[],"problems":0}})
        );
        fs::write(&path, "1. e4 *\n")?;
        assert_eq!(
            json!(add(&data, PickerChoice::New, &path, Some(&folder))?),
            json!({"type":"Refusal","reason":"existsAlready","system":null})
        );
        assert_eq!(fs::read(&path)?, b"1. e4 *\n");

        let repertoire = work.join("Repertoire.pgn");
        fs::write(&repertoire, b"")?;
        let expected_repertoire = json!({"kind":"File","name":"Repertoire.pgn","path":repertoire});
        assert_eq!(
            json!(add(&data, PickerChoice::File, &repertoire, Some(&folder))?),
            json!({"type":"File","entry":expected_repertoire,"entries":[expected_folder,expected_repertoire],
                "parent":null,"file":{"path":repertoire,"rows":[],"problems":0}})
        );
        assert_eq!(
            json!(collection(&data)?),
            json!([expected_folder, expected_repertoire])
        );
        fs::remove_dir_all(work)
    }

    #[test]
    fn keeps_concurrent_references_across_reads_and_remembers_each_only_once() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-collection-{}", process::id()));
        let folder = CollectionEntry::new(EntryKind::Folder, directory.join("Tournaments"))?;
        let file = CollectionEntry::new(EntryKind::File, directory.join("Repertoire.pgn"))?;
        assert_eq!(json!(collection(&directory)?), json!([]));

        thread::scope(|scope| -> io::Result<()> {
            let remembering_folder = scope.spawn(|| remember(&directory, &folder));
            remember(&directory, &file)?;
            remembering_folder.join().unwrap()?;
            Ok(())
        })?;
        remember(&directory, &folder)?;
        let mut reopened = collection(&directory)?;
        reopened.sort_by_key(|entry| entry.kind);
        assert_eq!(
            json!(reopened),
            json!([
                {"kind":"Folder", "name":"Tournaments", "path":directory.join("Tournaments")},
                {"kind":"File", "name":"Repertoire.pgn", "path":directory.join("Repertoire.pgn")},
            ])
        );

        let bad_collection = br#"[["File","relative.pgn"]]"#;
        fs::write(directory.join("files.json"), bad_collection)?;
        assert_eq!(
            remember(&directory, &file).unwrap_err().kind(),
            ErrorKind::InvalidInput
        );
        assert_eq!(fs::read(directory.join("files.json"))?, bad_collection);
        fs::remove_dir_all(directory)
    }

    #[test]
    fn identifies_an_unreadable_collection_when_loading_it_or_opening_a_pgn() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-damaged-list-{}", process::id()));
        fs::create_dir(&directory)?;
        let list = directory.join("files.json");
        let game = directory.join("game.pgn");
        fs::write(&list, b"[[")?;
        fs::write(&game, b"1. e4 *\n")?;

        let message = format!(
            "Could not read the list of files at {}. Your existing PGN files are untouched. Restore the list from a backup or move it aside, then reopen Files.",
            list.display()
        );
        assert_eq!(collection(&directory).unwrap_err().to_string(), message);
        assert_eq!(
            add(&directory, PickerChoice::File, &game, None)
                .unwrap_err()
                .to_string(),
            message
        );
        assert_eq!(fs::read(list)?, b"[[");
        assert_eq!(fs::read(game)?, b"1. e4 *\n");
        fs::remove_dir_all(directory)
    }

    #[test]
    fn a_missing_list_has_no_bytes_to_back_up_and_a_valid_empty_list_can_be_recovered()
    -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-empty-backup-{}", process::id()));
        let list = directory.join("files.json");
        let backup = directory.join("files.last-good.json");
        assert_eq!(json!(collection(&directory)?), json!([]));
        assert!(!backup.try_exists()?);
        fs::write(&backup, b"[ ]\n")?;
        assert_eq!(json!(collection(&directory)?), json!([]));
        assert_eq!(fs::read(&backup)?, b"[ ]\n");
        fs::write(&list, b"[[")?;

        let lock = lock_collection(&directory, "files.lock")?;
        assert_eq!(
            json!(read_collection(&directory, Some(&lock), true).unwrap()),
            json!([])
        );
        assert_eq!(fs::read(&list)?, b"[ ]\n");
        assert_eq!(fs::read(backup)?, b"[ ]\n");
        assert_eq!(fs::read(directory.join("files.damaged-1.json"))?, b"[[");
        drop(lock);
        fs::remove_dir_all(directory)
    }

    #[test]
    fn recovery_keeps_the_list_already_repaired_by_another_window() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-repaired-list-{}", process::id()));
        fs::create_dir(&directory)?;
        let list = directory.join("files.json");
        let backup = directory.join("files.last-good.json");
        fs::write(&list, b"[[")?;
        fs::write(&backup, b"[]")?;
        assert_eq!(
            collection(&directory).unwrap_err().to_string(),
            format!(
                "Could not read the list of files at {}. Your existing PGN files are untouched. Choose Recover file list to restore the last good copy.",
                list.display()
            )
        );

        let folder = directory.join("Club");
        let repaired = serde_json::to_string_pretty(&json!([["Folder", folder]]))?;
        fs::write(&list, &repaired)?;
        let lock = lock_collection(&directory, "files.lock")?;
        assert_eq!(
            json!(read_collection(&directory, Some(&lock), true).unwrap()),
            json!([{"kind":"Folder", "name":"Club", "path":folder}])
        );
        assert_eq!(fs::read_to_string(list)?, repaired);
        assert_eq!(fs::read_to_string(backup)?, repaired);
        assert!(!directory.join("files.damaged-1.json").try_exists()?);
        drop(lock);
        fs::remove_dir_all(directory)
    }

    #[test]
    fn a_failed_backup_refresh_keeps_the_previous_good_copy_and_the_live_list() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-failed-backup-{}", process::id()));
        fs::create_dir(&directory)?;
        let list = directory.join("files.json");
        let backup = directory.join("files.last-good.json");
        fs::write(&list, b"[ ]\n")?;
        fs::write(&backup, b"[]")?;
        fs::create_dir(directory.join("files.last-good.tmp"))?;

        assert_eq!(json!(collection(&directory)?), json!([]));
        assert_eq!(fs::read(list)?, b"[ ]\n");
        assert_eq!(fs::read(backup)?, b"[]");
        fs::remove_dir_all(directory)
    }

    #[test]
    fn the_player_can_request_a_library_and_inspect_previous_profiles() {
        let parse = |action| {
            serde_json::from_value::<super::super::DesktopRequest>(
                json!({"type":"LocalLibrary","action":action}),
            )
        };
        assert!(matches!(
            parse("Location"),
            Ok(super::super::DesktopRequest::Collection(
                CollectionRequest::LocalLibrary {
                    action: LibraryAction::Location
                }
            ))
        ));
        assert!(matches!(
            parse("PreviousProfiles"),
            Ok(super::super::DesktopRequest::Collection(
                CollectionRequest::LocalLibrary {
                    action: LibraryAction::PreviousProfiles
                }
            ))
        ));
    }

    #[test]
    fn suggests_the_app_folder_only_in_an_available_documents_directory() -> io::Result<()> {
        use crate::ipc::local_library::suggested_folder;
        let documents = env::temp_dir().join(format!("zobrist-documents-{}", process::id()));
        assert_eq!(suggested_folder(None), None);
        assert_eq!(suggested_folder(Some(&documents)), None);
        fs::create_dir(&documents)?;
        let folder = documents.join("Zobrist");
        assert_eq!(suggested_folder(Some(&documents)), Some(folder.clone()));
        assert!(folder.is_dir());
        assert_eq!(suggested_folder(Some(&documents)), Some(folder));
        fs::remove_dir_all(documents)
    }
}
