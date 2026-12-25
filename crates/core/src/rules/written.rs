use std::fmt::{self, Write as _};
use std::num::NonZeroU32;
use std::str::FromStr;

use super::board::{Board, Piece};
use super::position::{CastlingRules, ChessPosition};
use super::reach;
use super::square::{Color, Square, Squares};

/// The six fields of a FEN. Nobody has checked whether the position can be played.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct WrittenPosition {
    /// The pieces.
    pub board: Board,
    /// The side to move.
    pub turn: Color,
    /// The squares of the rooks that may castle. A right that names no rook of the board stands
    /// here with the corner where the rook should be.
    pub castling_rooks: Squares,
    /// The square that a pawn has just passed.
    pub en_passant: Option<Square>,
    /// The halfmoves since the last capture or pawn move.
    pub halfmoves: u32,
    /// The number of the current move.
    pub fullmoves: NonZeroU32,
}

/// The text is not a FEN.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UnreadablePosition;

/// Why a position cannot be played, or cannot come from a game.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Fault {
    /// A side has no king or more than one.
    Kings,
    /// A pawn stands on the first or the eighth rank.
    PawnOnLastRank,
    /// The side to move could capture the king.
    OpponentInCheck,
    /// A side has more pieces than its pawns can have become.
    TooManyPieces,
    /// No last move can have given this check.
    ImpossibleCheck,
    /// A side may castle although its king or its rook stands elsewhere. Without this right the
    /// position can be played.
    CastlingRight,
    /// No pawn can just have passed the en passant square. Without it the position can be
    /// played.
    EnPassantSquare,
}

impl WrittenPosition {
    /// The starting position of ordinary chess.
    #[must_use]
    pub fn start() -> Self {
        let mut board = Board::empty();
        let officers = [
            Piece::Rook,
            Piece::Knight,
            Piece::Bishop,
            Piece::Queen,
            Piece::King,
            Piece::Bishop,
            Piece::Knight,
            Piece::Rook,
        ];
        for color in Color::BOTH {
            for (square, piece) in Squares::on_rank(color.home_rank())
                .into_iter()
                .zip(officers)
            {
                board.put(square, color, piece);
            }
            for square in Squares::on_rank(color.pawn_rank()) {
                board.put(square, color, Piece::Pawn);
            }
        }
        Self {
            castling_rooks: board.all(Piece::Rook),
            board,
            turn: Color::White,
            en_passant: None,
            halfmoves: 0,
            fullmoves: NonZeroU32::MIN,
        }
    }

    /// Ordinary chess as long as every rook that may castle stands in a corner and its king on the
    /// e-file, which is where castling starts there. Any other place needs the rules of Chess960.
    #[must_use]
    pub fn castling_rules(&self) -> CastlingRules {
        let starts_as_usual = |rook: Square| {
            let king = self.board.at(rook.on_file(4));
            let own_king = self.board.at(rook).map(|(color, _)| (color, Piece::King));
            matches!(rook.file(), 0 | 7) && king == own_king
        };
        let mut rooks = self.possible_castling(CastlingRules::Chess960).into_iter();
        if rooks.all(starts_as_usual) {
            CastlingRules::Standard
        } else {
            CastlingRules::Chess960
        }
    }

