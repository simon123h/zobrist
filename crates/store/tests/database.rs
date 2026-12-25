//! The database format as seen by a writer and a new reader.

use std::io::{Cursor, Seek, Write};
use std::num::{NonZeroU64, NonZeroUsize};
use std::path::{Path, PathBuf};
use std::process;
use std::time::{SystemTime, UNIX_EPOCH};
use std::{array, fs, io, iter};

use ruzstd::encoding::{CompressionLevel, compress_to_vec};
use shakmaty::fen::Fen;
use shakmaty::{CastlingMode, Chess, Color, EnPassantMode, KnownOutcome, Outcome, Position};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};
use zobrist_core::game::{AnnotationSymbol, Game, GameBuilder, Tag};
use zobrist_core::pgn::{self, Entry};
use zobrist_store::{
    Database, DatabaseMove, DatabaseWriter, GameColumn, GameQuery, ImportError, NameColumn,
    NameKind, NameQuery, OpenError, PendingWrite, PgnWriteConflict, PositionMatches,
    append_database_game, import_pgn, import_pgn_for_task, replace_database_game, upgrade_database,
    zip_pgns,
};
#[cfg(target_os = "linux")]
use zobrist_store::{GameKey, PgnBatch, compose_collection};

struct Directory(PathBuf);

impl Directory {
    fn new(test: &str) -> io::Result<Self> {
        let path = std::env::temp_dir().join(format!("zobrist-store-{test}-{}", process::id()));
        fs::create_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).ok();
    }
}

fn tag(name: &str, value: &str) -> Tag {
    Tag {
        name: name.to_owned(),
        value: value.to_owned(),
    }
}

fn play(builder: &mut GameBuilder, moves: &[&str]) -> Result<(), String> {
    for text in moves {
        let san = text.parse().map_err(|error| format!("{text}: {error}"))?;
        builder
            .play(san)
            .map_err(|error| format!("{text}: {error:?}"))?;
    }
    Ok(())
}

fn store(path: &Path, games: &[Game]) -> io::Result<()> {
    let mut writer = DatabaseWriter::create(path)?;
    for game in games {
        writer.push(game)?;
    }
    writer.finish()
}

/// The `u64` at this byte.
fn number(bytes: &[u8], start: usize) -> usize {
    usize::from_le_bytes(array::from_fn(|index| bytes[start + index]))
}

/// Where a part of the only segment starts.
fn part(bytes: &[u8], part: usize) -> usize {
    let segment = number(bytes, 12) + 44;
    let lengths = (0..part).map(|part| number(bytes, segment + 16 + 8 * part));
    number(bytes, segment) + lengths.sum::<usize>()
}

/// Makes the checksums of the only segment and of the state behind it fit a change.
fn seal(bytes: &mut [u8]) {
    let state = number(bytes, 12);
    let (start, end) = (part(bytes, 0), part(bytes, 5));
    let blocks = bytes[start..end].chunks(16 * 1024);
    let checksums: Vec<_> = blocks
        .flat_map(|block| crc32fast::hash(block).to_le_bytes())
        .collect();
    bytes[end..end + checksums.len()].copy_from_slice(&checksums);
    let checksum = crc32fast::hash(&checksums).to_le_bytes();
    bytes[state + 100..state + 104].copy_from_slice(&checksum);
    let checksum = crc32fast::hash(&bytes[state..]).to_le_bytes();
    bytes[24..28].copy_from_slice(&checksum);
}

/// The bytes of a collection without the time of its save and the checksums that depend on it.
fn undated(mut bytes: Vec<u8>) -> Vec<u8> {
    let state = number(&bytes, 12);
    for range in [24..28, state + 8..state + 16, state + 24..state + 28] {
        bytes[range].fill(0);
    }
    bytes
}

fn read(path: &Path) -> Result<Vec<Game>, OpenError> {
    let mut database = Database::open(path)?;
    let games: Vec<_> = database.games()?.collect::<Result<_, _>>()?;
    assert_eq!(database.game_count(), games.len() as u64);
    Ok(games)
}

#[test]
fn pages_survive_repetition_sparse_hits_and_replacement() {
    let directory = Directory::new("position-pages").unwrap();
    let path = directory.0.join("games");
    let mut repeated = GameBuilder::new(
        vec![tag("White", "Ada"), tag("Date", "2020.01.01")],
        Chess::new(),
    );
    play(&mut repeated, &["Nf3", "Nf6", "Ng1", "Ng8", "d4"]).unwrap();
    let repeated = repeated.finish(Outcome::Unknown);
    let mut target = GameBuilder::new(Vec::new(), Chess::new());
    play(&mut target, &["Nf3"]).unwrap();
    let mut other = GameBuilder::new(
        vec![tag("White", "Bob"), tag("Date", "2023.01.01")],
        Chess::new(),
    );
    play(&mut other, &["e4"]).unwrap();
    let other = other.finish(Outcome::Unknown);
    let mut writer = DatabaseWriter::create(&path).unwrap();
    for index in 0..2300 {
        let game = if index < 101 || index == 2299 {
            &repeated
        } else {
            &other
        };
        writer.push(game).unwrap();
    }
    writer.finish().unwrap();
    let original = fs::read(&path).unwrap();
    let database = Database::open(&path).unwrap();
    let sources = std::slice::from_ref(&database);
    let start_position = Chess::new();
    let first = NonZeroUsize::MIN;
    let filtered = Database::compare_position_filtered(
        sources,
        &start_position,
        None,
        Some("e4"),
        first,
        Some(&(2023..=2023)),
    )
    .unwrap();
    assert_eq!(filtered.total, 2198);
    assert_eq!(filtered.moves.len(), 1);
    assert_eq!(filtered.rows[0].row.number, 102);
    let start = Database::compare_position(sources, &start_position, None, None, first).unwrap();
    assert_eq!(start.total, 2300);
    assert_eq!(start.moves.len(), 2);
    assert_eq!(start.moves[1].san, "Nf3");
    assert_eq!(start.moves[1].cells[0].as_ref().unwrap().games, 102);
    let page = NonZeroUsize::new(2).unwrap();
    let late = Database::compare_position(sources, target.position(), None, None, page).unwrap();
    assert_eq!(late.total, 102);
    assert_eq!(late.rows.len(), 2);
    assert_eq!(late.rows[0].origins, [(0, 101)]);
    assert_eq!(late.rows[1].origins, [(0, 2300)]);
    assert_eq!(late.rows[1].ply, 1);
    assert_eq!(late.rows[1].row.white, "Ada");
    assert_eq!(late.rows[1].san.as_deref(), Some("Nf6"));
    let empty =
        Database::compare_position(sources, target.position(), None, None, NonZeroUsize::MAX)
            .unwrap();
    assert_eq!(empty.total, 102);
    assert!(empty.rows.is_empty());
    let by_year = Database::compare_position_filtered(
        sources,
        &start_position,
        None,
        None,
        first,
        Some(&(2020..=2020)),
    )
    .unwrap();
    assert_eq!(by_year.total, 102);
    assert_eq!(by_year.moves.len(), 1);
    let total = |source: &Database, position| {
        Database::compare_position(std::slice::from_ref(source), position, None, None, first)
            .unwrap()
            .total
    };
    let mut missing = GameBuilder::new(Vec::new(), Chess::new());
    play(&mut missing, &["a3"]).unwrap();
    assert_eq!(total(&database, missing.position()), 0);
    assert_eq!(
        database.clone().game(NonZeroU64::MIN).unwrap().unwrap(),
        repeated
    );
    assert_eq!(fs::read(&path).unwrap(), original);
    append_database_game(&path, &repeated).unwrap();
    let reopened = Database::open(&path).unwrap();
    assert_eq!(total(&reopened, target.position()), 103);
    assert_eq!(total(&database, target.position()), 102);
    assert_eq!(directory.0.read_dir().unwrap().count(), 1);
}

#[test]
fn a_large_collection_counts_every_game_across_its_separately_replayed_runs() {
    // One thread replays at most 8192 games of this collection at a time.
    const GAMES: u64 = 2 * 8192 + 300;
    let directory = Directory::new("replayed-runs").unwrap();
    let path = directory.0.join("games");
    let game = |moves: &[&str], result| {
        let mut builder = GameBuilder::new(Vec::new(), Chess::new());
        play(&mut builder, moves).unwrap();
        builder.finish(result)
    };
    let won = KnownOutcome::Decisive {
        winner: Color::White,
    };
    let common = game(&["e4", "e5"], won.into());
    let rare = game(&["e4", "c5"], KnownOutcome::Draw.into());
    let mut writer = DatabaseWriter::create(&path).unwrap();
    for number in 1..=GAMES {
        let rare_game = [8192, 8193, GAMES].contains(&number);
        writer
            .push(if rare_game { &rare } else { &common })
            .unwrap();
    }
    writer.finish().unwrap();

    let position = |moves: &[&str]| {
        let mut builder = GameBuilder::new(Vec::new(), Chess::new());
        play(&mut builder, moves).unwrap();
        builder.position().clone()
    };
    let indexed = Database::open(&path).unwrap();
    let mut bytes = fs::read(&path).unwrap();
    let index_end = number(&bytes, 12) - 1;
    bytes[index_end] ^= 1;
    let path = directory.0.join("damaged-index");
    fs::write(&path, bytes).unwrap();
    let scanned = Database::open(&path).unwrap();
    for mut database in [scanned, indexed] {
        let mut numbers = |moves: &[&str], page: usize| {
            let found = database
                .search_position(&position(moves), None, NonZeroUsize::new(page).unwrap())
                .unwrap();
            let numbers: Vec<_> = found.games.rows.iter().map(|row| row.number).collect();
            (found.games.total, numbers, found.moves)
        };
        let (total, rows, moves) = numbers(&["e4"], 82);
        assert_eq!(total, 16684);
        assert_eq!(rows, (8101..=8200).collect::<Vec<_>>());
        assert_eq!(
            moves,
            [
                DatabaseMove {
                    san: "e5".to_owned(),
                    games: 16681,
                    white_wins: 16681,
                    draws: 0,
                    black_wins: 0,
                },
                DatabaseMove {
                    san: "c5".to_owned(),
                    games: 3,
                    white_wins: 0,
                    draws: 3,
                    black_wins: 0,
                },
            ]
        );
        let (total, rows, _) = numbers(&["e4", "e5"], 82);
        assert_eq!(total, 16681);
        assert_eq!(rows[..91], (8101..=8191).collect::<Vec<_>>());
        assert_eq!(rows[91..], (8194..=8202).collect::<Vec<_>>());
        let (total, rows, _) = numbers(&["e4", "e5"], 167);
        assert_eq!((total, rows.len()), (16681, 81));
        assert_eq!((rows[0], rows[80]), (16603, 16683));
        let (total, rows, _) = numbers(&["e4", "c5"], 1);
        assert_eq!((total, rows), (3, vec![8192, 8193, 16684]));
    }
}

#[test]
fn a_tag_of_more_than_a_megabyte_reads_back() {
    let directory = Directory::new("long-tag").unwrap();
    let path = directory.0.join("games");
    let game = GameBuilder::new(
        vec![tag("Site", &"x".repeat(1024 * 1024 + 1))],
        Chess::new(),
    )
    .finish(Outcome::Unknown);
    // With so many games the collection has an index.
    let games = vec![game; 128];
    store(&path, &games).unwrap();
    assert_eq!(read(&path).unwrap(), games);
    let mut database = Database::open(&path).unwrap();
    let game = database.game(NonZeroU64::MIN).unwrap();
    assert_eq!(game.as_ref(), games.first());
}

#[test]
fn a_write_removes_what_a_killed_program_left_behind() {
    let directory = Directory::new("left-behind").unwrap();
    let unfinished = |name: &str| {
        let path = directory.0.join(name);
        fs::create_dir(&path).unwrap();
        fs::write(path.join("lock"), "").unwrap();
        fs::write(path.join("database"), "half a database").unwrap();
        path
    };
    let killed = unfinished(".zobrist-1-0");
    let running = unfinished(".zobrist-1-1");
    let personal = unfinished(".zobrist-games-1");
    let lock = fs::File::open(running.join("lock")).unwrap();
    lock.lock().unwrap();

    let slow = DatabaseWriter::create(&directory.0.join("slow.zobrist")).unwrap();
    store(&directory.0.join("first.zobrist"), &[]).unwrap();
    assert!(!killed.exists());
    assert!(running.join("database").exists());
    slow.finish().unwrap();

    drop(lock);
    store(&directory.0.join("second.zobrist"), &[]).unwrap();
    assert!(!running.exists());
    assert!(personal.join("database").exists());
    // The three databases and the personal folder.
    assert_eq!(directory.0.read_dir().unwrap().count(), 4);
}

