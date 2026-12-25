//! Copying, exporting and training from the games selected in one collection or PGN file.

use std::collections::HashSet;
use std::io::{self, ErrorKind, Write as _};
use std::num::NonZeroU64;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use ts_rs::TS;
use zobrist_core::game::Game;
#[cfg(any(target_os = "android", test))]
use zobrist_core::pgn::write_game;
use zobrist_store::{DatabaseWriter, PendingWrite, read_listed_pgn_games};

use crate::ipc::{DatabaseGame, pgn_text};

use super::library::{self, CollectionCard};
use super::{CatalogEdit, Response, RunningWrite, database_error, file_name, open_database};

/// What to do with the selected games. A destination must be a new file.
#[derive(Deserialize, TS)]
#[serde(tag = "type")]
pub enum SelectionAction {
    /// Answer with the complete PGN for the clipboard.
    Copy,
    /// Write the complete PGN to a new file.
    Export {
        /// The path chosen by the player.
        destination: PathBuf,
    },
    /// Create a native collection and register it for training.
    Train {
        /// The path chosen by the player.
        destination: PathBuf,
    },
}

/// Where the PGN of a whole database goes on a phone.
#[derive(Clone, Copy, Deserialize, TS)]
pub enum PgnReceiver {
    /// A new file at a place that the player picks.
    File,
    /// Another app that the player picks.
    App,
}

pub(super) fn answer(
    directory: &Path,
    games: &[Game],
    action: SelectionAction,
    write: Option<&RunningWrite>,
) -> io::Result<Response> {
    let standalone = PendingWrite::default();
    let task = write.map_or(&standalone, |write| write.permission().as_ref());
    let text = match action {
        SelectionAction::Copy => Some(pgn(games)?),
        SelectionAction::Export { destination } => {
            export(games, destination, task)?;
            None
        }
        SelectionAction::Train { destination } => {
            train(directory, games, &destination, task)?;
            None
        }
    };
    Ok(Response::UseDatabaseGames { text })
}

pub(super) fn read(
    source: &Path,
    pgn_version: Option<&str>,
    numbers: &[NonZeroU64],
) -> io::Result<Response> {
    let games = numbers
        .iter()
        .zip(chosen(source, pgn_version, numbers)?)
        .map(|(number, game)| DatabaseGame::read(*number, game))
        .collect();
    Ok(Response::ReadDatabaseGames { games })
}

/// The games with these numbers in a collection or, with a version, in a PGN file.
pub(in crate::ipc) fn chosen(
    source: &Path,
    pgn_version: Option<&str>,
    numbers: &[NonZeroU64],
) -> io::Result<Vec<Game>> {
    match pgn_version {
        Some(version) => listed(source, version, numbers),
        None => selected(source, numbers),
    }
}

/// The games with these numbers in one version of a PGN file, in the order of the request.
fn listed(source: &Path, version: &str, numbers: &[NonZeroU64]) -> io::Result<Vec<Game>> {
    check_numbers(numbers)?;
    numbers
        .iter()
        .zip(read_listed_pgn_games(source, version, numbers)?)
        .map(|(number, game)| {
            game.ok_or_else(|| {
                invalid(&format!(
                    "This file has no game {number}. Reopen it and select the games again."
                ))
            })
        })
        .collect()
}

fn check_numbers(numbers: &[NonZeroU64]) -> io::Result<()> {
    if numbers.is_empty() {
        return Err(invalid("Select at least one game."));
    }
    let mut seen = HashSet::new();
    if !numbers.iter().all(|number| seen.insert(number)) {
        return Err(invalid("Select each game only once."));
    }
    Ok(())
}

/// The games with these numbers in a collection, in the order of the request.
pub(super) fn selected(source: &Path, numbers: &[NonZeroU64]) -> io::Result<Vec<Game>> {
    check_numbers(numbers)?;
    let mut database = open_database(source)?;
    numbers
        .iter()
        .map(|number| {
            database
                .game(*number)
                .map_err(database_error)?
                .ok_or_else(|| {
                    invalid(&format!(
                        "This database has no game {number}. Reopen it and select the games again."
                    ))
                })
        })
        .collect()
}

fn pgn(games: &[Game]) -> io::Result<String> {
    let texts = games.iter().map(pgn_text).collect::<io::Result<Vec<_>>>()?;
    // Each text ends with a line break. The second one leaves a blank line between two games.
    Ok(texts.join("\n"))
}

