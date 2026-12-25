//! The puzzles that a player solves on a board of the page Tactics.

use serde::{Deserialize, Serialize};
use shakmaty::{Chess, EnPassantMode, Position as _, Square, fen::Fen};
use ts_rs::TS;
use zobrist_core::editor::board_target;
use zobrist_core::puzzle::{BoardMove, Judgement, Promotion as PuzzlePromotion, Shown};

use crate::edit::Promotion;
use crate::picture::{LegalMove, MoveSquares, Side};
use crate::position::square;

/// What the board shows during an exercise and after it.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExercisePosition {
    fen: String,
    turn: Side,
    in_check: bool,
    legal_moves: Vec<LegalMove>,
    /// The move that led here, unless the game starts here.
    last_move: Option<MoveSquares>,
}

impl ExercisePosition {
    /// The position with the move that led to it.
    #[must_use]
    pub fn new(position: &Chess, last_move: Option<MoveSquares>) -> Self {
        Self {
            fen: Fen::from_position(position, EnPassantMode::Legal).to_string(),
            turn: position.turn().into(),
            in_check: position.is_check(),
            legal_moves: LegalMove::all(position),
            last_move,
        }
    }
}

impl From<Shown> for ExercisePosition {
    fn from(shown: Shown) -> Self {
        Self {
            fen: shown.fen,
            turn: if shown.white_to_move {
                Side::White
            } else {
                Side::Black
            },
            in_check: shown.in_check,
            legal_moves: shown.legal_moves.into_iter().map(Into::into).collect(),
            last_move: shown.last_move.map(|[from, to]| MoveSquares { from, to }),
        }
    }
}

/// A move on the board of an exercise.
#[derive(Clone, Copy, Debug, Deserialize, TS)]
pub struct ExerciseMove {
    #[serde(with = "square")]
    #[ts(as = "String")]
    from: Square,
    #[serde(with = "square")]
    #[ts(as = "String")]
    to: Square,
    /// The new piece when a pawn promotes.
    promotion: Option<Promotion>,
}

impl ExerciseMove {
    /// The legal move that the player made on the board.
    #[must_use]
    pub fn find(self, position: &Chess) -> Option<shakmaty::Move> {
        position.legal_moves().into_iter().find(|candidate| {
            candidate.from() == Some(self.from)
                && candidate.promotion() == self.promotion.map(Into::into)
                && board_target(*candidate, position.turn()) == self.to
        })
    }
}

impl From<ExerciseMove> for BoardMove {
    fn from(played: ExerciseMove) -> Self {
        Self {
            from: played.from.to_string(),
            to: played.to.to_string(),
            promotion: played.promotion.map(|piece| match piece {
                Promotion::Queen => PuzzlePromotion::Queen,
                Promotion::Rook => PuzzlePromotion::Rook,
                Promotion::Bishop => PuzzlePromotion::Bishop,
                Promotion::Knight => PuzzlePromotion::Knight,
            }),
        }
    }
}

/// What a try at a puzzle came to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
pub enum PuzzleResult {
    /// Without a wrong move and without a look at the solution.
    Solved,
    /// With a wrong move or a look at the solution.
    Missed,
}

impl PuzzleResult {
    /// The result of a try that solved the puzzle or missed it.
    #[must_use]
    pub fn of(solved: bool) -> Self {
        if solved { Self::Solved } else { Self::Missed }
    }
}

/// What became of a move in a puzzle.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum PuzzleAnswer {
    /// The solution does not hold the move.
    Wrong {
        /// The move with its number.
        notation: String,
    },
    /// The move is right, and the player has to find another one after the reply.
    Reply {
        /// The move with its number.
        notation: String,
        /// The position after it.
        after: ExercisePosition,
        /// The position after the reply.
        position: ExercisePosition,
    },
    /// The puzzle is over: the move was the last one, or the player gave up.
    Solved {
        /// The last move, or the one that the player did not find, with its number.
        notation: String,
        /// All moves of the solution with their numbers.
        solution: String,
        /// The position at the end.
        position: ExercisePosition,
    },
}

