//! Games that start from a set position as puzzles, whose solution the player finds move by move.

use shakmaty::fen::{Epd, Fen};
use shakmaty::san::SanPlus;
use shakmaty::{CastlingMode, Chess, Color, EnPassantMode, Position as _, Role};

use crate::editor::{MoveSymbol, board_target};
use crate::game::{Game, Move, Step, move_number};

/// Who plays the first move of a game that is a puzzle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FirstMove {
    /// The solution begins at once, as in a book of puzzles.
    Player,
    /// The solution begins with the answer to this move, as in the puzzles of Lichess.
    Opponent,
}

/// The piece that a pawn becomes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Promotion {
    /// A queen.
    Queen,
    /// A rook.
    Rook,
    /// A bishop.
    Bishop,
    /// A knight.
    Knight,
}

/// A move as the player makes it on a board, with squares like `e4`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoardMove {
    /// The square of the piece.
    pub from: String,
    /// Where the piece is put down. A king that castles is put down on its new square, or in
    /// other starting arrangements on the rook.
    pub to: String,
    /// The new piece when a pawn promotes.
    pub promotion: Option<Promotion>,
}

/// A position as a board shows it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Shown {
    /// The position with its move counters.
    pub fen: String,
    /// Whether White has the move.
    pub white_to_move: bool,
    /// Whether the side to move is in check.
    pub in_check: bool,
    /// Each legal move once. A promotion stands for all four pieces.
    pub legal_moves: Vec<LegalMove>,
    /// The squares of the move that led here, if there was one.
    pub last_move: Option<[String; 2]>,
}

/// A legal move on a board.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LegalMove {
    /// The square of the piece.
    pub from: String,
    /// Where the piece is put down.
    pub to: String,
    /// Whether the player has to choose a piece.
    pub promotion: bool,
}

/// The solution of a game that starts from a set position.
#[derive(Clone, Debug)]
pub struct Puzzle<'game> {
    /// The position in which the player looks for the first move.
    start: Chess,
    /// The move of the opponent that led there.
    last_move: Option<[String; 2]>,
    /// The first move is one that the player has to find.
    line: Vec<Step<'game>>,
}

/// What became of a move in a puzzle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Judgement {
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
        after: Shown,
        /// The position after the reply.
        position: Shown,
    },
    /// The puzzle is over: the move was the last one, or the player gave up.
    Solved {
        /// The last move, or the one that the player did not find, with its number.
        notation: String,
        /// All moves of the solution with their numbers.
        solution: String,
        /// The position at the end.
        position: Shown,
    },
}

impl<'game> Puzzle<'game> {
    /// The puzzle of this game, if it is one. A game of Chess960 is no puzzle.
    #[must_use]
    pub fn of(game: &'game Game, first: FirstMove) -> Option<Self> {
        let set = game.start_position();
        let mut line: Vec<_> = game.steps().collect();
        let last_move = match first {
            FirstMove::Player => None,
            FirstMove::Opponent if line.is_empty() => return None,
            FirstMove::Opponent => played_squares(&line.remove(0)),
        };
        (*set != Chess::default()
            && set.castles().mode() == CastlingMode::Standard
            && !right_lines(&line).is_empty())
        .then_some(Self {
            start: line.first()?.position_before().clone(),
            last_move,
            line,
        })
    }

    /// The comments before the first move that the player has to find.
    #[must_use]
    pub fn comments(&self) -> &[String] {
        self.line
            .first()
            .map_or(&[], |first| first.node().comments_before())
    }

    /// The position in which the player looks for the first move. It does not tell the solution.
    #[must_use]
    pub fn position(&self) -> Shown {
        Shown::new(&self.start, self.last_move.clone())
    }

    /// Names the position in which the player looks for the first move, as an EPD without
    /// operations. The same puzzle has the same name in every collection and on every device. An
    /// en passant square is part of it only if a legal move captures there.
    #[must_use]
    pub fn key(&self) -> String {
        Epd::from_position(&self.start, EnPassantMode::Legal).to_string()
    }

    /// Judges the next move after the right moves of the player so far. The replies follow from
    /// them. Without a move the player gives up. Nothing if one of the moves does not fit the
    /// puzzle.
    #[must_use]
    pub fn judge(&self, found: &[BoardMove], played: Option<&BoardMove>) -> Option<Judgement> {
        let mut line = self.line.clone();
        let mut walked = Vec::new();
        for earlier in found {
            let right = right_line(&line, earlier.find(line.first()?.position_before())?)?;
            let (reply, onward) = reply(&right)?;
            walked.extend(right.first().cloned());
            walked.push(reply);
            line = onward;
        }
        let before = line.first()?.position_before().clone();
        let over = |notation, rest: Vec<Step<'_>>, end: Option<Shown>| {
            let moves: Vec<_> = walked.iter().cloned().chain(rest).collect();
            Some(Judgement::Solved {
                notation,
                solution: line_text(&moves),
                position: end.or_else(|| moves.last().map(Shown::after))?,
            })
        };
        let Some(played) = played else {
            let rest = solution(&line);
            let next = rest.first().map(numbered_step)?;
            return over(next, rest, None);
        };
        let choice = played.find(&before)?;
        let san = SanPlus::from_move(before.clone(), choice);
        let notation = format!("{} {san}", move_number(&before));
        let mut after = before.clone();
        after.play_unchecked(choice);
        if let Some(right) = right_line(&line, choice) {
            match (right.first(), reply(&right)) {
                (Some(first), Some((reply, _))) => Some(Judgement::Reply {
                    notation,
                    after: Shown::after(first),
                    position: Shown::after(&reply),
                }),
                (first, _) => over(notation, first.cloned().into_iter().collect(), None),
            }
        } else if after.is_checkmate() {
            let end = Shown::new(&after, squares(choice, before.turn()));
            over(notation, solution(&line), Some(end))
        } else {
            Some(Judgement::Wrong { notation })
        }
    }
}