#[test]
fn append_database_game_keeps_both_versions_and_indexes_the_new_line() {
    let directory = Directory::new("append").unwrap();
    let path = directory.0.join("games.zobrist");
    store(&path, &[]).unwrap();

    let start = || {
        GameBuilder::new(
            vec![tag("Event", "Club"), tag("White", "Ada")],
            Chess::new(),
        )
    };
    let mut original = start();
    play(&mut original, &["e4", "e5"]).unwrap();
    original.comment("First version".to_owned());
    let first = original.finish(Outcome::Unknown);
    let added = append_database_game(&path, &first).unwrap();
    assert_eq!(added.number, 1);
    assert!(added.sync_error.is_none());
    assert_eq!(read(&path).unwrap(), std::slice::from_ref(&first));

    let mut target = start();
    play(&mut target, &["e4", "c5"]).unwrap();
    let matches = |database: &mut Database| {
        database
            .search_position(target.position(), None, NonZeroUsize::MIN)
            .unwrap()
            .games
    };
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt as _;
        // Match the desktop's cached reader, which shares read and delete access.
        options.share_mode(1 | 4);
    }
    let mut previous = Database::from_file(options.open(&path).unwrap()).unwrap();
    assert_eq!(matches(&mut previous).total, 0);

    let mut edited = start();
    play(&mut edited, &["e4", "c5"]).unwrap();
    edited.annotate(AnnotationSymbol(1)).unwrap();
    edited.comment("New line [%cal Gg1f3] [%csl Rd4]".to_owned());
    edited.begin_variation().unwrap();
    play(&mut edited, &["e5", "Nf3"]).unwrap();
    edited.comment("Alternative".to_owned());
    edited.end_variation();
    let second = edited.finish("1-0".parse().unwrap());
    let added = append_database_game(&path, &second).unwrap();
    assert_eq!(added.number, 2);
    assert!(added.sync_error.is_none());
    assert_eq!(read(&path).unwrap(), [first, second]);

    let mut current = Database::open(&path).unwrap();
    assert_eq!(current.file_identity().unwrap(), added.file_identity);
    assert_eq!(matches(&mut current).total, 1);
    assert_eq!(matches(&mut current).rows[0].number, 2);
    assert_eq!(matches(&mut previous).total, 0);
    assert_eq!(fs::read_dir(&directory.0).unwrap().count(), 1);
}

