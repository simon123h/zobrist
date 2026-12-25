//! Background file writes considered when the player closes the window.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};

use zobrist_store::PendingWrite;

use super::database_collection::{GameAnalysisTask, SelectionAction, check_analysis_destination};
use super::{AccountRequest, DatabaseRequest, DesktopRequest, Response, SharedGames};

enum Task {
    Pgn(PathBuf),
    Import,
    Download,
    LichessImport,
    ChessComImport,
    EngineDownload,
    TablebaseDownload,
    /// A copy of this Zobrist Cloud collection. It goes on where it stopped, also after a restart.
    CloudCopy(String),
    GameAnalysis,
}

impl Task {
    fn started_by(request: &DesktopRequest) -> Option<Self> {
        Some(match request {
            DesktopRequest::Databases(
                DatabaseRequest::ImportDatabase { destination, .. }
                | DatabaseRequest::ImportPgnText { destination, .. },
            )
            | DesktopRequest::Account(AccountRequest::ImportLichessStudy { destination, .. }) => {
                Self::Pgn(destination.clone())
            }
            DesktopRequest::Databases(
                DatabaseRequest::ImportChessBase { .. }
                | DatabaseRequest::ComposeDatabase { .. }
                | DatabaseRequest::UseDatabaseGames {
                    action: SelectionAction::Export { .. } | SelectionAction::Train { .. },
                    ..
                },
            )
            | DesktopRequest::Broadcast(super::BroadcastRequest::SaveBroadcastGames { .. }) => {
                Self::Import
            }
            DesktopRequest::Databases(
                DatabaseRequest::AnalyseDatabaseGames(_)
                | DatabaseRequest::SaveAnalysedGames { .. },
            ) => Self::GameAnalysis,
            DesktopRequest::Account(AccountRequest::ImportLichessGames { .. }) => {
                Self::LichessImport
            }
            DesktopRequest::Account(AccountRequest::ImportChessComGames { .. }) => {
                Self::ChessComImport
            }
            DesktopRequest::Account(AccountRequest::DownloadLichessGames { .. }) => Self::Download,
            DesktopRequest::Collection(super::CollectionRequest::EngineInventory {
                action: super::EngineAction::Download { .. },
            }) => Self::EngineDownload,
            DesktopRequest::Collection(super::CollectionRequest::TablebaseFiles {
                action: super::TablebaseFilesAction::Download,
            }) => Self::TablebaseDownload,
            DesktopRequest::CloudCopies(super::CloudCopyRequest::DownloadCloudCopy {
                collection,
                ..
            }) => Self::CloudCopy(collection.clone()),
            DesktopRequest::Editor(_)
            | DesktopRequest::Session(_)
            | DesktopRequest::Analysis(_)
            | DesktopRequest::Collection(_)
            | DesktopRequest::Account(_)
            | DesktopRequest::Appearance(_)
            | DesktopRequest::Welcome(_)
            | DesktopRequest::PuzzlePackages(_)
            | DesktopRequest::Databases(_)
            | DesktopRequest::Broadcast(_)
            | DesktopRequest::Cloud(_)
            | DesktopRequest::Assistant(_)
            | DesktopRequest::CloudCopies(_) => return None,
        })
    }

    /// Why this task cannot start while the other one runs.
    fn conflict_with(&self, running: &Self) -> Option<&'static str> {
        match (self, running) {
            (Self::LichessImport, Self::LichessImport) => {
                Some("A Lichess import is already running.")
            }
            (Self::ChessComImport, Self::ChessComImport) => {
                Some("A Chess.com import is already running.")
            }
            (Self::EngineDownload, Self::EngineDownload) => {
                Some("Another engine installation is in progress.")
            }
            (Self::TablebaseDownload, Self::TablebaseDownload) => {
                Some("The tablebase files are already being downloaded.")
            }
            (Self::CloudCopy(_), Self::CloudCopy(_)) => {
                Some("A database is already being downloaded. Wait for it or pause it first.")
            }
            (Self::GameAnalysis, Self::GameAnalysis) => {
                Some("Another analysis is running. Wait for it or stop it first.")
            }
            (Self::Pgn(destination), Self::Pgn(path)) if path == destination => {
                Some("A PGN import is already writing to that destination.")
            }
            _ => None,
        }
    }

    /// Nothing for a task that does not keep the app open.
    fn close_message(&self) -> Option<&'static str> {
        Some(match self {
            Self::CloudCopy(_) => return None,
            Self::Download
            | Self::LichessImport
            | Self::ChessComImport
            | Self::EngineDownload
            | Self::TablebaseDownload => {
                "A download is still running. Zobrist closes when it finishes. Close again to stop it and quit."
            }
            Self::GameAnalysis => {
                "An analysis is still running. Zobrist closes when it finishes. Close again to stop it and quit."
            }
            Self::Pgn(_) | Self::Import => {
                "An import is still running. Zobrist closes when it finishes. Close again to stop it and quit."
            }
        })
    }
}

