use std::fmt::{self, Write as _};
use std::ops::{BitAnd, BitOr, Not};
use std::str::FromStr;

/// One of the two sides.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Color {
    /// The side that moves first.
    White,
    /// The side that moves second.
    Black,
}

impl Color {
    /// Both sides, White first.
    pub const BOTH: [Self; 2] = [Self::White, Self::Black];

    /// The opponent of this side.
    #[must_use]
    pub const fn other(self) -> Self {
        match self {
            Self::White => Self::Black,
            Self::Black => Self::White,
        }
    }

    /// The rank where the king and the rooks of this side start, from 0 to 7.
    #[must_use]
    pub const fn home_rank(self) -> u8 {
        match self {
            Self::White => 0,
            Self::Black => 7,
        }
    }

    /// The rank where the pawns of this side start, from 0 to 7.
    #[must_use]
    pub const fn pawn_rank(self) -> u8 {
        match self {
            Self::White => 1,
            Self::Black => 6,
        }
    }
}

/// One of the 64 squares, written like `e4`.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Square(u8);

/// The text or the number names no square.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NoSuchSquare;

impl Square {
    /// The square with this number, counted from a1 with 0 over b1 with 1 to h8 with 63.
    #[must_use]
    pub const fn from_index(index: u8) -> Option<Self> {
        if index < 64 { Some(Self(index)) } else { None }
    }

    /// The square on this file and rank. Both count from 0, so a1 is `at(0, 0)`.
    #[must_use]
    pub const fn at(file: u8, rank: u8) -> Option<Self> {
        if file < 8 && rank < 8 {
            Some(Self(rank * 8 + file))
        } else {
            None
        }
    }

    /// The number of the square, from 0 for a1 to 63 for h8.
    #[must_use]
    pub const fn index(self) -> u8 {
        self.0
    }

    /// The file from 0 for a to 7 for h.
    #[must_use]
    pub const fn file(self) -> u8 {
        self.0 % 8
    }

    /// The rank from 0 for the first to 7 for the eighth.
    #[must_use]
    pub const fn rank(self) -> u8 {
        self.0 / 8
    }

    /// The square on the same rank and this file, which must be less than 8.
    pub(super) const fn on_file(self, file: u8) -> Self {
        Self(self.0 - self.file() + file % 8)
    }

    /// The square on the same file and this rank, which must be less than 8.
    pub(super) const fn on_rank(self, rank: u8) -> Self {
        Self(self.file() + rank % 8 * 8)
    }
}

impl fmt::Display for Square {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_char(char::from(b'a' + self.file()))?;
        formatter.write_char(char::from(b'1' + self.rank()))
    }
}

impl fmt::Debug for Square {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{self}")
    }
}

impl FromStr for Square {
    type Err = NoSuchSquare;

    fn from_str(text: &str) -> Result<Self, NoSuchSquare> {
        let &[file, rank] = text.as_bytes() else {
            return Err(NoSuchSquare);
        };
        Self::at(file.wrapping_sub(b'a'), rank.wrapping_sub(b'1')).ok_or(NoSuchSquare)
    }
}

/// A set of squares. A loop over it goes from a1 along the ranks to h8.
#[derive(Clone, Copy, Default, PartialEq, Eq, Hash)]
pub struct Squares(u64);

impl Squares {
    /// No square.
    pub const NONE: Self = Self(0);
    /// The whole board.
    pub const ALL: Self = Self(u64::MAX);
    /// The dark squares, like a1.
    pub const DARK: Self = Self(0xaa55_aa55_aa55_aa55);

    /// The set in which bit 0 stands for a1, bit 1 for b1 and bit 63 for h8.
    #[must_use]
    pub const fn from_bits(bits: u64) -> Self {
        Self(bits)
    }

    /// One bit for each square, the lowest for a1 and the highest for h8.
    #[must_use]
    pub const fn bits(self) -> u64 {
        self.0
    }

    /// The set with only this square.
    #[must_use]
    pub const fn only(square: Square) -> Self {
        Self(1 << square.0)
    }

    /// The eight squares of a rank from 0 to 7. No square for a higher number.
    #[must_use]
    pub const fn on_rank(rank: u8) -> Self {
        if rank < 8 {
            Self(0xff << (8 * rank))
        } else {
            Self::NONE
        }
    }

    /// The eight squares of a file from 0 to 7. No square for a higher number.
    pub(super) const fn on_file(file: u8) -> Self {
        if file < 8 {
            Self(0x0101_0101_0101_0101 << file)
        } else {
            Self::NONE
        }
    }

    /// The squares of a rank from one square to another, with both.
    pub(super) fn from_to(one: Square, other: Square) -> Self {
        let (low, high) = (one.min(other), one.max(other));
        Self((u64::MAX << low.0) & (u64::MAX >> (63 - high.0)))
    }

    /// Whether the set has no square.
    #[must_use]
    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }

    /// The number of squares in the set.
    #[must_use]
    pub const fn count(self) -> usize {
        self.0.count_ones() as usize
    }

    /// Whether the square is in the set.
    #[must_use]
    pub const fn contains(self, square: Square) -> bool {
        self.0 >> square.0 & 1 == 1
    }

    /// Whether both sets share a square.
    #[must_use]
    pub const fn meets(self, other: Self) -> bool {
        self.0 & other.0 != 0
    }

    /// The squares of this set that the other lacks.
    #[must_use]
    pub const fn without(self, other: Self) -> Self {
        Self(self.0 & !other.0)
    }

    /// The square nearest to a1 along the ranks.
    #[must_use]
    pub const fn first(self) -> Option<Square> {
        if self.0 == 0 {
            None
        } else {
            Some(Square(place(self.0.trailing_zeros())))
        }
    }

    /// The square nearest to h8 along the ranks.
    #[must_use]
    pub const fn last(self) -> Option<Square> {
        if self.0 == 0 {
            None
        } else {
            Some(Square(place(self.0.ilog2())))
        }
    }
}

#[expect(
    clippy::cast_possible_truncation,
    reason = "the place of a bit in 64 bits is less than 64"
)]
const fn place(bit: u32) -> u8 {
    bit as u8
}

impl BitAnd for Squares {
    type Output = Self;

    fn bitand(self, other: Self) -> Self {
        Self(self.0 & other.0)
    }
}

impl BitOr for Squares {
    type Output = Self;

    fn bitor(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }
}

impl Not for Squares {
    type Output = Self;

    fn not(self) -> Self {
        Self(!self.0)
    }
}

impl IntoIterator for Squares {
    type Item = Square;
    type IntoIter = EachSquare;

    fn into_iter(self) -> EachSquare {
        EachSquare { left: self }
    }
}

/// Gives the squares of a [`Squares`] one by one.
#[derive(Clone, Debug)]
pub struct EachSquare {
    left: Squares,
}

impl Iterator for EachSquare {
    type Item = Square;

    fn next(&mut self) -> Option<Square> {
        let first = self.left.first()?;
        self.left.0 &= self.left.0 - 1;
        Some(first)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        (self.left.count(), Some(self.left.count()))
    }
}

impl fmt::Debug for Squares {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_set().entries(*self).finish()
    }
}
