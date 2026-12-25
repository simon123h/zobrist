//! Run with `cargo run --release --locked -p zobrist-store --example benchmark -- DATABASE`.
//! Each of three rounds opens a fresh handle. Cold measurements include the first use of
//! each index, with dictionaries shared after page one. The OS file cache is left alone.
//! Times and medians are written as CSV. Result is a game count, or plies for one game.

use std::collections::BTreeMap;
use std::error::Error;
use std::io::{self, Write};
use std::num::{NonZeroU64, NonZeroUsize};
use std::path::Path;
use std::time::{Duration, Instant};

use shakmaty::{Chess, Position, san::San};
use zobrist_core::game::Game;
use zobrist_store::{
    Database, GameColumn, GameList, GameQuery, OpenError, PgnGameRow, PositionMatches,
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Default)]
struct Measurements {
    samples: BTreeMap<&'static str, (u64, Vec<Duration>)>,
}

impl Measurements {
    fn time<T>(
        &mut self,
        operation: &'static str,
        read: impl FnOnce() -> std::result::Result<T, OpenError>,
        count: impl FnOnce(&T) -> u64,
    ) -> Result<T> {
        let start = Instant::now();
        let result = read()?;
        let elapsed = start.elapsed();
        let value = count(&result);
        let (expected, times) = self.samples.entry(operation).or_insert((value, Vec::new()));
        if value != *expected {
            return Err(format!("Inconsistent result for {operation}").into());
        }
        times.push(elapsed);
        writeln!(
            io::stdout(),
            "{},{operation},{:.3},{value}",
            times.len(),
            elapsed.as_secs_f64() * 1000.0
        )?;
        Ok(result)
    }

    fn headers(&mut self, database: &Database, count: usize) -> Result<()> {
        let first = Some(NonZeroUsize::MIN);
        let last = NonZeroUsize::new(count.div_ceil(100));
        let size = |list: &GameList| list.total as u64;
        let query = GameQuery::default();
        let cold = self.time(
            "page_1_cold",
            || database.clone().query(&query, first),
            size,
        )?;
        let warm = self.time(
            "page_1_warm",
            || database.clone().query(&query, first),
            size,
        )?;
        let late = self.time(
            "page_last_warm",
            || database.clone().query(&query, last),
            size,
        )?;
        let probe = database
            .clone()
            .games()?
            .take(100)
            .zip(1_u64..)
            .map(|(game, number)| game.map(|game| PgnGameRow::new(number, &game)))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        if cold.total != count
            || warm.total != count
            || late.total != count
            || cold.rows.len() != count.min(100)
            || cold.rows != warm.rows
            || cold.rows != probe
            || late.rows.len() != (count - 1) % 100 + 1
            || late.rows.last().map(|row| row.number) != Some(count as u64)
        {
            return Err("Header page mismatch".into());
        }
        let player = GameQuery {
            players: vec!["Karpov".into()],
            ..GameQuery::default()
        };
        let date = GameQuery {
            sort: GameColumn::Date,
            descending: true,
            ..GameQuery::default()
        };
        let matches = self.time(
            "player_karpov",
            || database.clone().query(&player, first),
            size,
        )?;
        let sorted = self.time("date_desc", || database.clone().query(&date, first), size)?;
        if matches.rows.len() != matches.total.min(100)
            || sorted.total != count
            || sorted.rows.len() != count.min(100)
        {
            return Err("Filter or sort page mismatch".into());
        }
        Ok(())
    }

    fn games(&mut self, database: &Database, last: NonZeroU64) -> Result<()> {
        for (number, cold, warm) in [
            (NonZeroU64::MIN, "game_1_cold", "game_1_warm"),
            (last, "game_last_cold", "game_last_warm"),
        ] {
            let plies = |game: &Option<Game>| {
                game.as_ref()
                    .map_or(0, |game| game.counts().main_line_moves as u64)
            };
            let original = self.time(cold, || database.clone().game(number), plies)?;
            let repeated = self.time(warm, || database.clone().game(number), plies)?;
            if original.is_none() || original != repeated {
                return Err("Direct game mismatch".into());
            }
        }
        Ok(())
    }

    fn positions(&mut self, database: &Database) -> Result<()> {
        let mut early = Chess::new();
        early.play_unchecked("e4".parse::<San>()?.to_move(&early)?);
        let mut rare = Chess::new();
        for move_text in ["a3", "h6", "a4", "h5", "a5", "h4", "a6", "h3"] {
            rare.play_unchecked(move_text.parse::<San>()?.to_move(&rare)?);
        }
        let start = Chess::new();
        let mut previous = None;
        for (operation, target) in [
            ("position_start_cold", &start),
            ("position_start_warm", &start),
            ("position_e4", &early),
            ("position_rare", &rare),
        ] {
            let hits = self.time(
                operation,
                || {
                    database
                        .clone()
                        .search_position(target, None, NonZeroUsize::MIN)
                },
                |hits: &PositionMatches| hits.games.total as u64,
            )?;
            if hits.games.rows.len() != hits.games.total.min(100) {
                return Err("Position page mismatch".into());
            }
            if target == &start {
                if let Some(PositionMatches { games, moves }) = previous
                    && (hits.games.total != games.total
                        || hits.games.rows != games.rows
                        || hits.moves != moves)
                {
                    return Err("Position index mismatch".into());
                }
                previous = Some(hits);
            }
        }
        Ok(())
    }
}

fn main() -> Result<()> {
    let path = std::env::args_os()
        .nth(1)
        .ok_or("Pass a native database path")?;
    let mut measurements = Measurements::default();
    writeln!(io::stdout(), "iteration,operation,milliseconds,result")?;
    for _ in 0..3 {
        let database = measurements.time(
            "open_crc",
            || Database::open(Path::new(&path)),
            Database::game_count,
        )?;
        let count = NonZeroU64::new(database.game_count()).ok_or("Choose a non-empty database")?;
        measurements.headers(&database, usize::try_from(count.get())?)?;
        measurements.games(&database, count)?;
        measurements.positions(&database)?;
    }
    for (operation, (result, mut samples)) in measurements.samples {
        samples.sort_unstable();
        writeln!(
            io::stdout(),
            "median,{operation},{:.3},{result}",
            samples[1].as_secs_f64() * 1000.0
        )?;
    }
    Ok(())
}
