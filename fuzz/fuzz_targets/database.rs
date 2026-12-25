//! Opens any bytes as a game database, reads it in every way that the product does, and writes
//! what it holds to a new database. The mutator changes one part of one segment at a time and then
//! repairs the checksums, because the reader stops at the first wrong one.
#![no_main]

use std::borrow::Cow;
use std::cell::LazyCell;
use std::fmt::Debug;
use std::fs;
use std::num::{NonZeroU64, NonZeroUsize};
use std::path::{Path, PathBuf};
use std::slice;
use std::sync::atomic::AtomicBool;

use libfuzzer_sys::{fuzz_mutator, fuzz_target, fuzzer_mutate};
use shakmaty::{Board, Chess, Color, Move as ChessMove, Outcome, Position as _, Role};
use zobrist_core::game::{Game, GameBuilder, Move, Tag};
use zobrist_fuzz::{Collection, random, scratch, within_memory, write};
use zobrist_store::{
    AnnotationKind, AnnotationQuery, Database, DatabaseWriter, GameColumn, GameKey, GameQuery,
    GameSet, HeaderRanges, MaterialQuery, NameColumn, NameKind, NameQuery, OpenError, PgnBatch,
    PgnGameRow, PlacementQuery, RatedPlayers, SideMaterial, append_database_game,
    replace_database_game,
};

/// The store writes an index for this many games.
const INDEXED: usize = 128;

/// A start for a run without a corpus.
const SOUND: &[u8] = include_bytes!("../../crates/store/tests/fixtures/clean.zobrist");

thread_local! {
    static DIRECTORY: LazyCell<PathBuf> = LazyCell::new(scratch);
}

/// Positions to look for: the usual start, and those of the first game around its fourth move.
fn targets(games: &[Game]) -> Vec<Chess> {
    let mut targets = vec![Chess::new()];
    for game in games.iter().take(2) {
        targets.push(game.start_position().clone());
        targets.extend(
            game.steps()
                .skip(3)
                .take(2)
                .map(|step| step.position_after()),
        );
    }
    targets
}

fn answers(sources: &[Database], targets: &[Chess]) -> impl Debug + PartialEq + use<> {
    let years = 1990..=2024;
    let mut answers = Vec::new();
    for target in targets {
        for page in [NonZeroUsize::MIN, NonZeroUsize::MAX] {
            for years in [None, Some(&years)] {
                for san in [None, Some("e4")] {
                    let answer = Database::compare_position_filtered(
                        sources, target, None, san, page, years,
                    );
                    answers.push(answer.ok().map(|answer| format!("{answer:?}")));
                }
            }
        }
    }
    answers
}

/// How many pieces of each kind this side has on the board.
fn material(board: &Board, side: Color) -> SideMaterial {
    let count = |role| {
        let count = (board.by_role(role) & board.by_color(side)).count();
        count..=count
    };
    SideMaterial {
        queens: count(Role::Queen),
        rooks: count(Role::Rook),
        bishops: count(Role::Bishop),
        knights: count(Role::Knight),
        pawns: count(Role::Pawn),
    }
}

/// Compares the games that a search found with a reading of every game.
fn check_found(
    found: Result<impl AsRef<GameSet>, OpenError>,
    games: &[Game],
    whole: bool,
    matches: impl Fn(&Game) -> bool,
) {
    if !whole {
        return;
    }
    let found = found.expect("an answer from sound games");
    for (number, game) in (1..).zip(games) {
        assert_eq!(found.as_ref().contains(number), matches(game));
    }
}

