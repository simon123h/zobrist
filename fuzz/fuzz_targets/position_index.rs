//! Searches a sound collection through any bytes as its position index. The mutator repairs the
//! checksums, so an index can name wrong games or places. A search may then fail or answer
//! wrongly, but it has to come back.
#![no_main]

use std::cell::LazyCell;
use std::num::{NonZeroU64, NonZeroUsize};
use std::path::PathBuf;

use libfuzzer_sys::{fuzz_mutator, fuzz_target, fuzzer_mutate};
use shakmaty::{Chess, Move, Position as _};
use zobrist_core::pgn::{self, Entry};
use zobrist_fuzz::{Collection, random, scratch, seal_index, within_memory, write};
use zobrist_store::{
    Database, DatabaseWriter, GameColumn, GameQuery, HeaderRanges, NameColumn, NameKind, NameQuery,
    OpenError, PgnGameRow, RatedPlayers,
};

const GAMES: &[u8] = include_bytes!("../../demo/reference.pgn");
/// The store writes an index for this many games.
const INDEXED: usize = 128;

struct Sound {
    path: PathBuf,
    collection: Collection,
    twin: Database,
    /// Sound indexes of the whole collection and of its first games.
    indexes: [Vec<u8>; 2],
    targets: Vec<Chess>,
    /// White in the first game.
    player: String,
    /// The first legal move of each target.
    moves: Vec<(Chess, Move)>,
}

thread_local! {
    static SOUND: LazyCell<Sound> = LazyCell::new(sound);
}

fn sound() -> Sound {
    let mut games = Vec::new();
    pgn::read_games(GAMES, |entry| {
        if let Entry::Game { game, .. } = entry {
            games.push(*game);
        }
    })
    .expect("sound games");
    let games: Vec<_> = games.iter().cycle().take(INDEXED + 4).collect();
    let scratch = scratch();
    let [mut collection, first] = [games.len(), INDEXED].map(|count| {
        let path = scratch.join(format!("{count}.zobrist"));
        let mut writer = DatabaseWriter::create(&path).expect("a new database");
        for game in &games[..count] {
            writer.push(game).expect("a sound game");
        }
        writer.finish().expect("a finished database");
        let bytes = std::fs::read(&path).expect("the new database");
        Collection::read(&bytes).expect("a sound database")
    });
    let indexes = [collection.indexes.remove(0), first.indexes[0].clone()];
    let twin = scratch.join("twin.zobrist");
    write(&twin, &collection.file());
    let mut targets = vec![Chess::new()];
    for number in [0, 17, games.len() - 1] {
        targets.extend(
            games[number]
                .steps()
                .skip(3)
                .step_by(17)
                .take(2)
                .map(|step| step.position_after()),
        );
    }
    Sound {
        path: scratch.join("indexed.zobrist"),
        player: games[0].tag("White").expect("a player").to_owned(),
        collection,
        twin: Database::open(&twin).expect("a sound database"),
        indexes,
        moves: targets
            .iter()
            .filter_map(|target| Some((target.clone(), *target.legal_moves().first()?)))
            .collect(),
        targets,
    }
}

fn check(bytes: &[u8], sound: &Sound) {
    let mut collection = sound.collection.clone();
    collection.indexes.push(bytes.to_vec());
    write(&sound.path, &collection.file());
    let mut database = Database::open(&sound.path).expect("a sound database");
    let checked = database.verify_index();
    assert!(matches!(checked, Ok(()) | Err(OpenError::Damaged)));
    let page = NonZeroUsize::MIN;
    let sorted = GameQuery {
        players: vec!["a".to_owned()],
        sort: GameColumn::Date,
        ..GameQuery::default()
    };
    let filtered = GameQuery {
        events: vec!["a".to_owned()],
        years: Some(1900..=2024),
        results: vec!["1-0".to_owned()],
        ranges: HeaderRanges {
            ratings: Some((RatedPlayers::One, 1000..=3000)),
            codes: None,
        },
        sort: GameColumn::White,
        descending: true,
        ..GameQuery::default()
    };
    for query in [GameQuery::default(), sorted, filtered] {
        let rows = database.query(&query, Some(page));
        assert!(matches!(rows, Ok(_) | Err(OpenError::Damaged)));
    }
    for number in [1, 30, 128, 132] {
        let number = NonZeroU64::new(number).expect("games count from one");
        let game = database.game(number);
        assert!(matches!(game, Ok(_) | Err(OpenError::Damaged)));
    }
    let everyone = |_: &PgnGameRow| true;
    for kind in [NameKind::Player, NameKind::Event] {
        let query = NameQuery {
            kind,
            find: String::new(),
            sort: NameColumn::Elo,
            descending: false,
        };
        let names = database.names(&query, page, everyone);
        assert!(matches!(names, Ok(_) | Err(OpenError::Damaged)));
    }
    let prepared = database.preparation(&sound.player, everyone);
    assert!(matches!(prepared, Ok(_) | Err(OpenError::Damaged)));
    let counts = database.reference_counts(&sound.moves);
    assert!(matches!(counts, Ok(_) | Err(OpenError::Damaged)));
    let compare = |sources: &[Database], target, san, years| {
        let answer = Database::compare_position_filtered(sources, target, None, san, page, years);
        assert!(matches!(answer, Ok(_) | Err(OpenError::Damaged)));
    };
    for target in &sound.targets {
        for years in [None, Some(&(1990..=2024))] {
            for san in [None, Some("e4")] {
                compare(std::slice::from_ref(&database), target, san, years);
            }
        }
    }
    // The second collection has the same games and no index. Reading them all takes long, so one
    // position has to do.
    compare(
        &[database, sound.twin.clone()],
        &sound.targets[1],
        None,
        None,
    );
}

fuzz_target!(|bytes: &[u8]| {
    SOUND.with(|sound| {
        within_memory(bytes.len(), 64 << 20, 256, || check(bytes, sound));
    });
});

// Changing bytes in place keeps the directories in step with the regions that they point to.
fuzz_mutator!(|data: &mut [u8], size: usize, max_size: usize, seed: u32| {
    let mut seed = seed | 1;
    if random(&mut seed).is_multiple_of(64) {
        return fuzzer_mutate(data, size, max_size);
    }
    let size = SOUND.with(|sound| {
        let index = &sound.indexes[random(&mut seed) % 2];
        if size < index.len() / 2 && index.len() <= max_size {
            data[..index.len()].copy_from_slice(index);
            return index.len();
        }
        size
    });
    if size < 64 {
        return size;
    }
    for _ in 0..1 + random(&mut seed) % 3 {
        let length = 1 + random(&mut seed) % 32;
        let start = random(&mut seed) % (size - length);
        fuzzer_mutate(&mut data[start..start + length], length, length);
    }
    seal_index(&mut data[..size]);
    size
});
