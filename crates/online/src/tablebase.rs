use std::path::Path;
use std::{fmt, io};

use serde_json::Value;

use crate::{Endpoint, FetchError, REQUEST_TIMEOUT, read_response, request};

/// The result with best play for the side that was to move at lookup.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TablebaseOutcome {
    /// A forced win.
    Win,
    /// A draw with best play.
    Draw,
    /// A forced loss.
    Loss,
    /// A win prevented by the 50-move rule.
    CursedWin,
    /// A loss prevented by the 50-move rule.
    BlessedLoss,
    /// The service cannot settle if the 50-move rule prevents a win.
    WinOrDraw,
    /// The service cannot settle if the 50-move rule prevents a loss.
    LossOrDraw,
    /// The result is unknown.
    Unknown,
}

impl TablebaseOutcome {
    fn from_category(value: &Value) -> Result<Self, TablebaseError> {
        match value.as_str() {
            Some("win") => Ok(Self::Win),
            Some("loss") => Ok(Self::Loss),
            Some("draw") => Ok(Self::Draw),
            Some("cursed-win") => Ok(Self::CursedWin),
            Some("blessed-loss") => Ok(Self::BlessedLoss),
            Some("syzygy-win" | "maybe-win") => Ok(Self::WinOrDraw),
            Some("syzygy-loss" | "maybe-loss") => Ok(Self::LossOrDraw),
            Some("unknown") => Ok(Self::Unknown),
            _ => Err(TablebaseError::Unavailable),
        }
    }

    /// Whether one side makes progress towards a win, so that a distance has a meaning.
    #[must_use]
    pub fn is_decisive(self) -> bool {
        matches!(
            self,
            Self::Win | Self::Loss | Self::WinOrDraw | Self::LossOrDraw
        )
    }

    /// The same result as the opponent sees it.
    #[must_use]
    pub fn opposite(self) -> Self {
        match self {
            Self::Win => Self::Loss,
            Self::Loss => Self::Win,
            Self::CursedWin => Self::BlessedLoss,
            Self::BlessedLoss => Self::CursedWin,
            Self::WinOrDraw => Self::LossOrDraw,
            Self::LossOrDraw => Self::WinOrDraw,
            Self::Draw | Self::Unknown => self,
        }
    }
}

impl fmt::Display for TablebaseOutcome {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Win => "Win",
            Self::Draw => "Draw",
            Self::Loss => "Loss",
            Self::CursedWin => "Draw (win without the 50-move rule)",
            Self::BlessedLoss => "Draw (loss without the 50-move rule)",
            Self::WinOrDraw => "Win or draw (50-move rule)",
            Self::LossOrDraw => "Loss or draw (50-move rule)",
            Self::Unknown => "Unknown",
        })
    }
}

/// How far the result is with best play, counted in half-moves from the position looked up.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TablebaseDistance {
    /// Mate, by either side.
    Mate(u64),
    /// The next capture or pawn move, which restarts the count of the 50-move rule.
    Zeroing(u64),
}

impl TablebaseDistance {
    fn read(entry: &Value) -> Option<Self> {
        let distance = |field| entry[field].as_i64().map(i64::unsigned_abs);
        if entry["checkmate"] == true {
            return Some(Self::Mate(0));
        }
        distance("dtm")
            .map(Self::Mate)
            .or_else(|| distance("dtz").map(Self::Zeroing))
    }

    /// The distance from the position before `entry`, a move that leads to this distance.
    fn before(self, entry: &Value) -> Self {
        match self {
            Self::Mate(plies) => Self::Mate(plies.saturating_add(1)),
            Self::Zeroing(_) if entry["zeroing"] == true => Self::Zeroing(1),
            Self::Zeroing(plies) => Self::Zeroing(plies.saturating_add(1)),
        }
    }
}

impl fmt::Display for TablebaseDistance {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            // Players count a mate in the moves of the side that mates.
            Self::Mate(plies) => write!(formatter, "Mate in {}", plies.div_ceil(2)),
            Self::Zeroing(plies) => write!(formatter, "DTZ {plies}"),
        }
    }
}