/// Asks what only the moves and annotations of the games answer.
fn check_searches(database: &Database, games: &[Game], targets: &[Chess], whole: bool) {
    let reaches = |game: &Game, wanted: &dyn Fn(&Board) -> bool| {
        wanted(game.start_position().board())
            || game
                .steps()
                .any(|step| wanted(step.position_after().board()))
    };
    for target in targets {
        let board = target.board();
        let placement = PlacementQuery {
            pieces: board.clone(),
            exact: true,
            reversed: false,
        };
        let found = database.games_with_placement(&placement, |_| true);
        check_found(found, games, whole, |game| {
            reaches(game, &|reached| reached == board)
        });
        let sides = Color::ALL.map(|side| material(board, side));
        let [white, black] = sides.clone();
        let query = MaterialQuery {
            white,
            black,
            bishops: None,
            reversed: false,
            positions: NonZeroUsize::MIN,
        };
        let found = database.games_with_material(&query, |_| true);
        check_found(found, games, whole, |game| {
            reaches(game, &|reached| {
                Color::ALL.map(|side| material(reached, side)) == sides
            })
        });
    }
    let varied = AnnotationQuery {
        kinds: vec![AnnotationKind::Variation],
        ..AnnotationQuery::default()
    };
    let found = database.annotated_games(&varied, |_| true);
    check_found(found, games, whole, |game| {
        game.steps()
            .any(|step| !step.node().variations().is_empty())
    });
    let commented = AnnotationQuery {
        text: "a".to_owned(),
        kinds: vec![AnnotationKind::Comment, AnnotationKind::Shape],
        ..AnnotationQuery::default()
    };
    let found = database.annotated_games(&commented, |_| true);
    assert!(found.is_ok() || !whole);
}

/// The lists that count the names and openings of the games.
fn lists(database: &mut Database, games: &[Game]) -> Vec<Option<String>> {
    let everyone = |_: &PgnGameRow| true;
    let mut lists = Vec::new();
    for kind in [NameKind::Player, NameKind::Event] {
        for sort in [
            NameColumn::Name,
            NameColumn::Score,
            NameColumn::Elo,
            NameColumn::Years,
        ] {
            let query = NameQuery {
                kind,
                find: String::new(),
                sort,
                descending: sort == NameColumn::Elo,
            };
            let names = database.names(&query, NonZeroUsize::MIN, everyone);
            lists.push(names.ok().map(|names| format!("{names:?}")));
        }
    }
    let rated = GameQuery {
        ranges: HeaderRanges {
            ratings: Some((RatedPlayers::Both, 1000..=3000)),
            codes: Some(0..=u16::MAX),
        },
        sort: GameColumn::Event,
        ..GameQuery::default()
    };
    let rows = database.query(&rated, None);
    lists.push(rows.ok().map(|rows| format!("{rows:?}")));
    let players = games.iter().take(2).filter_map(|game| game.tag("White"));
    for player in players {
        let prepared = database.preparation(player, everyone);
        lists.push(prepared.ok().map(|prepared| format!("{prepared:?}")));
    }
    let novelties = database.novelties(&games[..games.len().min(2)], &AtomicBool::new(false));
    lists.push(novelties.ok().map(|novelties| format!("{novelties:?}")));
    lists
}

/// A game with a tag that most collections hold already, and one that none of them does.
fn pending() -> Game {
    let tags = [("White", "Alpha"), ("Note", "Added by the fuzzer")];
    let tags = tags.map(|(name, value)| Tag {
        name: name.to_owned(),
        value: value.to_owned(),
    });
    let mut game = GameBuilder::new(tags.into(), Chess::new());
    game.comment("Before".to_owned());
    game.play_uci("e2e4".parse().expect("a move"))
        .expect("a legal move");
    game.finish(Outcome::Unknown)
}

/// Finds games by number, which skips those before them, and checks them against a full reading.
fn check_numbers(database: &mut Database, games: &[Game], whole: bool) {
    for (number, game) in (1..).zip(games) {
        let number = NonZeroU64::new(number).expect("games count from one");
        let found = database.game(number).expect("a game that was read before");
        assert_eq!(found.as_ref(), Some(game));
    }
    let next = NonZeroU64::new(games.len() as u64 + 1).expect("games count from one");
    let beyond = database.game(next);
    assert!(if whole {
        matches!(beyond, Ok(None))
    } else {
        !matches!(beyond, Ok(Some(_)))
    });
}

/// Two collections with the same games, which a search has to recognize as copies.
fn open_twice(path: &Path) -> [Database; 2] {
    [(); 2].map(|()| Database::open(path).expect("a file that was opened before"))
}

