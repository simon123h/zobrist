//! Which squares a piece reaches from where it stands. Everything that never changes is counted
//! out at compile time.

use super::square::{Color, Square, Squares};

/// The files and ranks that one step along each line leads on. The first four lead to squares
/// with higher numbers and the last four back.
const STEPS: [(i8, i8); 8] = [
    (0, 1),
    (1, 0),
    (1, 1),
    (-1, 1),
    (0, -1),
    (-1, 0),
    (-1, -1),
    (1, -1),
];
/// The places in [`STEPS`] that a rook uses.
const STRAIGHT: [usize; 4] = [0, 1, 4, 5];
/// The places in [`STEPS`] that a bishop uses.
const DIAGONAL: [usize; 4] = [2, 3, 6, 7];

/// The squares from each square to the edge of the board, by direction.
static LINES: [[u64; 8]; 64] = {
    let mut lines = [[0; 8]; 64];
    let mut from = 0;
    while from < 64 {
        let mut direction = 0;
        while direction < 8 {
            let (files, ranks) = STEPS[direction];
            let mut to = moved(from, files, ranks);
            while let Some(square) = to {
                lines[from][direction] |= 1 << square;
                to = moved(square, files, ranks);
            }
            direction += 1;
        }
        from += 1;
    }
    lines
};

/// What a rook and a bishop reach from each square of an empty board.
static EMPTY: [[u64; 64]; 2] = [whole_lines(STRAIGHT), whole_lines(DIAGONAL)];

static KNIGHT: [u64; 64] = single_steps([
    (1, 2),
    (2, 1),
    (2, -1),
    (1, -2),
    (-1, -2),
    (-2, -1),
    (-2, 1),
    (-1, 2),
]);
static KING: [u64; 64] = single_steps(STEPS);
/// The captures of a white and a black pawn.
static PAWN: [[u64; 64]; 2] = [
    single_steps([(-1, 1), (1, 1)]),
    single_steps([(-1, -1), (1, -1)]),
];

const fn moved(from: usize, files: i8, ranks: i8) -> Option<usize> {
    let file = (from % 8).checked_add_signed(files as isize);
    let rank = (from / 8).checked_add_signed(ranks as isize);
    match (file, rank) {
        (Some(file), Some(rank)) if file < 8 && rank < 8 => Some(rank * 8 + file),
        _ => None,
    }
}

const fn single_steps<const N: usize>(steps: [(i8, i8); N]) -> [u64; 64] {
    let mut reached = [0; 64];
    let mut from = 0;
    while from < 64 {
        let mut step = 0;
        while step < N {
            if let Some(to) = moved(from, steps[step].0, steps[step].1) {
                reached[from] |= 1 << to;
            }
            step += 1;
        }
        from += 1;
    }
    reached
}

const fn whole_lines(directions: [usize; 4]) -> [u64; 64] {
    let mut reached = [0; 64];
    let mut from = 0;
    while from < 64 {
        let mut line = 0;
        while line < 4 {
            reached[from] |= LINES[from][directions[line]];
            line += 1;
        }
        from += 1;
    }
    reached
}

/// The squares that a rook reaches on an empty board.
pub(super) fn straight_lines(from: Square) -> Squares {
    Squares::from_bits(EMPTY[0][usize::from(from.index())])
}

/// The squares that a bishop reaches on an empty board.
pub(super) fn diagonal_lines(from: Square) -> Squares {
    Squares::from_bits(EMPTY[1][usize::from(from.index())])
}

/// Follows the lines up to the first occupied square, which is reached as well.
fn along(directions: [usize; 4], from: Square, occupied: Squares) -> Squares {
    let lines = &LINES[usize::from(from.index())];
    let [up, right, down, left] = directions;
    let ahead = |line: u64| {
        let obstacles = line & occupied.bits();
        // Taking one away changes the lowest bit that is set and everything below it.
        line & (obstacles ^ obstacles.wrapping_sub(1))
    };
    let back = |line: u64| {
        // Without an obstacle the line ends on a1 at the latest.
        let obstacles = line & occupied.bits() | 1;
        line & (u64::MAX << obstacles.ilog2())
    };
    Squares::from_bits(
        ahead(lines[up]) | ahead(lines[right]) | back(lines[down]) | back(lines[left]),
    )
}

pub(super) fn rook(from: Square, occupied: Squares) -> Squares {
    along(STRAIGHT, from, occupied)
}

pub(super) fn bishop(from: Square, occupied: Squares) -> Squares {
    along(DIAGONAL, from, occupied)
}

pub(super) fn knight(from: Square) -> Squares {
    Squares::from_bits(KNIGHT[usize::from(from.index())])
}

pub(super) fn king(from: Square) -> Squares {
    Squares::from_bits(KING[usize::from(from.index())])
}

/// The squares on which a pawn can capture.
pub(super) fn pawn(color: Color, from: Square) -> Squares {
    let side = match color {
        Color::White => 0,
        Color::Black => 1,
    };
    Squares::from_bits(PAWN[side][usize::from(from.index())])
}

/// The squares to which a pawn can go without capturing.
pub(super) fn pawn_steps(color: Color, from: Square, occupied: Squares) -> Squares {
    let ahead = |squares: Squares| {
        let bits = squares.bits();
        let moved = match color {
            Color::White => bits << 8,
            Color::Black => bits >> 8,
        };
        Squares::from_bits(moved).without(occupied)
    };
    let one = ahead(Squares::only(from));
    if from.rank() == color.pawn_rank() {
        one | ahead(one)
    } else {
        one
    }
}

/// The whole line from a square through another one to the edge, without the first square.
/// Nothing if no rook and no bishop could follow it.
pub(super) fn line_through(from: Square, through: Square) -> Squares {
    LINES[usize::from(from.index())]
        .into_iter()
        .map(Squares::from_bits)
        .find(|line| line.contains(through))
        .unwrap_or(Squares::NONE)
}

/// The squares between two squares on one line. Nothing if they are on no common line.
pub(super) fn between(one: Square, other: Square) -> Squares {
    line_through(one, other) & line_through(other, one)
}