#[test]
fn append_database_game_requires_an_existing_writable_unlocked_database() {
    let directory = Directory::new("append-refused").unwrap();
    let path = directory.0.join("games.zobrist");
    let game = GameBuilder::new(Vec::new(), Chess::new()).finish(Outcome::Unknown);
    assert_eq!(
        append_database_game(&path, &game).unwrap_err().kind(),
        io::ErrorKind::NotFound
    );
    assert!(!path.exists());

    store(&path, &[]).unwrap();
    let original = fs::read(&path).unwrap();
    let writer = fs::File::open(&path).unwrap();
    writer.try_lock().unwrap();
    assert!(append_database_game(&path, &game).is_err());
    drop(writer);
    assert_eq!(fs::read(&path).unwrap(), original);

    let permissions = fs::metadata(&path).unwrap().permissions();
    let mut read_only = permissions.clone();
    read_only.set_readonly(true);
    fs::set_permissions(&path, read_only).unwrap();
    let refused = append_database_game(&path, &game);
    fs::set_permissions(&path, permissions).unwrap();
    assert_eq!(refused.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
    assert_eq!(fs::read(&path).unwrap(), original);

    let mut damaged = original;
    damaged.pop();
    fs::write(&path, &damaged).unwrap();
    assert!(append_database_game(&path, &game).is_err());
    assert_eq!(fs::read(&path).unwrap(), damaged);
    assert_eq!(fs::read_dir(&directory.0).unwrap().count(), 1);
}

fn small_game(number: usize) -> Result<Game, String> {
    let mut game = GameBuilder::new(
        vec![tag("White", &format!("Player {number}")), tag("Round", "1")],
        Chess::new(),
    );
    play(&mut game, &["d4", "d5"])?;
    game.comment("Added".to_owned());
    Ok(game.finish(Outcome::Unknown))
}

#[test]
fn an_append_that_was_interrupted_anywhere_leaves_the_earlier_games() {
    let directory = Directory::new("interrupted").unwrap();
    let path = directory.0.join("games");
    // The last of them brings an index.
    let games: Vec<_> = (0..129).map(|number| small_game(number).unwrap()).collect();
    for held in [1, 2, 3, 127] {
        fs::remove_file(&path).ok();
        store(&path, &games[..held]).unwrap();
        let before = fs::read(&path).unwrap();
        append_database_game(&path, &games[held]).unwrap();
        let after = fs::read(&path).unwrap();
        assert!(after[28..before.len()] == before[28..]);
        // The place of the newest state is written last, so until then it is the old one.
        let mut interrupted = after.clone();
        interrupted[12..28].copy_from_slice(&before[12..28]);
        let step = (after.len() - before.len()) / 20 + 1;
        for length in (before.len()..after.len()).step_by(step) {
            fs::write(&path, &interrupted[..length]).unwrap();
            assert_eq!(read(&path).unwrap(), games[..held], "cut at byte {length}");
        }
        interrupted.resize(after.len() + 5_000, b'x');
        fs::write(&path, interrupted).unwrap();
        assert_eq!(read(&path).unwrap(), games[..held]);

        // The next append removes what the interrupted one left.
        append_database_game(&path, &games[held]).unwrap();
        assert!(undated(fs::read(&path).unwrap()) == undated(after));
        assert_eq!(read(&path).unwrap(), games[..=held]);
    }
}

#[test]
fn a_changed_byte_after_games_were_added_never_changes_a_game() {
    let directory = Directory::new("grown-damage").unwrap();
    let path = directory.0.join("games");
    let games: Vec<_> = (0..6).map(|number| small_game(number).unwrap()).collect();
    store(&path, &games[..2]).unwrap();
    for game in &games[2..] {
        append_database_game(&path, game).unwrap();
    }
    let bytes = fs::read(&path).unwrap();
    let mut changed = bytes.clone();
    let mut refused = 0;
    for offset in 0..bytes.len() {
        changed[offset] ^= 1;
        fs::write(&path, &changed).unwrap();
        // Only bytes that a later append has superseded may change unnoticed.
        match read(&path) {
            Ok(found) => assert!(found == games, "changed byte {offset}"),
            Err(_) => refused += 1,
        }
        changed[offset] ^= 1;
    }
    assert!(refused > 400, "{refused} changes were refused");
    // An impossible number of tag values, with a checksum that fits.
    let state = number(&bytes, 12);
    changed[state + 28..state + 36].copy_from_slice(&u64::MAX.to_le_bytes());
    let checksum = crc32fast::hash(&changed[state..]).to_le_bytes();
    changed[24..28].copy_from_slice(&checksum);
    fs::write(&path, &changed).unwrap();
    assert!(matches!(Database::open(&path), Err(OpenError::Damaged)));
    for length in [state, bytes.len() - 1] {
        fs::write(&path, &bytes[..length]).unwrap();
        assert!(matches!(Database::open(&path), Err(OpenError::Damaged)));
        assert!(append_database_game(&path, &games[1]).is_err());
        assert_eq!(fs::metadata(&path).unwrap().len(), length as u64);
    }
}

#[test]
fn a_collection_is_written_again_when_its_old_bytes_must_go_or_stay() {
    let directory = Directory::new("written-again").unwrap();
    let path = directory.0.join("games");
    let mut games: Vec<_> = (0..3).map(|number| small_game(number).unwrap()).collect();
    store(&path, &games[..1]).unwrap();
    let identity = || Database::open(&path).unwrap().file_identity().unwrap();
    let first = identity();
    append_database_game(&path, &games[1]).unwrap();
    assert_eq!(identity(), first);

    // A second name of the file keeps its games.
    let copy = directory.0.join("copy");
    fs::hard_link(&path, &copy).unwrap();
    let added = append_database_game(&path, &games[2]).unwrap();
    assert_eq!(read(&path).unwrap(), games);
    assert_ne!(added.file_identity, first);
    assert_eq!(identity(), added.file_identity);
    assert_eq!(read(&copy).unwrap(), games[..2]);

    // The first long game is written twice, which leaves too many superseded bytes.
    for expected in [false, false, true] {
        let before = identity();
        let mut long = GameBuilder::new(Vec::new(), Chess::new());
        long.comment("9876543210".repeat(300_000));
        games.push(long.finish(Outcome::Unknown));
        append_database_game(&path, games.last().unwrap()).unwrap();
        assert_eq!(identity() != before, expected);
        assert_eq!(read(&path).unwrap(), games);
    }
    assert!(fs::metadata(&path).unwrap().len() < 9_100_000);

    let before = fs::metadata(&path).unwrap();
    let mut read_only = before.permissions();
    read_only.set_readonly(true);
    fs::set_permissions(&path, read_only).unwrap();
    let refused = append_database_game(&path, &games[1]).unwrap_err();
    assert_eq!(refused.kind(), io::ErrorKind::PermissionDenied);
    fs::set_permissions(&path, before.permissions()).unwrap();
    let lock = fs::File::open(&path).unwrap();
    lock.try_lock().unwrap();
    assert!(append_database_game(&path, &games[1]).is_err());
    assert_eq!(fs::metadata(&path).unwrap().len(), before.len());
}

fn one_based(place: usize) -> NonZeroU64 {
    NonZeroU64::MIN.saturating_add(place as u64)
}

#[test]
fn a_replaced_game_keeps_its_number_and_leaves_the_others_alone() {
    let directory = Directory::new("replace").unwrap();
    let path = directory.0.join("games");
    let mut games: Vec<_> = (0..5).map(|number| small_game(number).unwrap()).collect();
    store(&path, &games[..3]).unwrap();
    append_database_game(&path, &games[3]).unwrap();
    append_database_game(&path, &games[4]).unwrap();
    let mut longer = GameBuilder::new(
        vec![tag("White", "Ada"), tag("Opening", "QG")],
        Chess::new(),
    );
    play(&mut longer, &["d4", "d5", "c4"]).unwrap();
    longer.begin_variation().unwrap();
    play(&mut longer, &["Nf3"]).unwrap();
    longer.end_variation();
    let shorter = GameBuilder::new(Vec::new(), Chess::new()).finish(Outcome::Unknown);
    let longer = longer.finish("1-0".parse().unwrap());
    for place in [4, 0, 2] {
        for game in [&longer, &shorter, &longer] {
            replace_database_game(&path, one_based(place), game, &games[place]).unwrap();
            games[place] = game.clone();
            assert_eq!(read(&path).unwrap(), games);
        }
    }
    let mut database = Database::open(&path).unwrap();
    let players = |name: &str| GameQuery {
        players: vec![name.to_owned()],
        ..GameQuery::default()
    };
    assert_eq!(database.query(&players("ada"), None).unwrap().total, 3);
    assert_eq!(database.query(&players("player"), None).unwrap().total, 2);
    database.verify().unwrap();
    let saves: Vec<_> = database.saves().map(|save| save.unwrap().1).collect();
    assert_eq!(saves, [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 4, 3]);
    assert_eq!(fs::read_dir(&directory.0).unwrap().count(), 1);
}

#[test]
fn a_game_is_replaced_only_while_the_collection_holds_the_one_that_was_opened() {
    let directory = Directory::new("replace-changed").unwrap();
    let path = directory.0.join("games");
    let games: Vec<_> = (0..4).map(|number| small_game(number).unwrap()).collect();
    store(&path, &games[..3]).unwrap();
    let before = fs::read(&path).unwrap();
    // Another game at this number, one more game than there are, and no game at all.
    for (place, held) in [(0, 1), (3, 2), (usize::MAX - 1, 0)] {
        let refused =
            replace_database_game(&path, one_based(place), &games[3], &games[held]).unwrap_err();
        assert_eq!(
            PgnWriteConflict::from_io_error(&refused),
            Some(PgnWriteConflict::GameChanged)
        );
        assert!(fs::read(&path).unwrap() == before);
    }
    assert_eq!(fs::read_dir(&directory.0).unwrap().count(), 1);
}

#[test]
fn a_refused_or_interrupted_replacement_leaves_the_earlier_games() {
    let directory = Directory::new("replace-refused").unwrap();
    let path = directory.0.join("games");
    let games: Vec<_> = (0..150).map(|number| small_game(number).unwrap()).collect();
    let other = small_game(777).unwrap();
    let replace = || replace_database_game(&path, one_based(40), &other, &games[40]);
    assert_eq!(replace().unwrap_err().kind(), io::ErrorKind::NotFound);
    store(&path, &games).unwrap();
    let before = fs::read(&path).unwrap();

    let lock = fs::File::open(&path).unwrap();
    lock.try_lock().unwrap();
    assert!(replace().is_err());
    drop(lock);
    let permissions = fs::metadata(&path).unwrap().permissions();
    let mut read_only = permissions.clone();
    read_only.set_readonly(true);
    fs::set_permissions(&path, read_only).unwrap();
    let refused = replace().unwrap_err();
    fs::set_permissions(&path, permissions).unwrap();
    assert_eq!(refused.kind(), io::ErrorKind::PermissionDenied);
    assert!(fs::read(&path).unwrap() == before);

    replace().unwrap();
    let after = fs::read(&path).unwrap();
    assert!(after[28..before.len()] == before[28..]);
    // The place of the newest state is written last, so until then it is the old one.
    let mut interrupted = after.clone();
    interrupted[12..28].copy_from_slice(&before[12..28]);
    for length in (before.len()..after.len()).step_by((after.len() - before.len()) / 20 + 1) {
        fs::write(&path, &interrupted[..length]).unwrap();
        assert_eq!(read(&path).unwrap(), games, "cut at byte {length}");
    }
    replace().unwrap();
    assert_eq!(read(&path).unwrap()[40], other);
    assert_eq!(fs::read_dir(&directory.0).unwrap().count(), 1);
}

#[test]
fn a_replacement_writes_the_file_again_when_its_old_bytes_must_go_or_stay() {
    let directory = Directory::new("replace-again").unwrap();
    let path = directory.0.join("games");
    let mut games: Vec<_> = (0..3).map(|number| small_game(number).unwrap()).collect();
    let mut long = GameBuilder::new(Vec::new(), Chess::new());
    long.comment("9876543210".repeat(300_000));
    games.push(long.finish(Outcome::Unknown));
    store(&path, &games).unwrap();
    let length = fs::metadata(&path).unwrap().len();
    // Writing the long game behind itself would leave too many superseded bytes.
    let other = small_game(4).unwrap();
    replace_database_game(&path, one_based(1), &other, &games[1]).unwrap();
    games[1] = other;
    assert_eq!(read(&path).unwrap(), games);
    assert!(fs::metadata(&path).unwrap().len() < length + 200);

    // A second name of the file keeps its games.
    let copy = directory.0.join("copy");
    fs::hard_link(&path, &copy).unwrap();
    let other = small_game(5).unwrap();
    replace_database_game(&path, one_based(0), &other, &games[0]).unwrap();
    assert_eq!(read(&copy).unwrap(), games);
    games[0] = other;
    assert_eq!(read(&path).unwrap(), games);
    assert_eq!(fs::read_dir(&directory.0).unwrap().count(), 2);
}

#[test]
fn no_game_is_lost_when_several_writers_replace_a_collection_at_once() {
    let directory = Directory::new("several-writers").unwrap();
    let path = directory.0.join("games");
    let game = small_game(0).unwrap();
    store(&path, std::slice::from_ref(&game)).unwrap();
    let mut games = 1;
    for round in 0..20 {
        // With a second name the file must be replaced.
        let copy = directory.0.join(format!("copy {round}"));
        fs::hard_link(&path, &copy).unwrap();
        std::thread::scope(|scope| {
            let append = || append_database_game(&path, &game).is_ok();
            let writers = [(); 4].map(|()| scope.spawn(append));
            for writer in writers {
                games += u64::from(writer.join().unwrap());
            }
        });
        assert_eq!(Database::open(&path).unwrap().game_count(), games);
    }
    assert!(games > 20, "{games} games");
    // The collection and its copies.
    assert_eq!(directory.0.read_dir().unwrap().count(), 21);
}

#[test]
fn a_collection_remembers_when_it_was_saved() {
    let directory = Directory::new("saves").unwrap();
    let path = directory.0.join("games");
    let now = || {
        let time = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        u64::try_from(time.as_millis()).unwrap()
    };
    let before = now();
    store(&path, &[]).unwrap();
    for number in 0..3 {
        append_database_game(&path, &small_game(number).unwrap()).unwrap();
    }
    let saves = || {
        let database = Database::open(&path).unwrap();
        database.saves().collect::<Result<Vec<_>, _>>().unwrap()
    };
    let earlier = saves();
    let games: Vec<_> = earlier.iter().map(|(_, games)| *games).collect();
    assert_eq!(games, [3, 2, 1, 0]);
    let times = earlier.iter().rev().map(|(time, _)| *time);
    let times = iter::once(before).chain(times).chain([now()]);
    assert!(times.is_sorted());

    // A second name makes the next append write a new file, which keeps the list.
    fs::hard_link(&path, directory.0.join("copy")).unwrap();
    append_database_game(&path, &small_game(3).unwrap()).unwrap();
    let saves = saves();
    assert_eq!(saves[0].1, 4);
    assert_eq!(saves[1..], earlier);
}

#[test]
fn comments_on_adjacent_moves_keep_their_owners_in_a_database() {
    let directory = Directory::new("before-comment").unwrap();
    let path = directory.0.join("game.zobrist");
    let mut games = Vec::new();
    let pgn = b"1. e4 {Centre} {[%zobrist before] Reply?} 1... c5 {Sicilian} *";
    pgn::read_games(pgn.as_slice(), |entry| {
        if let Entry::Game { game, problem, .. } = entry {
            assert_eq!(problem, None);
            games.push(*game);
        }
    })
    .unwrap();
    store(&path, &games).unwrap();
    let reopened = read(&path).unwrap();
    let mut line = reopened[0].steps();
    assert_eq!(line.next().unwrap().node().comments_after(), ["Centre"]);
    let reply = line.next().unwrap();
    assert_eq!(reply.node().comments_before(), ["Reply?"]);
    assert_eq!(reply.node().comments_after(), ["Sicilian"]);
    assert_eq!(reopened, games);
}

#[test]
fn both_versions_of_the_fixture_read_as_two_games_and_rebuild_byte_for_byte() {
    let start = |round, white, black, result| {
        GameBuilder::new(
            vec![
                tag("Event", "Example"),
                tag("Site", "?"),
                tag("Date", "2024.01.01"),
                tag("Round", round),
                tag("White", white),
                tag("Black", black),
                tag("Result", result),
            ],
            Chess::default(),
        )
    };
    let mut first = start("1", "Alpha", "Beta", "1-0");
    play(&mut first, &["e4", "e5", "Qh5", "Nc6", "Bc4", "Nf6"]).unwrap();
    first.annotate(AnnotationSymbol(4)).unwrap();
    first.comment("Overlooks the mate.".to_owned());
    first.begin_variation().unwrap();
    play(&mut first, &["g6", "Qf3"]).unwrap();
    first.end_variation();
    play(&mut first, &["Qxf7#"]).unwrap();

    let mut second = start("2", "Gamma", "Delta", "0-1");
    play(&mut second, &["f3", "e5", "g4", "Qh4#"]).unwrap();
    let expected = [
        first.finish("1-0".parse().unwrap()),
        second.finish("0-1".parse().unwrap()),
    ];
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let fixture = fixtures.join("clean.zobrist");
    assert_eq!(read(&fixture).unwrap(), expected);
    let directory = Directory::new("fixture").unwrap();
    let path = directory.0.join("games");
    store(&path, &expected).unwrap();
    let fixture = undated(fs::read(fixture).unwrap());
    assert_eq!(undated(fs::read(path).unwrap()), fixture);

    let path = directory.0.join("version-1");
    fs::copy(fixtures.join("version-1.zobrist"), &path).unwrap();
    upgrade_database(&path, &PendingWrite::default()).unwrap();
    assert_eq!(undated(fs::read(path).unwrap()), fixture);
}

#[test]
fn comparison_keeps_original_numbers_and_groups_only_matching_games_between_sources() {
    let directory = Directory::new("compare").unwrap();
    let game = |round: &str, moves: &[&str]| {
        let mut builder = GameBuilder::new(
            vec![
                tag("White", "Ada"),
                tag("Black", "Bea"),
                tag("Round", round),
            ],
            Chess::new(),
        );
        play(&mut builder, moves).unwrap();
        builder.finish(Outcome::Unknown)
    };
    let first = directory.0.join("first");
    let second = directory.0.join("second");
    let repeated = game("1", &["e4", "e5", "Nf3"]);
    store(
        &first,
        &[repeated.clone(), repeated.clone(), game("2", &["e4"])],
    )
    .unwrap();
    store(
        &second,
        &[
            game("1", &["d4"]),
            repeated,
            game("1", &["e4", "e5", "Nc3"]),
            game("3", &["e4", "e5", "Nf3"]),
            game("4", &["e4", "c5"]),
        ],
    )
    .unwrap();
    let sources = [
        Database::open(&first).unwrap(),
        Database::open(&second).unwrap(),
    ];
    let mut board = GameBuilder::new(Vec::new(), Chess::new());
    play(&mut board, &["e4"]).unwrap();
    let search = |source, san| {
        Database::compare_position(&sources, board.position(), source, san, NonZeroUsize::MIN)
            .unwrap()
    };
    let all = search(None, None);
    assert_eq!(all.total, 6);
    assert_eq!(all.rows[0].origins, [(0, 1), (1, 2)]);
    assert_eq!(all.rows[0].ply, 1);
    assert_eq!(all.rows[0].san.as_deref(), Some("e5"));
    assert_eq!(all.rows[1].origins, [(0, 2)]);
    assert_eq!(all.rows[2].san, None);
    assert_eq!(all.rows[3].origins, [(1, 3)]);
    assert_eq!(all.rows[4].origins, [(1, 4)]);
    assert_eq!(all.rows[5].origins, [(1, 5)]);
    assert_eq!(all.moves[0].san, "e5");
    assert_eq!(all.moves[0].cells[0].as_ref().unwrap().games, 2);
    assert_eq!(all.moves[0].cells[1].as_ref().unwrap().games, 3);
    assert_eq!(all.moves[1].san, "c5");
    assert_eq!(all.moves[1].cells[0], None);
    assert_eq!(search(None, Some("e5")).total, 4);
    let selected = search(Some(1), Some("e5"));
    assert_eq!(selected.total, 3);
    assert_eq!(selected.moves, all.moves);
    assert_eq!(selected.rows[0].row.number, 2);
    assert_eq!(selected.rows[0].origins, [(1, 2), (0, 1)]);
    assert_eq!(search(Some(0), None).total, 3);
}

#[test]
fn comparison_pages_after_grouping_and_keeps_unidentified_games_separate() {
    let directory = Directory::new("compare-page").unwrap();
    let first = directory.0.join("first");
    let second = directory.0.join("second");
    let anonymous = GameBuilder::new(Vec::new(), Chess::new()).finish(Outcome::Unknown);
    let mut games = vec![anonymous.clone()];
    for round in 1..=100 {
        let mut builder = GameBuilder::new(
            vec![
                tag("White", "Ada"),
                tag("Black", "Bea"),
                tag("Round", &round.to_string()),
            ],
            Chess::new(),
        );
        play(&mut builder, &["Nf3", "Nf6", "Ng1", "Ng8", "e4"]).unwrap();
        games.push(builder.finish(Outcome::Unknown));
    }
    store(&first, &games).unwrap();
    games.reverse();
    store(&second, &games).unwrap();
    let sources = [
        Database::open(&first).unwrap(),
        Database::open(&second).unwrap(),
    ];
    let page = Database::compare_position(
        &sources,
        &Chess::new(),
        None,
        None,
        NonZeroUsize::new(2).unwrap(),
    )
    .unwrap();
    assert_eq!(page.total, 102);
    assert_eq!(page.rows.len(), 2);
    assert_eq!(page.rows[0].origins, [(0, 101), (1, 1)]);
    assert_eq!(page.rows[0].ply, 0);
    assert_eq!(page.rows[0].san.as_deref(), Some("Nf3"));
    assert_eq!(page.rows[1].origins, [(1, 101)]);
    assert_eq!(page.rows[1].san, None);
    let scoped =
        Database::compare_position(&sources, &Chess::new(), Some(0), None, NonZeroUsize::MIN)
            .unwrap();
    assert_eq!(scoped.total, 101);
    assert_eq!(scoped.rows.len(), 100);
    assert_eq!(scoped.rows[99].origins, [(0, 100), (1, 2)]);
    assert_eq!(scoped.moves, page.moves);
}

fn continuations(matches: &PositionMatches) -> Vec<(&str, usize)> {
    matches
        .moves
        .iter()
        .map(|row| (row.san.as_str(), row.games))
        .collect()
}

#[test]
fn position_search_counts_transposed_main_lines_and_excludes_variations() {
    let directory = Directory::new("position-transposed").unwrap();
    let path = directory.0.join("games");
    let source = directory.0.join("games.pgn");
    fs::write(
        &source,
        concat!(
            "[Event \"A\"]\n\n1. Nf3 Nf6 2. g3 g6 3. Bg2 *\n\n",
            "[Event \"B\"]\n\n1. g3 Nf6 2. Nf3 g6 3. d4 *\n\n",
            "[Event \"C\"]\n\n1. e4 (1. Nf3 Nf6 2. g3 g6 3. c4) e5 *\n",
        ),
    )
    .unwrap();
    let report = import_pgn(&source, &path, |_| Ok(())).unwrap();
    assert_eq!(
        (report.games, report.variations, report.problems),
        (3, 1, 0)
    );
    let mut database = Database::open(&path).unwrap();
    let mut board = GameBuilder::new(Vec::new(), Chess::new());
    play(&mut board, &["Nf3", "Nf6", "g3", "g6"]).unwrap();
    for _ in 0..2 {
        let matches = database
            .search_position(board.position(), None, NonZeroUsize::MIN)
            .unwrap();
        assert_eq!(matches.games.total, 2);
        assert_eq!(continuations(&matches), [("Bg2", 1), ("d4", 1)]);
    }
    play(&mut board, &["c4"]).unwrap();
    let empty = database
        .search_position(board.position(), None, NonZeroUsize::MIN)
        .unwrap();
    assert_eq!(empty.games.total, 0);
    assert_eq!(empty.moves, []);
}

#[test]
fn position_search_counts_the_first_continuation_and_keeps_final_positions_in_games() {
    let directory = Directory::new("position").unwrap();
    let path = directory.0.join("games");
    let source = directory.0.join("games.pgn");
    fs::write(
        &source,
        concat!(
            "[White \"First\"]\n\n1. e4 e5 (1... c5 2. Nf3) 1-0\n\n",
            "[White \"Second\"]\n\n1. d4 d5 0-1\n\n",
            "[White \"Third\"]\n\n1. e4 1/2-1/2\n\n",
            "[White \"Fourth\"]\n\n1. Nf3 Nf6 2. Ng1 Ng8 3. e4 e5 *\n\n",
            "[White \"Fifth\"]\n\n*\n",
        ),
    )
    .unwrap();
    import_pgn(&source, &path, |_| Ok(())).unwrap();
    let original = fs::read(&path).unwrap();
    let mut database = Database::open(&path).unwrap();
    let first = NonZeroUsize::MIN;
    let start = database
        .search_position(&Chess::new(), None, first)
        .unwrap();
    assert_eq!(start.games.total, 5);
    assert_eq!(
        start.moves,
        [
            DatabaseMove {
                san: "e4".to_owned(),
                games: 2,
                white_wins: 1,
                draws: 1,
                black_wins: 0
            },
            DatabaseMove {
                san: "Nf3".to_owned(),
                games: 1,
                white_wins: 0,
                draws: 0,
                black_wins: 0
            },
            DatabaseMove {
                san: "d4".to_owned(),
                games: 1,
                white_wins: 0,
                draws: 0,
                black_wins: 1
            },
        ]
    );
    let selected = database
        .search_position(&Chess::new(), Some("e4"), first)
        .unwrap();
    assert_eq!(selected.moves, start.moves);
    assert_eq!(selected.games.total, 2);
    assert_eq!(
        selected
            .games
            .rows
            .iter()
            .map(|row| (row.number, row.white.as_str()))
            .collect::<Vec<_>>(),
        [(1, "First"), (3, "Third")]
    );
    let mut board = GameBuilder::new(Vec::new(), Chess::new());
    play(&mut board, &["e4"]).unwrap();
    let after = database
        .search_position(board.position(), None, first)
        .unwrap();
    assert_eq!(after.games.total, 3);
    assert_eq!(
        after.moves,
        [DatabaseMove {
            san: "e5".to_owned(),
            games: 2,
            white_wins: 1,
            draws: 0,
            black_wins: 0
        }]
    );
    assert_eq!(
        database
            .search_position(board.position(), Some("e5"), first)
            .unwrap()
            .games
            .total,
        2
    );
    play(&mut board, &["c5"]).unwrap();
    let none = database
        .search_position(board.position(), None, first)
        .unwrap();
    assert_eq!(none.games.total, 0);
    assert_eq!(none.moves, []);
    assert_eq!(fs::read(path).unwrap(), original);
}

#[test]
fn position_search_matches_transpositions_and_stored_starts_and_preserves_numbers_across_pages() {
    let directory = Directory::new("position-page").unwrap();
    let path = directory.0.join("games");
    let mut board = GameBuilder::new(Vec::new(), Chess::new());
    play(&mut board, &["d4", "Nf6", "Nf3", "d5"]).unwrap();
    let mut stored = GameBuilder::new(Vec::new(), board.position().clone());
    play(&mut stored, &["c4"]).unwrap();
    let mut other_order = GameBuilder::new(Vec::new(), Chess::new());
    play(&mut other_order, &["Nf3", "d5", "d4", "Nf6", "c4"]).unwrap();
    let mut games = vec![other_order.finish(Outcome::Unknown); 100];
    games.push(GameBuilder::new(Vec::new(), Chess::new()).finish(Outcome::Unknown));
    games.push(stored.finish(Outcome::Unknown));
    store(&path, &games).unwrap();
    let mut database = Database::open(&path).unwrap();
    let first = database
        .search_position(board.position(), None, NonZeroUsize::MIN)
        .unwrap();
    assert_eq!(first.games.total, 101);
    assert_eq!(first.games.rows.len(), 100);
    assert_eq!(first.moves[0].games, 101);
    let next = database
        .search_position(board.position(), Some("c4"), NonZeroUsize::new(2).unwrap())
        .unwrap();
    assert_eq!(next.games.total, 101);
    assert_eq!(next.games.rows.len(), 1);
    assert_eq!(next.games.rows[0].number, 102);
}

#[test]
fn year_filters_page_only_matching_dates_without_narrowing_the_position_index() {
    let directory = Directory::new("position-years").unwrap();
    let path = directory.0.join("games");
    let mut games = Vec::new();
    for round in 1..=101 {
        for (date, reply) in [("2018.12.31", "c5"), ("2021.??.??", "e5")] {
            let mut builder = GameBuilder::new(
                vec![tag("Date", date), tag("White", &format!("White {round}"))],
                Chess::new(),
            );
            play(&mut builder, &["e4", reply]).unwrap();
            games.push(builder.finish(Outcome::Unknown));
        }
    }
    store(&path, &games).unwrap();
    let sources = [Database::open(&path).unwrap()];
    let mut board = GameBuilder::new(Vec::new(), Chess::new());
    play(&mut board, &["e4"]).unwrap();
    for san in [None, None, Some("e5")] {
        let matches = Database::compare_position_filtered(
            &sources,
            board.position(),
            None,
            san,
            NonZeroUsize::new(2).unwrap(),
            Some(&(2021..=2021)),
        )
        .unwrap();
        assert_eq!(matches.total, 101);
        assert_eq!(matches.rows.len(), 1);
        assert_eq!(matches.rows[0].row.number, 202);
        assert_eq!(matches.rows[0].row.white, "White 101");
        assert_eq!(matches.rows[0].ply, 1);
        assert_eq!(matches.moves.len(), 1);
        assert_eq!(matches.moves[0].san, "e5");
        assert_eq!(matches.moves[0].cells[0].as_ref().unwrap().games, 101);
    }
    play(&mut board, &["c5"]).unwrap();
    let all = Database::compare_position(&sources, board.position(), None, None, NonZeroUsize::MIN)
        .unwrap();
    assert_eq!(all.total, 101);
    assert_eq!(all.rows[0].row.number, 1);
    assert_eq!(all.rows[0].ply, 2);
}

#[test]
fn position_search_distinguishes_castling_and_legal_en_passant_and_shows_mate() {
    let directory = Directory::new("position-rights").unwrap();
    let path = directory.0.join("games");
    let position = |text: &str| {
        text.parse::<Fen>()
            .unwrap()
            .into_position::<Chess>(CastlingMode::Standard)
            .unwrap()
    };
    let with_rights = position("4k3/8/8/3pP3/8/8/8/4K2R w K d6 0 2");
    let mut capture = GameBuilder::new(Vec::new(), with_rights.clone());
    play(&mut capture, &["exd6"]).unwrap();
    store(&path, &[capture.finish(Outcome::Unknown)]).unwrap();
    let mut database = Database::open(&path).unwrap();
    let first = NonZeroUsize::MIN;
    for target in [with_rights, position("4k3/8/8/3pP3/8/8/8/4K2R w K d6 0 80")] {
        let matches = database.search_position(&target, None, first).unwrap();
        assert_eq!(matches.games.total, 1);
        assert_eq!(continuations(&matches), [("exd6", 1)]);
    }
    for different in [
        "4k3/8/8/3pP3/8/8/8/4K2R w - d6 0 2",
        "4k3/8/8/3pP3/8/8/8/4K2R w K - 0 2",
    ] {
        assert_eq!(
            database
                .search_position(&position(different), None, first)
                .unwrap()
                .games
                .total,
            0
        );
    }
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/clean.zobrist");
    let mut file = fs::File::open(fixture).unwrap();
    file.seek(io::SeekFrom::End(0)).unwrap();
    let mut database = Database::from_file(file).unwrap();
    let mut board = GameBuilder::new(Vec::new(), Chess::new());
    play(&mut board, &["f3", "e5", "g4"]).unwrap();
    let mate = database
        .search_position(board.position(), None, first)
        .unwrap();
    assert_eq!(continuations(&mate), [("Qh4#", 1)]);
    play(&mut board, &["Qh4#"]).unwrap();
    let end = database
        .search_position(board.position(), None, first)
        .unwrap();
    assert_eq!(end.games.total, 1);
    assert_eq!(end.moves, []);
}

#[test]
fn indexed_position_ignores_en_passant_when_the_capturing_pawn_is_pinned() {
    let directory = Directory::new("position-pinned").unwrap();
    let path = directory.0.join("games");
    let position = |fen: &str| {
        fen.parse::<Fen>()
            .unwrap()
            .into_position::<Chess>(CastlingMode::Standard)
            .unwrap()
    };
    let start = position("k3r3/3p4/8/4P3/8/8/8/4K3 b - - 0 1");
    let mut game = GameBuilder::new(Vec::new(), start.clone());
    play(&mut game, &["d5", "Kd2"]).unwrap();
    store(&path, &[game.finish(Outcome::Unknown)]).unwrap();
    let mut database = Database::open(&path).unwrap();
    database
        .search_position(&start, None, NonZeroUsize::MIN)
        .unwrap();
    let without_capture = position("k3r3/8/8/3pP3/8/8/8/4K3 w - - 12 32");
    let matches = database
        .search_position(&without_capture, None, NonZeroUsize::MIN)
        .unwrap();
    assert_eq!(matches.games.total, 1);
    assert_eq!(continuations(&matches), [("Kd2", 1)]);
    let black = position("k3r3/8/8/3pP3/8/8/8/4K3 b - - 0 2");
    let other_turn = database
        .search_position(&black, None, NonZeroUsize::MIN)
        .unwrap();
    assert_eq!(other_turn.games.total, 0);
}

#[test]
fn indexed_position_pages_match_exhaustive_comparisons_across_sources() {
    let directory = Directory::new("position-index").unwrap();
    let first = directory.0.join("first");
    let second = directory.0.join("second");
    let mut targets = Vec::new();
    let mut game = |start: Chess, moves: &[&str]| {
        let mut builder = GameBuilder::new(vec![tag("White", "Ada"), tag("Black", "Bea")], start);
        targets.push(builder.position().clone());
        for san in moves {
            play(&mut builder, &[san]).unwrap();
            targets.push(builder.position().clone());
        }
        builder.comment("Kept in this source".to_owned());
        builder.finish(Outcome::Unknown)
    };
    let repeated = game(
        Chess::new(),
        &["Nf3", "Nf6", "Ng1", "Ng8", "d4", "d5", "--"],
    );
    let castle = game(
        Chess::new(),
        &[
            "e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "O-O", "Be7", "Re1", "b5", "Bb3",
            "d6", "c3", "O-O",
        ],
    );
    let capture = game(Chess::new(), &["e4", "a6", "e5", "d5", "exd6", "cxd6"]);
    let promotion = game(
        "4k3/P7/8/8/8/8/8/4K3 w - - 0 1"
            .parse::<Fen>()
            .unwrap()
            .into_position(CastlingMode::Standard)
            .unwrap(),
        &["a8=Q+"],
    );
    let mut games = vec![repeated; 137];
    games[20] = promotion.clone();
    games[24] = capture.clone();
    games[121] = castle.clone();
    games[136] = capture.clone();
    store(&first, &games).unwrap();
    store(&second, &[capture, castle, promotion]).unwrap();
    let open = || {
        [
            Database::open(&first).unwrap(),
            Database::open(&second).unwrap(),
        ]
    };
    let sources = open();
    let page = NonZeroUsize::MIN;
    std::thread::scope(|scope| {
        let mut other = sources[0].clone();
        let last = targets.last().unwrap();
        let reader = scope.spawn(move || other.search_position(last, None, page).unwrap());
        let start = Database::compare_position(&sources, &Chess::new(), None, None, page).unwrap();
        assert_eq!(start.total, 136);
        assert_eq!(reader.join().unwrap().games.rows[0].number, 21);
    });
    for target in &targets {
        // A newly opened source collects candidates while exhaustively replaying every game.
        let exhaustive = Database::compare_position(&open(), target, None, None, page).unwrap();
        let indexed = Database::compare_position(&sources, target, None, None, page).unwrap();
        assert_eq!(indexed.moves, exhaustive.moves);
        assert_eq!(indexed.total, exhaustive.total);
        assert_eq!(indexed.rows.len(), exhaustive.rows.len());
        for (found, expected) in indexed.rows.iter().zip(&exhaustive.rows) {
            assert_eq!(found.row, expected.row);
            assert_eq!(found.origins, expected.origins);
            assert_eq!(found.ply, expected.ply);
            assert_eq!(found.san, expected.san);
        }
    }
    let late = Database::compare_position(
        &sources,
        &Chess::new(),
        None,
        Some("Nf3"),
        NonZeroUsize::new(2).unwrap(),
    )
    .unwrap();
    assert_eq!(late.total, 133);
    assert_eq!(late.rows[0].origins, [(0, 103)]);
    assert_eq!(late.rows.last().unwrap().origins, [(0, 136)]);
    assert_eq!(directory.0.read_dir().unwrap().count(), 2);
}

#[test]
fn imports_only_the_nested_pgn_without_extracting_or_overwriting_files() {
    let directory = Directory::new("zip-import").unwrap();
    let source = directory.0.join("Weekly.ZIP");
    let destination = directory.0.join("Weekly.zobrist");
    let archive = zip_games(
        CompressionMethod::Deflated,
        &[
            ("Notes.txt", "1. d4 d5 *"),
            (
                "Rounds/Weekly.PGN",
                "[White \"Alpha\"]\n\n1. e4 e5 1-0\n\n[White \"Beta\"]\n\n1. Nf3 *",
            ),
        ],
    )
    .unwrap();
    fs::write(&source, &archive).unwrap();
    assert_eq!(zip_pgns(&source).unwrap()[0].0, "Rounds/Weekly.PGN");
    let report = import_pgn(&source, &destination, |_| Ok(())).unwrap();
    assert_eq!(
        (report.games, report.main_line_moves, report.problems),
        (2, 3, 0)
    );
    let games = read(&destination).unwrap();
    assert_eq!(games[0].tag("White"), Some("Alpha"));
    assert_eq!(games[1].tag("White"), Some("Beta"));
    assert_eq!(directory.0.read_dir().unwrap().count(), 2);
    let original = fs::read(&destination).unwrap();
    assert!(matches!(import_pgn(&source, &destination, |_| Ok(())),
        Err(ImportError::Create(error)) if error.kind() == io::ErrorKind::AlreadyExists));
    assert_eq!(fs::read(&destination).unwrap(), original);
    assert_eq!(fs::read(source).unwrap(), archive);
}

fn zip_games(method: CompressionMethod, files: &[(&str, &str)]) -> zip::result::ZipResult<Vec<u8>> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(method);
    for (name, contents) in files {
        writer.start_file(name, options)?;
        writer.write_all(contents.as_bytes())?;
    }
    Ok(writer.finish()?.into_inner())
}

