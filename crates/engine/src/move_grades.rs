//! How good each legal move of a position is beside the best one.

use shakmaty::uci::UciMove;
use shakmaty::{Chess, Color, Move};
use zobrist_core::comment::Evaluation;
use zobrist_core::editor::MoveSymbol;

use super::game_analysis::{Verdict, judgement};
use super::{Line, Score};

/// What a move is worth beside the best move of its position.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MoveGrade {
    /// The engine's choice, or a move with the same evaluation.
    Best,
    /// It costs little.
    Good,
    /// It costs as much as a dubious move of an analysed game.
    Dubious,
    /// It costs as much as a mistake of an analysed game.
    Mistake,
    /// It costs as much as a blunder of an analysed game.
    Blunder,
}

/// Grades the first move of each line. The lines begin at `position` and come in rank order.
#[must_use]
pub fn grade_moves(lines: &[Line], position: &Chess) -> Vec<(Move, MoveGrade)> {
    let Some(best) = lines.first() else {
        return Vec::new();
    };
    let mut grades = Vec::<(Move, MoveGrade)>::new();
    for line in lines {
        let Some(chess_move) = line
            .moves
            .first()
            .and_then(|text| text.parse::<UciMove>().ok())
            .and_then(|coordinates| coordinates.to_move(position).ok())
        else {
            continue;
        };
        // While a search goes deeper, a move can stand at its new rank and still at its old one.
        // The engine writes the ranks from the top, so the first is the newer.
        if grades.iter().all(|(graded, _)| *graded != chess_move) {
            grades.push((chess_move, grade(best.score, line.score)));
        }
    }
    grades
}

fn grade(best: Score, score: Score) -> MoveGrade {
    if score == best {
        return MoveGrade::Best;
    }
    // A score favours the side to move, like an evaluation favours White.
    let verdict = |score| {
        Verdict::Open(match score {
            Score::Centipawns(value) => Evaluation::Centipawns(value),
            Score::Mate(moves) => Evaluation::Mate(moves),
        })
    };
    match judgement(Color::White, verdict(best), verdict(score)) {
        Some(MoveSymbol::Blunder) => MoveGrade::Blunder,
        Some(MoveSymbol::Mistake) => MoveGrade::Mistake,
        Some(_) => MoveGrade::Dubious,
        None => MoveGrade::Good,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn graded(lines: &[(&str, Score)]) -> Vec<(String, MoveGrade)> {
        let lines: Vec<_> = lines
            .iter()
            .map(|(first, score)| Line {
                chances: None,
                score: *score,
                moves: vec![(*first).to_owned()],
            })
            .collect();
        grade_moves(&lines, &Chess::default())
            .into_iter()
            .map(|(chess_move, grade)| (chess_move.to_string(), grade))
            .collect()
    }

    #[test]
    fn grades_moves_by_what_they_lose_against_the_best() {
        assert_eq!(
            graded(&[
                ("e2e4", Score::Centipawns(30)),
                ("d2d4", Score::Centipawns(30)),
                ("g1f3", Score::Centipawns(20)),
                ("b2b4", Score::Centipawns(-50)),
                ("f2f3", Score::Centipawns(-100)),
                ("g2g4", Score::Centipawns(-200)),
                ("a2a3", Score::Mate(-3)),
            ]),
            [
                ("e2-e4".to_owned(), MoveGrade::Best),
                ("d2-d4".to_owned(), MoveGrade::Best),
                ("Ng1-f3".to_owned(), MoveGrade::Good),
                ("b2-b4".to_owned(), MoveGrade::Dubious),
                ("f2-f3".to_owned(), MoveGrade::Mistake),
                ("g2-g4".to_owned(), MoveGrade::Blunder),
                ("a2-a3".to_owned(), MoveGrade::Blunder),
            ]
        );
    }

    #[test]
    fn a_slower_mate_is_good_and_a_missed_mate_in_a_level_game_is_a_blunder() {
        assert_eq!(
            graded(&[
                ("e2e4", Score::Mate(1)),
                ("d2d4", Score::Mate(4)),
                ("g1f3", Score::Centipawns(0)),
            ])
            .into_iter()
            .map(|(_, grade)| grade)
            .collect::<Vec<_>>(),
            [MoveGrade::Best, MoveGrade::Good, MoveGrade::Blunder]
        );
    }

    #[test]
    fn a_move_at_two_ranks_keeps_the_newer_grade_and_an_illegal_one_has_none() {
        assert_eq!(
            graded(&[
                ("e2e4", Score::Centipawns(30)),
                ("d2d4", Score::Centipawns(25)),
                ("e2e5", Score::Centipawns(20)),
                ("d2d4", Score::Centipawns(-300)),
            ]),
            [
                ("e2-e4".to_owned(), MoveGrade::Best),
                ("d2-d4".to_owned(), MoveGrade::Good),
            ]
        );
    }
}