#[derive(Default)]
pub(super) struct LongTasks {
    abandoning: bool,
    running: Vec<(Task, Weak<PendingWrite>)>,
    chess_base: Weak<ChessBaseTask>,
    /// Kept after its end, so that the player can still read the result.
    game_analysis: Option<Arc<GameAnalysisTask>>,
}

/// A separate process writes to its own staging directory. On quit we must also
/// wait for that process to exit and for its staging directory to be removed.
#[derive(Default)]
pub(super) struct ChessBaseTask {
    destination: PathBuf,
    cancelled: AtomicBool,
    worker: Mutex<()>,
}

impl ChessBaseTask {
    pub(super) fn start(&self) -> io::Result<MutexGuard<'_, ()>> {
        let worker = self.worker.lock().unwrap_or_else(PoisonError::into_inner);
        self.check()?;
        Ok(worker)
    }

    pub(super) fn check(&self) -> io::Result<()> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "Import cancelled.",
            ));
        }
        Ok(())
    }
}

/// A blocking worker holds this until the last part of its file operation has finished.
#[derive(Default)]
pub struct RunningWrite {
    permission: Arc<PendingWrite>,
    chess_base: Option<Arc<ChessBaseTask>>,
    game_analysis: Option<Arc<GameAnalysisTask>>,
}

impl RunningWrite {
    /// The worker must obtain permission before it publishes its staged file.
    #[must_use]
    pub fn permission(&self) -> &Arc<PendingWrite> {
        &self.permission
    }

    pub(super) fn chess_base(&self) -> Option<&ChessBaseTask> {
        self.chess_base.as_deref()
    }

    pub(super) fn game_analysis(&self) -> Option<&GameAnalysisTask> {
        self.game_analysis.as_deref()
    }
}

impl Drop for RunningWrite {
    fn drop(&mut self) {
        self.permission.finish();
    }
}

impl SharedGames {
    /// Registers a long request before it enters the blocking worker queue.
    pub fn start_write(&self, request: &DesktopRequest) -> io::Result<Option<RunningWrite>> {
        if matches!(
            request,
            DesktopRequest::Account(AccountRequest::LichessAccount {
                action: super::accounts::LichessAction::Disconnect
            })
        ) && self
            .long_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .running
            .iter()
            .any(|(task, write)| {
                matches!(task, Task::Download | Task::LichessImport) && write.strong_count() > 0
            })
        {
            return Err(io::Error::other("Wait for the download to finish."));
        }
        let Some(kind) = Task::started_by(request) else {
            return Ok(None);
        };
        let mut tasks = self
            .long_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if tasks.abandoning {
            return Err(io::ErrorKind::Interrupted.into());
        }
        tasks.running.retain(|(_, write)| write.strong_count() > 0);
        if let Some(message) = tasks
            .running
            .iter()
            .find_map(|(task, _)| kind.conflict_with(task))
        {
            return Err(io::Error::other(message));
        }
        let mut write = RunningWrite::default();
        if let DesktopRequest::Databases(DatabaseRequest::ImportChessBase { destination, .. }) =
            request
        {
            if tasks.chess_base.strong_count() > 0 {
                return Err(io::Error::other("A ChessBase import is already running."));
            }
            let conversion = Arc::new(ChessBaseTask {
                destination: destination.clone(),
                ..ChessBaseTask::default()
            });
            tasks.chess_base = Arc::downgrade(&conversion);
            write.chess_base = Some(conversion);
        }
        if let DesktopRequest::Databases(DatabaseRequest::AnalyseDatabaseGames(games)) = request {
            if tasks
                .game_analysis
                .as_ref()
                .is_some_and(|task| task.holds_unsaved_games())
            {
                return Err(io::Error::other(
                    "The games of the last analysis are not saved yet. Save or discard them first.",
                ));
            }
            check_analysis_destination(games.destination())?;
            let analysis = Arc::new(GameAnalysisTask::new(games));
            tasks.game_analysis = Some(Arc::clone(&analysis));
            write.game_analysis = Some(analysis);
        }
        if let DesktopRequest::Databases(DatabaseRequest::SaveAnalysedGames { destination }) =
            request
        {
            check_analysis_destination(destination)?;
            write.game_analysis.clone_from(&tasks.game_analysis);
        }
        tasks
            .running
            .push((kind, Arc::downgrade(&write.permission)));
        Ok(Some(write))
    }

    pub(super) fn poll_game_analysis(&self) -> Response {
        let analysis = self.game_analysis().map(|task| task.picture());
        Response::PollGameAnalysis { analysis }
    }

    pub(super) fn stop_game_analysis(&self) -> Response {
        if let Some(task) = self.game_analysis() {
            task.stop();
        }
        Response::StopGameAnalysis
    }

    pub(super) fn discard_analysed_games(&self) -> Response {
        self.long_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .game_analysis
            .take_if(|task| task.holds_unsaved_games());
        Response::DiscardAnalysedGames
    }

    pub(super) fn game_analysis(&self) -> Option<Arc<GameAnalysisTask>> {
        self.long_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .game_analysis
            .clone()
    }

