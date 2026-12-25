//! The openings of one player as another player would prepare for them.

use std::path::PathBuf;
use std::{env, error, fs, process};

use zobrist_store::{
    Database, OpeningLine, PlayerRecord, PreparedOpening, PreparedVariation, import_pgn,
};

type Outcome<T = ()> = Result<T, Box<dyn error::Error>>;

const GAMES: &str = r#"[White "Ada"]
[Black "Lena"]
[Date "2024.03.01"]
[Result "0-1"]

1. e4 c6 2. d4 d5 3. e5 Bf5 4. Nf3 e6 0-1

[White "Ben"]
[Black "Lena"]
[Date "2025.??.??"]
[Result "1/2-1/2"]

1. e4 c6 2. d4 d5 3. e5 Bf5 4. h4 h5 1/2-1/2

[White "Cora"]
[Black "Lena"]
[Date "2023.05.06"]
[Result "1-0"]

1. d4 c6 2. e4 d5 3. exd5 cxd5 1-0

[White "Dan"]
[Black "Lena"]
[Date "2026.01.02"]
[Result "*"]

1. e4 c6 *

[White "Ada"]
[Black "Lena"]
[Result "0-1"]

1. d4 d5 0-1

[White "Lena"]
[Black "Ada"]
[Date "2022.01.01"]
[Result "1-0"]

1. c4 e5 1-0

[White "Lena"]
[Black "Ben"]
[Date "2021.01.01"]
[Result "0-1"]
[SetUp "1"]
[FEN "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"]

1. e4 Ke7 0-1

[White "Lena Maria"]
[Black "Ben"]
[Result "1-0"]

1. e4 e5 1-0
"#;

struct Collection(PathBuf);

impl Collection {
    fn new(test: &str) -> Outcome<Self> {
        let directory = env::temp_dir().join(format!("zobrist-prepare-{test}-{}", process::id()));
        fs::create_dir(&directory)?;
        fs::write(directory.join("games.pgn"), GAMES)?;
        import_pgn(
            &directory.join("games.pgn"),
            &directory.join("games.zobrist"),
            |_| Ok(()),
        )
        .map_err(|error| format!("{error:?}"))?;
        Ok(Self(directory))
    }

    fn open(&self) -> Outcome<Database> {
        Ok(Database::open(&self.0.join("games.zobrist"))?)
    }
}

impl Drop for Collection {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).ok();
    }
}

fn line(text: &str, plies: usize) -> OpeningLine {
    OpeningLine {
        text: text.to_owned(),
        plies,
    }
}

fn record(results: [usize; 3], games: usize, last_year: Option<u16>) -> PlayerRecord {
    let [wins, draws, losses] = results;
    PlayerRecord {
        games,
        wins,
        draws,
        losses,
        last_year,
    }
}

fn numbers(opening: &PreparedOpening) -> Vec<u64> {
    opening.latest.iter().map(|row| row.number).collect()
}

#[test]
fn sorts_the_games_of_a_player_by_opening_and_variation() -> Outcome {
    let collection = Collection::new("openings")?;
    let found = collection.open()?.preparation("Lena", |_| true)?;

    assert_eq!(found.black.record, record([2, 1, 1], 5, Some(2026)));
    let [caro_kann, queens_pawn] = found.black.openings.as_slice() else {
        return Err(format!("{:?}", found.black.openings).into());
    };
    assert_eq!(caro_kann.name, Some("Caro-Kann Defense"));
    assert_eq!(caro_kann.moves, line("1. e4 c6", 2));
    assert_eq!(caro_kann.record, record([1, 1, 1], 4, Some(2026)));
    assert_eq!(
        caro_kann.variations,
        [
            PreparedVariation {
                name: Some("Advance Variation"),
                moves: line("1. e4 c6 2. d4 d5 3. e5", 5),
                record: record([1, 1, 0], 2, Some(2025)),
            },
            PreparedVariation {
                name: Some("Exchange Variation"),
                moves: line("1. d4 c6 2. e4 d5 3. exd5", 5),
                record: record([0, 0, 1], 1, Some(2023)),
            },
            PreparedVariation {
                name: None,
                moves: line("1. e4 c6", 2),
                record: record([0, 0, 0], 1, Some(2026)),
            },
        ]
    );
    assert_eq!(
        caro_kann.most_played,
        line("1. e4 c6 2. d4 d5 3. e5 Bf5", 6)
    );
    assert_eq!(numbers(caro_kann), [4, 2, 1, 3]);
    assert_eq!(queens_pawn.name, Some("Queen's Pawn Game"));
    assert_eq!(queens_pawn.record, record([1, 0, 0], 1, None));
    assert_eq!(queens_pawn.most_played, queens_pawn.moves);

    assert_eq!(found.white.record, record([1, 0, 1], 2, Some(2022)));
    let [english, set_up] = found.white.openings.as_slice() else {
        return Err(format!("{:?}", found.white.openings).into());
    };
    assert_eq!(english.name, Some("English Opening"));
    assert_eq!(set_up.name, None);
    assert_eq!(set_up.moves, line("", 0));
    assert_eq!(set_up.most_played, line("", 0));
    assert_eq!(numbers(set_up), [7]);
    Ok(())
}

#[test]
fn counts_only_the_games_that_the_filters_leave() -> Outcome {
    let collection = Collection::new("filters")?;
    let mut database = collection.open()?;
    let found = database.preparation("Lena", |row| row.date.starts_with("2024"))?;
    assert_eq!(found.black.record, record([1, 0, 0], 1, Some(2024)));
    assert_eq!(found.black.openings.len(), 1);
    assert_eq!(found.white.record, PlayerRecord::default());
    assert_eq!(found.white.openings, []);

    let nobody = database.preparation("Len", |_| true)?;
    assert_eq!(nobody.white.record, PlayerRecord::default());
    assert_eq!(nobody.black.record, PlayerRecord::default());
    Ok(())
}
