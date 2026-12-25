//! The public Chess.com name saved on this device and the import of its games.
//!
//! The name proves no identity, so it lives apart from the grants in `accounts.json`.

use std::io;
use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use zobrist_store::PendingWrite;

use crate::ipc::database_collection::library::import_chess_com_games;
use crate::ipc::file_collection::{list_recovery, lock_collection, publish_collection, read_list};
use crate::ipc::{Response, SharedGames};

const FILE: &str = "chess-com.json";
const LOCK: &str = "chess-com.lock";

#[derive(Default, Serialize, Deserialize)]
struct Source {
    username: Option<String>,
}

pub(super) fn saved(directory: &Path) -> io::Result<Option<String>> {
    read_list(
        &directory.join(FILE),
        "the Chess.com name",
        &list_recovery("PGN files and online accounts", "User"),
        |bytes| {
            let source: Source = serde_json::from_slice(bytes)?;
            source
                .username
                .map(|name| zobrist_online::chess_com_username(&name))
                .transpose()
        },
    )
}

pub(super) fn save(directory: &Path, name: &str, games: &SharedGames) -> io::Result<Response> {
    let name = Some(zobrist_online::chess_com_username(name)?);
    let _lock = lock_collection(directory, LOCK)?;
    if saved(directory)? != name {
        publish(directory, name.clone(), games)?;
    }
    Ok(Response::SaveChessComSource { name })
}

/// Removes the name the player saw. Collections imported for it stay in Files.
pub(super) fn remove(directory: &Path, name: &str, games: &SharedGames) -> io::Result<Response> {
    let _lock = lock_collection(directory, LOCK)?;
    if let Some(current) = saved(directory)? {
        if current != name {
            return Err(io::Error::other(
                "The saved Chess.com name changed. Reopen User to remove it.",
            ));
        }
        publish(directory, None, games)?;
    }
    Ok(Response::RemoveChessComSource { name: None })
}

/// The caller holds the lock. An import is registered before it reads the name under the same
/// lock, so it either stops this change or finds the changed name.
fn publish(directory: &Path, username: Option<String>, games: &SharedGames) -> io::Result<()> {
    if games.chess_com_import_running() {
        return Err(io::Error::other(
            "Wait for the Chess.com import to finish or cancel it.",
        ));
    }
    publish_collection(&directory.join(FILE), &Source { username })
}