#[test]
fn chooses_one_nested_pgn_by_full_name_and_checksum_and_rejects_stale_choices() {
    let directory = Directory::new("zip-choice").unwrap();
    let source = directory.0.join("Training.zip");
    let first = "Solutions/Mixed.pgn";
    let second = "No-Solutions/Mixed.pgn";
    let archive = zip_games(
        CompressionMethod::Deflated,
        &[
            (first, "[White \"One\"]\n\n1. e4 *"),
            ("Solutions/Mixed.cbh", "1. d4 *"),
            (second, "[White \"Two\"]\n\n1. c4 *"),
        ],
    )
    .unwrap();
    fs::write(&source, &archive).unwrap();
    let members = zip_pgns(&source).unwrap();
    assert_eq!(
        members
            .iter()
            .map(|(name, _)| name.as_str())
            .collect::<Vec<_>>(),
        [first, second]
    );
    let import = |member: &(String, u32), path: &Path| {
        import_pgn_for_task(
            &source,
            Some((&member.0, member.1)),
            path,
            &PendingWrite::default(),
            |_| Ok(()),
            || (),
        )
    };
    for (member, white) in members.iter().zip(["One", "Two"]) {
        let destination = directory.0.join(format!("{white}.zobrist"));
        let (report, ()) = import(member, &destination).unwrap();
        assert_eq!(report.games, 1);
        assert_eq!(read(&destination).unwrap()[0].tag("White"), Some(white));
    }
    assert_eq!(fs::read(&source).unwrap(), archive);
    fs::write(
        &source,
        zip_games(CompressionMethod::Stored, &[(first, "1. b4 *")]).unwrap(),
    )
    .unwrap();
    for member in &members {
        let destination = directory.0.join("changed.zobrist");
        assert!(matches!(import(member, &destination),
            Err(ImportError::Read(error)) if error.to_string().contains("changed")));
        assert!(!destination.exists());
    }
    assert_eq!(directory.0.read_dir().unwrap().count(), 3);
}

