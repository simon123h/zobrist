//! Native databases that the player has registered on this device.

mod chess_base;
mod exercises;
mod game_analysis;
pub(super) mod library;
mod open_files;
mod puzzles;
mod selection;
mod training;
mod upgrades;

pub(super) use open_files::with_position_source;
pub(super) use upgrades::{resume as resume_upgrades, stop as stop_upgrades};

pub(super) use exercises::numbered_move;
pub use exercises::{BetterLine, Exercise, ExerciseAnswer, ExerciseQuery, ExerciseQuestion};
pub use game_analysis::{GameAnalysis, GamesToAnalyse};
pub(super) use game_analysis::{GameAnalysisTask, check_analysis_destination};
pub use library::{CitedGame, CollectionCard, CollectionTag, TagEdit};
pub use puzzles::{Puzzle, PuzzleQuery, PuzzleQuestion};
#[cfg(target_os = "android")]
pub(super) use selection::write_pgn;
pub use selection::{PgnReceiver, SelectionAction};
pub(super) use selection::{check_new_collection, chosen, publish_listed};
pub use training::{
    ColorChoice, NewPositions, Training, TrainingAnswer, TrainingMove, TrainingQuery, TrainingStep,
};

use std::collections::BTreeSet;
use std::fs::File;
use std::io::{self, ErrorKind};
use std::num::NonZeroU64;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{Manager as _, Window};
use ts_rs::TS;
use zobrist_store::{
    Database, ImportError, OpenError, PendingWrite, import_pgn_export_for_task,
    import_pgn_for_task, import_pgn_text_for_task, zip_pgns,
};

use super::file_collection::{list_recovery, lock_collection, publish_collection, read_list};
use super::{DatabaseGameQuery, DatabaseNameQuery, PreparationQuery, Response, RunningWrite};

/// One local collection in the Databases list.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct DatabaseEntry {
    name: String,
    path: PathBuf,
}

/// A new native database and the updated collection list.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseImport {
    entries: Vec<DatabaseEntry>,
    path: PathBuf,
    #[ts(type = "number")]
    games: u64,
    problems: usize,
    first_problem: Option<String>,
}

