//! The names of chess openings, by the position they lead to.
//!
//! `openings.tsv` joins the five tables of <https://github.com/lichess-org/chess-openings> at
//! commit 48a8c0e under a single heading. They are in the public domain under CC0 1.0.

use std::collections::HashMap;
use std::sync::LazyLock;

use shakmaty::san::San;
use shakmaty::{Chess, Position};

/// An opening from the bundled list.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Opening {
    /// Its code in the Encyclopaedia of Chess Openings, such as `B12`.
    pub code: &'static str,
    /// Its English name, such as `Caro-Kann Defense: Advance Variation`.
    pub name: &'static str,
}

static OPENINGS: LazyLock<HashMap<Chess, Opening>> =
    LazyLock::new(|| rows().filter_map(read_row).collect());

fn rows() -> impl Iterator<Item = &'static str> {
    include_str!("openings.tsv").lines().skip(1)
}

fn read_row(row: &'static str) -> Option<(Chess, Opening)> {
    let (code, row) = row.split_once('\t')?;
    let (name, moves) = row.split_once('\t')?;
    let mut position = Chess::default();
    for word in moves.split(' ').filter(|word| !word.ends_with('.')) {
        let san: San = word.trim_end_matches(['+', '#']).parse().ok()?;
        position.play_unchecked(san.to_move(&position).ok()?);
    }
    Some((position, Opening { code, name }))
}

/// The opening that this exact position is known for, whatever moves led to it.
#[must_use]
pub fn opening_at(position: &Chess) -> Option<Opening> {
    OPENINGS.get(position).copied()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_row_of_the_list_names_a_position_of_its_own() {
        let unread: Vec<_> = rows().filter(|row| read_row(row).is_none()).collect();
        assert_eq!(unread, Vec::<&str>::new());
        assert_eq!(rows().count(), 3865);
        assert_eq!(OPENINGS.len(), 3865);
    }
}