fn export(games: &[Game], mut destination: PathBuf, task: &PendingWrite) -> io::Result<()> {
    file_name(&destination)?;
    if !has_extension(&destination, "pgn") {
        destination.add_extension("pgn");
    }
    let text = pgn(games)?;
    let folder = destination
        .parent()
        .ok_or_else(|| invalid("Choose a destination folder."))?;
    let staged = tempfile::Builder::new();
    #[cfg(unix)]
    let staged = {
        use std::os::unix::fs::PermissionsExt as _;
        // A temporary file is private. The player's PGN gets the permissions of any new file.
        let mut staged = staged;
        staged.permissions(std::fs::Permissions::from_mode(0o666));
        staged
    };
    // Claimed before anything is staged. The games are in memory, so quitting waits for this
    // short write and never leaves a staged file beside the destination.
    task.begin_publication()?;
    let refused = |error: io::Error| refusal(&error, &destination);
    let mut staged = staged.tempfile_in(folder).map_err(refused)?;
    staged.write_all(text.as_bytes()).map_err(refused)?;
    staged.as_file().sync_all().map_err(refused)?;
    staged
        .persist_noclobber(&destination)
        .map_err(|error| refused(error.error))?;
    Ok(())
}

/// Writes all games of a database to a new file and counts them. A damaged database leaves none.
#[cfg(any(target_os = "android", test))]
pub(in crate::ipc) fn write_pgn(source: &Path, destination: &Path) -> io::Result<u64> {
    let mut database = open_database(source)?;
    database.verify().map_err(database_error)?;
    let mut output = io::BufWriter::new(std::fs::File::create_new(destination)?);
    let mut count = 0;
    for game in database.games().map_err(database_error)? {
        if count > 0 {
            output.write_all(b"\n")?;
        }
        write_game(&game.map_err(database_error)?, &mut output)?;
        count += 1;
    }
    output.flush()?;
    Ok(count)
}

fn train(
    directory: &Path,
    games: &[Game],
    destination: &Path,
    task: &PendingWrite,
) -> io::Result<()> {
    let card = Some(CollectionCard::training());
    check_new_collection(destination)?;
    save_new(directory, games, destination, card, task)
}

pub(in crate::ipc) fn check_new_collection(destination: &Path) -> io::Result<()> {
    file_name(destination)?;
    if !has_extension(destination, "zobrist") {
        return Err(invalid("Choose a new file ending in .zobrist."));
    }
    if destination.symlink_metadata().is_ok() {
        return Err(refusal(&ErrorKind::AlreadyExists.into(), destination));
    }
    Ok(())
}

/// Writes the games to a new collection and lists it in Files, with a card if it needs one.
pub(super) fn save_new(
    directory: &Path,
    games: &[Game],
    destination: &Path,
    card: Option<CollectionCard>,
    task: &PendingWrite,
) -> io::Result<()> {
    publish_listed(directory, card, task, || {
        let refused = |error: io::Error| refusal(&error, destination);
        let mut writer = DatabaseWriter::create(destination).map_err(refused)?;
        for game in games {
            writer.push(game).map_err(refused)?;
        }
        writer.finish().map_err(refused)?;
        Ok(destination.to_owned())
    })
}

/// Runs the step that gives a new collection its name, and lists the path from its answer in Files.
pub(in crate::ipc) fn publish_listed(
    directory: &Path,
    card: Option<CollectionCard>,
    task: &PendingWrite,
    publish: impl FnOnce() -> io::Result<PathBuf>,
) -> io::Result<()> {
    // Read both lists first. A damaged one must not leave a collection that Files cannot show.
    let list = directory.join("databases.json");
    let catalog = CatalogEdit::open(directory, &list)?;
    let mut cards = library::read(directory)?;
    // Claimed before staging, as for an export.
    task.begin_publication()?;
    let destination = publish()?;
    let labelled = card.map_or(Ok(()), |card| {
        cards.insert(destination.clone(), card);
        library::publish(directory, &cards)
    });
    labelled
        .and_then(|()| catalog.update(|paths| paths.insert(destination.clone())))
        .map_err(|error| {
            io::Error::new(
                error.kind(),
                format!(
                    "The database was saved at {}. {error} Use “Open file…” to register the saved file.",
                    destination.display()
                ),
            )
        })?;
    Ok(())
}

fn has_extension(path: &Path, expected: &str) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case(expected))
}

fn invalid(reason: &str) -> io::Error {
    io::Error::new(ErrorKind::InvalidInput, reason)
}

