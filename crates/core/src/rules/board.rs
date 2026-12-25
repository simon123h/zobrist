use std::fmt::{self, Write as _};
use std::str::FromStr;

use super::reach;
use super::square::{Color, Square, Squares};

/// A kind of chess piece.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Piece {
    /// A pawn, `P`.
    Pawn = 1,
    /// A knight, `N`.
    Knight = 2,
    /// A bishop, `B`.
    Bishop = 3,
    /// A rook, `R`.
    Rook = 4,
    /// A queen, `Q`.
    Queen = 5,
    /// A king, `K`.
    King = 6,
}

impl Piece {
    /// Every kind from the pawn to the king.
    pub const ALL: [Self; 6] = [
        Self::Pawn,
        Self::Knight,
        Self::Bishop,
        Self::Rook,
        Self::Queen,
        Self::King,
    ];

    /// The capital English letter of the piece, with `P` for a pawn.
    #[must_use]
    pub const fn letter(self) -> char {
        match self {
            Self::Pawn => 'P',
            Self::Knight => 'N',
            Self::Bishop => 'B',
            Self::Rook => 'R',
            Self::Queen => 'Q',
            Self::King => 'K',
        }
    }

    /// The piece with this English letter, capital or not.
    #[must_use]
    pub fn from_letter(letter: char) -> Option<Self> {
        let capital = letter.to_ascii_uppercase();
        Self::ALL
            .into_iter()
            .find(|piece| piece.letter() == capital)
    }
}

/// The pieces on their squares, in any arrangement. No square can hold two pieces.
///
/// Each kind of piece has a number from 1 to 6, and `digits` holds the three binary digits of the
/// numbers for all squares, the lowest digit first. An empty square has the number 0.
#[derive(Clone, Copy, Default, PartialEq, Eq, Hash)]
pub struct Board {
    digits: [Squares; 3],
    black: Squares,
}

/// The text does not place pieces on eight ranks of eight squares.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UnreadableBoard;

impl Board {
    /// The board without a piece.
    #[must_use]
    pub fn empty() -> Self {
        Self::default()
    }

    /// The squares with a piece.
    #[must_use]
    pub fn occupied(&self) -> Squares {
        let [low, middle, high] = self.digits;
        low | middle | high
    }

    /// The squares with a piece of this side.
    #[must_use]
    pub fn of(&self, color: Color) -> Squares {
        match color {
            Color::White => self.occupied().without(self.black),
            Color::Black => self.black,
        }
    }

    /// The squares with this kind of piece, of both sides.
    #[must_use]
    pub fn all(&self, piece: Piece) -> Squares {
        let [low, middle, high] = self.digits;
        match piece {
            Piece::Pawn => low.without(middle | high),
            Piece::Knight => middle.without(low | high),
            Piece::Bishop => low & middle,
            Piece::Rook => high.without(low | middle),
            Piece::Queen => low & high,
            Piece::King => middle & high,
        }
    }

    /// The squares with this kind of piece of one side.
    #[must_use]
    pub fn pieces(&self, color: Color, piece: Piece) -> Squares {
        self.all(piece) & self.of(color)
    }

    /// The piece on a square.
    #[must_use]
    pub fn at(&self, square: Square) -> Option<(Color, Piece)> {
        let [low, middle, high] = self.digits.map(|digit| digit.contains(square));
        let piece = match (high, middle, low) {
            (false, false, false) => return None,
            (false, false, true) => Piece::Pawn,
            (false, true, false) => Piece::Knight,
            (false, true, true) => Piece::Bishop,
            (true, false, false) => Piece::Rook,
            (true, false, true) => Piece::Queen,
            (true, true, _) => Piece::King,
        };
        let color = if self.black.contains(square) {
            Color::Black
        } else {
            Color::White
        };
        Some((color, piece))
    }