#[derive(Clone, Copy)]
pub(super) enum ImportSource<'a> {
    File(&'a Path, Option<&'a DatabaseMember>),
    Study(&'a [u8]),
    Text(&'a str),
}

/// One full path in a ZIP and the checksum to check again at import time.
#[derive(Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
pub struct DatabaseMember {
    name: String,
    crc32: u32,
}

/// An operation on the local database catalog.
#[derive(Deserialize, TS)]
#[serde(tag = "type")]
pub enum DatabaseRequest {
    /// Personal labels and saved filters for collections.
    LibraryCards,
    /// Find the Lichess studies that a database of the library holds.
    ListLibraryStudies,
    /// How comments name the games in Reference Games.
    ListCitations,
    /// Save a collection title, uses and named views in this profile.
    SaveCollectionCard {
        /// A registered source.
        path: PathBuf,
        /// Personal metadata, separate from the source.
        card: CollectionCard,
    },
    /// Create, assign or show one of the player's tags in this profile.
    EditCollectionTags {
        /// The change to make.
        edit: TagEdit,
    },
    /// Preview a game without adding it to the board session.
    PreviewDatabaseGame {
        /// Collection containing the game.
        path: PathBuf,
        /// Original game number.
        #[ts(type = "number")]
        number: NonZeroU64,
    },
    /// Preview a game of a PGN file without opening it.
    PreviewPgnGame {
        /// The path of the file.
        path: PathBuf,
        /// The number of the game in the file, counting from 1.
        #[ts(type = "number")]
        number: NonZeroU64,
    },
    /// Copy, export or train from the games selected in one collection or PGN file.
    UseDatabaseGames {
        /// Collection or PGN file containing the games. It stays unchanged.
        path: PathBuf,
        /// Present for a PGN file: the version its list was read from.
        #[ts(optional)]
        pgn_version: Option<String>,
        /// Distinct original game numbers, in the order the player sees them.
        #[ts(type = "Array<number>")]
        numbers: Vec<NonZeroU64>,
        /// What to do with the games.
        action: SelectionAction,
    },
    /// Read the selected games with their whole notation. The collection stays unchanged.
    ReadDatabaseGames {
        /// Collection or PGN file containing the games.
        path: PathBuf,
        /// Present for a PGN file: the version its list was read from.
        #[ts(optional)]
        pgn_version: Option<String>,
        /// Distinct original game numbers, in the order the player sees them.
        #[ts(type = "Array<number>")]
        numbers: Vec<NonZeroU64>,
    },
    /// Let the default engine evaluate the games selected in one collection.
    AnalyseDatabaseGames(GamesToAnalyse),
    /// Save the finished games of the latest analysis after their own destination failed.
    SaveAnalysedGames {
        /// Another new collection.
        destination: PathBuf,
    },
    /// List the players whose mistakes the page Tactics can show.
    ListExercisePlayers {
        /// Collection containing the games.
        path: PathBuf,
    },
    /// Find marked mistakes that have a better move beside them.
    ListExercises(ExerciseQuery),
    /// Judge a move in an exercise, or tell the solution without one.
    AnswerExercise(ExerciseQuestion),
    /// Find games that start from a set position and hold its solution.
    ListPuzzles(PuzzleQuery),
    /// Judge a move in a puzzle, or tell the solution without one, and keep the result.
    AnswerPuzzle(PuzzleQuestion),
    /// Ask for the next move in a repertoire.
    TrainRepertoire(TrainingQuery),
    /// Judge a move in a training, or tell the move without one, and keep the progress.
    AnswerTraining(TrainingMove),
    /// Tell which games of a repertoire for both colors count for one side only.
    RepertoireColors {
        /// Collection containing the games.
        path: PathBuf,
        /// A choice to save first.
        change: Option<ColorChoice>,
    },
    /// Create an empty, copied or merged collection at a new path.
    ComposeDatabase {
        /// Zero, one or multiple registered inputs in the intended order.
        sources: Vec<PathBuf>,
        /// A new destination.
        destination: PathBuf,
        /// Keep a backup separate from the library.
        backup: bool,
    },
    /// List saved references, including files that have moved.
    ListDatabases,
    /// List the PGNs in a ZIP before choosing a destination.
    ListDatabaseMembers {
        /// Absolute path of the archive on this device.
        path: PathBuf,
    },
    /// Browse the rows of one native collection.
    ListDatabaseGames {
        /// The collection on this device.
        path: PathBuf,
        /// The filters, ordering and page chosen by the player.
        query: Box<DatabaseGameQuery>,
    },
    /// Browse the players or tournaments of one native collection.
    ListDatabaseNames {
        /// The collection on this device.
        path: PathBuf,
        /// The filters, ordering and page chosen by the player.
        query: Box<DatabaseNameQuery>,
    },
    /// Sort the games of one player by opening.
    PreparePlayer {
        /// The collection on this device.
        path: PathBuf,
        /// The player and the filters of the page.
        query: Box<PreparationQuery>,
    },
    /// Verify the chosen database and keep its location.
    AddDatabase {
        /// The absolute path chosen by the player.
        path: PathBuf,
    },
    /// Create a new native collection from one PGN and register its path.
    ImportDatabase {
        /// The PGN file chosen by the player.
        source: PathBuf,
        /// The selected PGN, when importing from a ZIP.
        #[ts(optional)]
        member: Option<DatabaseMember>,
        /// The new native database path.
        destination: PathBuf,
    },
    /// Create a new native collection from the games of a pasted text and register its path.
    ImportPgnText {
        /// The PGN text as the player pasted it.
        text: String,
        /// The new native database path.
        destination: PathBuf,
    },
    /// Choose a free path in the library for a new database, without asking the player.
    PlaceNewDatabase {
        /// The name for the database, without an ending.
        name: String,
    },
    /// Convert a CBH or 2CBH collection to a new native database and register it.
    ImportChessBase {
        /// The chosen CBH or 2CBH header, beside its companions.
        source: PathBuf,
        /// A new .zobrist path for the verified conversion.
        destination: PathBuf,
        /// Limit conversion to the first 1,000 source records.
        sample: bool,
    },
    /// Read the current count from the selected database.
    InspectDatabase {
        /// The database to verify.
        path: PathBuf,
    },
    /// Read how many games each listed database holds, for the overview in Files.
    CountGames {
        /// The databases to count.
        paths: Vec<PathBuf>,
    },
    /// Show a registered database in the system file manager.
    RevealDatabase {
        /// The exact location selected in Files.
        path: PathBuf,
    },
    /// Take the next PGN or compressed PGN that another app gave to the app on a phone.
    TakeReceivedFile,
    /// Give all games of a database as one PGN to another place on a phone.
    ExportDatabase {
        /// The database to read.
        path: PathBuf,
        /// Who gets the PGN.
        receiver: PgnReceiver,
    },
    /// Forget a reference to a database.
    RemoveDatabase {
        /// The saved location to forget.
        path: PathBuf,
    },
}

impl DatabaseRequest {
    /// Answers on the blocking worker that owns this desktop request.
    pub fn answer(self, window: &Window, write: Option<&RunningWrite>) -> io::Result<Response> {
        let directory = window
            .path()
            .app_local_data_dir()
            .map_err(io::Error::other)?;
        #[cfg(target_os = "android")]
        if let Self::ExportDatabase { path, receiver } = self {
            return super::picked_files::export(window, &path, receiver);
        }
        #[cfg(target_os = "android")]
        if matches!(self, Self::TakeReceivedFile) {
            return super::picked_files::take_received(window);
        }
        #[cfg(target_os = "android")]
        let imports = matches!(self, Self::ImportDatabase { .. });
        let answer = self.apply(&directory, write);
        #[cfg(target_os = "android")]
        if imports && let Ok(cache) = window.path().app_cache_dir() {
            // The import is over either way, and the next start deletes a copy that stayed.
            super::picked_files::clear(&cache).ok();
        }
        answer
    }

    pub(super) fn apply(
        self,
        directory: &Path,
        write: Option<&RunningWrite>,
    ) -> io::Result<Response> {
        let catalog = directory.join("databases.json");
        match self {
            Self::LibraryCards => library::list(directory),
            Self::ListLibraryStudies => library::studies(directory),
            Self::ListCitations => library::citations(directory),
            Self::SaveCollectionCard { path, card } => library::save(directory, path, card),
            Self::EditCollectionTags { edit } => library::edit_tags(directory, edit),
            Self::PreviewDatabaseGame { path, number } => library::preview(&path, number),
            Self::PreviewPgnGame { path, number } => library::preview_pgn(&path, number),
            Self::UseDatabaseGames {
                path,
                pgn_version,
                numbers,
                action,
            } => {
                let games = selection::chosen(&path, pgn_version.as_deref(), &numbers)?;
                selection::answer(directory, &games, action, write)
            }
            Self::ReadDatabaseGames {
                path,
                pgn_version,
                numbers,
            } => selection::read(&path, pgn_version.as_deref(), &numbers),
            Self::AnalyseDatabaseGames(games) => games.answer(directory, write),
            Self::SaveAnalysedGames { destination } => {
                game_analysis::save_elsewhere(directory, destination, write)
            }
            Self::ListExercisePlayers { path } => exercises::players(&path),
            Self::ListExercises(query) => query.list(),
            Self::AnswerExercise(question) => question.answer(),
            Self::ListPuzzles(query) => query.list(directory, training::now()?),
            Self::AnswerPuzzle(question) => question.answer(directory, training::now()?),
            Self::TrainRepertoire(query) => query.start(directory, training::now()?),
            Self::RepertoireColors { path, change } => training::colors(directory, path, change),
            Self::AnswerTraining(played) => played.answer(directory, training::now()?),
            Self::ComposeDatabase {
                sources,
                destination,
                backup,
            } => library::compose(directory, &sources, destination, backup, write),
            Self::ListDatabases => Ok(Response::ListDatabases {
                entries: entries(&paths(&catalog)?)?,
            }),
            Self::ListDatabaseMembers { path } => members(&path),
            Self::ListDatabaseGames { path, query } => query.list(&path),
            Self::ListDatabaseNames { path, query } => query.list(&path),
            Self::PreparePlayer { path, query } => query.answer(&path),
            Self::AddDatabase { path } => {
                let games = game_count(&path)?;
                let entries =
                    CatalogEdit::open(directory, &catalog)?.update(|paths| paths.insert(path))?;
                Ok(Response::AddDatabase { entries, games })
            }
            Self::ImportDatabase {
                source,
                member,
                destination,
            } => import_database(
                directory,
                ImportSource::File(&source, member.as_ref()),
                destination,
                write,
            )
            .map(Response::ImportDatabase),
            Self::ImportPgnText { text, destination } => {
                import_database(directory, ImportSource::Text(&text), destination, write)
                    .map(Response::ImportPgnText)
            }
            Self::PlaceNewDatabase { name } => library::place(directory, &name),
            Self::ImportChessBase {
                source,
                destination,
                sample,
            } => chess_base::import(
                directory,
                &source,
                &destination,
                sample,
                write
                    .and_then(RunningWrite::chess_base)
                    .ok_or_else(|| io::Error::other("The import was not started."))?,
            ),
            Self::InspectDatabase { path } => Ok(Response::InspectDatabase {
                games: game_count(&path)?,
            }),
            Self::CountGames { paths } => Ok(Response::CountGames {
                games: paths.iter().map(|path| listed_games(path)).collect(),
            }),
            Self::RevealDatabase { path } => reveal(&catalog, &path),
            Self::TakeReceivedFile => Ok(Response::TakeReceivedFile { path: None }),
            // A computer exports the games that the player selects.
            Self::ExportDatabase { .. } => Err(ErrorKind::Unsupported.into()),
            Self::RemoveDatabase { path } => {
                file_name(&path)?;
                open_files::forget(&path);
                Ok(Response::RemoveDatabase {
                    entries: CatalogEdit::open(directory, &catalog)?
                        .update(|paths| paths.remove(&path))?,
                })
            }
        }
    }
}

fn members(path: &Path) -> io::Result<Response> {
    file_name(path)?;
    let members = zip_pgns(path)?
        .into_iter()
        .map(|(name, crc32)| DatabaseMember { name, crc32 })
        .collect();
    Ok(Response::ListDatabaseMembers { members })
}

fn reveal(catalog: &Path, path: &Path) -> io::Result<Response> {
    let registered = paths(catalog)?;
    let path = registered
        .get(path)
        .ok_or_else(|| io::Error::other("This database is no longer listed in Files."))?;
    if !path.is_file() {
        return Err(io::Error::other(
            "File unavailable. Check whether it was moved or deleted.",
        ));
    }
    #[cfg(windows)]
    let opened = explorer_selection(path).spawn().map(|_| ());
    #[cfg(not(windows))]
    let opened = open::that_detached(
        path.parent()
            .ok_or_else(|| io::Error::other("The file has no containing folder."))?,
    );
    opened.map_err(|_| io::Error::other("Could not open the file manager."))?;
    Ok(Response::RevealDatabase)
}

#[cfg(windows)]
fn explorer_selection(path: &Path) -> std::process::Command {
    use std::os::windows::process::CommandExt as _;

    // Explorer treats unquoted commas as separators even in paths without spaces.
    let mut command = std::process::Command::new("explorer.exe");
    command.raw_arg(format!("/select,\"{}\"", path.display()));
    command
}

pub(super) fn import_database(
    directory: &Path,
    source: ImportSource<'_>,
    destination: PathBuf,
    write: Option<&RunningWrite>,
) -> io::Result<DatabaseImport> {
    let catalog = directory.join("databases.json");
    file_name(&destination)?;
    if !destination
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zobrist"))
    {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "Choose a new .zobrist file.",
        ));
    }
    let standalone = PendingWrite::default();
    let task = write.map_or(&standalone, |write| write.permission().as_ref());
    let register = || CatalogEdit::open(directory, &catalog);
    let (report, catalog) = match source {
        ImportSource::File(source, member) => {
            file_name(source)?;
            super::file_collection::check_database_source(source)?;
            import_pgn_for_task(
                source,
                member.map(|file| (file.name.as_str(), file.crc32)),
                &destination,
                task,
                |problem| {
                    // The call without a problem comes last, before the database gets its name.
                    if problem.is_none() && task.pgn_progress().0 == 0 {
                        return Err(io::Error::new(
                            ErrorKind::InvalidData,
                            "There are no games in this file, so no database was created.",
                        ));
                    }
                    Ok(())
                },
                register,
            )
        }
        ImportSource::Study(bytes) => {
            import_pgn_export_for_task(bytes, &destination, task, |_| Ok(()), register)
        }
        ImportSource::Text(text) => import_pgn_text_for_task(text, &destination, task, register),
    }
    .map_err(|error| match error {
        ImportError::Read(error) => match source {
            ImportSource::File(source, _) => io::Error::new(
                error.kind(),
                format!("Could not read {}: {error}", source.display()),
            ),
            ImportSource::Study(_) => io::Error::new(
                error.kind(),
                format!("Could not import this Lichess study. {error}"),
            ),
            ImportSource::Text(_) => io::Error::new(
                error.kind(),
                format!("Could not read the pasted games. {error}"),
            ),
        },
        ImportError::Create(error) if error.kind() == ErrorKind::Interrupted => {
            io::Error::new(error.kind(), "Import cancelled.")
        }
        ImportError::Create(error) if error.kind() == ErrorKind::AlreadyExists => io::Error::new(
            error.kind(),
            format!(
                "A file already exists at {}. Choose a new file.",
                destination.display()
            ),
        ),
        ImportError::Create(error)
            if error.kind() == ErrorKind::InvalidData && task.pgn_progress().0 == 0 =>
        {
            error
        }
        ImportError::Create(error) => io::Error::new(
            error.kind(),
            format!("Could not create {}: {error}", destination.display()),
        ),
    })?;
    let entries = catalog.and_then(|catalog| catalog.update(|paths| paths.insert(destination.clone())))
        .map_err(|error| {
            io::Error::new(
                error.kind(),
                format!(
                    "The database was saved at {}. {error} Use “Open file…” to register the saved file.",
                    destination.display()
                ),
            )
        })?;
    Ok(DatabaseImport {
        entries,
        path: destination,
        games: report.games,
        problems: report.problems,
        first_problem: task.pgn_progress().2,
    })
}