/// A legal move and the result it achieves for its player.
#[derive(Debug, Eq, PartialEq)]
pub struct TablebaseMove {
    /// The move in UCI notation as supplied by Lichess.
    pub uci: String,
    /// Standard algebraic notation as supplied by Lichess.
    pub san: String,
    /// Outcome for the player making this move.
    pub outcome: TablebaseOutcome,
    /// How far that outcome is. A draw has no distance.
    pub distance: Option<TablebaseDistance>,
}

/// The position outcome and its legal moves in tablebase order.
#[derive(Debug, Eq, PartialEq)]
pub struct TablebaseResult {
    /// Outcome for the side to move.
    pub outcome: TablebaseOutcome,
    /// How far that outcome is. A draw has no distance.
    pub distance: Option<TablebaseDistance>,
    /// Moves ordered best first.
    pub moves: Vec<TablebaseMove>,
}

/// Why the endgame lookup could not return a result.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TablebaseError {
    /// Lichess asked for a pause between requests.
    RateLimited,
    /// The connection, service or returned position data was unavailable.
    Unavailable,
}

impl fmt::Display for TablebaseError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RateLimited => FetchError::RateLimited.fmt(formatter),
            Self::Unavailable => {
                formatter.write_str("Lichess tablebase is unavailable. Try again.")
            }
        }
    }
}

impl std::error::Error for TablebaseError {}

/// Look up a standard chess position by its full FEN.
pub fn lookup_tablebase(fen: &str) -> Result<TablebaseResult, TablebaseError> {
    let bytes = request(
        Endpoint::Tablebase(fen),
        "application/json",
        Some(REQUEST_TIMEOUT),
        read_response,
    )
    .map_err(|error| {
        if error == FetchError::RateLimited {
            TablebaseError::RateLimited
        } else {
            TablebaseError::Unavailable
        }
    })?;
    parse_tablebase(&bytes)
}

fn parse_tablebase(bytes: &[u8]) -> Result<TablebaseResult, TablebaseError> {
    let position: Value = serde_json::from_slice(bytes).map_err(|_| TablebaseError::Unavailable)?;
    let outcome = TablebaseOutcome::from_category(&position["category"])?;
    let mut moves = Vec::new();
    for entry in position["moves"]
        .as_array()
        .ok_or(TablebaseError::Unavailable)?
    {
        let text = |field| {
            entry[field]
                .as_str()
                .map(str::to_owned)
                .ok_or(TablebaseError::Unavailable)
        };
        // A move's category describes the resulting position with the opponent to move.
        let outcome = TablebaseOutcome::from_category(&entry["category"])?.opposite();
        moves.push(TablebaseMove {
            uci: text("uci")?,
            san: text("san")?,
            outcome,
            distance: TablebaseDistance::read(entry)
                .filter(|_| outcome.is_decisive())
                .map(|distance| distance.before(entry)),
        });
    }
    Ok(TablebaseResult {
        outcome,
        // A finished game is no distance away.
        distance: TablebaseDistance::read(&position)
            .filter(|distance| outcome.is_decisive() && *distance != TablebaseDistance::Mate(0)),
        moves,
    })
}