    /// Puts a piece on a square in place of what stood there.
    pub fn put(&mut self, square: Square, color: Color, piece: Piece) {
        self.clear(square);
        let place = Squares::only(square);
        let number = piece as u8;
        for (digit, value) in self.digits.iter_mut().zip([1, 2, 4]) {
            if number & value != 0 {
                *digit = *digit | place;
            }
        }
        if color == Color::Black {
            self.black = self.black | place;
        }
    }

    /// Takes away what stands on a square.
    pub fn clear(&mut self, square: Square) {
        let place = Squares::only(square);
        for digit in &mut self.digits {
            *digit = digit.without(place);
        }
        self.black = self.black.without(place);
    }

    /// The same pieces with the colors exchanged and the ranks turned over, so that White's game
    /// becomes Black's.
    #[must_use]
    pub fn mirrored(&self) -> Self {
        let turned = |squares: Squares| Squares::from_bits(squares.bits().swap_bytes());
        Self {
            digits: self.digits.map(turned),
            black: turned(self.of(Color::White)),
        }
    }

    /// The pieces of one side that attack a square if only the given squares were occupied.
    pub(super) fn attackers(&self, by: Color, square: Square, occupied: Squares) -> Squares {
        let queens = self.all(Piece::Queen);
        let straight = (self.all(Piece::Rook) | queens) & self.of(by);
        let diagonal = (self.all(Piece::Bishop) | queens) & self.of(by);
        let mut attackers = self.pieces(by, Piece::Knight) & reach::knight(square)
            | self.pieces(by, Piece::King) & reach::king(square)
            | self.pieces(by, Piece::Pawn) & reach::pawn(by.other(), square);
        // Mostly no such piece is on a line with the square, and then following them is wasted.
        if straight.meets(reach::straight_lines(square)) {
            attackers = attackers | straight & reach::rook(square, occupied);
        }
        if diagonal.meets(reach::diagonal_lines(square)) {
            attackers = attackers | diagonal & reach::bishop(square, occupied);
        }
        attackers
    }
}

/// Writes the pieces like the first field of a FEN.
impl fmt::Display for Board {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        for rank in (0..8).rev() {
            let mut empty = 0;
            for square in Squares::on_rank(rank) {
                let Some((color, piece)) = self.at(square) else {
                    empty += 1;
                    continue;
                };
                if empty > 0 {
                    write!(formatter, "{empty}")?;
                    empty = 0;
                }
                formatter.write_char(match color {
                    Color::White => piece.letter(),
                    Color::Black => piece.letter().to_ascii_lowercase(),
                })?;
            }
            if empty > 0 {
                write!(formatter, "{empty}")?;
            }
            if rank > 0 {
                formatter.write_char('/')?;
            }
        }
        Ok(())
    }
}

impl fmt::Debug for Board {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "Board({self})")
    }
}

/// Reads the first field of a FEN. A `~` behind a piece, with which some programs mark a promoted
/// one, is passed over.
impl FromStr for Board {
    type Err = UnreadableBoard;

    fn from_str(text: &str) -> Result<Self, UnreadableBoard> {
        let mut board = Self::empty();
        let mut ranks = text.split('/');
        for rank in (0..8).rev() {
            let mut squares = Squares::on_rank(rank).into_iter();
            let mut behind_piece = false;
            for letter in ranks.next().ok_or(UnreadableBoard)?.chars() {
                if let empty @ '1'..='8' = letter {
                    for _ in '1'..=empty {
                        squares.next().ok_or(UnreadableBoard)?;
                    }
                    behind_piece = false;
                } else if letter == '~' && behind_piece {
                    behind_piece = false;
                } else {
                    let piece = Piece::from_letter(letter).ok_or(UnreadableBoard)?;
                    let color = if letter.is_ascii_uppercase() {
                        Color::White
                    } else {
                        Color::Black
                    };
                    board.put(squares.next().ok_or(UnreadableBoard)?, color, piece);
                    behind_piece = true;
                }
            }
            if squares.next().is_some() {
                return Err(UnreadableBoard);
            }
        }
        if ranks.next().is_some() {
            return Err(UnreadableBoard);
        }
        Ok(board)
    }
}
