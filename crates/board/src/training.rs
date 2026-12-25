//! The training results that the devices of a player share through the account.

use serde::{Deserialize, Serialize};

/// One result as the account keeps it. It is never changed, and nobody can tell which app wrote it.
/// An entry of another type or version belongs to a newer app and is left alone, and so are fields
/// that this app does not know. A field that changes its meaning needs a new version.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "type")]
pub enum TrainingEntry {
    /// The first try of one visit to a puzzle.
    #[serde(rename = "puzzle")]
    Puzzle(PuzzleTry),
}

/// The first try of one visit to a puzzle.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct PuzzleTry {
    version: First,
    /// The puzzle as `zobrist_core::puzzle::Puzzle::key` names it.
    pub position: String,
    /// In seconds since 1970.
    pub at: u64,
    /// Whether the player solved it without a wrong move and without a look at the solution.
    pub solved: bool,
    /// Absent for a puzzle of the player's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lichess: Option<LichessPuzzle>,
}

/// A puzzle of Lichess as it was at the time of the try. A few of these puzzles share a position and
/// differ in their solutions.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct LichessPuzzle {
    /// The name of the puzzle on Lichess.
    pub id: String,
    /// How hard it is.
    pub rating: u16,
    /// How sure Lichess is of the rating.
    pub deviation: u16,
}

/// The number of the first version, which is the only one so far.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(try_from = "u8", into = "u8")]
struct First;

impl TryFrom<u8> for First {
    type Error = &'static str;

    fn try_from(version: u8) -> Result<Self, Self::Error> {
        (version == 1).then_some(Self).ok_or("Another version")
    }
}

impl From<First> for u8 {
    fn from(First: First) -> Self {
        1
    }
}

impl PuzzleTry {
    /// A try at a puzzle that ended at this time, in seconds since 1970.
    #[must_use]
    pub fn new(position: String, at: u64, solved: bool, lichess: Option<LichessPuzzle>) -> Self {
        Self {
            version: First,
            position,
            at,
            solved,
            lichess,
        }
    }

    /// Whether this try counts for the puzzle at this position. One without a name on Lichess was
    /// made in a collection of the player's own and counts for every puzzle there.
    #[must_use]
    pub fn counts_for(&self, position: &str, lichess: &str) -> bool {
        self.position == position
            && self
                .lichess
                .as_ref()
                .is_none_or(|puzzle| puzzle.id == lichess)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SOLVED: &str = r#"{"type":"puzzle","version":1,"position":"4k3/8/8/8/8/8/p7/4K3 b - -","at":1800000000,"solved":true,"lichess":{"id":"00008","rating":1866,"deviation":76}}"#;

    fn read(entry: &str) -> Option<TrainingEntry> {
        serde_json::from_str(entry).ok()
    }

    #[test]
    fn a_result_reads_the_same_on_every_device() {
        let lichess = LichessPuzzle {
            id: "00008".into(),
            rating: 1866,
            deviation: 76,
        };
        let position = "4k3/8/8/8/8/8/p7/4K3 b - -";
        let entry = TrainingEntry::Puzzle(PuzzleTry::new(
            position.into(),
            1_800_000_000,
            true,
            Some(lichess),
        ));
        assert_eq!(serde_json::to_string(&entry).unwrap(), SOLVED);
        assert_eq!(read(SOLVED), Some(entry));
        let own = r#"{"type":"puzzle","version":1,"position":"4k3/8/8/8/8/8/p7/4K3 b - -","at":1800000000,"solved":false}"#;
        let entry =
            TrainingEntry::Puzzle(PuzzleTry::new(position.into(), 1_800_000_000, false, None));
        assert_eq!(serde_json::to_string(&entry).unwrap(), own);
        assert_eq!(read(own), Some(entry));
    }

    #[test]
    fn an_entry_of_a_newer_app_is_left_alone_and_its_new_fields_are_passed_over() {
        assert_eq!(
            read(&SOLVED.replace(r#""version":1"#, r#""version":2"#)),
            None
        );
        assert_eq!(read(&SOLVED.replace("puzzle", "opening")), None);
        assert_eq!(
            read(&SOLVED.replace(r#""at""#, r#""seconds":7,"at""#)),
            read(SOLVED)
        );
    }
}
