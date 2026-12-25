//! The openings that one player chooses with each colour, and how they score.

use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap};
use std::hash::Hash;
use std::io;

use shakmaty::{Chess, Color, Position};
use zobrist_core::game::Move;
use zobrist_core::openings::opening_at;

use crate::codec::{advance, legal_move};
use crate::novelty::days;
use crate::query::notation;
use crate::{Database, GameQuery, OpenError, PgnGameRow, pgn_year};

const LATEST_GAMES: usize = 10;
/// The most played line of an opening ends after 15 moves of each side.
const LINE_PLIES: usize = 30;

/// The openings of a player, by the colour that the player had.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Preparation {
    /// The games with White.
    pub white: PreparedSide,
    /// The games with Black.
    pub black: PreparedSide,
}

/// The games of the player with one colour.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PreparedSide {
    /// All games with this colour.
    pub record: PlayerRecord,
    /// The openings of these games, most played first.
    pub openings: Vec<PreparedOpening>,
}

/// Results from the player's point of view.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct PlayerRecord {
    /// All games, including unfinished ones.
    pub games: usize,
    /// The games that the player won.
    pub wins: usize,
    /// The drawn games.
    pub draws: usize,
    /// The games that the player lost.
    pub losses: usize,
    /// The latest known year.
    pub last_year: Option<u16>,
}

/// Moves from the starting position.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct OpeningLine {
    /// The moves with their numbers, like `1. e4 c6`.
    pub text: String,
    /// How many moves of either side these are.
    pub plies: usize,
}

/// The games of one opening.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PreparedOpening {
    /// Its name without a variation. Only games that reach no position of the list have none.
    pub name: Option<&'static str>,
    /// The most common way into the opening.
    pub moves: OpeningLine,
    /// The results.
    pub record: PlayerRecord,
    /// The variations, most played first.
    pub variations: Vec<PreparedVariation>,
    /// The common way into the opening and the most frequent replies, while two games share them.
    pub most_played: OpeningLine,
    /// Up to ten games, the latest first.
    pub latest: Vec<PgnGameRow>,
}

/// The games of one variation of an opening.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PreparedVariation {
    /// Its name without the opening. Games that stay outside the named variations have none.
    pub name: Option<&'static str>,
    /// The most common way into the variation.
    pub moves: OpeningLine,
    /// The results.
    pub record: PlayerRecord,
}

type OpeningName = (Option<&'static str>, Option<&'static str>);

/// A game of the player, with the names of the opening positions that it passed.
struct PlayedGame {
    row: PgnGameRow,
    moves: Vec<u16>,
    names: Vec<(usize, OpeningName)>,
}

impl PlayedGame {
    /// The last name says best what was played, because an opening can lead into another one.
    fn opening(&self) -> OpeningName {
        self.names.last().map_or((None, None), |(_, name)| *name)
    }

    /// The moves up to the first position with such a name.
    fn way_into(&self, belongs: impl Fn(OpeningName) -> bool) -> &[u16] {
        let entry = self.names.iter().find(|(_, name)| belongs(*name));
        &self.moves[..entry.map_or(0, |(ply, _)| *ply)]
    }
}

/// Splits a name like `Sicilian Defense: Najdorf Variation, English Attack` into the opening and
/// the variation. What follows the first comma is too fine to compare the games of one player.
fn split_name(name: &'static str) -> OpeningName {
    match name.split_once(": ") {
        Some((opening, rest)) => (Some(opening), rest.split(", ").next()),
        None => (Some(name), None),
    }
}

fn record<'a>(games: impl IntoIterator<Item = &'a PlayedGame>, side: Color) -> PlayerRecord {
    let [win, loss] = side.fold_wb(["1-0", "0-1"], ["0-1", "1-0"]);
    let mut record = PlayerRecord::default();
    for PlayedGame { row, .. } in games {
        record.games += 1;
        record.wins += usize::from(row.result == win);
        record.draws += usize::from(row.result == "1/2-1/2");
        record.losses += usize::from(row.result == loss);
        let year = pgn_year(&row.date).filter(|&year| year > 0);
        record.last_year = record.last_year.max(year);
    }
    record
}

/// The groups with the most games first. Equal ones follow the alphabet, and the group without a
/// name comes last.
fn groups<'a, Name: Copy + Eq + Hash + Ord>(
    games: &[&'a PlayedGame],
    name: impl Fn(&PlayedGame) -> Option<Name>,
) -> Vec<(Option<Name>, Vec<&'a PlayedGame>)> {
    let mut groups = HashMap::<_, Vec<_>>::new();
    for game in games {
        groups.entry(name(game)).or_default().push(*game);
    }
    let mut groups: Vec<_> = groups.into_iter().collect();
    groups.sort_by_key(|(name, games)| (name.is_none(), Reverse(games.len()), *name));
    groups
}