fn file_name(path: &Path) -> io::Result<&str> {
    if !path.is_absolute() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "Choose an absolute path.",
        ));
    }
    path.file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, "Choose a database file."))
}

pub(super) fn check_destination(directory: &Path, path: &Path) -> io::Result<()> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zobrist"))
        || !paths(&directory.join("databases.json"))?.contains(path)
    {
        return Err(io::Error::other("Select a database registered in Files."));
    }
    Ok(())
}

/// The number of games, or none while the collection is being converted.
fn game_count(path: &Path) -> io::Result<Option<u64>> {
    match open_database(path) {
        Ok(database) => Ok(Some(database.game_count())),
        Err(error) if upgrades::goes_on(&error) => Ok(None),
        Err(error) => Err(error),
    }
}

/// The number of games for the overview, which must neither convert an earlier format nor push out
/// the databases kept open.
fn listed_games(path: &Path) -> Option<u64> {
    Some(Database::open(path).ok()?.game_count())
}

pub(super) fn open_comparison(paths: &[PathBuf]) -> io::Result<Vec<Database>> {
    paths
        .iter()
        .enumerate()
        .map(|(rank, path)| {
            file_name(path)?;
            open_files::open(path, rank).map_err(|error| {
                io::Error::new(error.kind(), format!("{}: {error}", path.display()))
            })
        })
        .collect()
}

