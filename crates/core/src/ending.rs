//! The end of a game under the rules, without a word of the players.

use shakmaty::{Chess, Color, KnownOutcome, Position as _};

use crate::game::{Move, play_null};

/// Why no more moves are played.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ending {
    /// The side to move is mated.
    Checkmate {
        /// The side that gave mate.
        winner: Color,
    },
    /// The side to move has no legal move and is not in check.
    Stalemate,
    /// Neither side can give mate with the pieces left.
    InsufficientMaterial,
    /// The position stood on the board three times.
    Repetition,
    /// Fifty moves of each side went by without a capture or a pawn move.
    FiftyMoves,
}

impl Ending {
    /// The end that these moves from `start` lead to. A repetition and fifty moves end the game
    /// at once, because no player has to claim them.
    #[must_use]
    pub fn after(start: &Chess, moves: &[Move]) -> Option<Self> {
        let mut earlier = Vec::with_capacity(moves.len());
        let mut position = start.clone();
        for played in moves {
            earlier.push(position.clone());
            match *played {
                Move::Legal(chess_move) => position.play_unchecked(chess_move),
                // After a passed turn the positions before it no longer count.
                Move::Null => {
                    position = play_null(&position).unwrap_or(position);
                    earlier.clear();
                }
            }
        }
        if position.is_checkmate() {
            Some(Self::Checkmate {
                winner: !position.turn(),
            })
        } else if position.is_stalemate() {
            Some(Self::Stalemate)
        } else if position.is_insufficient_material() {
            Some(Self::InsufficientMaterial)
        } else if earlier.iter().filter(|before| **before == position).count() >= 2 {
            Some(Self::Repetition)
        } else if position.halfmoves() >= 100 {
            Some(Self::FiftyMoves)
        } else {
            None
        }
    }

    /// The result to write into the game.
    #[must_use]
    pub fn outcome(self) -> KnownOutcome {
        match self {
            Self::Checkmate { winner } => KnownOutcome::Decisive { winner },
            Self::Stalemate | Self::InsufficientMaterial | Self::Repetition | Self::FiftyMoves => {
                KnownOutcome::Draw
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use shakmaty::{CastlingMode, fen::Fen, uci::UciMove};

    use super::*;

    fn ending(fen: &str, line: &str) -> Option<Ending> {
        let start: Chess = fen
            .parse::<Fen>()
            .unwrap()
            .into_position(CastlingMode::Standard)
            .unwrap();
        let mut position = start.clone();
        let moves: Vec<_> = line
            .split_whitespace()
            .map(|text| {
                let chess_move = text.parse::<UciMove>().unwrap().to_move(&position).unwrap();
                position.play_unchecked(chess_move);
                Move::Legal(chess_move)
            })
            .collect();
        Ending::after(&start, &moves)
    }

    const START: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

    #[test]
    fn a_game_goes_on_until_the_rules_end_it() {
        assert_eq!(ending(START, "e2e4 e7e5"), None);
        let mate = ending(START, "f2f3 e7e5 g2g4 d8h4");
        assert_eq!(
            mate,
            Some(Ending::Checkmate {
                winner: Color::Black
            })
        );
        assert_eq!(
            mate.map(Ending::outcome),
            Some(KnownOutcome::Decisive {
                winner: Color::Black
            })
        );
        let stalemate = ending("7k/8/5KQ1/8/8/8/8/8 w - - 0 1", "g6f7");
        assert_eq!(stalemate, Some(Ending::Stalemate));
        assert_eq!(stalemate.map(Ending::outcome), Some(KnownOutcome::Draw));
        assert_eq!(
            ending("7k/8/8/8/8/8/1p6/K7 w - - 0 1", "a1b2"),
            Some(Ending::InsufficientMaterial)
        );
    }

    #[test]
    fn the_third_time_of_a_position_is_a_draw() {
        let shuffle = "g1f3 g8f6 f3g1 f6g8";
        assert_eq!(ending(START, shuffle), None);
        assert_eq!(
            ending(START, &format!("{shuffle} {shuffle}")),
            Some(Ending::Repetition)
        );
        // The lost castling right makes the position after the first round another one.
        let rooks = "4k2r/8/8/8/8/8/8/4K2R w Kk - 0 1";
        let shuffle = "h1g1 h8g8 g1h1 g8h8";
        assert_eq!(ending(rooks, &format!("{shuffle} {shuffle}")), None);
    }

    #[test]
    fn fifty_moves_without_progress_are_a_draw_unless_the_last_one_mates() {
        let queen = "7k/8/5K2/8/8/8/8/Q7 w - - 98 90";
        assert_eq!(ending(queen, "a1b1"), None);
        assert_eq!(ending(queen, "a1b1 h8g8"), Some(Ending::FiftyMoves));
        assert_eq!(
            ending("7k/8/5K2/8/8/8/6Q1/8 w - - 99 90", "g2g7"),
            Some(Ending::Checkmate {
                winner: Color::White
            })
        );
    }
}