fn most_common<'a>(lines: impl Iterator<Item = &'a [u16]>) -> &'a [u16] {
    let mut counts = BTreeMap::<_, usize>::new();
    for line in lines {
        *counts.entry((line.len(), line)).or_default() += 1;
    }
    let common = counts
        .into_iter()
        .max_by_key(|(line, games)| (*games, Reverse(*line)));
    common.map_or(&[], |((_, line), _)| line)
}

/// Follows the most frequent next move while at least two games share it.
fn most_played(games: &[&PlayedGame], start: &[u16]) -> Vec<u16> {
    let mut line = start.to_vec();
    let lines = games.iter().map(|game| game.moves.as_slice());
    let mut lines: Vec<_> = lines.filter(|moves| moves.starts_with(start)).collect();
    while line.len() < LINE_PLIES {
        let mut counts = BTreeMap::<_, usize>::new();
        for played in lines.iter().filter_map(|moves| moves.get(line.len())) {
            *counts.entry(*played).or_default() += 1;
        }
        let next = counts
            .into_iter()
            .filter(|(_, games)| *games > 1)
            .max_by_key(|(played, games)| (*games, Reverse(*played)));
        let Some((played, _)) = next else {
            break;
        };
        line.push(played);
        lines.retain(|moves| moves.starts_with(&line));
    }
    line
}

fn describe(moves: &[u16]) -> io::Result<OpeningLine> {
    let mut position = Chess::default();
    let mut words = Vec::new();
    for played in moves {
        let legal = legal_move(*played, &position)?;
        if position.turn().is_white() {
            words.push(format!("{}.", position.fullmoves()));
        }
        words.push(notation(legal.map_or(Move::Null, Move::Legal), &position));
        advance(&mut position, legal)?;
    }
    Ok(OpeningLine {
        text: words.join(" "),
        plies: moves.len(),
    })
}

fn prepared_opening(
    name: Option<&'static str>,
    games: &[&PlayedGame],
    side: Color,
) -> io::Result<PreparedOpening> {
    let ways = games
        .iter()
        .map(|game| game.way_into(|(opening, _)| opening == name));
    let moves = most_common(ways);
    let variations = groups(games, |game| game.opening().1).into_iter();
    let variations = variations.map(|(variation, games)| {
        let ways = games.iter().map(|game| {
            game.way_into(|passed| {
                passed.0 == name && (variation.is_none() || passed.1 == variation)
            })
        });
        Ok(PreparedVariation {
            name: variation,
            moves: describe(most_common(ways))?,
            record: record(games.iter().copied(), side),
        })
    });
    let mut latest: Vec<_> = games.iter().map(|game| &game.row).collect();
    latest.sort_by_cached_key(|row| {
        let day = days(&row.date).map(|days| *days.start());
        Reverse((day, row.number))
    });
    Ok(PreparedOpening {
        name,
        moves: describe(moves)?,
        record: record(games.iter().copied(), side),
        variations: variations.collect::<io::Result<_>>()?,
        most_played: describe(&most_played(games, moves))?,
        latest: latest.into_iter().take(LATEST_GAMES).cloned().collect(),
    })
}

fn prepared_side(games: &[PlayedGame], player: &str, side: Color) -> io::Result<PreparedSide> {
    let games = games
        .iter()
        .filter(|game| side.fold_wb(&game.row.white, &game.row.black) == player);
    let games: Vec<_> = games.collect();
    let openings = groups(&games, |game| game.opening().0).into_iter();
    Ok(PreparedSide {
        record: record(games.iter().copied(), side),
        openings: openings
            .map(|(name, games)| prepared_opening(name, &games, side))
            .collect::<io::Result<_>>()?,
    })
}

impl Database {
    /// Sorts the main lines of a player by opening. The name must be exactly the one in the
    /// games, and only games whose row passes the test count.
    pub fn preparation(
        &mut self,
        player: &str,
        among: impl Fn(&PgnGameRow) -> bool + Sync,
    ) -> Result<Preparation, OpenError> {
        let query = GameQuery {
            players: vec![player.to_owned()],
            ..GameQuery::default()
        };
        let list = self.query_filtered(&query, None, |row| {
            (row.white == player || row.black == player) && among(row)
        })?;
        let numbers: Vec<_> = list.rows.iter().map(|row| row.number).collect();
        let games = self.read_shares(&numbers, |games, number| {
            let mut moves = Vec::new();
            let mut names = Vec::new();
            let read = games
                .at(number - 1)?
                .index_game(number, |position, _, played| {
                    if let Some(opening) = opening_at(position) {
                        names.push((moves.len(), split_name(opening.name)));
                    }
                    moves.extend(played);
                })?;
            // The line of a set-up position cannot be told from the starting position.
            if read.set_up.is_some() {
                moves.clear();
                names.clear();
            }
            Ok(Some(PlayedGame {
                row: read.row,
                moves,
                names,
            }))
        })?;
        Ok(Preparation {
            white: prepared_side(&games, player, Color::White)?,
            black: prepared_side(&games, player, Color::Black)?,
        })
    }
}