impl BoardMove {
    /// The legal move that the player made on the board.
    fn find(&self, position: &Chess) -> Option<shakmaty::Move> {
        let promotion = self.promotion.map(|piece| match piece {
            Promotion::Queen => Role::Queen,
            Promotion::Rook => Role::Rook,
            Promotion::Bishop => Role::Bishop,
            Promotion::Knight => Role::Knight,
        });
        position.legal_moves().into_iter().find(|candidate| {
            candidate.promotion() == promotion
                && squares(*candidate, position.turn())
                    .is_some_and(|[from, to]| from == self.from && to == self.to)
        })
    }
}

impl Shown {
    fn new(position: &Chess, last_move: Option<[String; 2]>) -> Self {
        let legal_moves = position
            .legal_moves()
            .into_iter()
            .filter(|candidate| candidate.promotion().is_none_or(|role| role == Role::Queen));
        Self {
            fen: Fen::from_position(position, EnPassantMode::Legal).to_string(),
            white_to_move: position.turn() == Color::White,
            in_check: position.is_check(),
            legal_moves: legal_moves
                .filter_map(|candidate| {
                    let [from, to] = squares(candidate, position.turn())?;
                    Some(LegalMove {
                        from,
                        to,
                        promotion: candidate.is_promotion(),
                    })
                })
                .collect(),
            last_move,
        }
    }

    fn after(step: &Step<'_>) -> Self {
        Self::new(&step.position_after(), played_squares(step))
    }
}

fn played_squares(step: &Step<'_>) -> Option<[String; 2]> {
    legal(step).and_then(|played| squares(played, step.position_before().turn()))
}

fn squares(chess_move: shakmaty::Move, turn: Color) -> Option<[String; 2]> {
    Some([
        chess_move.from()?.to_string(),
        board_target(chess_move, turn).to_string(),
    ])
}

/// The lines that go on with a right move, the main one first.
fn right_lines<'game>(line: &[Step<'game>]) -> Vec<Vec<Step<'game>>> {
    let Some(first) = line.first() else {
        return Vec::new();
    };
    std::iter::once(line.to_vec())
        .chain(first.variations().map(Iterator::collect))
        .filter(|line| {
            line.first()
                .is_some_and(|step| legal(step).is_some() && judged_wrong(step).is_none())
        })
        .collect()
}

/// The line that goes on with this move, if it is right.
fn right_line<'game>(line: &[Step<'game>], choice: shakmaty::Move) -> Option<Vec<Step<'game>>> {
    right_lines(line)
        .into_iter()
        .find(|line| line.first().and_then(legal) == Some(choice))
}

fn legal(step: &Step<'_>) -> Option<shakmaty::Move> {
    match step.node().played() {
        Move::Legal(played) => Some(played),
        Move::Null => None,
    }
}

/// The reply after a right move and the line in which the player goes on, unless the puzzle is over.
fn reply<'game>(line: &[Step<'game>]) -> Option<(Step<'game>, Vec<Step<'game>>)> {
    let [_, reply, onward @ ..] = line else {
        return None;
    };
    (legal(reply).is_some() && !right_lines(onward).is_empty())
        .then(|| (reply.clone(), onward.to_vec()))
}

/// The moves from here to the last one that the player has to find.
fn solution<'game>(line: &[Step<'game>]) -> Vec<Step<'game>> {
    let mut moves = Vec::new();
    let mut line = line.to_vec();
    while let Some(right) = right_lines(&line).into_iter().next() {
        moves.extend(right.first().cloned());
        let Some((reply, onward)) = reply(&right) else {
            break;
        };
        moves.push(reply);
        line = onward;
    }
    moves
}

/// The symbol of a move that its annotator holds for a mistake.
#[must_use]
pub fn judged_wrong(step: &Step<'_>) -> Option<&'static str> {
    let glyphs = step.node().annotation_symbols();
    match glyphs
        .iter()
        .find_map(|&glyph| MoveSymbol::from_glyph(glyph))?
    {
        MoveSymbol::Dubious => Some("?!"),
        MoveSymbol::Mistake => Some("?"),
        MoveSymbol::Blunder => Some("??"),
        MoveSymbol::Good | MoveSymbol::Brilliant | MoveSymbol::Interesting => None,
    }
}

/// A move of a line with its number, like `9... Nc6`.
#[must_use]
pub fn numbered_step(step: &Step<'_>) -> String {
    format!(
        "{} {}",
        move_number(step.position_before()),
        step.notation()
    )
}

/// Moves with their numbers, like `9... Nc6 10. d4 d5`.
#[must_use]
pub fn line_text(line: &[Step<'_>]) -> String {
    let moves: Vec<_> = line
        .iter()
        .enumerate()
        .map(|(index, step)| {
            if index == 0 || step.position_before().turn() == Color::White {
                numbered_step(step)
            } else {
                step.notation().to_string()
            }
        })
        .collect();
    moves.join(" ")
}