#[test]
fn limits_the_number_of_archive_choices() {
    let directory = Directory::new("zip-limit").unwrap();
    let source = directory.0.join("Huge.zip");
    let names = (0..=256).map(|i| format!("{i}.pgn")).collect::<Vec<_>>();
    let files = names
        .iter()
        .map(|name| (name.as_str(), "*"))
        .collect::<Vec<_>>();
    fs::write(
        &source,
        zip_games(CompressionMethod::Stored, &files).unwrap(),
    )
    .unwrap();
    assert!(zip_pgns(&source).unwrap_err().to_string().contains("256"));
}

#[test]
fn rejects_conflicting_zip_headers_before_publishing_the_selected_game() {
    let directory = Directory::new("zip-headers").unwrap();
    let source = directory.0.join("Games.zip");
    let output = directory.0.join("Games.zobrist");
    let archive = zip_games(CompressionMethod::Stored, &[("A.pgn", "1. e4 *")]).unwrap();
    fs::write(&source, &archive).unwrap();
    let members = zip_pgns(&source).unwrap();
    let (name, checksum) = &members[0];
    let name_offset = archive
        .windows(5)
        .position(|bytes| bytes == b"A.pgn")
        .unwrap();
    // The local CRC-32 starts at byte 14. The central directory is unchanged.
    for offset in [name_offset, 14] {
        let mut damaged = archive.clone();
        damaged[offset] ^= 1;
        fs::write(&source, damaged).unwrap();
        let result = import_pgn_for_task(
            &source,
            Some((name, *checksum)),
            &output,
            &PendingWrite::default(),
            |_| Ok(()),
            || (),
        );
        assert!(matches!(result, Err(ImportError::Read(_))));
        assert!(!output.exists());
    }
}

#[test]
fn refuses_missing_ambiguous_and_damaged_zip_members_and_discards_the_stage() {
    let directory = Directory::new("zip-error").unwrap();
    let source = directory.0.join("Weekly.zip");
    let destination = directory.0.join("Weekly.zobrist");
    let mut damaged = zip_games(CompressionMethod::Stored, &[("game.pgn", "1. e4 e5 *")]).unwrap();
    let move_offset = damaged.windows(2).position(|bytes| bytes == b"e4").unwrap();
    damaged[move_offset] = b'd';
    for (archive, reason) in [
        (
            zip_games(CompressionMethod::Stored, &[("notes.txt", "Hello")]).unwrap(),
            "No PGN",
        ),
        (
            zip_games(CompressionMethod::Stored, &[("a.pgn", "*"), ("b.PGN", "*")]).unwrap(),
            "Multiple PGNs",
        ),
        (b"not an archive".to_vec(), "Could not read the ZIP archive"),
        (damaged, "Could not read the ZIP archive"),
    ] {
        fs::write(&source, &archive).unwrap();
        assert!(matches!(import_pgn(&source, &destination, |_| Ok(())),
            Err(ImportError::Read(error)) if error.to_string().contains(reason)));
        assert_eq!(fs::read(&source).unwrap(), archive);
        assert_eq!(directory.0.read_dir().unwrap().count(), 1);
    }
}

#[test]
fn streams_concatenated_zstandard_frames_across_a_game_and_refuses_a_truncated_last_frame() {
    let directory = Directory::new("zstandard").unwrap();
    let source = directory.0.join("League.pgn.zst");
    let destination = directory.0.join("League.zobrist");
    let mut bytes = compress_to_vec(
        "[White \"One\"]\n\n1. e4 e".as_bytes(),
        CompressionLevel::Fastest,
    );
    bytes.extend(compress_to_vec(
        "5 *\n\n[White \"Two\"]\n\n1. c4 *".as_bytes(),
        CompressionLevel::Fastest,
    ));
    fs::write(&source, &bytes).unwrap();
    let report = import_pgn(&source, &destination, |_| Ok(())).unwrap();
    assert_eq!(
        (report.games, report.main_line_moves, report.problems),
        (2, 3, 0)
    );
    assert_eq!(read(&destination).unwrap()[1].tag("White"), Some("Two"));
    assert_eq!(fs::read(&source).unwrap(), bytes);
    fs::write(&source, &bytes[..bytes.len() - 1]).unwrap();
    assert!(
        matches!(import_pgn(&source, &directory.0.join("partial"), |_| Ok(())),
        Err(ImportError::Read(error)) if error.to_string().contains("Zstandard"))
    );
    assert_eq!(directory.0.read_dir().unwrap().count(), 2);
}

#[test]
fn refuses_a_compressed_pgn_that_is_far_larger_than_its_file_and_discards_the_stage() {
    let directory = Directory::new("unpacked-size").unwrap();
    let destination = directory.0.join("Weekly.zobrist");
    let long_comment = |length: usize| {
        let start = "1. e4 {";
        start.to_owned() + &"a".repeat(length - start.len())
    };
    let largest = long_comment(64 << 20);
    let larger = long_comment((64 << 20) + 1);
    let zip =
        |games: &str| zip_games(CompressionMethod::Deflated, &[("Weekly.pgn", games)]).unwrap();
    let small_file = compress_to_vec(larger.as_bytes(), CompressionLevel::Fastest);
    // The same PGN is in proportion to a larger file. The decoder skips the frame at its end.
    let mut large_file = small_file.clone();
    large_file.extend(0x184D_2A50_u32.to_le_bytes());
    large_file.extend((3_u32 << 20).to_le_bytes());
    large_file.resize(large_file.len() + (3 << 20), 0);
    for (name, archive, accepted) in [
        ("Weekly.zip", zip(&largest), true),
        ("Weekly.zip", zip(&larger), false),
        ("Weekly.pgn.zst", small_file, false),
        ("Weekly.pgn.zst", large_file, true),
    ] {
        let source = directory.0.join(name);
        fs::write(&source, archive).unwrap();
        let result = import_pgn(&source, &destination, |_| Ok(()));
        if accepted {
            assert_eq!(result.unwrap().games, 1);
            fs::remove_file(&destination).unwrap();
        } else {
            assert!(matches!(result,
                Err(ImportError::Read(error)) if error.to_string().contains("Unpack it yourself")));
        }
        assert_eq!(directory.0.read_dir().unwrap().count(), 1);
        fs::remove_file(&source).unwrap();
    }
}

#[test]
fn abandoning_a_compressed_import_keeps_the_source_and_no_collection() {
    let directory = Directory::new("zip-abandon").unwrap();
    let source = directory.0.join("Weekly.zip");
    let destination = directory.0.join("Weekly.zobrist");
    let archive = zip_games(CompressionMethod::Deflated, &[("game.pgn", "1. e4 Ke7 *")]).unwrap();
    fs::write(&source, &archive).unwrap();
    let task = PendingWrite::default();
    let result = import_pgn_for_task(
        &source,
        None,
        &destination,
        &task,
        |diagnostic| {
            if diagnostic.is_some() {
                task.abandon();
            }
            Ok(())
        },
        || (),
    );
    assert!(
        matches!(result, Err(ImportError::Create(error)) if error.kind() == io::ErrorKind::Interrupted)
    );
    assert_eq!(fs::read(&source).unwrap(), archive);
    assert_eq!(directory.0.read_dir().unwrap().count(), 1);
}