    pub(super) fn cancel_engine_download(&self) -> bool {
        self.long_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .running
            .iter()
            .filter(|(task, _)| matches!(task, Task::EngineDownload))
            .find_map(|(_, write)| write.upgrade())
            .is_some_and(|write| write.try_abandon())
    }

    fn tablebase_download(&self) -> Option<Arc<PendingWrite>> {
        self.long_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .running
            .iter()
            .filter(|(task, _)| matches!(task, Task::TablebaseDownload))
            .find_map(|(_, write)| write.upgrade())
    }

    pub(super) fn poll_tablebase_download(&self) -> Response {
        Response::PollTablebaseDownload {
            received: self
                .tablebase_download()
                .map(|_| super::tablebase_download::received()),
        }
    }

    pub(super) fn cancel_tablebase_download(&self) -> Response {
        Response::CancelTablebaseDownload {
            abandoned: self
                .tablebase_download()
                .is_some_and(|write| write.try_abandon()),
        }
    }

    pub(super) fn stop_cloud_copy(&self, collection: &str) {
        let task = self
            .long_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .running
            .iter()
            .filter(|(task, _)| matches!(task, Task::CloudCopy(name) if name == collection))
            .find_map(|(_, write)| write.upgrade());
        if let Some(task) = task {
            self.cancel_import(&task);
        }
    }

    fn database_import(&self, destination: &Path) -> Option<Arc<PendingWrite>> {
        self.long_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .running
            .iter()
            .filter(|(kind, _)| matches!(kind, Task::Pgn(path) if path == destination))
            .find_map(|(_, write)| write.upgrade())
    }

    pub(super) fn poll_database_import(&self, destination: &Path) -> Response {
        let task = self.database_import(destination);
        let (games, problems, first_problem) = task
            .as_ref()
            .map_or_else(Default::default, |task| task.pgn_progress());
        Response::PollDatabaseImport {
            running: task.is_some(),
            games,
            problems,
            first_problem,
        }
    }

    pub(super) fn cancel_database_import(&self, destination: &Path) -> bool {
        self.database_import(destination)
            .is_some_and(|task| self.cancel_import(&task))
    }

    fn chess_com_import(&self) -> Option<Arc<PendingWrite>> {
        self.long_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .running
            .iter()
            .filter(|(task, _)| matches!(task, Task::ChessComImport))
            .find_map(|(_, write)| write.upgrade())
    }

    pub(super) fn chess_com_import_running(&self) -> bool {
        self.chess_com_import().is_some()
    }

    pub(super) fn cancel_chess_com_import(&self) -> bool {
        self.chess_com_import()
            .is_some_and(|task| self.cancel_import(&task))
    }

    fn cancel_import(&self, task: &Arc<PendingWrite>) -> bool {
        if !task.try_abandon() {
            return false;
        }
        task.finish_abandoning();
        // A blocked reader may outlive its cancelled import. It has lost the right
        // to publish, so neither another import nor quitting needs to wait for it.
        let cancelled = Arc::downgrade(task);
        self.long_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .running
            .retain(|(_, write)| !write.ptr_eq(&cancelled));
        true
    }

    pub(super) fn cancel_chess_base_import(&self, destination: &Path) -> bool {
        let tasks = self
            .long_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(task) = tasks.chess_base.upgrade()
            && task.destination == destination
        {
            task.cancelled.store(true, Ordering::Release);
            return true;
        }
        false
    }

    pub(super) fn prepare_to_close(&self, abandon: bool) -> Response {
        let mut tasks = self
            .long_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        tasks.running.retain(|(_, write)| write.strong_count() > 0);
        let message = if abandon {
            tasks.abandoning = true;
            let writes: Vec<_> = tasks
                .running
                .drain(..)
                .filter_map(|(_, write)| write.upgrade())
                .collect();
            // Stop every unpublished task before waiting for any task already committing.
            for write in &writes {
                write.abandon();
            }
            if let Some(task) = tasks.chess_base.upgrade() {
                task.cancelled.store(true, Ordering::Release);
                drop(task.worker.lock().unwrap_or_else(PoisonError::into_inner));
            }
            if let Some(analysis) = &tasks.game_analysis {
                analysis.stop();
                analysis.wait();
            }
            for write in writes {
                write.finish_abandoning();
            }
            None
        } else {
            let message = tasks
                .running
                .iter()
                .find_map(|(kind, _)| kind.close_message());
            if message.is_none() {
                // Only a copy of a collection is left. It stops here, unless it is just getting its
                // name in Files.
                for write in tasks
                    .running
                    .iter()
                    .filter_map(|(_, write)| write.upgrade())
                {
                    write.abandon();
                    write.finish_abandoning();
                }
            }
            message
        };
        if message.is_none() {
            // The collection stays as it was, and the next session starts again.
            super::database_collection::stop_upgrades();
        }
        Response::PrepareToClose { message }
    }

    /// Allows new background writes when saving the boards or closing the window failed.
    pub fn resume_writes(&self) {
        self.long_tasks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .abandoning = false;
        super::database_collection::resume_upgrades();
    }
}