pub(super) fn refusal(error: &io::Error, destination: &Path) -> io::Error {
    let path = destination.display();
    io::Error::new(
        error.kind(),
        if error.kind() == ErrorKind::AlreadyExists {
            format!("A file already exists at {path}. Choose a new file.")
        } else {
            format!("Could not create {path}: {error}")
        },
    )
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::{Value, json};
    use zobrist_store::Database;

    use super::*;
    use crate::ipc::{DatabaseRequest, DesktopRequest, SharedGames};

    const FIVE_GAMES: &str = r#"[White "Ada"]
[Black "Ben"]
[Result "1-0"]

1. e4 e5 1-0

[Event "Harbor Open"]
[White "Cora"]
[Black "Ada"]
[Result "0-1"]
[Annotator "Dan"]

1. d4 d5 {Main reply.} (1... Nf6 $1 {Knight out.}) 2. c4 0-1

[White "Ben"]
[Black "Cora"]
[Result "1/2-1/2"]

1. Nf3 Nf6 1/2-1/2

[White "Ada"]
[Black "Dan"]
[Result "*"]

1. c4 *

[White "Eve"]
[Black "Finn"]
[Result "*"]

1. f4 *
"#;

    const FIFTH_THEN_SECOND: &str = r#"[White "Eve"]
[Black "Finn"]
[Result "*"]

1. f4 *

[Event "Harbor Open"]
[White "Cora"]
[Black "Ada"]
[Result "0-1"]
[Annotator "Dan"]

1. d4 d5 {Main reply.} (1... Nf6 $1 {Knight out.}) 2. c4 0-1
"#;

    struct Club {
        directory: tempfile::TempDir,
        path: PathBuf,
        bytes: Vec<u8>,
    }

    impl Club {
        fn new() -> io::Result<Self> {
            let directory = tempfile::tempdir()?;
            let source = directory.path().join("Five.pgn");
            let path = directory.path().join("Club.zobrist");
            fs::write(&source, FIVE_GAMES)?;
            let import: DatabaseRequest = serde_json::from_value(
                json!({"type":"ImportDatabase","source":source,"destination":path}),
            )?;
            import.apply(directory.path(), None)?;
            let bytes = fs::read(&path)?;
            Ok(Self {
                directory,
                path,
                bytes,
            })
        }

        fn file(&self, name: &str) -> PathBuf {
            self.directory.path().join(name)
        }

        fn ask(&self, request: Value) -> io::Result<Value> {
            let request: DatabaseRequest = serde_json::from_value(request)?;
            Ok(json!(request.apply(self.directory.path(), None)?))
        }

        fn act(&self, numbers: &[u64], action: &Value) -> io::Result<Value> {
            self.ask(json!({
                "type":"UseDatabaseGames","path":self.path,"numbers":numbers,"action":action
            }))
        }

        fn files(&self) -> io::Result<Vec<String>> {
            let mut names = self
                .directory
                .path()
                .read_dir()?
                .map(|entry| Ok(entry?.file_name().to_string_lossy().into_owned()))
                .collect::<io::Result<Vec<_>>>()?;
            names.sort();
            Ok(names)
        }
    }

    #[test]
    fn copies_and_exports_the_complete_games_in_the_requested_order() -> io::Result<()> {
        let club = Club::new()?;
        assert_eq!(
            club.act(&[5, 2], &json!({"type":"Copy"}))?,
            json!({"type":"UseDatabaseGames","text":FIFTH_THEN_SECOND})
        );
        let before = club.files()?;

        // The save dialog of Linux does not add the extension.
        assert_eq!(
            club.act(
                &[5, 2],
                &json!({"type":"Export","destination":club.file("Two")})
            )?,
            json!({"type":"UseDatabaseGames","text":null})
        );
        let exported = club.file("Two.pgn");
        assert_eq!(fs::read_to_string(&exported)?, FIFTH_THEN_SECOND);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = |path| fs::metadata(path).map(|file| file.permissions().mode());
            assert_eq!(mode(exported)?, mode(club.file("Five.pgn"))?);
        }
        let mut after = before;
        after.push("Two.pgn".to_owned());
        after.sort();
        assert_eq!(club.files()?, after);
        assert_eq!(fs::read(&club.path)?, club.bytes);
        Ok(())
    }

    #[test]
    fn writes_a_whole_database_as_pgn_and_nothing_of_a_damaged_one() -> io::Result<()> {
        let club = Club::new()?;
        let source = club.file("Source.pgn");
        fs::write(&source, FIFTH_THEN_SECOND)?;
        let two = club.file("Two.zobrist");
        club.ask(json!({"type":"ImportDatabase","source":source,"destination":two}))?;
        let written = club.file("Written.pgn");
        assert_eq!(write_pgn(&two, &written)?, 2);
        assert_eq!(fs::read_to_string(&written)?, FIFTH_THEN_SECOND);

        let mut damaged = fs::read(&two)?;
        damaged[28] ^= 1;
        let copy = club.file("Damaged.zobrist");
        fs::write(&copy, damaged)?;
        let refused = club.file("Refused.pgn");
        assert_eq!(
            write_pgn(&copy, &refused).unwrap_err().to_string(),
            "damaged zobrist database"
        );
        assert!(!refused.exists());
        Ok(())
    }

    #[test]
    fn games_of_a_pgn_file_are_used_as_those_of_a_collection_until_the_file_changes()
    -> io::Result<()> {
        let club = Club::new()?;
        let pgn = club.file("Five.pgn");
        let (_, _, version) = zobrist_store::list_pgn_games(&pgn)?;
        let act = |numbers: &[u64], action: Value| {
            club.ask(json!({
                "type":"UseDatabaseGames","path":pgn,"pgn_version":version,
                "numbers":numbers,"action":action
            }))
        };
        assert_eq!(
            act(&[5, 2], json!({"type":"Copy"}))?["text"],
            FIFTH_THEN_SECOND
        );
        act(
            &[5, 2],
            json!({"type":"Export","destination":club.file("Two.pgn")}),
        )?;
        assert_eq!(fs::read_to_string(club.file("Two.pgn"))?, FIFTH_THEN_SECOND);
        let read = |path: &Path, version: Option<&str>| {
            club.ask(json!({
                "type":"ReadDatabaseGames","path":path,"pgn_version":version,"numbers":[5, 2]
            }))
        };
        assert_eq!(read(&pgn, Some(&version))?, read(&club.path, None)?);
        let training = club.file("Drill.zobrist");
        act(&[5, 2], json!({"type":"Train","destination":training}))?;
        assert_eq!(
            club.ask(json!({"type":"LibraryCards"}))?["cards"][training.to_string_lossy().as_ref()]
                ["uses"],
            json!(["Training"])
        );
        assert_eq!(fs::read_to_string(&pgn)?, FIVE_GAMES);
        for (numbers, reason) in [
            (&[][..], "Select at least one game."),
            (&[2, 2], "Select each game only once."),
            (
                &[6],
                "This file has no game 6. Reopen it and select the games again.",
            ),
        ] {
            let refused = act(numbers, json!({"type":"Copy"})).unwrap_err();
            assert_eq!(refused.to_string(), reason);
        }

        fs::write(&pgn, format!("1. b4 *\n\n{FIVE_GAMES}"))?;
        let late = club.file("Late.pgn");
        let refused = act(&[5, 2], json!({"type":"Export","destination":late})).unwrap_err();
        assert_eq!(
            refused.to_string(),
            "This file changed since the list was read. Reopen the file and choose the game again."
        );
        assert!(!late.exists());
        assert_eq!(
            read(&pgn, Some(&version)).unwrap_err().to_string(),
            refused.to_string()
        );
        Ok(())
    }

    #[test]
    fn reads_the_whole_games_in_the_requested_order() -> io::Result<()> {
        let club = Club::new()?;
        let before = club.files()?;
        let read = |numbers: &[u64]| {
            club.ask(json!({"type":"ReadDatabaseGames","path":club.path,"numbers":numbers}))
        };
        let games = read(&[5, 2])?["games"].take();
        assert_eq!(games[0]["number"], 5);
        assert_eq!(games[0]["notation"][0]["text"], "f4");
        assert_eq!(games[1]["number"], 2);
        assert_eq!(games[1]["result"], "blackWin");
        let reply = &games[1]["notation"][1];
        assert_eq!(reply["commentsAfter"], json!(["Main reply."]));
        let variation = &reply["variations"][0][0];
        assert_eq!(variation["text"], "Nf6");
        assert_eq!(variation["symbols"], json!(["!"]));
        assert_eq!(variation["commentsAfter"], json!(["Knight out."]));
        assert_eq!(
            read(&[]).unwrap_err().to_string(),
            "Select at least one game."
        );
        assert_eq!(club.files()?, before);
        assert_eq!(fs::read(&club.path)?, club.bytes);
        Ok(())
    }

    #[test]
    fn a_training_collection_keeps_its_use_and_the_same_games_after_reopening() -> io::Result<()> {
        let club = Club::new()?;
        let training = club.file("Drill.zobrist");
        club.act(&[5, 2], &json!({"type":"Train","destination":training}))?;

        assert_eq!(
            club.ask(json!({"type":"ListDatabases"}))?["entries"],
            json!([
                {"name":"Club.zobrist","path":club.path},
                {"name":"Drill.zobrist","path":training}
            ])
        );
        assert_eq!(
            club.ask(json!({"type":"LibraryCards"}))?["cards"],
            json!({
                (training.to_string_lossy()): {
                    "title":"","uses":["Training"],"favorite":false,"searches":[]
                }
            })
        );
        let read = |path: &Path| -> io::Result<Vec<Game>> {
            let mut database = Database::open(path).map_err(database_error)?;
            let games = database.games().map_err(database_error)?;
            games.map(|game| game.map_err(database_error)).collect()
        };
        let original = read(&club.path)?;
        assert_eq!(original.len(), 5);
        assert_eq!(read(&training)?, [original[4].clone(), original[1].clone()]);
        assert_eq!(fs::read(&club.path)?, club.bytes);
        Ok(())
    }

    #[test]
    fn refuses_empty_repeated_and_missing_games_before_creating_a_file() -> io::Result<()> {
        let club = Club::new()?;
        let before = club.files()?;
        let refusals: [(&[u64], &str); 3] = [
            (&[], "Select at least one game."),
            (&[2, 5, 2], "Select each game only once."),
            (
                &[5, 6],
                "This database has no game 6. Reopen it and select the games again.",
            ),
        ];
        for action in [
            json!({"type":"Copy"}),
            json!({"type":"Export","destination":club.file("Two.pgn")}),
            json!({"type":"Train","destination":club.file("Drill.zobrist")}),
        ] {
            for (numbers, reason) in refusals {
                assert_eq!(club.act(numbers, &action).unwrap_err().to_string(), reason);
            }
            assert!(club.act(&[0], &action).is_err());
        }
        assert_eq!(club.files()?, before);
        Ok(())
    }

    #[test]
    fn an_occupied_destination_keeps_its_bytes_and_registers_nothing() -> io::Result<()> {
        let club = Club::new()?;
        let list = fs::read(club.file("databases.json"))?;
        for (kind, name) in [("Export", "Mine.pgn"), ("Train", "Mine.zobrist")] {
            let occupied = club.file(name);
            fs::write(&occupied, "mine")?;
            let error = club
                .act(&[5, 2], &json!({"type":kind,"destination":occupied}))
                .unwrap_err();
            assert_eq!(error.kind(), ErrorKind::AlreadyExists);
            assert_eq!(
                error.to_string(),
                format!(
                    "A file already exists at {}. Choose a new file.",
                    occupied.display()
                )
            );
            assert_eq!(fs::read(&occupied)?, b"mine");
        }
        let source = club
            .act(&[5, 2], &json!({"type":"Train","destination":club.path}))
            .unwrap_err();
        assert_eq!(source.kind(), ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&club.path)?, club.bytes);
        assert_eq!(fs::read(club.file("databases.json"))?, list);
        assert!(!club.file("library.json").exists());
        Ok(())
    }

    #[test]
    fn a_training_collection_needs_its_extension_and_readable_lists() -> io::Result<()> {
        let club = Club::new()?;
        assert_eq!(
            club.act(
                &[5],
                &json!({"type":"Train","destination":club.file("Drill.pgn")})
            )
            .unwrap_err()
            .to_string(),
            "Choose a new file ending in .zobrist."
        );
        for list in ["library.json", "databases.json"] {
            fs::write(club.file(list), "[")?;
            assert!(
                club.act(
                    &[5],
                    &json!({"type":"Train","destination":club.file("Drill.zobrist")})
                )
                .is_err()
            );
            assert_eq!(fs::read(club.file(list))?, b"[");
            assert!(!club.file("Drill.zobrist").exists());
        }
        Ok(())
    }

    #[test]
    fn quitting_stops_a_write_that_has_not_started_and_never_waits_for_a_copy() -> io::Result<()> {
        let club = Club::new()?;
        let before = club.files()?;
        let request = |action: &Value| -> io::Result<DatabaseRequest> {
            Ok(serde_json::from_value(json!({
                "type":"UseDatabaseGames","path":club.path,"numbers":[5, 2],"action":action
            }))?)
        };
        let copy = DesktopRequest::Databases(request(&json!({"type":"Copy"}))?);
        assert!(SharedGames::default().start_write(&copy)?.is_none());
        for (kind, name) in [("Export", "Two.pgn"), ("Train", "Drill.zobrist")] {
            let action = json!({"type":kind,"destination":club.file(name)});
            let write = SharedGames::default()
                .start_write(&DesktopRequest::Databases(request(&action)?))?
                .unwrap();
            write.permission().abandon();
            assert_eq!(
                request(&action)?
                    .apply(club.directory.path(), Some(&write))
                    .unwrap_err()
                    .kind(),
                ErrorKind::Interrupted
            );
        }
        assert_eq!(club.files()?, before);
        Ok(())
    }
}