/// Reads one Syzygy file with up to 5 pieces, such as `KQvK.rtbw`, from the mirror that Lichess
/// offers for downloads. The caller must check the content.
pub fn fetch_table(
    name: &str,
    consume: impl FnOnce(&mut dyn io::Read) -> io::Result<()>,
) -> io::Result<()> {
    let results = Path::new(name)
        .extension()
        .is_some_and(|kind| kind == "rtbw");
    let folder = if results { "3-4-5-wdl" } else { "3-4-5-dtz" };
    request(
        Endpoint::Table(&format!("/tables/standard/{folder}/{name}")),
        "application/octet-stream",
        None,
        |mut response| consume(&mut response),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn black_can_take_the_queen_to_draw_but_loses_by_retreating() {
        let reply = br#"{"category":"draw","moves":[
            {"uci":"e8d7","san":"Kxd7","category":"draw"},
            {"uci":"e8f8","san":"Kf8","category":"win"}
        ]}"#;
        let result = parse_tablebase(reply).unwrap();
        assert_eq!(result.outcome.to_string(), "Draw");
        assert_eq!(
            result
                .moves
                .iter()
                .map(|entry| (entry.san.as_str(), entry.outcome.to_string()))
                .collect::<Vec<_>>(),
            [("Kxd7", "Draw".into()), ("Kf8", "Loss".into())]
        );
    }

    #[test]
    fn the_fifty_move_rule_and_unknown_results_apply_to_both_sides() {
        for (category, before, after) in [
            ("win", "Win", "Loss"),
            ("loss", "Loss", "Win"),
            ("draw", "Draw", "Draw"),
            (
                "cursed-win",
                "Draw (win without the 50-move rule)",
                "Draw (loss without the 50-move rule)",
            ),
            (
                "blessed-loss",
                "Draw (loss without the 50-move rule)",
                "Draw (win without the 50-move rule)",
            ),
            (
                "syzygy-win",
                "Win or draw (50-move rule)",
                "Loss or draw (50-move rule)",
            ),
            (
                "syzygy-loss",
                "Loss or draw (50-move rule)",
                "Win or draw (50-move rule)",
            ),
            (
                "maybe-win",
                "Win or draw (50-move rule)",
                "Loss or draw (50-move rule)",
            ),
            (
                "maybe-loss",
                "Loss or draw (50-move rule)",
                "Win or draw (50-move rule)",
            ),
            ("unknown", "Unknown", "Unknown"),
        ] {
            let reply = format!(
                r#"{{"category":"{category}","moves":[{{"uci":"e8f8","san":"Kf8","category":"{category}"}}]}}"#
            );
            let result = parse_tablebase(reply.as_bytes()).unwrap();
            assert_eq!(result.outcome.to_string(), before);
            assert_eq!(result.moves[0].outcome.to_string(), after);
        }
    }

    #[test]
    fn a_decided_position_counts_the_moves_to_mate_or_to_the_next_capture_or_pawn_move() {
        let distances = |reply: &str| {
            let result = parse_tablebase(reply.as_bytes()).unwrap();
            std::iter::once(result.distance)
                .chain(result.moves.iter().map(|entry| entry.distance))
                .map(|distance| distance.map(|distance| distance.to_string()))
                .collect::<Vec<_>>()
        };
        let text = |distance: &str| Some(distance.to_owned());
        assert_eq!(
            distances(
                r#"{"category":"win","dtm":3,"dtz":3,"moves":[
                    {"uci":"a1a8","san":"Ra8#","category":"loss","checkmate":true,"dtm":null,"dtz":null},
                    {"uci":"a1a2","san":"Ra2","category":"loss","dtm":-2,"dtz":-2},
                    {"uci":"a1h1","san":"Rh1","category":"draw","dtm":0,"dtz":0}
                ]}"#
            ),
            [
                text("Mate in 2"),
                text("Mate in 1"),
                text("Mate in 2"),
                None
            ]
        );
        assert_eq!(
            distances(
                r#"{"category":"loss","dtm":-4,"dtz":-4,"moves":[
                    {"uci":"h8h7","san":"Kh7","category":"win","dtm":3,"dtz":3}
                ]}"#
            ),
            [text("Mate in 2"), text("Mate in 2")]
        );
        assert_eq!(
            distances(r#"{"category":"loss","checkmate":true,"moves":[]}"#),
            [None]
        );
        assert_eq!(
            distances(
                r#"{"category":"win","dtm":null,"dtz":23,"moves":[
                    {"uci":"a1a2","san":"Ra2","category":"loss","dtm":null,"dtz":-22,"zeroing":false},
                    {"uci":"b6b7","san":"b7","category":"loss","dtm":null,"dtz":-40,"zeroing":true},
                    {"uci":"a1a3","san":"Ra3","category":"blessed-loss","dtm":null,"dtz":-104}
                ]}"#
            ),
            [text("DTZ 23"), text("DTZ 23"), text("DTZ 1"), None]
        );
    }

    #[test]
    fn incomplete_replies_do_not_return_partial_results() {
        for bytes in [
            r#"{"category":"win"}"#,
            r#"{"category":"draw","moves":[{"uci":"e8d7","san":"Kxd7","category":"draw"},{"uci":"e8f8","san":"Kf8"}]}"#,
            r#"{"category":"unknown","moves":[{"uci":"e8f8","category":"loss"}]}"#,
            r#"{"category":"unknown","moves":[{"san":"Kf8","category":"loss"}]}"#,
            r#"{"category":"misspelled","moves":[]}"#,
            "{}",
        ] {
            assert_eq!(
                parse_tablebase(bytes.as_bytes()),
                Err(TablebaseError::Unavailable)
            );
        }
    }
}