    /// Makes a position that can be played under these castling rules.
    ///
    /// A forgiven [`Fault::CastlingRight`] or [`Fault::EnPassantSquare`] leaves the impossible
    /// field out. The position keeps everything else that is forgiven, and without one king for
    /// each side, with a pawn on the last rank or with a king to capture there is no position.
    /// Otherwise the error lists every fault that is not forgiven.
    pub fn check(
        &self,
        castling_rules: CastlingRules,
        forgiven: &[Fault],
    ) -> Result<ChessPosition, Vec<Fault>> {
        let castling_rooks = self.possible_castling(castling_rules);
        let passed_square = self
            .en_passant
            .filter(|square| self.may_have_been_passed(*square));
        let position = ChessPosition {
            board: self.board,
            turn: self.turn,
            castling_rooks,
            castling_rules,
            passed_square,
            halfmoves: self.halfmoves,
            fullmoves: self.fullmoves,
        };

        let mut faults = Vec::new();
        let kings = Color::BOTH.map(|color| self.board.pieces(color, Piece::King));
        if kings.iter().any(|kings| kings.count() != 1) {
            faults.push(Fault::Kings);
        }
        let last_ranks = Squares::on_rank(0) | Squares::on_rank(7);
        if self.board.all(Piece::Pawn).meets(last_ranks) {
            faults.push(Fault::PawnOnLastRank);
        }
        let passive_king = self.board.pieces(self.turn.other(), Piece::King);
        if passive_king.into_iter().any(|king| {
            let occupied = self.board.occupied();
            !self.board.attackers(self.turn, king, occupied).is_empty()
        }) {
            faults.push(Fault::OpponentInCheck);
        }
        let mut optional = Vec::new();
        if Color::BOTH.iter().any(|color| self.is_too_strong(*color)) {
            optional.push(Fault::TooManyPieces);
        }
        if !position.has_possible_check() {
            optional.push(Fault::ImpossibleCheck);
        }
        if castling_rooks != self.castling_rooks {
            optional.push(Fault::CastlingRight);
        }
        if passed_square != self.en_passant {
            optional.push(Fault::EnPassantSquare);
        }
        faults.extend(optional.iter().filter(|fault| !forgiven.contains(fault)));
        if faults.is_empty() {
            Ok(position)
        } else {
            Err(faults)
        }
    }

    /// The rooks that may castle and stand where these rules want them.
    fn possible_castling(&self, castling_rules: CastlingRules) -> Squares {
        let mut possible = Squares::NONE;
        for color in Color::BOTH {
            let home = Squares::on_rank(color.home_rank());
            let Some(king) = (self.board.pieces(color, Piece::King) & home).first() else {
                continue;
            };
            let rooks = self.board.pieces(color, Piece::Rook) & home & self.castling_rooks;
            let kept = match castling_rules {
                CastlingRules::Standard if king.file() != 4 => continue,
                CastlingRules::Standard => [king.on_file(0), king.on_file(7)].map(Some),
                CastlingRules::Chess960 => [
                    rooks.first().filter(|rook| *rook < king),
                    rooks.last().filter(|rook| *rook > king),
                ],
            };
            for corner in kept.into_iter().flatten() {
                possible = possible | rooks & Squares::only(corner);
            }
        }
        possible
    }

    /// Whether the opponent's pawn can have made a double step over this square.
    fn may_have_been_passed(&self, square: Square) -> bool {
        let opponent = self.turn.other();
        let DoubleStep { from, over, to } = DoubleStep::on_file_of(square, opponent);
        square == over
            && self.board.pieces(opponent, Piece::Pawn).contains(to)
            && !self
                .board
                .occupied()
                .meets(Squares::only(from) | Squares::only(over))
    }

    /// Whether the side has more pieces than it can have got by promotion of the pawns that it
    /// has lost.
    fn is_too_strong(&self, color: Color) -> bool {
        let bishops = self.board.pieces(color, Piece::Bishop);
        let promoted: usize = [
            (self.board.pieces(color, Piece::Queen), 1),
            (self.board.pieces(color, Piece::Rook), 2),
            (self.board.pieces(color, Piece::Knight), 2),
            (bishops & Squares::DARK, 1),
            (bishops.without(Squares::DARK), 1),
        ]
        .into_iter()
        .map(|(pieces, at_the_start)| pieces.count().saturating_sub(at_the_start))
        .sum();
        self.board.pieces(color, Piece::Pawn).count() + promoted > 8
    }
}

/// The first move of a pawn over two squares.
struct DoubleStep {
    from: Square,
    over: Square,
    to: Square,
}

