//! Collections of earlier versions, written again in the current format when first opened.
use std::collections::BTreeMap;
use std::error::Error;
use std::fmt::{self, Display, Formatter};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError};
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::thread;
use std::time::Duration;

use zobrist_store::{PendingWrite, upgrade_database};

use crate::ipc::RunningWrite;

/// How long a player waits for an answer before zobrist says why it takes longer.
const WAIT: Duration = Duration::from_secs(2);

struct Upgrades {
    running: Weak<PendingWrite>,
    closing: bool,
    /// The results that upgrades will send, or have sent, after their player stopped waiting.
    late: BTreeMap<PathBuf, Receiver<io::Result<()>>>,
}

static UPGRADES: Mutex<Upgrades> = Mutex::new(Upgrades {
    running: Weak::new(),
    closing: false,
    late: BTreeMap::new(),
});

/// Held during an upgrade, because the index of a large collection takes every core.
static ONE: Mutex<()> = Mutex::new(());

/// The answer to a request for a collection whose upgrade goes on in the background.
#[derive(Debug)]
struct Upgrading;

impl Display for Upgrading {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        formatter.write_str("Zobrist is converting this database to its new file format. That happens once and takes a few minutes for a large one. Try again then.")
    }
}

impl Error for Upgrading {}

impl From<Upgrading> for io::Error {
    fn from(upgrading: Upgrading) -> Self {
        Self::new(io::ErrorKind::ResourceBusy, upgrading)
    }
}

/// Whether a request failed only because the upgrade of its collection is not done yet.
pub(super) fn goes_on(error: &io::Error) -> bool {
    error
        .get_ref()
        .is_some_and(<dyn Error + Send + Sync>::is::<Upgrading>)
}

/// Writes a collection of an earlier version again in the current format. A large one takes
/// minutes, so this returns an error that says so and goes on in the background.
pub(super) fn upgrade(path: &Path) -> io::Result<()> {
    let mut upgrades = UPGRADES.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(result) = upgrades.late.remove(path) {
        match result.try_recv() {
            Ok(Err(error)) => return Err(error),
            Err(TryRecvError::Empty) => {
                upgrades.late.insert(path.to_owned(), result);
                return Err(Upgrading.into());
            }
            // The file has an earlier version again, so another one replaced the upgraded file.
            Ok(Ok(())) | Err(TryRecvError::Disconnected) => {}
        }
    }
    drop(upgrades);
    let (finished, result) = mpsc::channel();
    let source = path.to_owned();
    thread::Builder::new()
        .name("upgrade".to_owned())
        .spawn(move || {
            // Nobody receives it if another request for the same collection waits for its own.
            drop(finished.send(upgrade_alone(&source)));
        })?;
    match result.recv_timeout(WAIT) {
        Ok(result) => result,
        Err(RecvTimeoutError::Timeout) => {
            let mut upgrades = UPGRADES.lock().unwrap_or_else(PoisonError::into_inner);
            upgrades.late.insert(path.to_owned(), result);
            Err(Upgrading.into())
        }
        Err(RecvTimeoutError::Disconnected) => {
            Err(io::Error::other("The conversion of this database stopped."))
        }
    }
}

fn upgrade_alone(path: &Path) -> io::Result<()> {
    let _one = ONE.lock().unwrap_or_else(PoisonError::into_inner);
    let write = RunningWrite::default();
    {
        let mut upgrades = UPGRADES.lock().unwrap_or_else(PoisonError::into_inner);
        if upgrades.closing {
            return Err(io::ErrorKind::Interrupted.into());
        }
        upgrades.running = Arc::downgrade(write.permission());
    }
    // Another request for the same collection can have upgraded it in the meantime.
    upgrade_database(path, write.permission()).map_err(|error| {
        let reason =
            "This database has the file format of an earlier Zobrist and could not be converted.";
        io::Error::new(error.kind(), format!("{reason} {error}"))
    })
}

