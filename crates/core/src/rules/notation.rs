use std::fmt::{self, Write as _};
use std::ops::Range;
use std::str::FromStr;

use super::board::Piece;
use super::moves::{ChessMove, Wing};
use super::position::{CastlingRules, ChessPosition};
use super::square::{Square, Squares};

/// A move as a player writes it, like `Nbd7`, `exd8=Q` or `O-O`. It says nothing about a
/// position, and a check or mate mark behind it is not kept.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WrittenMove {
    /// A piece goes to a square.
    Piece(PieceMove),
    /// A king castles.
    Castling(Wing),
    /// The side to move passes, written `--` or `Z0`.
    Pass,
}

/// The parts of a written move such as `Ng1xf3`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct PieceMove {
    /// The piece that moves. A pawn has no letter.
    pub piece: Piece,
    /// The file of the first square, from 0 to 7, if it is written.
    pub from_file: Option<u8>,
    /// The rank of the first square, from 0 to 7, if it is written.
    pub from_rank: Option<u8>,
    /// Whether an `x` marks a capture.
    pub captures: bool,
    /// The square that the piece reaches.
    pub to: Square,
    /// What a pawn becomes.
    pub promotion: Option<Piece>,
}

/// The text is in no notation for moves.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UnreadableMove;

/// Why a written move names no legal move of a position.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MoveMismatch {
    /// No legal move fits.
    Illegal,
    /// More than one legal move fits.
    Ambiguous,
}

impl WrittenMove {
    /// The shortest notation that tells this legal move from every other one in the position.
    #[must_use]
    pub fn of(position: &ChessPosition, chess_move: ChessMove) -> Self {
        if let Some(wing) = chess_move.castling() {
            return Self::Castling(wing);
        }
        let (piece, from, to) = (chess_move.piece(), chess_move.from(), chess_move.to());
        let captures = chess_move.captured().is_some();
        let (needs_file, needs_rank) = match piece {
            Piece::Pawn => (captures, false),
            Piece::King => (false, false),
            Piece::Knight | Piece::Bishop | Piece::Rook | Piece::Queen => {
                let mut others = Squares::NONE;
                let rivals = position.board().pieces(position.turn(), piece);
                position.find_move(
                    rivals.without(Squares::only(from)),
                    Squares::only(to),
                    |rival| {
                        others = others | Squares::only(rival.from());
                        false
                    },
                );
                let on_file = others.into_iter().any(|other| other.file() == from.file());
                let on_rank = others.into_iter().any(|other| other.rank() == from.rank());
                (!others.is_empty() && (!on_file || on_rank), on_file)
            }
        };
        Self::Piece(PieceMove {
            piece,
            from_file: needs_file.then_some(from.file()),
            from_rank: needs_rank.then_some(from.rank()),
            captures,
            to,
            promotion: chess_move.promotion(),
        })
    }

    /// The legal move that is meant. The capture mark and the promotion have to be right. A pass
    /// is no legal move.
    pub fn to_move(self, position: &ChessPosition) -> Result<ChessMove, MoveMismatch> {
        let own = |piece| position.board().pieces(position.turn(), piece);
        let written = match self {
            Self::Pass => return Err(MoveMismatch::Illegal),
            Self::Castling(wing) => {
                return position
                    .find_move(own(Piece::King), own(Piece::Rook), |chess_move| {
                        chess_move.castling() == Some(wing)
                    })
                    .ok_or(MoveMismatch::Illegal);
            }
            Self::Piece(written) => written,
        };
        let mut from = own(written.piece);
        // A pawn stays on its file unless it captures.
        let stays = written.piece == Piece::Pawn && !written.captures;
        if let Some(file) = written.from_file.or(stays.then_some(written.to.file())) {
            from = from & Squares::on_file(file);
        }
        let mut found = None;
        let another = position.find_move(from, Squares::only(written.to), |chess_move| {
            written.fits(chess_move) && found.replace(chess_move).is_some()
        });
        if another.is_some() {
            return Err(MoveMismatch::Ambiguous);
        }
        found.ok_or(MoveMismatch::Illegal)
    }
}

impl PieceMove {
    fn fits(self, chess_move: ChessMove) -> bool {
        let from = chess_move.from();
        self.from_file.is_none_or(|file| file == from.file())
            && self.from_rank.is_none_or(|rank| rank == from.rank())
            && self.captures == chess_move.captured().is_some()
            && self.promotion == chess_move.promotion()
            && chess_move.castling().is_none()
    }
}

/// Reads the notation of PGN in English letters, with a `+` or `#` behind it or without. `P` may
/// stand before a pawn move.
impl FromStr for WrittenMove {
    type Err = UnreadableMove;