impl PuzzleAnswer {
    /// Whether this answer decides the first try, and whether that try solved the puzzle. A
    /// player who `gave_up` missed it.
    #[must_use]
    pub fn result(&self, gave_up: bool) -> Option<bool> {
        match self {
            Self::Wrong { .. } => Some(false),
            Self::Reply { .. } => None,
            Self::Solved { .. } => Some(!gave_up),
        }
    }
}

impl From<Judgement> for PuzzleAnswer {
    fn from(judgement: Judgement) -> Self {
        match judgement {
            Judgement::Wrong { notation } => Self::Wrong { notation },
            Judgement::Reply {
                notation,
                after,
                position,
            } => Self::Reply {
                notation,
                after: after.into(),
                position: position.into(),
            },
            Judgement::Solved {
                notation,
                solution,
                position,
            } => Self::Solved {
                notation,
                solution,
                position: position.into(),
            },
        }
    }
}

/// A package of ready-made puzzles that the player can download.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PuzzlePackage {
    /// Stays the same when a newer version of the package comes out.
    pub id: String,
    /// The lowest rating.
    pub min_rating: u16,
    /// The highest rating, or none if it is open.
    pub max_rating: Option<u16>,
    /// Counts the packages of this range from 1. The first one holds the best-tested puzzles.
    pub part: u16,
    /// How many puzzles it holds.
    pub puzzles: u32,
    /// The size of the download.
    pub bytes: u32,
    /// Whether it is on this device.
    pub downloaded: bool,
}

/// How far the running download of a package is.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
pub struct PuzzleDownload {
    /// The package.
    pub id: String,
    /// The bytes that are here.
    pub received: u32,
}

/// A place in a package, whose puzzles are in the order of their ratings.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
pub struct PuzzleStart {
    /// A round rating.
    pub rating: u16,
    /// The first puzzle with this rating or a higher one.
    pub number: u32,
}

/// A puzzle of a package. It does not tell the solution.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct PackagePuzzle {
    /// Its place in the package, from 1.
    pub number: u32,
    /// How hard it is.
    pub rating: u16,
    /// What the board shows at the start.
    pub position: ExercisePosition,
    /// What the last try came to, or nothing before the first one.
    pub last: Option<PuzzleResult>,
}

/// Requests about the packages of ready-made puzzles.
#[derive(Clone, Debug, Deserialize, TS)]
#[serde(tag = "type")]
pub enum PuzzlePackageRequest {
    /// List the packages that the player can download or has.
    ListPuzzlePackages,
    /// Download a package. The answer comes when it is on this device. One download runs at a
    /// time.
    DownloadPuzzlePackage {
        /// The package.
        id: String,
    },
    /// Ask how far the download is.
    PollPuzzleDownload,
    /// Stop the download.
    CancelPuzzleDownload,
    /// Delete a package from this device. The results stay.
    RemovePuzzlePackage {
        /// The package.
        id: String,
    },
    /// Open a downloaded package.
    OpenPuzzlePackage {
        /// The package.
        id: String,
    },
    /// Find the next puzzles of a package.
    ListPackagePuzzles {
        /// The package.
        id: String,
        /// The first puzzle to look at.
        from: u32,
        /// Whether to find also the puzzles that the player knows for now.
        all: bool,
    },
    /// Judge a move in a puzzle of a package, or give it up.
    AnswerPackagePuzzle(PackageQuestion),
    /// Open a copy of a puzzle in a board tab.
    OpenPackagePuzzle {
        /// The package.
        id: String,
        /// The puzzle.
        number: u32,
    },
}

/// A move to judge in one puzzle of a package.
#[derive(Clone, Debug, Deserialize, TS)]
pub struct PackageQuestion {
    /// The package.
    pub id: String,
    /// The puzzle.
    pub number: u32,
    /// The right moves of the player so far. The replies follow from them.
    pub found: Vec<ExerciseMove>,
    /// The next move on the board. Without one the player gives up.
    pub played: Option<ExerciseMove>,
    /// Whether the player already missed this puzzle. Only the first try counts.
    pub missed: bool,
}