#[test]
fn a_diagnostic_that_cannot_be_finished_leaves_no_database() -> io::Result<()> {
    let directory = Directory::new("diagnostic-error")?;
    let pgn = directory.0.join("input.pgn");
    let target = directory.0.join("study.zobrist");
    fs::write(&pgn, "1. e4 Ke7 *")?;
    let mut lines = Vec::new();
    let result = import_pgn(&pgn, &target, |line| {
        if let Some(line) = line {
            lines.push(line);
            Ok(())
        } else {
            Err(io::Error::other("cannot finish the report"))
        }
    });
    assert_eq!(
        lines,
        ["game 1 (? - ?): illegal move \"Ke7\" at Black's move 1, 1 move kept"]
    );
    assert!(
        matches!(result, Err(ImportError::Create(error)) if error.to_string() == "cannot finish the report")
    );
    assert!(!target.exists());
    assert_eq!(fs::read_dir(&directory.0)?.count(), 1);
    Ok(())
}

#[test]
fn an_empty_database_appears_only_after_finish() {
    let directory = Directory::new("empty").unwrap();
    let path = directory.0.join("games");
    let writer = DatabaseWriter::create(&path).unwrap();
    assert!(!path.exists());
    drop(writer);
    assert_eq!(directory.0.read_dir().unwrap().count(), 0);
    let writer = DatabaseWriter::create(&path).unwrap();
    assert!(!path.exists());
    writer.finish().unwrap();
    assert_eq!(read(&path).unwrap(), []);
    assert_eq!(directory.0.read_dir().unwrap().count(), 1);
}

#[test]
fn abandoning_an_import_releases_its_stage_once_and_prevents_publication() -> io::Result<()> {
    let directory = Directory::new("abandon-import")?;
    let collections = directory.0.join("collections");
    fs::create_dir(&collections)?;
    let pgn = directory.0.join("game.pgn");
    fs::write(&pgn, "1. e4 *")?;
    let write = PendingWrite::default();
    let target = collections.join("study");
    let result = import_pgn_for_task(
        &pgn,
        None,
        &target,
        &write,
        |_| {
            let stage = collections.read_dir()?.next().unwrap()?.path();
            write.abandon();
            write.finish_abandoning();
            assert_eq!(collections.read_dir()?.count(), 0);
            // Someone else can use this path before the abandoned reader returns.
            fs::create_dir(&stage)?;
            fs::write(stage.join("new owner's file"), "keep")
        },
        || (),
    );
    assert!(
        matches!(result, Err(ImportError::Create(error)) if error.kind() == io::ErrorKind::Interrupted)
    );
    let stage = collections.read_dir()?.next().unwrap()?.path();
    assert_eq!(fs::read(stage.join("new owner's file"))?, b"keep");
    assert_eq!(stage.read_dir()?.count(), 1);
    assert!(!target.exists());
    Ok(())
}

#[test]
fn closing_abandons_a_completed_import_while_its_catalog_lock_is_held() -> io::Result<()> {
    let directory = Directory::new("blocked-import-catalog")?;
    let collections = directory.0.join("collections");
    fs::create_dir(&collections)?;
    let source = directory.0.join("source.pgn");
    let destination = collections.join("study");
    fs::write(&source, "1. e4 *")?;
    let lock_path = directory.0.join("databases.lock");
    let held = fs::File::create(&lock_path)?;
    held.lock()?;
    let write = PendingWrite::default();
    let (started, waiting) = std::sync::mpsc::channel();
    std::thread::scope(|scope| -> io::Result<()> {
        let importing = scope.spawn(|| {
            let result = import_pgn_for_task(
                &source,
                None,
                &destination,
                &write,
                |_| Ok(()),
                || {
                    let lock = fs::File::open(&lock_path)?;
                    started.send(()).unwrap();
                    lock.lock()?;
                    Ok::<_, io::Error>(lock)
                },
            );
            write.finish();
            result
        });
        waiting.recv().unwrap();
        let (done, stopped) = std::sync::mpsc::channel();
        let write = &write;
        scope.spawn(move || {
            write.abandon();
            write.finish_abandoning();
            done.send(()).unwrap();
        });
        let abandoned = stopped.recv_timeout(std::time::Duration::from_secs(2));
        let remaining = collections.read_dir()?.count();
        held.unlock()?;
        let result = importing.join().unwrap();
        assert_eq!(abandoned, Ok(()));
        assert_eq!(remaining, 0);
        assert!(
            matches!(result, Err(ImportError::Create(error)) if error.kind() == io::ErrorKind::Interrupted)
        );
        Ok(())
    })?;
    assert!(!destination.exists());
    Ok(())
}

#[test]
fn a_cancelled_import_keeps_the_database_published_by_a_retry_at_the_same_path() {
    let directory = Directory::new("import-retry").unwrap();
    let first = directory.0.join("first.pgn");
    let second = directory.0.join("second.pgn");
    let destination = directory.0.join("games.zobrist");
    fs::write(&first, "[White \"Ada\"]\n\n1. e4 *").unwrap();
    fs::write(&second, "[White \"Ben\"]\n\n1. d4 *").unwrap();

    let task = PendingWrite::default();
    let mut published = Vec::new();
    let result = import_pgn_for_task(
        &first,
        None,
        &destination,
        &task,
        |_| Ok(()),
        || {
            assert!(task.try_abandon());
            task.finish_abandoning();
            import_pgn(&second, &destination, |_| Ok(())).unwrap();
            published = fs::read(&destination).unwrap();
        },
    );
    task.finish();

    assert!(
        matches!(result, Err(ImportError::Create(error)) if error.kind() == io::ErrorKind::Interrupted)
    );
    assert_eq!(fs::read(&destination).unwrap(), published);
    let games = read(&destination).unwrap();
    assert_eq!(games.len(), 1);
    assert_eq!(games[0].tag("White"), Some("Ben"));
    assert_eq!(directory.0.read_dir().unwrap().count(), 3);
}

#[test]
fn another_writer_cannot_replace_a_file_even_if_it_won_the_race_to_start() {
    let directory = Directory::new("existing").unwrap();
    let path = directory.0.join("games");
    let mut first = DatabaseWriter::create(&path).unwrap();
    first
        .push(&GameBuilder::new(Vec::new(), Chess::default()).finish(Outcome::Unknown))
        .unwrap();
    store(&path, &[]).unwrap();
    assert_eq!(
        first.finish().unwrap_err().kind(),
        std::io::ErrorKind::AlreadyExists
    );
    assert_eq!(read(&path).unwrap(), []);
    assert_eq!(directory.0.read_dir().unwrap().count(), 1);
}

/// Runs the work while the system answers each of these calls with an error.
#[cfg(target_os = "linux")]
fn refusing<T: Send>(
    calls: &[(i64, i32)],
    work: impl FnOnce() -> io::Result<T> + Send,
) -> io::Result<T> {
    use seccompiler::{BackendError, BpfProgram, SeccompAction, SeccompFilter, apply_filter};

    let refuse = || {
        for &(call, error) in calls {
            let filter = SeccompFilter::new(
                iter::once((call, Vec::new())).collect(),
                SeccompAction::Allow,
                SeccompAction::Errno(error.unsigned_abs()),
                std::env::consts::ARCH
                    .try_into()
                    .map_err(io::Error::other)?,
            );
            let program: Result<BpfProgram, BackendError> = filter.and_then(TryInto::try_into);
            apply_filter(&program.map_err(io::Error::other)?).map_err(io::Error::other)?;
        }
        work()
    };
    // The refusal holds for this thread and those that it starts, until they end.
    std::thread::scope(|scope| scope.spawn(refuse).join())
        .unwrap_or_else(|_| Err(io::Error::other("the work panicked")))
}

/// Android answers every hard link of an app like this.
#[cfg(target_os = "linux")]
const NO_HARD_LINKS: (i64, i32) = (libc::SYS_linkat, libc::EACCES);

/// Creates a database at each path: written, copied and from a batch. Right before the file of
/// the batch appears, `before` runs.
#[cfg(target_os = "linux")]
fn create_in_every_way(
    source: &Path,
    [written, copied, batch]: [&Path; 3],
    before: impl FnOnce() -> io::Result<()>,
) -> io::Result<[io::Result<()>; 3]> {
    let games = read(source).map_err(io::Error::other)?;
    let mut downloaded = PgnBatch::new()?;
    downloaded.push("[Site \"one\"]\n[Result \"1-0\"]\n\n1. e4 1-0\n")?;
    let site = GameKey(&[("Site", |value| Some(value.into()))]);
    Ok([
        store(written, &games),
        compose_collection(&[source.to_owned()], copied, &PendingWrite::default()).map(drop),
        downloaded
            .add_new_to_database(batch, None, site, |_| before())
            .map(drop),
    ])
}

#[cfg(target_os = "linux")]
#[test]
fn a_database_is_created_where_hard_links_are_refused() {
    let directory = Directory::new("no-hard-links").unwrap();
    let source = directory.0.join("source.zobrist");
    store(&source, &[small_game(1).unwrap()]).unwrap();
    let paths = ["written", "copied", "batch"].map(|name| directory.0.join(name));

    let created = refusing(&[NO_HARD_LINKS], || {
        create_in_every_way(&source, paths.each_ref().map(PathBuf::as_path), || Ok(()))
    })
    .unwrap();
    for (path, created) in paths.iter().zip(created) {
        created.unwrap();
        assert_eq!(read(path).unwrap().len(), 1);
    }
    assert_eq!(fs::read(&source).unwrap(), fs::read(&paths[1]).unwrap());
    assert_eq!(directory.0.read_dir().unwrap().count(), 4);
}

#[cfg(target_os = "linux")]
#[test]
fn a_name_that_was_taken_meanwhile_is_kept_where_hard_links_are_refused() {
    let directory = Directory::new("taken-name").unwrap();
    let source = directory.0.join("source.zobrist");
    store(&source, &[]).unwrap();
    let [written, other, batch, link] =
        ["written", "other", "batch", "link"].map(|name| directory.0.join(name));
    // Only the last step notices a link that leads nowhere.
    std::os::unix::fs::symlink("nowhere", &link).unwrap();

    let refused = refusing(&[NO_HARD_LINKS], || {
        let mut late = DatabaseWriter::create(&written)?;
        late.push(&small_game(1).map_err(io::Error::other)?)?;
        store(&written, &[])?;
        let [_, copied, downloaded] =
            create_in_every_way(&source, [&other, &link, &batch], || {
                fs::write(&batch, "keep")
            })?;
        Ok([late.finish(), copied, downloaded])
    })
    .unwrap();
    for refused in refused {
        assert_eq!(refused.unwrap_err().kind(), io::ErrorKind::AlreadyExists);
    }
    assert_eq!(read(&written).unwrap(), []);
    assert_eq!(fs::read_link(&link).unwrap(), Path::new("nowhere"));
    assert_eq!(fs::read(&batch).unwrap(), b"keep");
    assert_eq!(directory.0.read_dir().unwrap().count(), 5);
}

#[cfg(target_os = "linux")]
#[test]
fn one_of_several_writers_creates_a_database_where_hard_links_are_refused() {
    let directory = Directory::new("writers-at-once").unwrap();
    for round in 0..20 {
        let path = directory.0.join(round.to_string());
        let mut writers = Vec::new();
        for games in 1..=4 {
            let mut writer = DatabaseWriter::create(&path).unwrap();
            for game in 0..games {
                writer.push(&small_game(game).unwrap()).unwrap();
            }
            writers.push((games, writer));
        }
        let start = &std::sync::Barrier::new(writers.len());
        let finished = refusing(&[NO_HARD_LINKS], || {
            Ok(std::thread::scope(|scope| {
                let writers: Vec<_> = writers
                    .into_iter()
                    .map(|(games, writer)| {
                        scope.spawn(move || {
                            start.wait();
                            (games, writer.finish())
                        })
                    })
                    .collect();
                let results = writers.into_iter().map(|writer| writer.join().unwrap());
                results.collect::<Vec<_>>()
            }))
        });
        let mut created = Vec::new();
        for (games, result) in finished.unwrap() {
            match result {
                Ok(()) => created.push(games),
                Err(error) => assert_eq!(error.kind(), io::ErrorKind::AlreadyExists),
            }
        }
        assert_eq!(created, [read(&path).unwrap().len()]);
    }
    assert_eq!(directory.0.read_dir().unwrap().count(), 20);
}

