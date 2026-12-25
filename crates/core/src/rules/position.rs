use std::hash::{Hash, Hasher};
use std::num::NonZeroU32;

use super::board::{Board, Piece};
use super::square::{Color, Square, Squares};
use super::written::WrittenPosition;

/// Where kings and rooks have to stand to castle.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CastlingRules {
    /// The king stands on the e-file and the rooks stand in the corners.
    Standard,
    /// The king stands anywhere between the rooks. The start of ordinary chess is one of the 960
    /// starting positions too.
    Chess960,
}

/// A position that can be played: each side has one king, and the side that just moved is not in
/// check.
///
/// Two positions are equal if the same pieces stand on the same squares, the same side is to move
/// and the same moves are legal, now and later. The counters and the name of the castling rules
/// make no difference.
#[derive(Clone, Debug)]
pub struct ChessPosition {
    pub(super) board: Board,
    pub(super) turn: Color,
    /// The rooks that may still castle.
    pub(super) castling_rooks: Squares,
    pub(super) castling_rules: CastlingRules,
    /// The square that a pawn has just passed, even if nothing can capture it there.
    pub(super) passed_square: Option<Square>,
    pub(super) halfmoves: u32,
    pub(super) fullmoves: NonZeroU32,
}

impl PartialEq for ChessPosition {
    fn eq(&self, other: &Self) -> bool {
        self.board == other.board
            && self.turn == other.turn
            && self.castling_rooks == other.castling_rooks
            && (self.passed_square == other.passed_square
                || self.en_passant() == other.en_passant())
    }
}

impl Eq for ChessPosition {}

impl Hash for ChessPosition {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.board.hash(state);
        self.turn.hash(state);
        self.castling_rooks.hash(state);
        self.en_passant().hash(state);
    }
}

impl Default for ChessPosition {
    /// The position in which a game starts.
    fn default() -> Self {
        let start = WrittenPosition::start();
        Self {
            board: start.board,
            turn: start.turn,
            castling_rooks: start.castling_rooks,
            castling_rules: CastlingRules::Standard,
            passed_square: start.en_passant,
            halfmoves: start.halfmoves,
            fullmoves: start.fullmoves,
        }
    }
}

impl ChessPosition {
    /// The pieces on their squares.
    #[must_use]
    pub fn board(&self) -> &Board {
        &self.board
    }

    /// The side to move.
    #[must_use]
    pub fn turn(&self) -> Color {
        self.turn
    }

    /// The squares of the rooks that may still castle.
    #[must_use]
    pub fn castling_rooks(&self) -> Squares {
        self.castling_rooks
    }

    /// Whether the game is played with the castling rules of Chess960.
    #[must_use]
    pub fn castling_rules(&self) -> CastlingRules {
        self.castling_rules
    }

    /// The halfmoves since the last capture or pawn move.
    #[must_use]
    pub fn halfmoves(&self) -> u32 {
        self.halfmoves
    }

    /// The number of the current move, which grows after each move of Black.
    #[must_use]
    pub fn fullmoves(&self) -> NonZeroU32 {
        self.fullmoves
    }

    /// Whether the king of the side to move is attacked.
    #[must_use]
    pub fn in_check(&self) -> bool {
        !self.checkers().is_empty()
    }

    /// The king of the side to move. Only a position that is still being checked can lack it.
    pub(super) fn king(&self) -> Option<Square> {
        self.board.pieces(self.turn, Piece::King).first()
    }

    /// The pieces that attack the king of the side to move.
    pub(super) fn checkers(&self) -> Squares {
        self.king().map_or(Squares::NONE, |king| {
            self.board
                .attackers(self.turn.other(), king, self.board.occupied())
        })
    }

    /// The FEN of this position. It names an en passant square only if a pawn can capture there, so
    /// equal positions differ at most in their counters and in the letters of castling rights.
    #[must_use]
    pub fn fen(&self) -> String {
        let written = WrittenPosition {
            en_passant: self.en_passant(),
            ..self.written()
        };
        written.to_string()
    }

    /// The fields of the FEN for this position. The en passant square stands there after each
    /// double step of a pawn, even if nothing can capture that pawn.
    #[must_use]
    pub fn written(&self) -> WrittenPosition {
        WrittenPosition {
            board: self.board,
            turn: self.turn,
            castling_rooks: self.castling_rooks,
            en_passant: self.passed_square,
            halfmoves: self.halfmoves,
            fullmoves: self.fullmoves,
        }
    }
}
