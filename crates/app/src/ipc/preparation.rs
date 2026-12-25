//! The openings of one player in a collection, for an opponent who prepares.

use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::database_collection::{database_error, open_database};
use super::database_games::percent;
use super::{DatabaseGameQuery, GameRow, Response};

/// Whose games to sort by opening.
#[derive(Clone, Deserialize, TS)]
pub struct PreparationQuery {
    /// The whole name as the games write it.
    player: String,
    /// Only the games that match these filters count. Their order and page have no effect.
    games: DatabaseGameQuery,
}

/// The games of the player with one colour.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct PreparedSide {
    record: PlayerRecord,
    /// Most played first.
    openings: Vec<PreparedOpening>,
}

/// Results from the player's point of view.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
struct PlayerRecord {
    games: usize,
    wins: usize,
    draws: usize,
    losses: usize,
    /// The points in finished games as a percentage.
    score: Option<String>,
    last_year: Option<u16>,
}

/// Moves from the starting position.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
struct OpeningLine {
    text: String,
    /// The number of moves of either side.
    plies: usize,
}

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
struct PreparedOpening {
    /// Absent for games that reach no position with a known name.
    name: Option<String>,
    moves: OpeningLine,
    record: PlayerRecord,
    /// Most played first.
    variations: Vec<PreparedVariation>,
    most_played: OpeningLine,
    /// The latest games, the last one first.
    latest: Vec<GameRow>,
}

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
struct PreparedVariation {
    /// Absent for games outside the named variations.
    name: Option<String>,
    moves: OpeningLine,
    record: PlayerRecord,
}

impl PreparationQuery {
    pub(super) fn answer(self, path: &Path) -> io::Result<Response> {
        let mut database = open_database(path)?;
        let among = self.games.predicate(&database)?;
        let found = database
            .preparation(&self.player, among)
            .map_err(database_error)?;
        Ok(Response::PreparePlayer {
            white: found.white.into(),
            black: found.black.into(),
        })
    }
}

impl From<zobrist_store::PreparedSide> for PreparedSide {
    fn from(side: zobrist_store::PreparedSide) -> Self {
        Self {
            record: side.record.into(),
            openings: side.openings.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<zobrist_store::PlayerRecord> for PlayerRecord {
    fn from(record: zobrist_store::PlayerRecord) -> Self {
        let zobrist_store::PlayerRecord {
            games,
            wins,
            draws,
            losses,
            last_year,
        } = record;
        Self {
            games,
            wins,
            draws,
            losses,
            score: percent(2 * wins + draws, wins + draws + losses),
            last_year,
        }
    }
}

impl From<zobrist_store::OpeningLine> for OpeningLine {
    fn from(line: zobrist_store::OpeningLine) -> Self {
        Self {
            text: line.text,
            plies: line.plies,
        }
    }
}

impl From<zobrist_store::PreparedOpening> for PreparedOpening {
    fn from(opening: zobrist_store::PreparedOpening) -> Self {
        Self {
            name: opening.name.map(str::to_owned),
            moves: opening.moves.into(),
            record: opening.record.into(),
            variations: opening.variations.into_iter().map(Into::into).collect(),
            most_played: opening.most_played.into(),
            latest: opening.latest.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<zobrist_store::PreparedVariation> for PreparedVariation {
    fn from(variation: zobrist_store::PreparedVariation) -> Self {
        Self {
            name: variation.name.map(str::to_owned),
            moves: variation.moves.into(),
            record: variation.record.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::json;
    use zobrist_store::import_pgn;

    use super::*;

    #[test]
    fn tells_what_an_opponent_plays_among_the_filtered_games() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let source = directory.path().join("games.pgn");
        let path = directory.path().join("Club.zobrist");
        fs::write(
            &source,
            "[White \"Ada\"]\n[Black \"Lena\"]\n[Date \"2024.03.01\"]\n[Result \"0-1\"]\n\n\
             1. e4 c6 2. d4 d5 0-1\n\n\
             [White \"Ben\"]\n[Black \"Lena\"]\n[Date \"2025.03.01\"]\n[Result \"1/2-1/2\"]\n\n\
             1. e4 c6 2. d4 d5 1/2-1/2\n\n\
             [White \"Lena\"]\n[Black \"Ben\"]\n[Date \"2019.03.01\"]\n[Result \"1-0\"]\n\n\
             1. e4 c6 1-0\n",
        )?;
        import_pgn(&source, &path, |_| Ok(())).unwrap();
        let query: PreparationQuery = serde_json::from_value(json!({
            "player": "Lena",
            "games": {"extra": {"since": 2024}, "sort": "Number", "descending": false, "page": 1},
        }))
        .unwrap();
        let record = json!({"games": 2, "wins": 1, "draws": 1, "losses": 0,
            "score": "75%", "last_year": 2025});
        let entry = json!({"text": "1. e4 c6", "plies": 2});
        assert_eq!(
            json!(query.answer(&path)?),
            json!({
                "type": "PreparePlayer",
                "white": {"openings": [], "record": {"games": 0, "wins": 0, "draws": 0,
                    "losses": 0, "score": null, "last_year": null}},
                "black": {"record": record, "openings": [{
                    "name": "Caro-Kann Defense", "moves": entry, "record": record,
                    "variations": [{"name": null, "moves": entry, "record": record}],
                    "most_played": {"text": "1. e4 c6 2. d4 d5", "plies": 4},
                    "latest": [
                        {"number": 2, "white": "Ben", "black": "Lena", "result": "1/2-1/2",
                         "date": "2025.03.01", "event": "?"},
                        {"number": 1, "white": "Ada", "black": "Lena", "result": "0-1",
                         "date": "2024.03.01", "event": "?"},
                    ],
                }]},
            })
        );
        Ok(())
    }
}