impl DoubleStep {
    /// The double step of this side on the file of a square.
    fn on_file_of(square: Square, color: Color) -> Self {
        let [from, over, to] = match color {
            Color::White => [1, 2, 3],
            Color::Black => [6, 5, 4],
        }
        .map(|rank| square.on_rank(rank));
        Self { from, over, to }
    }
}

impl ChessPosition {
    /// Whether a last move can have given the check on the board.
    fn has_possible_check(&self) -> bool {
        let Some(king) = self.board.pieces(self.turn, Piece::King).first() else {
            return true;
        };
        let checkers = self.checkers();
        if let Some(square) = self.passed_square {
            // The last move was a double step. The pawn itself gives check, or it left the line
            // of the piece that does. Then no other piece can have given check before the step.
            let opponent = self.turn.other();
            let DoubleStep { from, to, .. } = DoubleStep::on_file_of(square, opponent);
            let pawn = Squares::only(to);
            let before = self.board.occupied().without(pawn) | Squares::only(from);
            let earlier_checkers = self.board.attackers(opponent, king, before);
            return checkers.without(pawn).is_empty() || earlier_checkers.without(pawn).is_empty();
        }
        let mut pair = checkers.into_iter();
        match (pair.next(), pair.next(), pair.next()) {
            (Some(one), Some(other), None) => {
                // One piece moved. The other check comes along a line that it left, and that line
                // cannot run on behind the king.
                let lines = self.board.all(Piece::Bishop)
                    | self.board.all(Piece::Rook)
                    | self.board.all(Piece::Queen);
                checkers.meets(lines) && !reach::line_through(one, king).contains(other)
            }
            (_, _, None) => true,
            _ => false,
        }
    }
}

/// Reads a FEN. Fields can be missing at the end, and `_` can stand for a space. The pocket of
/// Crazyhouse and the counted checks of Three-check are passed over.
impl FromStr for WrittenPosition {
    type Err = UnreadablePosition;

    fn from_str(text: &str) -> Result<Self, UnreadablePosition> {
        let mut fields = text.split([' ', '_']).filter(|field| !field.is_empty());
        let board = read_board(fields.next().ok_or(UnreadablePosition)?)?;
        let turn = match fields.next() {
            None | Some("w") => Color::White,
            Some("b") => Color::Black,
            Some(_) => return Err(UnreadablePosition),
        };
        let castling_rooks = match fields.next() {
            None | Some("-") => Squares::NONE,
            Some(letters) => read_castling_rooks(&board, letters)?,
        };
        let en_passant = match fields.next() {
            None | Some("-") => None,
            Some(square) => Some(square.parse().map_err(|_| UnreadablePosition)?),
        };
        let mut rest: Vec<_> = fields.collect();
        if rest.first().is_some_and(|field| counts_checks(field)) {
            rest.remove(0);
        } else if rest.last().is_some_and(|field| counts_checks(field)) {
            rest.pop();
        }
        let (halfmoves, fullmoves) = match rest.as_slice() {
            [] => (0, 1),
            [halfmoves] => (read_counter(halfmoves)?, 1),
            [halfmoves, fullmoves] => (read_counter(halfmoves)?, read_counter(fullmoves)?),
            _ => return Err(UnreadablePosition),
        };
        Ok(Self {
            board,
            turn,
            castling_rooks,
            en_passant,
            halfmoves,
            fullmoves: NonZeroU32::new(fullmoves).unwrap_or(NonZeroU32::MIN),
        })
    }
}

fn read_board(field: &str) -> Result<Board, UnreadablePosition> {
    let ranks = match (field.strip_suffix(']'), field.match_indices('/').nth(7)) {
        (Some(with_pocket), _) => with_pocket.split_once('['),
        (None, Some((end, _))) => Some((&field[..end], &field[end + 1..])),
        (None, None) => Some((field, "")),
    };
    ranks
        .filter(|(_, pocket)| {
            pocket
                .chars()
                .all(|letter| Piece::from_letter(letter).is_some())
        })
        .and_then(|(ranks, _)| ranks.parse().ok())
        .ok_or(UnreadablePosition)
}

