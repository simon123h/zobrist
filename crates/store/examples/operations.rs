//! The operations that `scripts/check-speed.py` measures, on a generated collection.
//!
//! `operations generate FOLDER GAMES` writes the PGN files, the same bytes on every run.
//! `operations prepare FOLDER` imports the large one as `collection.zobrist`.
//! `operations database FILE GAMES` writes such games into a new database without a PGN file.
//! `operations list` prints the names of the operations.
//! `operations run NAME FOLDER` carries out one of them. It prints a digest of the answers and
//! the bytes that it read and wrote, which Linux counts. Operations that write change FOLDER.

use std::error::Error;
use std::fmt::Debug;
use std::fs::{self, File};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, BufWriter, Write};
use std::num::{NonZeroU64, NonZeroUsize};
use std::path::Path;
use std::{env, slice};

use shakmaty::{Chess, Color, KnownOutcome, Outcome, Position, uci::UciMove};
use zobrist_core::game::{Game, GameBuilder, Tag};
use zobrist_core::pgn;
use zobrist_store::{
    Database, DatabaseWriter, GameColumn, GameKey, GameQuery, NameColumn, NameKind, NameQuery,
    PgnBatch, append_database_game, import_pgn,
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
type Operation = fn(&Path, &mut DefaultHasher) -> Result<()>;

const OPERATIONS: [(&str, Operation); 13] = [
    ("open a database", open),
    ("open games", open_games),
    ("search positions", search_positions),
    ("sort by date", |folder, answers| {
        let query = GameQuery {
            sort: GameColumn::Date,
            descending: true,
            ..GameQuery::default()
        };
        list(folder, answers, &query)
    }),
    ("sort by White", |folder, answers| {
        let query = GameQuery {
            sort: GameColumn::White,
            ..GameQuery::default()
        };
        list(folder, answers, &query)
    }),
    ("sort by White, a late page", |folder, answers| {
        let query = GameQuery {
            sort: GameColumn::White,
            ..GameQuery::default()
        };
        let list = collection(folder)?.query(&query, NonZeroUsize::new(1000))?;
        add(answers, &list);
        Ok(())
    }),
    ("filter by player", |folder, answers| {
        let query = GameQuery {
            players: vec!["korvi".into()],
            ..GameQuery::default()
        };
        list(folder, answers, &query)
    }),
    ("filter by event", |folder, answers| {
        let query = GameQuery {
            events: vec!["open 77".into()],
            ..GameQuery::default()
        };
        list(folder, answers, &query)
    }),
    ("filter by year and result", |folder, answers| {
        let query = GameQuery {
            years: Some(2014..=2014),
            results: vec!["1/2-1/2".into()],
            ..GameQuery::default()
        };
        list(folder, answers, &query)
    }),
    ("list the players", list_players),
    ("save games one by one", save_games),
    ("add a batch of games", add_batch),
    ("import a PGN", |folder, answers| {
        import(folder, "import.pgn", "import.zobrist", answers)
    }),
];

const IMPORTED_GAMES: u64 = 10_000;
/// More than the 128 games from which an append writes an index for them.
const BATCH: u64 = 200;
const KNOWN_IN_BATCH: u64 = 20;
const SAVED_GAMES: u64 = 20;
/// Games from this number on are never part of the collection.
const NEW_GAMES: u64 = 1 << 32;

const GAME_URL: GameKey = GameKey(&[("GameURL", |value| Some(value.into()))]);

/// The splitmix64 generator.
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut value = self.0;
        value = (value ^ (value >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        value = (value ^ (value >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        value ^ (value >> 31)
    }

    fn below(&mut self, limit: u64) -> u64 {
        self.next() % limit
    }

    /// Small numbers come up more often, as a few players and events have most games.
    fn uneven(&mut self, limit: u64) -> u64 {
        let below = self.below(limit) + 1;
        self.below(below)
    }
}

/// About one name in seven has a letter outside ASCII, as searches treat these differently.
fn player(number: u64) -> Result<String> {
    const START: [&str; 12] = [
        "Kor", "Bel", "Strom", "Dan", "Pet", "Sø", "Mar", "Iv", "Nov", "Tal", "Gre", "Lu",
    ];
    const MIDDLE: [&str; 10] = ["vi", "o", "an", "eri", "ma", "chu", "la", "sto", "de", "ni"];
    const END: [&str; 9] = ["n", "ov", "sen", "ic", "ez", "ski", "ton", "mann", "a"];
    const GIVEN: [&str; 14] = [
        "Anna", "Jose", "Li", "Magnus", "Vera", "Omar", "Jan", "Zoë", "Ravi", "Eva", "Tom",
        "Nadia", "Paul", "Ines",
    ];
    let mut rest = usize::try_from(number)?;
    let mut part = |parts: &[&'static str]| {
        let chosen = parts[rest % parts.len()];
        rest /= parts.len();
        chosen
    };
    let family = [part(&START), part(&MIDDLE), part(&END)].concat();
    let given = part(&GIVEN);
    Ok(format!("{family}, {given}"))
}

/// The game with this number. The first moves follow common openings, so that many games share
/// a position. Later moves are random.
fn game(number: u64) -> Result<Game> {
    let mut random = Random(number.wrapping_mul(0xd6e8_feb8_6659_fd93));
    let year = 2025 - random.uneven(60);
    let date = if random.below(10) == 0 {
        format!("{year}.??.??")
    } else {
        format!(
            "{year}.{:02}.{:02}",
            1 + random.below(12),
            1 + random.below(28)
        )
    };
    let result: Outcome = match random.below(10) {
        0..4 => KnownOutcome::Decisive {
            winner: Color::White,
        }
        .into(),
        4..7 => KnownOutcome::Draw.into(),
        _ => KnownOutcome::Decisive {
            winner: Color::Black,
        }
        .into(),
    };
    let tags = [
        ("Event", format!("City Open {}", random.uneven(5000))),
        ("Site", format!("Town {}", random.uneven(2000))),
        ("Date", date),
        ("Round", (1 + random.below(11)).to_string()),
        ("White", player(random.uneven(15_120))?),
        ("Black", player(random.uneven(15_120))?),
        ("Result", result.to_string()),
        ("WhiteElo", (1800 + random.below(1000)).to_string()),
        ("BlackElo", (1800 + random.below(1000)).to_string()),
        ("ECO", format!("B{:02}", random.below(100))),
        ("GameURL", format!("https://example.org/{number}")),
    ];
    let tags = tags.map(|(name, value)| Tag {
        name: name.to_owned(),
        value,
    });
    let mut game = GameBuilder::new(tags.into(), Chess::new());
    for ply in 0..40 + random.below(81) {
        let moves = game.position().legal_moves();
        if moves.is_empty() {
            break;
        }
        let chosen = if ply < 24 {
            // Half of the games play the first move, a quarter the second and so on.
            usize::try_from(random.next().trailing_zeros())?.min(moves.len() - 1)
        } else {
            usize::try_from(random.below(moves.len() as u64))?
        };
        game.play_uci(UciMove::from_chess960(moves[chosen]))
            .map_err(|_| "Illegal move")?;
    }
    Ok(game.finish(result))
}

fn write_pgn(path: &Path, numbers: impl Iterator<Item = u64>) -> Result<()> {
    let mut output = BufWriter::new(File::create(path)?);
    for number in numbers {
        pgn::write_game(&game(number)?, &mut output)?;
        output.write_all(b"\n")?;
    }
    output.flush()?;
    Ok(())
}

fn add(answers: &mut DefaultHasher, answer: &impl Debug) {
    format!("{answer:?}").hash(answers);
}

fn collection(folder: &Path) -> Result<Database> {
    Ok(Database::open(&folder.join("collection.zobrist"))?)
}

fn import(folder: &Path, source: &str, target: &str, answers: &mut DefaultHasher) -> Result<()> {
    let target = folder.join(target);
    let report = import_pgn(&folder.join(source), &target, |_| Ok(()))
        .map_err(|_| "The PGN could not be imported")?;
    add(answers, &(report.games, report.problems));
    Ok(())
}

fn open(folder: &Path, answers: &mut DefaultHasher) -> Result<()> {
    for _ in 0..200 {
        add(answers, &collection(folder)?.game_count());
    }
    Ok(())
}

fn open_games(folder: &Path, answers: &mut DefaultHasher) -> Result<()> {
    let mut database = collection(folder)?;
    let count = database.game_count();
    let mut random = Random(1);
    for page in 1..=20 {
        let list = database.query(&GameQuery::default(), NonZeroUsize::new(page * 7))?;
        add(answers, &list);
        for _ in 0..10 {
            let number = NonZeroU64::new(1 + random.below(count)).ok_or("Games count from one")?;
            add(answers, &database.game(number)?);
        }
    }
    Ok(())
}

/// Follows games of the collection move by move, as a player does on the board.
fn search_positions(folder: &Path, answers: &mut DefaultHasher) -> Result<()> {
    let database = collection(folder)?;
    let sources = slice::from_ref(&database);
    let first = NonZeroUsize::MIN;
    for number in 0..25 {
        let game = game(number)?;
        for (ply, step) in game.steps().enumerate().take(40) {
            let position = step.position_before();
            let found = Database::compare_position(sources, position, None, None, first)?;
            add(answers, &found);
            if ply % 8 == 4 {
                let san = step.notation().to_string();
                let years = 2005..=2020;
                let found = Database::compare_position_filtered(
                    sources,
                    position,
                    None,
                    Some(&san),
                    first,
                    Some(&years),
                )?;
                add(answers, &found);
            }
        }
    }
    Ok(())
}

fn list(folder: &Path, answers: &mut DefaultHasher, query: &GameQuery) -> Result<()> {
    let list = collection(folder)?.query(query, Some(NonZeroUsize::MIN))?;
    if list.rows.len() != 100 {
        return Err("The list does not fill a page".into());
    }
    add(answers, &list);
    Ok(())
}

fn list_players(folder: &Path, answers: &mut DefaultHasher) -> Result<()> {
    let query = NameQuery {
        kind: NameKind::Player,
        find: String::new(),
        sort: NameColumn::Games,
        descending: true,
    };
    let list = collection(folder)?.names(&query, NonZeroUsize::MIN, |_| true)?;
    add(answers, &list);
    Ok(())
}

fn save_games(folder: &Path, answers: &mut DefaultHasher) -> Result<()> {
    let path = folder.join("collection.zobrist");
    for number in NEW_GAMES..NEW_GAMES + SAVED_GAMES {
        add(
            answers,
            &append_database_game(&path, &game(number)?)?.number,
        );
    }
    Ok(())
}

fn add_batch(folder: &Path, answers: &mut DefaultHasher) -> Result<()> {
    let mut batch = PgnBatch::new()?;
    for number in (0..KNOWN_IN_BATCH).chain(NEW_GAMES..NEW_GAMES + BATCH) {
        batch.push_game(&game(number)?)?;
    }
    let identity = collection(folder)?.file_identity()?;
    let path = folder.join("collection.zobrist");
    let report = batch.add_new_to_database(&path, Some(identity), GAME_URL, |_| Ok(()))?;
    if (report.added, report.skipped) != (BATCH, KNOWN_IN_BATCH) {
        return Err("The batch was not added as expected".into());
    }
    add(answers, &report);
    Ok(())
}

/// The bytes that this process asked the system to read and to write so far.
fn transferred() -> Result<[u64; 2]> {
    let counters = fs::read_to_string("/proc/self/io")?;
    let value = |name: &str| -> Result<u64> {
        let line = counters.lines().find_map(|line| line.strip_prefix(name));
        Ok(line.ok_or("A counter is missing")?.trim().parse()?)
    };
    Ok([value("rchar:")?, value("wchar:")?])
}

fn main() -> Result<()> {
    let arguments: Vec<_> = env::args().skip(1).collect();
    let arguments: Vec<_> = arguments.iter().map(String::as_str).collect();
    match arguments[..] {
        ["generate", folder, games] => {
            let folder = Path::new(folder);
            write_pgn(&folder.join("collection.pgn"), 0..games.parse()?)?;
            let imported = NEW_GAMES..NEW_GAMES + IMPORTED_GAMES;
            write_pgn(&folder.join("import.pgn"), imported)?;
        }
        ["prepare", folder] => {
            let mut answers = DefaultHasher::new();
            let folder = Path::new(folder);
            import(folder, "collection.pgn", "collection.zobrist", &mut answers)?;
        }
        ["database", file, games] => {
            let mut database = DatabaseWriter::create(Path::new(file))?;
            for number in 0..games.parse()? {
                database.push(&game(number)?)?;
            }
            database.finish()?;
        }
        ["list"] => {
            for (name, _) in OPERATIONS {
                writeln!(io::stdout(), "{name}")?;
            }
        }
        ["run", name, folder] => {
            let (_, operation) = OPERATIONS
                .into_iter()
                .find(|(known, _)| *known == name)
                .ok_or("Unknown operation")?;
            let mut answers = DefaultHasher::new();
            let [read, written] = transferred()?;
            operation(Path::new(folder), &mut answers)?;
            let [read_after, written_after] = transferred()?;
            writeln!(
                io::stdout(),
                "{:016x} {} {}",
                answers.finish(),
                read_after - read,
                written_after - written
            )?;
        }
        _ => return Err("Use generate, prepare, database, list or run".into()),
    }
    Ok(())
}