    fn from_str(text: &str) -> Result<Self, UnreadableMove> {
        let text = text.strip_suffix(['+', '#']).unwrap_or(text);
        match text {
            "--" | "Z0" => return Ok(Self::Pass),
            "O-O" => return Ok(Self::Castling(Wing::KingSide)),
            "O-O-O" => return Ok(Self::Castling(Wing::QueenSide)),
            _ => {}
        }
        let (rest, promotion) = match text.as_bytes() {
            [rest @ .., b'=', letter] => (rest, Some(read_piece(*letter)?)),
            rest => (rest, None),
        };
        let (piece, rest) = match rest {
            [
                letter @ (b'K' | b'Q' | b'R' | b'B' | b'N' | b'P'),
                rest @ ..,
            ] => (read_piece(*letter)?, rest),
            rest => (Piece::Pawn, rest),
        };
        let Some((from, [file, rank])) = rest.split_last_chunk() else {
            return Err(UnreadableMove);
        };
        let to =
            Square::at(file.wrapping_sub(b'a'), rank.wrapping_sub(b'1')).ok_or(UnreadableMove)?;
        let (from, captures) = match from {
            [from @ .., b'x'] => (from, true),
            from => (from, false),
        };
        let (from_file, from_rank) = match from {
            [] => (None, None),
            [file @ b'a'..=b'h'] => (Some(file - b'a'), None),
            [rank @ b'1'..=b'8'] => (None, Some(rank - b'1')),
            [file @ b'a'..=b'h', rank @ b'1'..=b'8'] => (Some(file - b'a'), Some(rank - b'1')),
            _ => return Err(UnreadableMove),
        };
        Ok(Self::Piece(PieceMove {
            piece,
            from_file,
            from_rank,
            captures,
            to,
            promotion,
        }))
    }
}

fn read_piece(letter: u8) -> Result<Piece, UnreadableMove> {
    Piece::from_letter(char::from(letter)).ok_or(UnreadableMove)
}

impl fmt::Display for WrittenMove {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let written = match self {
            Self::Pass => return formatter.write_str("--"),
            Self::Castling(Wing::KingSide) => return formatter.write_str("O-O"),
            Self::Castling(Wing::QueenSide) => return formatter.write_str("O-O-O"),
            Self::Piece(written) => written,
        };
        if written.piece != Piece::Pawn {
            formatter.write_char(written.piece.letter())?;
        }
        if let Some(file) = written.from_file {
            formatter.write_char(char::from(b'a' + file))?;
        }
        if let Some(rank) = written.from_rank {
            formatter.write_char(char::from(b'1' + rank))?;
        }
        if written.captures {
            formatter.write_char('x')?;
        }
        written.to.fmt(formatter)?;
        if let Some(piece) = written.promotion {
            formatter.write_char('=')?;
            formatter.write_char(piece.letter())?;
        }
        Ok(())
    }
}

/// A move by its squares, as chess engines write it, like `e2e4` or `e7e8q`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Coordinates {
    /// A piece goes from one square to another.
    Move {
        /// The square that the piece leaves.
        from: Square,
        /// The square that it reaches. A king castles onto its new square or onto its rook.
        to: Square,
        /// What a pawn becomes.
        promotion: Option<Piece>,
    },
    /// The side to move passes, written `0000`.
    Pass,
}

impl Coordinates {
    /// The squares of a move as an engine expects them. In ordinary chess a castling king goes to
    /// its new square, and in Chess960 to the square of the rook.
    #[must_use]
    pub fn of(chess_move: ChessMove, rules: CastlingRules) -> Self {
        let king_target = match rules {
            CastlingRules::Standard => chess_move.king_target(),
            CastlingRules::Chess960 => None,
        };
        Self::Move {
            from: chess_move.from(),
            to: king_target.unwrap_or(chess_move.to()),
            promotion: chess_move.promotion(),
        }
    }

    /// The legal move between these squares. A pass is no legal move.
    #[must_use]
    pub fn to_move(self, position: &ChessPosition) -> Option<ChessMove> {
        match self {
            Self::Move {
                from,
                to,
                promotion,
            } => position.legal_move(from, to, promotion),
            Self::Pass => None,
        }
    }
}

impl FromStr for Coordinates {
    type Err = UnreadableMove;

    fn from_str(text: &str) -> Result<Self, UnreadableMove> {
        if text == "0000" {
            return Ok(Self::Pass);
        }
        let square = |place: Range<usize>| {
            text.get(place)
                .and_then(|name| name.parse::<Square>().ok())
                .ok_or(UnreadableMove)
        };
        let promotion = match text.as_bytes() {
            [_, _, _, _] => None,
            [_, _, _, _, letter] => Some(read_piece(*letter)?),
            _ => return Err(UnreadableMove),
        };
        Ok(Self::Move {
            from: square(0..2)?,
            to: square(2..4)?,
            promotion,
        })
    }
}

impl fmt::Display for Coordinates {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let Self::Move {
            from,
            to,
            promotion,
        } = self
        else {
            return formatter.write_str("0000");
        };
        from.fmt(formatter)?;
        to.fmt(formatter)?;
        match promotion {
            Some(piece) => formatter.write_char(piece.letter().to_ascii_lowercase()),
            None => Ok(()),
        }
    }
}

impl ChessPosition {
    /// The notation of a legal move of this position with its check or mate mark, like `Qxf7#`.
    #[must_use]
    pub fn notation(&self, chess_move: ChessMove) -> String {
        let mut next = self.clone();
        next.play(chess_move);
        let mark = next.check_mark();
        format!("{}{mark}", WrittenMove::of(self, chess_move))
    }

    /// What stands behind the move that led to this position: `+` for a check, `#` for mate or
    /// nothing.
    #[must_use]
    pub fn check_mark(&self) -> &'static str {
        if self.is_checkmate() {
            "#"
        } else if self.in_check() {
            "+"
        } else {
            ""
        }
    }
}