#[cfg(target_os = "linux")]
#[test]
fn nothing_is_created_where_an_existing_file_could_be_replaced() {
    let directory = Directory::new("no-safe-way").unwrap();
    let path = directory.0.join("games");
    // Some shared folders know neither hard links nor a rename that keeps an existing file.
    let calls = [NO_HARD_LINKS, (libc::SYS_renameat2, libc::EINVAL)];
    let created = refusing(&calls, || store(&path, &[]));
    assert_eq!(created.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
    assert_eq!(directory.0.read_dir().unwrap().count(), 0);
}

#[test]
fn open_distinguishes_read_failure_file_type_and_format_version() {
    let directory = Directory::new("errors").unwrap();
    let path = directory.0.join("games");
    assert!(
        matches!(Database::open(&path), Err(OpenError::Read(error)) if error.kind() == std::io::ErrorKind::NotFound)
    );
    fs::write(&path, b"[Event \"Example\"]").unwrap();
    assert!(matches!(Database::open(&path), Err(OpenError::NotDatabase)));
    let mut bytes = include_bytes!("fixtures/clean.zobrist").to_vec();
    bytes[8..12].copy_from_slice(&27_u32.to_le_bytes());
    fs::write(&path, bytes).unwrap();
    assert!(matches!(
        Database::open(&path),
        Err(OpenError::Version {
            found: 27,
            expected: 3
        })
    ));
}

#[test]
fn every_single_byte_change_and_every_truncation_is_noticed() {
    let directory = Directory::new("damage").unwrap();
    let path = directory.0.join("games");
    let mut bytes = include_bytes!("fixtures/clean.zobrist").to_vec();
    let verified = || Database::open(&path).and_then(|database| database.verify());
    for offset in 0..bytes.len() {
        bytes[offset] ^= 1;
        fs::write(&path, &bytes).unwrap();
        assert!(verified().is_err(), "changed byte {offset}");
        assert!(read(&path).is_err(), "changed byte {offset}");
        bytes[offset] ^= 1;
        fs::write(&path, &bytes[..offset]).unwrap();
        assert!(Database::open(&path).is_err(), "cut at byte {offset}");
    }
    fs::write(&path, &bytes).unwrap();
    assert!(verified().is_ok());
}

#[test]
fn a_changed_byte_far_inside_a_large_part_is_noticed() {
    let directory = Directory::new("large-part").unwrap();
    let path = directory.0.join("games");
    let mut builder = GameBuilder::new(Vec::new(), Chess::new());
    builder.comment("0123456789".repeat(2_000_000));
    let games = [builder.finish(Outcome::Unknown)];
    store(&path, &games).unwrap();
    assert_eq!(read(&path).unwrap(), games);

    let bytes = fs::read(&path).unwrap();
    let mut file = fs::File::options().write(true).open(&path).unwrap();
    let mut write = |offset: usize, byte| {
        file.seek(io::SeekFrom::Start(offset as u64)).unwrap();
        file.write_all(&[byte]).unwrap();
    };
    for offset in [1_000, 10_000_000, 19_999_000] {
        write(offset, bytes[offset] ^ 1);
        let mut database = Database::open(&path).unwrap();
        assert!(matches!(database.verify(), Err(OpenError::Damaged)));
        let game = database.game(NonZeroU64::MIN);
        assert!(matches!(game, Err(OpenError::Damaged)));
        write(offset, bytes[offset]);
        assert!(database.verify().is_ok());
    }
}

#[test]
fn correct_checksums_do_not_turn_an_illegal_move_into_a_game() {
    let directory = Directory::new("illegal").unwrap();
    let path = directory.0.join("games.zobrist");
    let mut bytes = include_bytes!("fixtures/clean.zobrist").to_vec();
    // e2 to e5, with checksums that fit, so the move reaches the builder.
    let moves = part(&bytes, 1);
    bytes[moves..moves + 2].copy_from_slice(&0x090c_u16.to_le_bytes());
    seal(&mut bytes);
    fs::write(&path, &bytes).unwrap();

    let mut database = Database::open(&path).unwrap();
    for _ in 0..2 {
        assert!(matches!(
            database.search_position(&Chess::new(), None, NonZeroUsize::MIN),
            Err(OpenError::Damaged)
        ));
    }
    assert!(matches!(
        database.game(NonZeroU64::MIN),
        Err(OpenError::Damaged)
    ));
    let second = database.game(NonZeroU64::new(2).unwrap()).unwrap();
    assert_eq!(second.unwrap().tag("White"), Some("Gamma"));
    let mut games = database.games().unwrap();
    assert!(matches!(games.next(), Some(Err(OpenError::Damaged))));
    assert!(games.next().is_none());
}

#[test]
fn keeps_start_positions_independent_of_tags_and_uses_them_to_rebuild_moves() {
    let directory = Directory::new("starts").unwrap();
    let path = directory.0.join("games");
    let positions = [
        (
            "4k3/8/8/8/3pP3/8/8/4K3 b - e3 0 47",
            CastlingMode::Standard,
            "dxe3",
        ),
        (
            "k7/8/8/8/8/8/8/5K1R w H - 16 99",
            CastlingMode::Chess960,
            "O-O",
        ),
        (
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 7 6",
            CastlingMode::Chess960,
            "e4",
        ),
    ];
    let mut games = Vec::new();
    for (fen, mode, first_move) in positions {
        let start = fen.parse::<Fen>().unwrap().into_position(mode).unwrap();
        let mut game = GameBuilder::new(
            vec![
                tag("Other", "one"),
                tag("Other", "Renée"),
                tag("Result", "1-0"),
            ],
            start,
        );
        play(&mut game, &[first_move, "--"]).unwrap();
        games.push(game.finish(Outcome::Unknown));
    }
    games.push(GameBuilder::new(Vec::new(), Chess::default()).finish(Outcome::Unknown));
    store(&path, &games).unwrap();
    let actual = read(&path).unwrap();
    for (game, expected) in actual.iter().zip(&games) {
        let start = game.start_position();
        assert_eq!(
            start.to_setup(EnPassantMode::Always),
            expected.start_position().to_setup(EnPassantMode::Always)
        );
        assert_eq!(
            start.castles().mode(),
            expected.start_position().castles().mode()
        );
    }
    assert_eq!(actual, games);
}

#[test]
fn restores_nested_and_sibling_variations_comments_symbols_and_damaged_games() {
    let directory = Directory::new("annotations").unwrap();
    let path = directory.0.join("games");
    let mut builder = GameBuilder::new(Vec::new(), Chess::default());
    builder.comment("before".to_owned());
    play(&mut builder, &["e4"]).unwrap();
    builder.annotate(AnnotationSymbol(3)).unwrap();
    builder.annotate(AnnotationSymbol(255)).unwrap();
    builder.comment("after".to_owned());
    builder.begin_variation().unwrap();
    builder.comment("variation".to_owned());
    play(&mut builder, &["d4"]).unwrap();
    builder.begin_variation().unwrap();
    play(&mut builder, &["--", "c5"]).unwrap();
    builder.end_variation();
    builder.end_variation();
    builder.begin_variation().unwrap();
    play(&mut builder, &["c4"]).unwrap();
    builder.end_variation();
    builder.comment("before the reply".to_owned());
    play(&mut builder, &["e5"]).unwrap();
    let mut empty = GameBuilder::new(Vec::new(), Chess::default());
    empty.comment(" {with braces} ".to_owned());
    empty.comment(String::new());
    let mut games = vec![
        builder.finish(Outcome::Unknown),
        empty.finish(Outcome::Unknown),
    ];
    pgn::read_games(&b"1. e4 e5 2. Ke3 *"[..], |entry| {
        let Entry::Game {
            game,
            problem: Some(_),
            ..
        } = entry
        else {
            unreachable!("expected the kept part of a damaged game");
        };
        games.push(*game);
    })
    .unwrap();

    let mut kept = GameBuilder::new(Vec::new(), Chess::default());
    play(&mut kept, &["e4", "e5"]).unwrap();
    assert_eq!(games[2], kept.finish(Outcome::Unknown));
    store(&path, &games).unwrap();
    assert_eq!(read(&path).unwrap(), games);
}

#[test]
fn stores_every_variation_at_the_depth_limit() {
    let directory = Directory::new("depth").unwrap();
    let path = directory.0.join("games");
    let mut builder = GameBuilder::new(Vec::new(), Chess::default());
    play(&mut builder, &["e4"]).unwrap();
    for _ in 0..255 {
        builder.begin_variation().unwrap();
        play(&mut builder, &["d4"]).unwrap();
    }
    let games = [builder.finish(Outcome::Unknown)];
    store(&path, &games).unwrap();
    assert_eq!(read(&path).unwrap(), games);
}

#[test]
fn pages_sorted_headers_across_the_collection_and_reports_the_full_total() {
    let directory = Directory::new("sorted-pages").unwrap();
    let path = directory.0.join("games");
    let mut writer = DatabaseWriter::create(&path).unwrap();
    for number in 1..=401 {
        let white = if number % 2 == 0 { "Zoë" } else { "Ada" };
        let game =
            GameBuilder::new(vec![tag("White", white)], Chess::default()).finish(Outcome::Unknown);
        writer.push(&game).unwrap();
    }
    writer.finish().unwrap();
    let mut database = Database::open(&path).unwrap();
    let query = GameQuery {
        sort: GameColumn::White,
        descending: true,
        ..GameQuery::default()
    };
    for (page, expected) in [
        (1, (2..=200).step_by(2).collect::<Vec<_>>()),
        (2, (202..=400).step_by(2).collect()),
        (5, vec![401]),
        (6, vec![]),
    ] {
        let result = database.query(&query, NonZeroUsize::new(page)).unwrap();
        assert_eq!(result.total, 401);
        assert_eq!(
            result.rows.iter().map(|row| row.number).collect::<Vec<_>>(),
            expected
        );
    }
    let query = GameQuery {
        players: vec!["OË".into()],
        ..query
    };
    let result = database.query(&query, NonZeroUsize::new(3)).unwrap();
    assert_eq!(result.total, 200);
    assert_eq!(result.rows, []);
}

#[test]
fn a_search_ignores_accents_and_takes_special_letters_as_plain_ones() {
    let directory = Directory::new("accents").unwrap();
    let path = directory.0.join("games");
    let players = [
        "Müller, Jörg",
        "Muller, Karl",
        "Mu\u{308}ller, Eva",
        "Sørensen, Bjørn",
        "Łukasz Żółć",
        "Đorđe Šarić",
        "José Peña",
        "Þór Guðmundsson",
        "Ağrı Işık",
        "İpek Şahin",
        "Nguyễn Đức",
        "Weiß, Cæsar",
        "Карпов, Андрей",
        "Παπάς",
        "مُحَمَّد",
        "דָּוִד",
    ];
    let mut writer = DatabaseWriter::create(&path).unwrap();
    for player in players {
        let tags = vec![tag("White", player), tag("Event", "Český Œuvre")];
        let game = GameBuilder::new(tags, Chess::default()).finish(Outcome::Unknown);
        writer.push(&game).unwrap();
    }
    writer.finish().unwrap();
    let mut database = Database::open(&path).unwrap();
    for (find, expected) in [
        ("muller", vec![1, 2, 3]),
        ("MÜLLER", vec![1, 2, 3]),
        ("Mu\u{308}ller", vec![1, 2, 3]),
        ("sorensen, bjorn", vec![4]),
        ("lukasz zolc", vec![5]),
        ("dorde saric", vec![6]),
        ("JOSE PENA", vec![7]),
        ("thor gudmundsson", vec![8]),
        ("agri isik", vec![9]),
        ("ipek sahin", vec![10]),
        ("nguyen duc", vec![11]),
        ("weiss, caesar", vec![12]),
        ("WEIẞ", vec![12]),
        ("андреи", vec![13]),
        ("ΠΑΠΑΣ", vec![14]),
        ("محمد", vec![15]),
        ("דוד", vec![16]),
        ("mueller", vec![]),
        ("karpov", vec![]),
    ] {
        let query = GameQuery {
            players: vec![find.into()],
            ..GameQuery::default()
        };
        let list = database.query(&query, None).unwrap();
        let numbers: Vec<_> = list.rows.iter().map(|row| row.number).collect();
        assert_eq!(numbers, expected, "{find}");
        let names = NameQuery {
            kind: NameKind::Player,
            find: find.into(),
            sort: NameColumn::Name,
            descending: false,
        };
        let names = database.names(&names, NonZeroUsize::MIN, |_| true).unwrap();
        let mut found: Vec<_> = names.rows.iter().map(|row| row.name.as_str()).collect();
        found.sort_by_key(|name| players.iter().position(|player| player == name));
        let numbered = players.into_iter().zip(1..);
        let expected: Vec<_> = numbered
            .filter_map(|(player, number)| expected.contains(&number).then_some(player))
            .collect();
        assert_eq!(found, expected, "{find}");
    }
    let event = GameQuery {
        events: vec!["cesky oeuvre".into()],
        ..GameQuery::default()
    };
    assert_eq!(database.query(&event, None).unwrap().total, 16);
}

#[test]
fn a_player_is_found_whatever_the_order_of_the_words() {
    let directory = Directory::new("word-order").unwrap();
    let path = directory.0.join("games");
    let players = [
        "Yılmaz, Işıl",
        "Carlsen, Magnus",
        "Carlsen, Tom",
        "Smith, John",
        "Vachier-Lagrave, Maxime",
        "García Márquez, José Luis",
        "Magnus Berg",
        "Li, Li",
    ];
    let mut writer = DatabaseWriter::create(&path).unwrap();
    for player in players {
        let tags = vec![tag("White", player), tag("Event", "Tata Steel Masters")];
        let game = GameBuilder::new(tags, Chess::default()).finish(Outcome::Unknown);
        writer.push(&game).unwrap();
    }
    writer.finish().unwrap();
    let mut database = Database::open(&path).unwrap();
    for (find, expected) in [
        ("yilmaz isil", vec!["Yılmaz, Işıl"]),
        ("isil yilmaz", vec!["Yılmaz, Işıl"]),
        ("Işıl,Yılmaz", vec!["Yılmaz, Işıl"]),
        ("  isil   yil ", vec!["Yılmaz, Işıl"]),
        ("magnus carlsen", vec!["Carlsen, Magnus"]),
        ("m. carlsen", vec!["Carlsen, Magnus"]),
        ("carlsen, m", vec!["Carlsen, Magnus"]),
        ("carlsen", vec!["Carlsen, Magnus", "Carlsen, Tom"]),
        ("arlsen, t", vec!["Carlsen, Tom"]),
        ("tom arlsen", vec![]),
        ("smith s", vec![]),
        ("s smith", vec![]),
        ("maxime lagrave", vec!["Vachier-Lagrave, Maxime"]),
        ("jose garcia marquez", vec!["García Márquez, José Luis"]),
        ("magnus tom", vec![]),
        ("li l", vec!["Li, Li"]),
        ("li li li", vec![]),
        ("-", vec!["Vachier-Lagrave, Maxime"]),
        (", ,", vec![]),
    ] {
        let query = GameQuery {
            players: vec![find.into()],
            ..GameQuery::default()
        };
        let list = database.query(&query, None).unwrap();
        let found: Vec<_> = list.rows.iter().map(|row| row.white.as_str()).collect();
        assert_eq!(found, expected, "{find}");
        let names = NameQuery {
            kind: NameKind::Player,
            find: find.into(),
            sort: NameColumn::Name,
            descending: false,
        };
        let names = database.names(&names, NonZeroUsize::MIN, |_| true).unwrap();
        let mut found: Vec<_> = names.rows.iter().map(|row| row.name.as_str()).collect();
        found.sort_by_key(|name| players.iter().position(|player| player == name));
        assert_eq!(found, expected, "{find}");
    }
    for (find, expected) in [("steel mas", 8), ("masters steel", 0)] {
        let event = GameQuery {
            events: vec![find.into()],
            ..GameQuery::default()
        };
        assert_eq!(database.query(&event, None).unwrap().total, expected);
        let names = NameQuery {
            kind: NameKind::Event,
            find: find.into(),
            sort: NameColumn::Name,
            descending: false,
        };
        let names = database.names(&names, NonZeroUsize::MIN, |_| true).unwrap();
        assert_eq!(names.total, expected.min(1), "{find}");
    }
}

#[test]
fn numbered_pages_and_extra_filters_keep_original_numbers_in_both_directions() {
    let directory = Directory::new("numbered-pages").unwrap();
    let path = directory.0.join("games");
    let mut writer = DatabaseWriter::create(&path).unwrap();
    for number in 1..=203 {
        let mut tags = vec![tag("White", &format!("Player {number}"))];
        if number % 2 == 1 {
            tags.push(tag("Event", "Club"));
        }
        let game = GameBuilder::new(tags, Chess::new()).finish(Outcome::Unknown);
        writer.push(&game).unwrap();
    }
    writer.finish().unwrap();
    let mut database = Database::open(&path).unwrap();
    let first = GameQuery::default();
    let descending = GameQuery {
        descending: true,
        ..GameQuery::default()
    };
    for (query, page, expected) in [
        (&first, 3, vec![201, 202, 203]),
        (&descending, 1, (104..=203).rev().collect()),
        (&descending, 2, (4..=103).rev().collect()),
        (&descending, 3, vec![3, 2, 1]),
        (&first, 2, (101..=200).collect()),
        (&first, usize::MAX, Vec::new()),
        (&descending, usize::MAX, Vec::new()),
    ] {
        let list = database
            .clone()
            .query(query, NonZeroUsize::new(page))
            .unwrap();
        assert_eq!(list.total, 203);
        assert_eq!(
            list.rows.iter().map(|row| row.number).collect::<Vec<_>>(),
            expected
        );
        for row in list.rows {
            assert_eq!(row.white, format!("Player {}", row.number));
        }
    }
    let filtered = database
        .query_filtered(&descending, NonZeroUsize::new(2), |row| row.event == "Club")
        .unwrap();
    assert_eq!(filtered.total, 102);
    assert_eq!(
        filtered
            .rows
            .iter()
            .map(|row| row.number)
            .collect::<Vec<_>>(),
        [3, 1]
    );
}

#[test]
fn reading_late_games_reuses_verified_starts_tags_and_annotation_boundaries() {
    let directory = Directory::new("game-offsets").unwrap();
    let path = directory.0.join("games");
    let mut setup = GameBuilder::new(Vec::new(), Chess::new());
    play(&mut setup, &["d4", "d5"]).unwrap();
    let games = (1..=259)
        .map(|number| {
            let start = if number % 3 == 0 {
                setup.position().clone()
            } else {
                Chess::new()
            };
            let mut builder = GameBuilder::new(vec![tag("Round", &number.to_string())], start);
            play(&mut builder, &["Nf3", "Nf6", "--"]).unwrap();
            if number % 5 == 0 {
                builder.comment(format!("{number} {}", "test".repeat(75)));
                builder.begin_variation().unwrap();
                play(&mut builder, &["c4"]).unwrap();
                builder.end_variation();
            }
            builder.finish(Outcome::Unknown)
        })
        .collect::<Vec<_>>();
    store(&path, &games).unwrap();
    let original = fs::read(&path).unwrap();
    let mut database = Database::open(&path).unwrap();
    let mut other = database.clone();
    std::thread::scope(|scope| {
        let reader = scope.spawn(|| {
            for number in [255, 33, 225, 1, 257, 192, 65] {
                let game = other
                    .game(NonZeroU64::new(number).unwrap())
                    .unwrap()
                    .unwrap();
                assert_eq!(game, games[usize::try_from(number - 1).unwrap()]);
            }
        });
        assert_eq!(
            database
                .games()
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap(),
            games
        );
        reader.join().unwrap();
    });
    assert!(database.game(NonZeroU64::MAX).unwrap().is_none());
    assert_eq!(
        database
            .game(NonZeroU64::new(259).unwrap())
            .unwrap()
            .as_ref(),
        games.last()
    );
    assert_eq!(fs::read(path).unwrap(), original);
}

#[test]
fn opening_a_game_after_position_search_uses_the_same_start_and_main_line() {
    let directory = Directory::new("position-game").unwrap();
    let path = directory.0.join("games");
    let mut setup = GameBuilder::new(Vec::new(), Chess::new());
    play(&mut setup, &["e4", "e5"]).unwrap();
    let mut builder = GameBuilder::new(vec![tag("White", "Ada")], setup.position().clone());
    play(&mut builder, &["Nf3", "Nc6"]).unwrap();
    let expected = builder.finish(Outcome::Unknown);
    let mut games = vec![setup.finish(Outcome::Unknown); 81];
    games[80] = expected.clone();
    store(&path, &games).unwrap();
    let mut database = Database::open(&path).unwrap();
    database
        .search_position(&Chess::new(), None, NonZeroUsize::MIN)
        .unwrap();
    assert_eq!(
        database.clone().game(NonZeroU64::new(81).unwrap()).unwrap(),
        Some(expected)
    );
    assert!(database.game(NonZeroU64::MAX).unwrap().is_none());
}

#[test]
fn an_illegal_move_refuses_only_its_own_game() {
    let directory = Directory::new("invalid-prefix").unwrap();
    let path = directory.0.join("games");
    let mut builder = GameBuilder::new(Vec::new(), Chess::new());
    play(&mut builder, &["e4"]).unwrap();
    let game = builder.finish(Outcome::Unknown);
    store(&path, &vec![game.clone(); 66]).unwrap();
    let mut bytes = fs::read(&path).unwrap();
    let moves = part(&bytes, 1);
    bytes[moves + 64..moves + 66].copy_from_slice(&0x090c_u16.to_le_bytes());
    seal(&mut bytes);
    fs::write(&path, bytes).unwrap();
    let mut database = Database::open(&path).unwrap();
    for _ in 0..2 {
        assert!(matches!(
            database.clone().game(NonZeroU64::new(33).unwrap()),
            Err(OpenError::Damaged)
        ));
    }
    for number in [32, 34, 66] {
        let number = NonZeroU64::new(number).unwrap();
        assert_eq!(database.game(number).unwrap().as_ref(), Some(&game));
    }
}

#[test]
fn a_bad_tag_refuses_the_page_and_the_searches_that_read_it() {
    let directory = Directory::new("bad-tag").unwrap();
    let path = directory.0.join("games");
    let game = GameBuilder::new(vec![tag("White", "Ada")], Chess::new()).finish(Outcome::Unknown);
    store(&path, &vec![game; 101]).unwrap();
    let mut bytes = fs::read(&path).unwrap();
    // A game ends with the index of the value of its last tag.
    let last = part(&bytes, 1) - 1;
    bytes[last] = 1;
    seal(&mut bytes);
    fs::write(&path, bytes).unwrap();
    let mut database = Database::open(&path).unwrap();
    let second = NonZeroUsize::new(2).unwrap();
    for _ in 0..2 {
        let first = database.query(&GameQuery::default(), Some(NonZeroUsize::MIN));
        assert_eq!(first.unwrap().rows.len(), 100);
        assert!(matches!(
            database.query(&GameQuery::default(), Some(second)),
            Err(OpenError::Damaged)
        ));
        assert!(matches!(
            Database::compare_position_filtered(
                std::slice::from_ref(&database),
                &Chess::new(),
                None,
                None,
                NonZeroUsize::MIN,
                Some(&(2024..=2024)),
            ),
            Err(OpenError::Damaged)
        ));
    }
}

#[test]
fn reads_the_selected_complete_game_by_its_original_number() {
    let path = Path::new("tests/fixtures/clean.zobrist");
    let mut database = Database::open(path).unwrap();
    let first = database.game(NonZeroU64::MIN).unwrap().unwrap();
    assert_eq!(first.tag("White"), Some("Alpha"));
    let mut written = Vec::new();
    pgn::write_game(&first, &mut written).unwrap();
    let text = String::from_utf8(written).unwrap();
    assert!(text.contains("{Overlooks the mate.}"));
    assert!(text.contains("(3... g6 4. Qf3)"));
    let second = database.game(NonZeroU64::new(2).unwrap()).unwrap().unwrap();
    assert_eq!(second.tag("White"), Some("Gamma"));
    assert!(
        database
            .game(NonZeroU64::new(3).unwrap())
            .unwrap()
            .is_none()
    );
}

#[test]
fn a_list_shows_the_first_kibibyte_of_a_long_tag_value() {
    let directory = Directory::new("long-field").unwrap();
    let path = directory.0.join("games.zobrist");
    let event = "\u{e9}".repeat(1000);
    let game = GameBuilder::new(vec![tag("Event", &event)], Chess::new()).finish(Outcome::Unknown);
    store(&path, &[game]).unwrap();

    let mut database = Database::open(&path).unwrap();
    let list = database.query(&GameQuery::default(), None).unwrap();
    assert_eq!(list.rows[0].event, "\u{e9}".repeat(512));
    let stored = database.games().unwrap().next().unwrap().unwrap();
    assert_eq!(stored.tag("Event"), Some(event.as_str()));
}

#[test]
fn a_game_that_the_pgn_reader_stopped_at_its_limit_can_be_stored() {
    let directory = Directory::new("longest-game").unwrap();
    let path = directory.0.join("games.zobrist");
    let source = format!("1. e4 e5 {}*\n", "Nf3 Nf6 Ng1 Ng8 ".repeat(750_000));
    let mut games = Vec::new();
    pgn::read_games(source.as_bytes(), |entry| {
        if let Entry::Game { game, problem, .. } = entry {
            assert_eq!(problem.unwrap().reason, pgn::Reason::GameTooLong);
            games.push(*game);
        }
    })
    .unwrap();
    store(&path, &games).unwrap();

    let mut database = Database::open(&path).unwrap();
    let stored = database.games().unwrap().next().unwrap().unwrap();
    assert_eq!(stored.counts(), games[0].counts());
}