fn read_castling_rooks(board: &Board, letters: &str) -> Result<Squares, UnreadablePosition> {
    let mut rooks = Squares::NONE;
    for letter in letters.chars() {
        let rook = castling_rook(board, letter).ok_or(UnreadablePosition)?;
        rooks = rooks | Squares::only(rook);
    }
    let too_many = |color: Color| (rooks & Squares::on_rank(color.home_rank())).count() > 2;
    if Color::BOTH.into_iter().any(too_many) {
        return Err(UnreadablePosition);
    }
    Ok(rooks)
}

/// The rook that a letter gives the right to castle. `K` and `Q` name the outermost rook on that
/// side of the king, and the letter of a file names the rook there.
fn castling_rook(board: &Board, letter: char) -> Option<Square> {
    let color = if letter.is_ascii_uppercase() {
        Color::White
    } else {
        Color::Black
    };
    let file = match letter.to_ascii_lowercase() {
        'k' => return outermost_rook(board, color, true).or(Square::at(7, color.home_rank())),
        'q' => return outermost_rook(board, color, false).or(Square::at(0, color.home_rank())),
        file => u8::try_from(file).ok()?.checked_sub(b'a')?,
    };
    Square::at(file, color.home_rank())
}

/// The rook on the home rank that is farthest from the king on one side of it. Without a king on
/// that rank it is the outermost rook there.
fn outermost_rook(board: &Board, color: Color, king_side: bool) -> Option<Square> {
    let home = Squares::on_rank(color.home_rank());
    let king = (board.pieces(color, Piece::King) & home).first();
    let rooks = board.pieces(color, Piece::Rook) & home;
    if king_side {
        rooks
            .last()
            .filter(|rook| king.is_none_or(|king| *rook > king))
    } else {
        rooks
            .first()
            .filter(|rook| king.is_none_or(|king| *rook < king))
    }
}

/// Whether a field counts the checks of both sides in Three-check, like `3+2` or `+0+1`.
fn counts_checks(field: &str) -> bool {
    let counts = field.strip_prefix('+').unwrap_or(field);
    matches!(counts.as_bytes(), [b'0'..=b'3', b'+', b'0'..=b'3'])
}

/// Counters that are too large to hold stop at the largest one that is not.
fn read_counter(digits: &str) -> Result<u32, UnreadablePosition> {
    if digits.is_empty() || !digits.bytes().all(|digit| digit.is_ascii_digit()) {
        return Err(UnreadablePosition);
    }
    Ok(digits.parse().unwrap_or(u32::MAX))
}

impl fmt::Display for WrittenPosition {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let turn = match self.turn {
            Color::White => 'w',
            Color::Black => 'b',
        };
        write!(formatter, "{} {turn} ", self.board)?;
        if self.castling_rooks.is_empty() {
            formatter.write_char('-')?;
        }
        for color in Color::BOTH {
            let mut rooks: Vec<_> = (self.castling_rooks & Squares::on_rank(color.home_rank()))
                .into_iter()
                .collect();
            rooks.reverse();
            for rook in rooks {
                let letter = if Some(rook) == outermost_rook(&self.board, color, true) {
                    'k'
                } else if Some(rook) == outermost_rook(&self.board, color, false) {
                    'q'
                } else {
                    char::from(b'a' + rook.file())
                };
                formatter.write_char(match color {
                    Color::White => letter.to_ascii_uppercase(),
                    Color::Black => letter,
                })?;
            }
        }
        match self.en_passant {
            Some(square) => write!(formatter, " {square}")?,
            None => formatter.write_str(" -")?,
        }
        write!(formatter, " {} {}", self.halfmoves, self.fullmoves)
    }
}