fn read_all(path: &Path) -> Vec<Game> {
    let mut database = Database::open(path).expect("a database");
    let games: Result<Vec<_>, _> = database.games().expect("its games").collect();
    games.expect("every game can be read")
}

/// Adds one game to the collection in both ways that the product has.
fn check_additions(path: &Path, bytes: &[u8], games: &[Game]) {
    let mut longer = games.to_vec();
    longer.push(pending());
    append_database_game(path, &pending()).expect("a whole collection takes a game");
    assert_eq!(read_all(path), longer);

    write(path, bytes);
    let collection = Database::open(path).expect("a whole collection");
    let identity = collection.file_identity().expect("the identity of a file");
    let mut batch = PgnBatch::new().expect("a batch");
    batch.push_game(&pending()).expect("a sound game");
    let key = GameKey(&[("Note", |value| Some(Cow::Borrowed(value)))]);
    if games.iter().any(|game| key.of(game) == key.of(&pending())) {
        longer.pop();
    }
    batch
        .add_new_to_database(path, Some(identity), key, |_| Ok(()))
        .expect("a whole collection takes a batch");
    assert_eq!(read_all(path), longer);

    write(path, bytes);
    let Some((first, rest)) = games.split_first() else {
        return;
    };
    let number = NonZeroU64::MIN;
    if *first != pending() {
        assert!(replace_database_game(path, number, first, &pending()).is_err());
        assert_eq!(read_all(path), games);
    }
    replace_database_game(path, number, &pending(), first).expect("a game takes another's place");
    assert_eq!(read_all(path), [&[pending()], rest].concat());
}

/// Adds a game to a collection that holds a game which cannot be read.
fn check_damaged(path: &Path, games: &[Game]) {
    if append_database_game(path, &pending()).is_err() {
        return;
    }
    let mut database = Database::open(path).expect("a collection that took a game");
    let kept = database.games().map(|stored| {
        let kept = stored.map_while(Result::ok).take(games.len());
        kept.collect::<Vec<_>>()
    });
    assert_eq!(kept.unwrap_or_default(), games);
}

/// Writes the games so often that they get an index, and compares its answers with those of the
/// same file without it.
fn check_index(directory: &Path, games: &[Game], targets: &[Chess], line: &[(Chess, ChessMove)]) {
    let path = directory.join("copy.zobrist");
    fs::remove_file(&path).ok();
    let mut writer = DatabaseWriter::create(&path).expect("a new database");
    let stored: Vec<_> = games
        .iter()
        .cycle()
        .take(INDEXED.max(games.len()))
        .collect();
    for game in &stored {
        writer
            .push(game)
            .expect("a game that was read can be written");
    }
    writer.finish().expect("the copy can be finished");
    assert!(read_all(&path).iter().eq(stored));

    let bytes = fs::read(&path).expect("the copy");
    let mut collection = Collection::read(&bytes).expect("a sound copy");
    assert_eq!(collection.indexes.len(), 1);
    collection.indexes.clear();
    let scanned = directory.join("scanned.zobrist");
    write(&scanned, &collection.file());
    let mut pair = [&path, &scanned].map(|path| Database::open(path).expect("a database"));
    let [indexed, scanned] = &pair;
    assert_eq!(
        answers(slice::from_ref(indexed), targets),
        answers(slice::from_ref(scanned), targets)
    );
    let twice = [scanned.clone(), scanned.clone()];
    assert_eq!(answers(&pair, targets), answers(&twice, targets));
    let [indexed, scanned] = pair
        .each_mut()
        .map(|database| database.reference_counts(line).expect("counts"));
    assert_eq!(indexed, scanned);
    let [indexed, scanned] = pair.each_mut().map(|database| {
        let rows = database.query(&sorted(), None).expect("rows");
        format!("{rows:?}")
    });
    assert_eq!(indexed, scanned);
    let [indexed, scanned] = pair.each_mut().map(|database| lists(database, games));
    assert_eq!(indexed, scanned);
}

