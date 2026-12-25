//! The first new move of each game, compared with the games played before it.

use std::cmp::Reverse;
use std::collections::HashMap;
use std::iter;
use std::num::NonZeroU64;
use std::ops::RangeInclusive;
use std::sync::atomic::{AtomicBool, Ordering};

use shakmaty::Chess;
use zobrist_core::game::{Game, move_number};

use crate::index_file::Covered;
use crate::{Database, OpenError, PgnGameRow, pgn_year};

/// Where a game left the games that were played before it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Novelty {
    /// The move after the last position that an earlier game had.
    Move {
        /// The number of main-line moves before it.
        ply: usize,
        /// The move with its number, like `9... b5`.
        notation: String,
        /// How many earlier games had the position before the move.
        earlier: usize,
        /// The latest of them.
        latest: Box<PgnGameRow>,
    },
    /// An earlier game had even the final position.
    Known,
    /// No earlier game had any position of this game.
    NoEarlierGame,
    /// The game has no year, so no other game is known to be earlier.
    Undated,
}

/// The games with one position that were played before `day`. While the games are read, a slot
/// holds only those that the slots of earlier days do not. So a common position needs no list
/// of all its games.
struct Slot {
    day: u32,
    games: usize,
    latest: Option<(u32, Reverse<u64>)>,
}

impl Database {
    /// Compares each game with the games of this database that were certainly played before it.
    /// Only main lines count, and positions are equal whatever their clocks. One pass over the
    /// database serves all games. Answers nothing once `stop` is set.
    pub fn novelties(
        &mut self,
        games: &[Game],
        stop: &AtomicBool,
    ) -> Result<Option<Vec<Novelty>>, OpenError> {
        let mut places = HashMap::<Chess, usize>::new();
        let mut slots = Vec::<Vec<Slot>>::new();
        let mut lines = Vec::with_capacity(games.len());
        for game in games {
            let line = game.tag("Date").and_then(days).map(|days| {
                let day = *days.start();
                let start = game.start_position().clone();
                let after = game.steps().map(|step| step.position_after());
                let line = iter::once(start).chain(after).map(|position| {
                    let place = *places.entry(position).or_insert(slots.len());
                    if place == slots.len() {
                        slots.push(Vec::new());
                    }
                    if let Err(index) = slots[place].binary_search_by_key(&day, |slot| slot.day) {
                        let slot = Slot {
                            day,
                            games: 0,
                            latest: None,
                        };
                        slots[place].insert(index, slot);
                    }
                    place
                });
                (day, line.collect::<Vec<_>>())
            });
            lines.push(line);
        }
        if !self.count_earlier_games(&places, &mut slots, stop)? {
            return Ok(None);
        }
        let novelties: Result<_, _> = lines
            .into_iter()
            .zip(games)
            .map(|(line, game)| match line {
                Some((day, line)) => self.novelty(game, day, &line, &slots),
                None => Ok(Novelty::Undated),
            })
            .collect();
        novelties.map(Some)
    }

    /// Returns false if `stop` was set before the last game.
    fn count_earlier_games(
        &self,
        places: &HashMap<Chess, usize>,
        slots: &mut [Vec<Slot>],
        stop: &AtomicBool,
    ) -> Result<bool, OpenError> {
        let mut decoder = self.decoder_after(Covered::default())?;
        let mut reached = Vec::<usize>::new();
        for number in 1..=self.game_count() {
            if stop.load(Ordering::Acquire) {
                return Ok(false);
            }
            reached.clear();
            let game = decoder.index_game(number, |position, _, _| {
                reached.extend(places.get(position));
            })?;
            let Some(days) = days(&game.row.date) else {
                continue;
            };
            let day = *days.end();
            // A game counts once for a position that it repeats.
            reached.sort_unstable();
            reached.dedup();
            for &place in &reached {
                let place: &mut Vec<Slot> = &mut slots[place];
                let later = place.partition_point(|slot| slot.day <= day);
                if let Some(slot) = place.get_mut(later) {
                    slot.games += 1;
                    slot.latest = slot.latest.max(Some((day, Reverse(number))));
                }
            }
        }
        decoder.check_main_lines_end()?;
        for slots in slots {
            let mut before = (0, None);
            for slot in slots {
                slot.games += before.0;
                slot.latest = slot.latest.max(before.1);
                before = (slot.games, slot.latest);
            }
        }
        Ok(true)
    }

    fn novelty(
        &mut self,
        game: &Game,
        day: u32,
        line: &[usize],
        slots: &[Vec<Slot>],
    ) -> Result<Novelty, OpenError> {
        for (ply, &place) in line.iter().enumerate().rev() {
            let slots = &slots[place];
            let Ok(index) = slots.binary_search_by_key(&day, |slot| slot.day) else {
                return Err(OpenError::Damaged);
            };
            let Some((_, Reverse(number))) = slots[index].latest else {
                continue;
            };
            let Some(step) = game.steps().nth(ply) else {
                return Ok(Novelty::Known);
            };
            let number = NonZeroU64::new(number).ok_or(OpenError::Damaged)?;
            let latest = self.game(number)?.ok_or(OpenError::Damaged)?;
            return Ok(Novelty::Move {
                ply,
                notation: format!(
                    "{} {}",
                    move_number(step.position_before()),
                    step.notation()
                ),
                earlier: slots[index].games,
                latest: Box::new(PgnGameRow::new(number.get(), &latest)),
            });
        }
        Ok(Novelty::NoEarlierGame)
    }
}

/// The first and the last day that a PGN date can mean, as numbers like 19980501.
pub(super) fn days(date: &str) -> Option<RangeInclusive<u32>> {
    let year = u32::from(pgn_year(date)?) * 10_000;
    let mut parts = date.split('.').skip(1).map(str::parse::<u32>);
    let mut part = |last| {
        parts
            .next()?
            .ok()
            .filter(|number| (1..=last).contains(number))
    };
    let Some(month) = part(12) else {
        return Some(year + 101..=year + 1231);
    };
    let month = year + month * 100;
    Some(part(31).map_or(month + 1..=month + 31, |day| month + day..=month + day))
}