/// Gives up an unfinished upgrade and starts no other one while the app closes. The collection
/// stays as it was, and the next session starts again.
pub(in crate::ipc) fn stop() {
    let mut upgrades = UPGRADES.lock().unwrap_or_else(PoisonError::into_inner);
    upgrades.closing = true;
    let running = upgrades.running.upgrade();
    drop(upgrades);
    if let Some(task) = running {
        task.abandon();
        task.finish_abandoning();
    }
}

/// Allows upgrades again when the app could not close.
pub(in crate::ipc) fn resume() {
    let mut upgrades = UPGRADES.lock().unwrap_or_else(PoisonError::into_inner);
    upgrades.closing = false;
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::Instant;

    use serde_json::json;
    use zobrist_store::Database;

    use crate::ipc::{DatabaseRequest, SharedGames};

    use super::*;

    const EARLIER: &[u8] = include_bytes!("../../../../store/tests/fixtures/version-1.zobrist");

    #[test]
    fn closing_the_app_leaves_the_collection_as_it_was() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("games.zobrist");
        fs::write(&path, EARLIER)?;
        let games = SharedGames::default();
        games.prepare_to_close(false);
        assert_eq!(
            upgrade(&path).unwrap_err().kind(),
            io::ErrorKind::Interrupted
        );
        assert_eq!(fs::read(&path)?, EARLIER);

        // The app stays open if it cannot save its boards.
        games.resume_writes();
        upgrade(&path)?;
        assert_eq!(Database::open(&path).unwrap().game_count(), 2);
        assert_eq!(fs::read_dir(root.path())?.count(), 1);
        Ok(())
    }

    #[test]
    fn a_long_upgrade_goes_on_after_its_request_and_reports_a_failure_later() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let sound = root.path().join("sound.zobrist");
        let damaged = root.path().join("damaged.zobrist");
        fs::write(&sound, EARLIER)?;
        fs::write(&damaged, &EARLIER[..EARLIER.len() - 1])?;
        let one = ONE.lock().unwrap();
        for path in [&sound, &damaged] {
            assert_eq!(
                upgrade(path).unwrap_err().to_string(),
                "Zobrist is converting this database to its new file format. That happens once and takes a few minutes for a large one. Try again then."
            );
        }
        drop(one);
        while Database::open(&sound).is_err() {
            thread::sleep(Duration::from_millis(5));
        }
        let failure = loop {
            let error = upgrade(&damaged).unwrap_err();
            if !goes_on(&error) {
                break error;
            }
            thread::sleep(Duration::from_millis(5));
        };
        assert_eq!(
            failure.to_string(),
            "This database has the file format of an earlier Zobrist and could not be converted. damaged zobrist database"
        );
        assert!(!UPGRADES.lock().unwrap().late.contains_key(&damaged));
        Ok(())
    }

    #[test]
    fn a_collection_in_conversion_is_listed_and_counted_once_it_is_done() -> io::Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("games.zobrist");
        fs::write(&path, EARLIER)?;
        let ask = |request: DatabaseRequest| request.apply(root.path(), None);
        let inspect = || ask(DatabaseRequest::InspectDatabase { path: path.clone() });
        let one = ONE.lock().unwrap();
        assert_eq!(
            json!(ask(DatabaseRequest::AddDatabase { path: path.clone() })?),
            json!({
                "type": "AddDatabase",
                "entries": [{ "name": "games.zobrist", "path": path }],
                "games": null
            })
        );
        // The view asks again and again. Only the first request waits.
        let asked = Instant::now();
        for _ in 0..3 {
            assert_eq!(
                json!(inspect()?),
                json!({ "type": "InspectDatabase", "games": null })
            );
        }
        assert!(asked.elapsed() < WAIT);
        drop(one);
        while json!(inspect()?)["games"].is_null() {
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            json!(inspect()?),
            json!({ "type": "InspectDatabase", "games": 2 })
        );
        Ok(())
    }
}