fn sorted() -> GameQuery {
    GameQuery {
        players: vec!["a".to_owned()],
        sort: GameColumn::White,
        descending: true,
        ..GameQuery::default()
    }
}

fn check(bytes: &[u8], directory: &Path) {
    let path = directory.join("games.zobrist");
    write(&path, bytes);
    let Ok(mut database) = Database::open(&path) else {
        return;
    };
    let first_page = Some(NonZeroUsize::MIN);
    let listed = database.query(&GameQuery::default(), first_page).is_ok();
    assert!(listed || database.query(&sorted(), None).is_err());

    let mut games = Vec::new();
    let whole = database
        .games()
        .is_ok_and(|mut stored| stored.all(|game| game.map(|game| games.push(game)).is_ok()));
    let targets = targets(&games);
    answers(slice::from_ref(&database), &targets);
    answers(&open_twice(&path), &targets);
    check_numbers(&mut database, &games, whole);
    check_searches(&database, &games, &targets, whole);
    let lists = lists(&mut database, &games);
    assert!(!whole || lists.iter().all(Option::is_some));
    assert!(database.repertoire_lines(&targets).is_ok() || !whole);
    let line: Vec<_> = games
        .iter()
        .take(2)
        .flat_map(|game| game.steps().take(8))
        .filter_map(|step| match step.node().played() {
            Move::Legal(played) => Some((step.position_before().clone(), played)),
            Move::Null => None,
        })
        .collect();
    let counts = database.reference_counts(&line);
    assert!(counts.is_ok() || !whole);
    if !whole {
        check_damaged(&path, &games);
        return;
    }
    assert!(listed);
    let collection = Collection::read(bytes).expect("a database that was read");
    if collection.values == collection.stored_values() {
        check_additions(&path, bytes, &games);
    } else {
        assert!(append_database_game(&path, &pending()).is_err());
    }
    if !games.is_empty() {
        check_index(directory, &games, &targets, &line);
    }
}

fuzz_target!(|bytes: &[u8]| {
    DIRECTORY.with(|directory| {
        within_memory(bytes.len(), 64 << 20, 4096, || check(bytes, directory));
    });
});

fuzz_mutator!(|data: &mut [u8], size: usize, max_size: usize, seed: u32| {
    let mut seed = seed | 1;
    if random(&mut seed).is_multiple_of(32) {
        return fuzzer_mutate(data, size, max_size);
    }
    let Some(mut collection) = Collection::read(&data[..size]).or_else(|| Collection::read(SOUND))
    else {
        return size;
    };
    // The reader replays the games when an index does not fit, so none is better than a wrong one.
    collection.indexes.clear();
    let segments = &mut collection.segments;
    if segments.is_empty() || random(&mut seed).is_multiple_of(8) {
        // The same games again, with the tag values that the file has already.
        let count = segments.len();
        let mut again = segments
            .get(random(&mut seed) % count.max(1))
            .cloned()
            .unwrap_or_default();
        again.1[4].clear();
        segments.push(again);
    } else if segments.len() > 1 && random(&mut seed).is_multiple_of(8) {
        segments.pop();
    }
    let used = collection.file().len();
    let segments = &mut collection.segments;
    let chosen = random(&mut seed) % segments.len();
    let (games, parts) = &mut segments[chosen];
    if random(&mut seed).is_multiple_of(16) {
        *games = games
            .wrapping_add(random(&mut seed) as u64 % 5)
            .wrapping_sub(2);
    }
    let part = &mut parts[random(&mut seed) % 5];
    let length = part.len();
    let room = max_size.saturating_sub(used) + length;
    part.resize(room.max(1), 0);
    let length = fuzzer_mutate(part, length, room.max(1));
    part.truncate(length);
    if random(&mut seed).is_multiple_of(4) {
        collection.values = collection
            .values
            .wrapping_add(random(&mut seed) as u64 % 5)
            .wrapping_sub(2);
    }
    let file = collection.file();
    if file.len() > max_size {
        return size;
    }
    data[..file.len()].copy_from_slice(&file);
    file.len()
});