pub(super) fn import(
    directory: &Path,
    name: &str,
    month: &str,
    write: &Arc<PendingWrite>,
) -> io::Result<Response> {
    let lock = lock_collection(directory, LOCK)?;
    let current = saved(directory)?;
    drop(lock);
    let username = current.filter(|current| current == name).ok_or_else(|| {
        io::Error::other("The saved Chess.com name changed. Open the import again.")
    })?;
    write
        .check()
        .and_then(|()| import_chess_com_games(directory, &username, month, write))
        .map_err(|error| {
            if error.kind() == io::ErrorKind::Interrupted {
                io::Error::new(error.kind(), "Import cancelled.")
            } else {
                error
            }
        })
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::json;

    use super::*;
    use crate::ipc::{DesktopRequest, RunningWrite};

    // The month is invalid, so a broken check could still not reach Chess.com.
    const NO_MONTH: &str = "2024-13";

    fn start_import(games: &SharedGames) -> io::Result<RunningWrite> {
        let request: DesktopRequest = serde_json::from_value(
            json!({"type":"ImportChessComGames","name":"rook-example","month":"2024-01"}),
        )?;
        games
            .start_write(&request)?
            .ok_or_else(|| io::Error::other("The import was not registered."))
    }

    fn message<T>(result: io::Result<T>) -> String {
        result.err().unwrap().to_string()
    }

    #[test]
    fn a_saved_name_survives_a_restart_and_leaves_the_lichess_grant_alone() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let directory = directory.path();
        let accounts = directory.join("accounts.json");
        let grant = br#"{"lichess":{"id":"rook","username":"Rook","token":"fixture-only-grant"}}"#;
        fs::write(&accounts, grant)?;
        let games = SharedGames::default();
        assert_eq!(saved(directory)?, None);

        assert_eq!(
            save(directory, "Rook-Example", &games)?,
            Response::SaveChessComSource {
                name: Some("rook-example".to_owned())
            }
        );
        assert_eq!(saved(directory)?, Some("rook-example".to_owned()));
        assert_eq!(fs::read(&accounts)?.as_slice(), grant);

        super::super::save(directory, None)?;
        assert_eq!(saved(directory)?, Some("rook-example".to_owned()));

        fs::write(&accounts, grant)?;
        assert_eq!(
            remove(directory, "rook-example", &games)?,
            Response::RemoveChessComSource { name: None }
        );
        assert_eq!(saved(directory)?, None);
        assert_eq!(fs::read(&accounts)?.as_slice(), grant);
        // A repeated removal has nothing left to do.
        assert_eq!(
            remove(directory, "rook-example", &games)?,
            Response::RemoveChessComSource { name: None }
        );
        Ok(())
    }

    #[test]
    fn an_invalid_name_or_a_damaged_file_never_replaces_the_saved_name() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let directory = directory.path();
        let games = SharedGames::default();
        save(directory, "rook-example", &games)?;
        for invalid in ["", "../rook", "rook/games", "rook example", "röok"] {
            assert!(save(directory, invalid, &games).is_err(), "{invalid}");
        }
        assert_eq!(saved(directory)?, Some("rook-example".to_owned()));

        for damaged in [&b"{"[..], br#"{"username":"../rook"}"#] {
            fs::write(directory.join(FILE), damaged)?;
            assert!(saved(directory).is_err());
            assert!(save(directory, "bishop", &games).is_err());
            assert!(remove(directory, "../rook", &games).is_err());
            assert_eq!(fs::read(directory.join(FILE))?, damaged);
        }
        Ok(())
    }

    #[test]
    fn a_stale_name_neither_imports_nor_removes_the_current_one() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let directory = directory.path();
        let games = SharedGames::default();
        let write = RunningWrite::default();
        let import_rook = || {
            message(import(
                directory,
                "rook-example",
                NO_MONTH,
                write.permission(),
            ))
        };
        let changed = "The saved Chess.com name changed. Open the import again.";
        assert_eq!(import_rook(), changed);
        save(directory, "bishop", &games)?;
        assert_eq!(import_rook(), changed);
        assert_eq!(
            message(remove(directory, "rook-example", &games)),
            "The saved Chess.com name changed. Reopen User to remove it."
        );
        assert_eq!(saved(directory)?, Some("bishop".to_owned()));
        Ok(())
    }

    #[test]
    fn a_running_import_keeps_its_name_until_it_is_cancelled() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let directory = directory.path();
        let games = SharedGames::default();
        save(directory, "rook-example", &games)?;
        let running = start_import(&games)?;
        let busy = "Wait for the Chess.com import to finish or cancel it.";
        assert_eq!(message(save(directory, "bishop", &games)), busy);
        assert_eq!(message(remove(directory, "rook-example", &games)), busy);
        // Saving the same name again changes nothing.
        save(directory, "Rook-Example", &games)?;
        assert_eq!(
            message(start_import(&games)),
            "A Chess.com import is already running."
        );

        assert!(games.cancel_chess_com_import());
        assert!(!games.cancel_chess_com_import());
        assert_eq!(
            message(import(
                directory,
                "rook-example",
                NO_MONTH,
                running.permission()
            )),
            "Import cancelled."
        );
        // The cancelled worker may still wait for Chess.com. It holds up nothing.
        let retry = start_import(&games)?;
        retry.permission().check()?;
        drop(retry);
        remove(directory, "rook-example", &games)?;
        assert_eq!(saved(directory)?, None);
        Ok(())
    }

    #[test]
    fn an_import_that_began_to_publish_cannot_be_cancelled() -> io::Result<()> {
        let games = SharedGames::default();
        assert!(!games.cancel_chess_com_import());
        let running = start_import(&games)?;
        running.permission().begin_publication()?;
        assert!(!games.cancel_chess_com_import());
        assert!(games.chess_com_import_running());
        drop(running);
        assert!(!games.chess_com_import_running());
        Ok(())
    }

    #[test]
    fn closing_waits_for_the_import_and_closing_again_stops_it() -> io::Result<()> {
        let games = SharedGames::default();
        let running = start_import(&games)?;
        assert_eq!(
            games.prepare_to_close(false),
            Response::PrepareToClose {
                message: Some(
                    "A download is still running. Zobrist closes when it finishes. Close again to stop it and quit."
                )
            }
        );
        // The import belongs to no Lichess account.
        let disconnect =
            serde_json::from_value(json!({"type":"LichessAccount","action":"Disconnect"}))?;
        assert!(games.start_write(&disconnect)?.is_none());
        assert_eq!(
            games.prepare_to_close(true),
            Response::PrepareToClose { message: None }
        );
        assert_eq!(
            running.permission().check().unwrap_err().kind(),
            io::ErrorKind::Interrupted
        );
        Ok(())
    }
}