pub(super) fn open_database(path: &Path) -> io::Result<Database> {
    open_source(path, 0)
}

pub(super) fn open_source(path: &Path, rank: usize) -> io::Result<Database> {
    file_name(path)?;
    open_files::open(path, rank)
}

pub(super) fn database_error(error: OpenError) -> io::Error {
    match error {
        OpenError::NotDatabase => io::Error::new(ErrorKind::InvalidData, "Not a zobrist database"),
        OpenError::Read(error) => io::Error::new(error.kind(), "File unavailable"),
        error @ (OpenError::Damaged | OpenError::Version { .. }) => {
            io::Error::new(ErrorKind::InvalidData, error)
        }
    }
}

pub(super) fn paths(catalog: &Path) -> io::Result<BTreeSet<PathBuf>> {
    read_list(
        catalog,
        "the list of databases",
        &list_recovery("existing database files", "Files"),
        |bytes| {
            let paths: BTreeSet<PathBuf> = serde_json::from_slice(bytes)?;
            for path in &paths {
                file_name(path)?;
            }
            Ok(paths)
        },
    )
}

fn entries(paths: &BTreeSet<PathBuf>) -> io::Result<Vec<DatabaseEntry>> {
    paths
        .iter()
        .map(|path| {
            Ok(DatabaseEntry {
                name: file_name(path)?.to_owned(),
                path: path.clone(),
            })
        })
        .collect()
}

struct CatalogEdit<'a> {
    _lock: File,
    file: &'a Path,
    paths: BTreeSet<PathBuf>,
}

impl<'a> CatalogEdit<'a> {
    fn open(directory: &Path, file: &'a Path) -> io::Result<Self> {
        let lock = lock_collection(directory, "databases.lock")?;
        Ok(Self {
            _lock: lock,
            file,
            paths: paths(file)?,
        })
    }

    fn update(
        mut self,
        change: impl FnOnce(&mut BTreeSet<PathBuf>) -> bool,
    ) -> io::Result<Vec<DatabaseEntry>> {
        let changed = change(&mut self.paths);
        let entries = entries(&self.paths)?;
        if changed {
            publish_collection(self.file, &self.paths)?;
        }
        Ok(entries)
    }
}

#[cfg(test)]
mod tests {
    use std::fs::File;
    use std::time::Duration;
    use std::{env, fs, process, thread};

    use serde_json::json;
    use zobrist_store::DatabaseWriter;

    use super::*;

