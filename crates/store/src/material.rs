//! Finds games by the pieces that were left on the board.

use std::num::NonZeroUsize;
use std::ops::RangeInclusive;
use std::sync::Arc;

use shakmaty::{Bitboard, Board, Color, Position};

use crate::{Database, GameSet, OpenError, PgnGameRow};

/// How many pieces of each kind a side may have.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SideMaterial {
    /// The number of queens.
    pub queens: RangeInclusive<usize>,
    /// The number of rooks.
    pub rooks: RangeInclusive<usize>,
    /// The number of bishops.
    pub bishops: RangeInclusive<usize>,
    /// The number of knights.
    pub knights: RangeInclusive<usize>,
    /// The number of pawns.
    pub pawns: RangeInclusive<usize>,
}

/// The squares of the only bishop of each side.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BishopSquares {
    /// Both bishops move on squares of one colour.
    Same,
    /// The bishops never meet.
    Opposite,
}

/// Material that a main line must reach.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MaterialQuery {
    /// The pieces of White.
    pub white: SideMaterial,
    /// The pieces of Black.
    pub black: SideMaterial,
    /// If present, each side has exactly one bishop, on such squares.
    pub bishops: Option<BishopSquares>,
    /// Whether the sides may be exchanged.
    pub reversed: bool,
    /// In how many positions in a row the material must be on the board.
    pub positions: NonZeroUsize,
}

impl SideMaterial {
    fn admits(&self, board: &Board, side: Color) -> bool {
        let own = board.by_color(side);
        [
            (&self.queens, board.queens()),
            (&self.rooks, board.rooks()),
            (&self.bishops, board.bishops()),
            (&self.knights, board.knights()),
            (&self.pawns, board.pawns()),
        ]
        .into_iter()
        .all(|(wanted, pieces)| wanted.contains(&(pieces & own).count()))
    }
}

impl BishopSquares {
    fn admits(self, board: &Board) -> bool {
        let bishops = board.bishops();
        let one_each = [Color::White, Color::Black]
            .into_iter()
            .all(|side| (bishops & board.by_color(side)).count() == 1);
        let opposite = (bishops & Bitboard::DARK_SQUARES).count() == 1;
        one_each && opposite == (self == Self::Opposite)
    }
}

impl MaterialQuery {
    fn admits(&self, board: &Board) -> bool {
        let stands =
            |white, black| self.white.admits(board, white) && self.black.admits(board, black);
        (stands(Color::White, Color::Black) || self.reversed && stands(Color::Black, Color::White))
            && self.bishops.is_none_or(|bishops| bishops.admits(board))
    }
}

impl Database {
    /// Finds the games whose main line reached this material among those whose row passes the
    /// test. The answer says nothing about other games. The collection keeps the latest answer,
    /// so asking again for the same material reads only games that no earlier test let pass.
    pub fn games_with_material(
        &self,
        query: &MaterialQuery,
        among: impl Fn(&PgnGameRow) -> bool + Sync,
    ) -> Result<Arc<GameSet>, OpenError> {
        self.matching_games(
            &self.indexes.with_material,
            query,
            among,
            |games, number| {
                let mut in_a_row = 0;
                let reached = games
                    .at(number - 1)?
                    .any_position(&mut Vec::new(), |position| {
                        in_a_row = if query.admits(position.board()) {
                            in_a_row + 1
                        } else {
                            0
                        };
                        (in_a_row == query.positions.get()).then_some(true)
                    });
                Ok(reached?)
            },
        )
    }
}