    #[cfg(windows)]
    #[test]
    fn explorer_selects_the_exact_file_without_launching_it() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        for folder in ["West & South", "East, North", "East,North"] {
            let folder = directory.path().join(folder);
            fs::create_dir(&folder)?;
            let path = folder.join("Club.zobrist");
            fs::write(
                &path,
                include_bytes!("../../../store/tests/fixtures/clean.zobrist"),
            )?;
            let command = explorer_selection(&path);
            assert_eq!(command.get_program(), "explorer.exe");
            assert_eq!(
                command.get_args().collect::<Vec<_>>(),
                [std::ffi::OsString::from(format!(
                    "/select,\"{}\"",
                    path.display()
                ))]
            );
        }
        Ok(())
    }

    #[test]
    fn reveal_requires_a_registered_file_that_still_exists() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("Club.zobrist");
        let reveal = || -> io::Result<Response> {
            let request: DatabaseRequest = serde_json::from_value(json!({
                "type": "RevealDatabase", "path": path
            }))?;
            request.apply(directory.path(), None)
        };
        fs::write(&path, "unregistered")?;
        assert_eq!(
            reveal().expect_err("not in Files").to_string(),
            "This database is no longer listed in Files."
        );
        fs::write(
            directory.path().join("databases.json"),
            json!([path]).to_string(),
        )?;
        fs::remove_file(&path)?;
        assert_eq!(
            reveal().expect_err("missing file").to_string(),
            "File unavailable. Check whether it was moved or deleted."
        );
        fs::create_dir(&path)?;
        assert_eq!(
            reveal()
                .expect_err("directory in place of a file")
                .to_string(),
            "File unavailable. Check whether it was moved or deleted."
        );
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn removing_an_opened_database_releases_the_registered_file() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-release-{}", process::id()));
        fs::create_dir(&directory)?;
        let path = directory.join("Sample.zobrist");
        fs::write(
            &path,
            include_bytes!("../../../store/tests/fixtures/clean.zobrist"),
        )?;
        DatabaseRequest::AddDatabase { path: path.clone() }.apply(&directory, None)?;
        let games = crate::ipc::SharedGames::default();
        let request = serde_json::from_value(json!({
            "type":"OpenDatabaseGame", "path":path, "number":1
        }))?;
        let opened =
            tauri::async_runtime::block_on(games.answer(request)).map_err(io::Error::other)?;
        assert_eq!(json!(opened)["answer"]["game"], 1);
        DatabaseRequest::RemoveDatabase { path: path.clone() }.apply(&directory, None)?;
        drop(fs::File::options().write(true).open(&path)?);
        fs::remove_dir_all(directory)
    }

    #[test]
    fn a_new_database_gets_a_free_place_in_the_library_without_a_question() -> io::Result<()> {
        let folder = tempfile::tempdir()?;
        let directory = folder.path().join("data");
        fs::create_dir(&directory)?;
        let place = |name| {
            let request: DatabaseRequest =
                serde_json::from_value(json!({"type":"PlaceNewDatabase", "name":name}))?;
            request
                .apply(&directory, None)
                .map(|answer| json!(answer)["path"].clone())
        };
        let own = directory.join("Databases");
        assert_eq!(
            place("Caro-Kann: Advance")?,
            json!(own.join("Caro-Kann - Advance.zobrist"))
        );
        fs::write(own.join("Endgames.zobrist"), "")?;
        assert_eq!(place("Endgames")?, json!(own.join("Endgames 2.zobrist")));

        let library = folder.path().join("Chess");
        fs::create_dir(&library)?;
        crate::ipc::local_library::choose(&directory, Some(&library))?;
        assert_eq!(
            place("Endgames")?,
            json!(library.join("Databases").join("Endgames.zobrist"))
        );
        Ok(())
    }

    #[test]
    fn study_import_publishes_all_chapters_or_leaves_the_catalog_untouched() -> io::Result<()> {
        let folder = tempfile::tempdir()?;
        let directory = folder.path();
        let destination = directory.join("Study.zobrist");
        let games = crate::ipc::SharedGames::default();
        let request = serde_json::from_value(json!({
            "type":"ImportLichessStudy", "id":"a12Cd3E4", "name":"Rook", "destination":destination
        }))?;
        let write = games.start_write(&request)?.unwrap();
        assert!(games.cancel_database_import(&destination));
        let import = |bytes: &[u8], write| {
            import_database(
                directory,
                ImportSource::Study(bytes),
                destination.clone(),
                write,
            )
        };
        let pgn = br#"[Event "First"]
[Orientation "black"]
[Variant "Standard"]

1. e4 {Idea} (1. d4) *

[Event "Second"]
[Variant "Chess960"]
[FEN "rbbqnknr/pppppppp/8/8/8/8/PPPPPPPP/RBBQNKNR w HAha - 0 1"]

1. Nh3 Nh6 2. O-O e6 *"#;
        assert_eq!(
            import(pgn, Some(&write)).unwrap_err().kind(),
            ErrorKind::Interrupted
        );
        for invalid in [
            "",
            "not a study",
            "*",
            "[Event \"Partial\"]\n\n1. e4",
            "[Event \"Explosions\"]\n[Variant \"Atomic\"]\n\n1. e4 d5 2. exd5 *",
            "[Event \"Partial\"]\n\n[Event \"Second\"]\n\n1. e4 *",
            "[Event \"Good\"]\n\n1. e4 *\n\n[Event \"Broken\"]\n\n1. Ke3 *",
        ] {
            assert_eq!(
                import(invalid.as_bytes(), None).unwrap_err().kind(),
                ErrorKind::InvalidData
            );
        }
        assert_eq!(directory.read_dir()?.count(), 0);
        let result = import(pgn, None)?;
        assert_eq!(
            json!(Response::ImportLichessStudy(result)),
            json!({
                "type":"ImportLichessStudy", "games":2, "path":destination, "problems":0, "firstProblem":null,
                "entries":[{"name":"Study.zobrist", "path":destination}]
            })
        );
        assert_eq!(
            import(pgn, None).unwrap_err().kind(),
            ErrorKind::AlreadyExists
        );
        assert_eq!(
            json!(DatabaseRequest::ListDatabases.apply(directory, None)?)["entries"][0]["path"],
            json!(destination)
        );
        let mut database = Database::open(&destination).unwrap();
        let mut chapters = database.games().unwrap();
        let first = chapters.next().unwrap().unwrap();
        assert_eq!(first.tag("Orientation"), Some("black"));
        assert_eq!(first.counts().variations, 1);
        assert_eq!(first.counts().comments, 1);
        assert_eq!(
            chapters.next().unwrap().unwrap().tag("Event"),
            Some("Second")
        );
        assert!(chapters.next().is_none());
        Ok(())
    }

    #[test]
    fn study_import_leaves_out_only_the_chapters_it_cannot_read() -> io::Result<()> {
        let folder = tempfile::tempdir()?;
        let directory = folder.path();
        let destination = directory.join("Exchange.zobrist");
        let import = |chapters: &[&str]| {
            let request = serde_json::from_value(json!({
                "type":"ImportLichessStudy", "id":"a12Cd3E4", "name":"Rook", "destination":destination
            }))?;
            let games = crate::ipc::SharedGames::default();
            let write = games.start_write(&request)?;
            import_database(
                directory,
                ImportSource::Study(chapters.join("\n\n").as_bytes()),
                destination.clone(),
                write.as_ref(),
            )
        };
        let without_kings = r#"[Event "Exchange: Introduction"]
[Variant "Standard"]
[ChapterName "Introduction"]
[FEN "8/8/4n3/8/8/1b2R3/8/8 w - - 0 1"]

{ Welcome } *"#;
        let atomic = r#"[Event "Exchange: Explosions"]
[Variant "Atomic"]
[ChapterName "Explosions"]

1. e4 d5 2. exd5 *"#;
        let first = "[Event \"Exchange: First\"]\n\n1. e4 *";
        let last = "[Event \"Exchange: Last\"]\n\n1. d4 *";

        for (chapters, reason) in [
            (
                vec![without_kings, atomic],
                "Could not import this Lichess study. Game 1 “Introduction” was left out: its start position is not legal. No game remains.",
            ),
            (
                vec![
                    without_kings,
                    first,
                    "[Event \"Exchange: Broken\"]\n\n1. Ke3 *",
                ],
                "Could not import this Lichess study. Game 3 is missing, incomplete or unsupported. Check it and try again.",
            ),
            (
                vec![
                    first,
                    without_kings,
                    "[Event \"Exchange: Cut off\"]\n\n1. e4",
                ],
                "Could not import this Lichess study. Game 3 is missing, incomplete or unsupported. Check it and try again.",
            ),
        ] {
            assert_eq!(import(&chapters).unwrap_err().to_string(), reason);
        }
        assert_eq!(directory.read_dir()?.count(), 0);

        assert_eq!(
            json!(Response::ImportLichessStudy(import(&[
                first,
                atomic,
                without_kings,
                last
            ])?)),
            json!({
                "type":"ImportLichessStudy", "games":2, "path":destination, "problems":2,
                "firstProblem":"Game 2 “Explosions” was left out: the variant Atomic is not supported.",
                "entries":[{"name":"Exchange.zobrist", "path":destination}]
            })
        );
        let mut database = Database::open(&destination).unwrap();
        let chapters: Vec<_> = database
            .games()
            .unwrap()
            .map(|game| game.unwrap().tag("Event").unwrap().to_owned())
            .collect();
        assert_eq!(chapters, ["Exchange: First", "Exchange: Last"]);
        Ok(())
    }

    #[test]
    fn the_library_knows_the_study_whose_chapters_a_database_holds() -> io::Result<()> {
        let folder = tempfile::tempdir()?;
        let directory = folder.path();
        let chapter = |study: &str, chapter: &str| {
            format!(
                "[Event \"{chapter}\"]\n[ChapterURL \"https://lichess.org/study/{study}/{chapter}\"]\n\n1. e4 *\n\n"
            )
        };
        let own = "[Event \"Club evening\"]\n\n1. d4 *\n\n";
        let rook = chapter("a12Cd3E4", "Chapter1") + own + &chapter("a12Cd3E4", "Chapter2");
        let import = |name: &str, pgn: &str| {
            let destination = directory.join(name);
            import_database(
                directory,
                ImportSource::Study(pgn.as_bytes()),
                destination.clone(),
                None,
            )?;
            Ok::<_, io::Error>(destination)
        };
        let earlier = import("Rook.zobrist", &rook)?;
        let later = import("Again.zobrist", &rook)?;
        import(
            "Begins with a chapter.zobrist",
            &(chapter("Bishop01", "Chapter1") + own),
        )?;
        import("Own.zobrist", own)?;
        import("Damaged.zobrist", &chapter("Knight01", "Chapter1"))?;
        fs::write(directory.join("Damaged.zobrist"), "damaged")?;
        import("Gone.zobrist", &chapter("Queen001", "Chapter1"))?;
        fs::remove_file(directory.join("Gone.zobrist"))?;
        let saved = fs::metadata(&earlier)?.modified()?;
        File::options()
            .write(true)
            .open(&later)?
            .set_modified(saved + Duration::from_secs(60))?;

        let studies = || {
            Ok::<_, io::Error>(json!(
                DatabaseRequest::ListLibraryStudies.apply(directory, None)?
            ))
        };
        assert_eq!(
            studies()?,
            json!({"type":"ListLibraryStudies", "studies":{"a12Cd3E4":later}})
        );
        for (removed, left) in [(later, json!({"a12Cd3E4":earlier})), (earlier, json!({}))] {
            DatabaseRequest::RemoveDatabase { path: removed }.apply(directory, None)?;
            assert_eq!(studies()?["studies"], left);
        }
        Ok(())
    }

    #[test]
    fn pasted_games_become_a_database_and_damage_is_reported() -> io::Result<()> {
        let folder = tempfile::tempdir()?;
        let directory = folder.path();
        let destination = directory.join("Pasted games.zobrist");
        let import = || {
            DatabaseRequest::ImportPgnText {
                text: "[White \"Ada\"]\n\n1. e4 e5 *\n\n[White \"Cara\"]\n\n1. d4 Ke3 *\n"
                    .to_owned(),
                destination: destination.clone(),
            }
            .apply(directory, None)
        };
        assert_eq!(
            json!(import()?),
            json!({
                "type":"ImportPgnText", "games":2, "path":destination, "problems":1,
                "firstProblem":"game 2 (Cara - ?): illegal move \"Ke3\" at Black's move 1, 1 move kept",
                "entries":[{"name":"Pasted games.zobrist", "path":destination}]
            })
        );
        let mut database = Database::open(&destination).map_err(database_error)?;
        let whites: Vec<_> = database
            .games()
            .map_err(database_error)?
            .map(|game| game.unwrap().tag("White").map(str::to_owned))
            .collect();
        assert_eq!(whites, [Some("Ada".to_owned()), Some("Cara".to_owned())]);
        assert_eq!(import().unwrap_err().kind(), ErrorKind::AlreadyExists);
        Ok(())
    }

    #[test]
    fn pgn_import_counts_and_cancellation_belong_to_one_destination() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-progress-{}", process::id()));
        fs::create_dir(&directory)?;
        let source = directory.join("games.pgn");
        let destination = directory.join("result.zobrist");
        let other = directory.join("other.zobrist");
        fs::write(
            &source,
            "[White \"Ada\"]\n\n1. Ke3 *\n\n[White \"Ben\"]\n\n1. d4 *\n",
        )?;
        let games = crate::ipc::SharedGames::default();
        let request = |path: &Path| DatabaseRequest::ImportDatabase {
            source: source.clone(),
            member: None,
            destination: path.to_owned(),
        };
        let start = |path| games.start_write(&crate::ipc::DesktopRequest::Databases(request(path)));
        let write = start(&destination)?.unwrap();
        let cancelled = start(&other)?.unwrap();
        assert!(start(&other).is_err());
        assert!(games.cancel_database_import(&other));
        assert_eq!(json!(games.poll_database_import(&other))["running"], false);
        assert!(!games.cancel_database_import(&other));
        let replacement = start(&other)?.unwrap();
        assert_eq!(
            request(&other)
                .apply(&directory, Some(&cancelled))
                .unwrap_err()
                .to_string(),
            "Import cancelled."
        );
        assert!(!other.exists());
        drop(cancelled);
        assert_eq!(json!(games.poll_database_import(&other))["running"], true);
        drop(replacement);
        assert!(!directory.join("databases.json").exists());
        let result = import_pgn_for_task(
            &source,
            None,
            &destination,
            write.permission(),
            |diagnostic| {
                if diagnostic.is_some() {
                    assert_eq!(
                        json!(games.poll_database_import(&destination)),
                        json!({"type":"PollDatabaseImport","running":true,"games":1,"problems":1,
                        "firstProblem":"game 1 (Ada - ?): illegal move \"Ke3\" at White's move 1, 0 moves kept"})
                    );
                } else {
                    assert_eq!(json!(games.poll_database_import(&destination))["games"], 2);
                    assert!(games.cancel_database_import(&destination));
                }
                Ok(())
            },
            || (),
        );
        assert!(
            matches!(result, Err(ImportError::Create(error)) if error.kind() == ErrorKind::Interrupted)
        );
        assert_eq!(json!(games.prepare_to_close(false))["message"], json!(null));
        drop(write);
        assert_eq!(
            json!(games.poll_database_import(&destination)),
            json!({
                "type":"PollDatabaseImport", "running":false, "games":0, "problems":0, "firstProblem":null
            })
        );
        assert_eq!(directory.read_dir()?.count(), 1);
        assert!(source.is_file());
        fs::remove_dir_all(directory)
    }

    #[test]
    fn pgn_import_refuses_a_chess_base_source_and_a_non_database_destination() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-format-{}", process::id()));
        fs::create_dir(&directory)?;
        for (input, output) in [
            ("import.cbh", "result.zobrist"),
            ("import.pgn", "result.cbh"),
        ] {
            let source = directory.join(input);
            fs::write(&source, "1. e4 *")?;
            let destination = directory.join(output);
            let error = DatabaseRequest::ImportDatabase {
                source: source.clone(),
                member: None,
                destination: destination.clone(),
            }
            .apply(&directory, None)
            .unwrap_err();
            assert_eq!(error.kind(), ErrorKind::InvalidInput);
            assert_eq!(fs::read(&source)?, b"1. e4 *");
            assert!(!destination.exists());
        }
        assert!(!directory.join("databases.json").exists());
        fs::remove_dir_all(directory)
    }

    #[test]
    fn an_import_can_be_registered_after_recovering_the_list() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-import-recovery-{}", process::id()));
        fs::create_dir(&directory)?;
        let source = directory.join("round.pgn");
        fs::write(&source, "[Result \"*\"]\n\n1. e4 *\n")?;
        let list = directory.join("databases.json");
        fs::write(&list, b"[")?;
        let destination = directory.join("Study.zobrist");
        let error = DatabaseRequest::ImportDatabase {
            source,
            member: None,
            destination: destination.clone(),
        }
        .apply(&directory, None)
        .unwrap_err();
        assert_eq!(
            error.to_string(),
            format!(
                "The database was saved at {}. Could not read the list of databases at {}. Your existing database files are untouched. Restore the list from a backup or move it aside, then reopen Files. Use “Open file…” to register the saved file.",
                destination.display(),
                list.display()
            )
        );
        assert_eq!(fs::read(&list)?, b"[");
        fs::rename(&list, directory.join("damaged.json"))?;
        assert_eq!(
            json!(
                DatabaseRequest::AddDatabase {
                    path: destination.clone()
                }
                .apply(&directory, None)?
            ),
            json!({"type":"AddDatabase","entries":[{"name":"Study.zobrist","path":destination}],"games":1})
        );
        fs::remove_dir_all(directory)
    }

    #[test]
    fn import_counts_every_problem_and_returns_the_first_diagnostic() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-import-report-{}", process::id()));
        fs::create_dir(&directory)?;
        let source = directory.join("two.pgn");
        fs::write(
            &source,
            "[White \"A\"]\n[Black \"B\"]\n\n1. Ke3 *\n\n[White \"C\"]\n[Black \"D\"]\n\n1. e4 e5 2. Ke3 *\n",
        )?;
        let destination = directory.join("Two.zobrist");
        let answer = DatabaseRequest::ImportDatabase {
            source,
            member: None,
            destination: destination.clone(),
        }
        .apply(&directory, None)?;
        assert_eq!(
            json!(answer),
            json!({
                "type":"ImportDatabase", "entries":[{"name":"Two.zobrist","path":destination}],
                "path":destination, "games":2, "problems":2,
                "firstProblem":"game 1 (A - B): illegal move \"Ke3\" at White's move 1, 0 moves kept"
            })
        );
        fs::remove_dir_all(directory)
    }

    #[test]
    fn a_file_without_games_is_refused_and_creates_no_database() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-no-games-{}", process::id()));
        fs::create_dir(&directory)?;
        let source = directory.join("Notes.pgn");
        for text in ["", "Dear Ann, this is a letter and no game at all.\n"] {
            fs::write(&source, text)?;
            let error = DatabaseRequest::ImportDatabase {
                source: source.clone(),
                member: None,
                destination: directory.join("Notes.zobrist"),
            }
            .apply(&directory, None)
            .unwrap_err();
            assert_eq!(
                error.to_string(),
                "There are no games in this file, so no database was created."
            );
            assert_eq!(fs::read_to_string(&source)?, text);
            let left = directory
                .read_dir()?
                .map(|entry| Ok(entry?.file_name()))
                .collect::<io::Result<Vec<_>>>()?;
            assert_eq!(left, ["Notes.pgn"]);
        }
        fs::remove_dir_all(directory)
    }

    #[test]
    fn an_unreadable_database_list_identifies_the_file_and_leaves_both_files_untouched()
    -> io::Result<()> {
        let directory =
            env::temp_dir().join(format!("zobrist-damaged-database-list-{}", process::id()));
        fs::create_dir(&directory)?;
        let list = directory.join("databases.json");
        let database = directory.join("Masters.zobrist");
        DatabaseWriter::create(&database)?.finish()?;
        let original = fs::read(&database)?;
        let message = format!(
            "Could not read the list of databases at {}. Your existing database files are untouched. Restore the list from a backup or move it aside, then reopen Files.",
            list.display()
        );

        for damaged in [b"[".as_slice(), br#"["relative.zobrist"]"#] {
            fs::write(&list, damaged)?;
            for request in [
                DatabaseRequest::ListDatabases,
                DatabaseRequest::AddDatabase {
                    path: database.clone(),
                },
                DatabaseRequest::RemoveDatabase {
                    path: database.clone(),
                },
            ] {
                assert_eq!(
                    request.apply(&directory, None).unwrap_err().to_string(),
                    message
                );
                assert_eq!(fs::read(&list)?, damaged);
                assert_eq!(fs::read(&database)?, original);
            }
        }
        fs::remove_dir_all(directory)
    }

    #[test]
    fn concurrent_registrations_keep_both_locations_and_removal_leaves_the_database()
    -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-database-catalog-{}", process::id()));
        let other = directory.join("other");
        fs::create_dir_all(&other)?;
        let first = directory.join("Masters.zobrist");
        let second = other.join("Masters.zobrist");
        DatabaseWriter::create(&first)?.finish()?;
        DatabaseWriter::create(&second)?.finish()?;
        let add = |path: &Path| {
            DatabaseRequest::AddDatabase {
                path: path.to_owned(),
            }
            .apply(&directory, None)
        };
        thread::scope(|scope| -> io::Result<()> {
            let saving = scope.spawn(|| add(&first));
            add(&second)?;
            saving.join().unwrap()?;
            Ok(())
        })?;
        let both = json!([
            {"name":"Masters.zobrist","path":first},
            {"name":"Masters.zobrist","path":second}
        ]);
        assert_eq!(
            json!(add(&first)?),
            json!({"type":"AddDatabase","entries":both,"games":0})
        );
        assert_eq!(
            json!(DatabaseRequest::ListDatabases.apply(&directory, None)?),
            json!({"type":"ListDatabases","entries":both})
        );
        let invalid = directory.join("Invalid.zobrist");
        fs::write(&invalid, "invalid")?;
        assert_eq!(
            add(&invalid).unwrap_err().to_string(),
            "Not a zobrist database"
        );
        let away = directory.join("away.zobrist");
        fs::rename(&first, &away)?;
        let inspect = || {
            DatabaseRequest::InspectDatabase {
                path: first.clone(),
            }
            .apply(&directory, None)
        };
        assert_eq!(inspect().unwrap_err().to_string(), "File unavailable");
        fs::rename(away, &first)?;
        assert_eq!(
            json!(inspect()?),
            json!({"type":"InspectDatabase","games":0})
        );
        let earlier = directory.join("Earlier.zobrist");
        let version_1 = include_bytes!("../../../store/tests/fixtures/version-1.zobrist");
        fs::write(&earlier, version_1)?;
        assert_eq!(
            json!(
                DatabaseRequest::CountGames {
                    paths: vec![
                        first.clone(),
                        directory.join("missing.zobrist"),
                        invalid,
                        earlier.clone(),
                    ],
                }
                .apply(&directory, None)?
            ),
            json!({"type":"CountGames","games":[0, null, null, null]})
        );
        assert_eq!(fs::read(&earlier)?, version_1);
        let remaining = DatabaseRequest::RemoveDatabase {
            path: first.clone(),
        }
        .apply(&directory, None)?;
        assert_eq!(
            json!(remaining),
            json!({"type":"RemoveDatabase","entries":[
                {"name":"Masters.zobrist","path":second}
            ]})
        );
        assert_eq!(
            Database::open(&first)
                .map_err(io::Error::other)?
                .game_count(),
            0
        );
        fs::remove_dir_all(directory)
    }
}
