//! Marked mistakes of stored games as positions in which the player looks for the better move.

use std::io;
use std::num::{NonZeroU64, NonZeroUsize};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use shakmaty::{Chess, Position as _};
use ts_rs::TS;
use zobrist_core::comment::MoveReadings;
use zobrist_core::game::{Game, Move, Step, move_number};
use zobrist_core::puzzle::{FirstMove, Puzzle, judged_wrong, line_text, numbered_step};
use zobrist_store::{NameColumn, NameKind, NameQuery};

use super::{database_error, open_database};
use crate::ipc::{ExerciseMove, ExercisePosition, MoveSquares, Response};

/// One answer ends after this many exercises or games, so a large collection answers quickly.
pub(super) const EXERCISES: usize = 50;
pub(super) const GAMES: u64 = 10_000;

/// Which marked mistakes to find.
#[derive(Deserialize, TS)]
pub struct ExerciseQuery {
    /// Collection containing the games.
    path: PathBuf,
    /// The whole name of the player who made the mistakes, or none for both sides.
    player: Option<String>,
    /// The first game to look at.
    #[ts(type = "number")]
    from: NonZeroU64,
}

/// A move to judge in one exercise.
#[derive(Deserialize, TS)]
pub struct ExerciseQuestion {
    /// Collection containing the game.
    path: PathBuf,
    /// Original game number.
    #[ts(type = "number")]
    number: NonZeroU64,
    /// Number of moves before the mistake.
    ply: usize,
    /// The move on the board. Without one the player gives up.
    played: Option<ExerciseMove>,
}

/// A position in which a player went wrong. It does not tell the better move.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct Exercise {
    #[ts(type = "number")]
    number: NonZeroU64,
    /// Number of moves before the mistake.
    ply: usize,
    white: String,
    black: String,
    /// The PGN date, or nothing if the game has none.
    date: Option<String>,
    /// The mistake with its number and judgement, like `9... b5?!`.
    mistake: String,
    position: ExercisePosition,
}

/// What became of a move in an exercise.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum ExerciseAnswer {
    /// The exercise is over: the move is a better one, or the player gave up.
    Solution {
        /// The better move with its number.
        notation: String,
        /// The position after it.
        position: ExercisePosition,
        /// Each better line that the game holds.
        lines: Vec<BetterLine>,
    },
    /// The move is the mistake from the game.
    Mistake,
    /// The game does not hold this move as a better one.
    Other {
        /// The move with its number.
        notation: String,
    },
}

/// A line that the game holds beside the mistake.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct BetterLine {
    /// The moves with their numbers, like `9... Nc6 10. d4`.
    moves: String,
    /// The recorded evaluation after the first move.
    evaluation: Option<String>,
}

/// A mistake of the main line and what was better.
struct MarkedMistake<'game> {
    ply: usize,
    step: Step<'game>,
    symbol: &'static str,
    /// The move before the mistake.
    last_move: Option<MoveSquares>,
    /// At least one line. Each starts with its better move.
    better: Vec<(shakmaty::Move, Vec<Step<'game>>)>,
}

fn mistakes(game: &Game) -> impl Iterator<Item = MarkedMistake<'_>> {
    let mut last_move = None;
    game.steps().enumerate().filter_map(move |(ply, step)| {
        let turn = step.position_before().turn();
        let played = step.node().played();
        let squares = match played {
            Move::Legal(chess_move) => MoveSquares::from_move(chess_move, turn),
            Move::Null => None,
        };
        let last_move = std::mem::replace(&mut last_move, squares);
        let symbol = judged_wrong(&step)?;
        let better: Vec<_> = step
            .variations()
            .filter_map(|line| {
                let line: Vec<_> = line.collect();
                let first = line.first()?;
                let Move::Legal(choice) = first.node().played() else {
                    return None;
                };
                (played != Move::Legal(choice) && judged_wrong(first).is_none())
                    .then_some((choice, line))
            })
            .collect();
        (!better.is_empty()).then_some(MarkedMistake {
            ply,
            step,
            symbol,
            last_move,
            better,
        })
    })
}

/// A move with its number, like `9... Nc6`.
pub(in crate::ipc) fn numbered_move(before: &Chess, played: shakmaty::Move) -> String {
    let san = shakmaty::san::SanPlus::from_move(before.clone(), played);
    format!("{} {san}", move_number(before))
}

impl BetterLine {
    fn new(line: &[Step<'_>]) -> Self {
        let mut readings = MoveReadings::default();
        for comment in line
            .iter()
            .take(1)
            .flat_map(|step| step.node().comments_after())
        {
            // Only the evaluation is wanted here.
            let _text = readings.read_comment(comment);
        }
        Self {
            moves: line_text(line),
            evaluation: readings.evaluation,
        }
    }
}

pub(super) fn players(path: &Path) -> io::Result<Response> {
    let query = NameQuery {
        kind: NameKind::Player,
        find: String::new(),
        sort: NameColumn::Games,
        descending: true,
    };
    let mut database = open_database(path)?;
    let puzzles = database
        .game(NonZeroU64::MIN)
        .map_err(database_error)?
        .is_some_and(|game| Puzzle::of(&game, FirstMove::Player).is_some());
    let rows = database
        .names(&query, NonZeroUsize::MIN, |_| true)
        .map_err(database_error)?
        .rows;
    let owner = match rows.as_slice() {
        [first, second, ..] if first.games > second.games => Some(first.name.clone()),
        _ => None,
    };
    Ok(Response::ListExercisePlayers {
        players: rows.into_iter().map(|row| row.name).collect(),
        owner,
        puzzles,
    })
}

impl ExerciseQuery {
    pub(super) fn list(self) -> io::Result<Response> {
        let Self { path, player, from } = self;
        let database = open_database(&path)?;
        let mut exercises = Vec::new();
        let mut number = from;
        for game in database.games_starting_at(from).map_err(database_error)? {
            let game = game.map_err(database_error)?;
            let tag = |name| game.tag(name).unwrap_or("?").to_owned();
            let (white, black) = (tag("White"), tag("Black"));
            exercises.extend(
                mistakes(&game)
                    .filter(|mistake| {
                        let turn = mistake.step.position_before().turn();
                        player
                            .as_ref()
                            .is_none_or(|player| player == turn.fold_wb(&white, &black))
                    })
                    .map(|mistake| Exercise {
                        number,
                        ply: mistake.ply,
                        white: white.clone(),
                        black: black.clone(),
                        date: game
                            .tag("Date")
                            .filter(|date| !date.starts_with('?'))
                            .map(str::to_owned),
                        mistake: format!("{}{}", numbered_step(&mistake.step), mistake.symbol),
                        position: ExercisePosition::new(
                            mistake.step.position_before(),
                            mistake.last_move,
                        ),
                    }),
            );
            number = number.saturating_add(1);
            if exercises.len() >= EXERCISES || number.get() - from.get() >= GAMES {
                break;
            }
        }
        Ok(Response::ListExercises {
            exercises,
            next: (number.get() <= database.game_count()).then_some(number),
        })
    }
}

impl ExerciseQuestion {
    pub(super) fn answer(self) -> io::Result<Response> {
        let Self {
            path,
            number,
            ply,
            played,
        } = self;
        let gone = || {
            io::Error::other(
                "This position is no longer in the database. Choose the database again.",
            )
        };
        let game = open_database(&path)?
            .game(number)
            .map_err(database_error)?
            .ok_or_else(gone)?;
        let mistake = mistakes(&game)
            .find(|mistake| mistake.ply == ply)
            .ok_or_else(gone)?;
        let before = mistake.step.position_before();
        let turn = before.turn();
        let choice = match played {
            Some(played) => played.find(before).ok_or_else(gone)?,
            None => mistake.better.first().ok_or_else(gone)?.0,
        };
        let notation = numbered_move(before, choice);
        let answer = if mistake.better.iter().any(|(better, _)| *better == choice) {
            let mut after = before.clone();
            after.play_unchecked(choice);
            ExerciseAnswer::Solution {
                notation,
                position: ExercisePosition::new(&after, MoveSquares::from_move(choice, turn)),
                lines: mistake
                    .better
                    .iter()
                    .map(|(_, line)| BetterLine::new(line))
                    .collect(),
            }
        } else if mistake.step.node().played() == Move::Legal(choice) {
            ExerciseAnswer::Mistake
        } else {
            ExerciseAnswer::Other { notation }
        };
        Ok(Response::AnswerExercise { answer })
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use serde_json::{Value, json};

    use super::*;
    use crate::ipc::DatabaseRequest;

    /// Ada loses her way in games 1 and 3, Ben in game 1.
    const GAMES_OF_ADA: &str = "\
[White \"Ada\"]\n[Black \"Ben\"]\n[Date \"2024.03.01\"]\n\n\
1. e4 e5 $4 {[%eval 3.00]} (1... c5 {[%eval 0.20]} 2. Nf3 d6) (1... f6 $2) (1... e6) \
2. a3 $6 {[%eval 0.00]} (2. Nf3 {[%eval 0.45]} 2... Nc6 3. Bb5) 2... Nf6 $1 (2... d6) 3. h3 $2 *\n\n\
[White \"Cora\"]\n[Black \"Ada\"]\n\n1. d4 d5 *\n\n\
[White \"Cora\"]\n[Black \"Ada\"]\n[Date \"????.??.??\"]\n[SetUp \"1\"]\n\
[FEN \"4k3/8/8/8/8/8/p7/4K2R b K - 0 40\"]\n\n\
40... a1=R+ $2 (40... a1=Q+) 41. Kf2 $2 (41. Ke2) *\n";

    struct Club(tempfile::TempDir);

    impl Club {
        fn new(pgn: &str) -> io::Result<Self> {
            let club = Self(tempfile::tempdir()?);
            let source = club.0.path().join("Club.pgn");
            fs::write(&source, pgn)?;
            club.ask(json!({"type":"ImportDatabase","source":source,"destination":club.path()}))?;
            Ok(club)
        }

        fn path(&self) -> PathBuf {
            self.0.path().join("Club.zobrist")
        }

        fn ask(&self, request: Value) -> io::Result<Value> {
            let request: DatabaseRequest = serde_json::from_value(request)?;
            Ok(json!(request.apply(self.0.path(), None)?))
        }

        fn list(&self, player: Option<&str>, from: u64) -> io::Result<Value> {
            self.ask(json!({"type":"ListExercises","path":self.path(),"player":player,"from":from}))
        }

        fn mistakes(&self, player: Option<&str>, from: u64) -> io::Result<Value> {
            let list = self.list(player, from)?;
            let exercises = list["exercises"].as_array().unwrap().iter();
            Ok(exercises
                .map(|exercise| json!([exercise["number"], exercise["ply"], exercise["mistake"]]))
                .collect())
        }

        fn answer(&self, number: u64, ply: usize, played: &Value) -> io::Result<Value> {
            let answer = self.ask(json!({
                "type":"AnswerExercise","path":self.path(),"number":number,"ply":ply,"played":played
            }))?;
            Ok(answer["answer"].clone())
        }
    }

    fn squares(from: &str, to: &str) -> Value {
        json!({"from":from,"to":to,"promotion":null})
    }

    #[test]
    fn lists_the_marked_mistakes_of_one_player_or_of_both_sides() -> io::Result<()> {
        let club = Club::new(GAMES_OF_ADA)?;
        assert_eq!(
            club.mistakes(None, 1)?,
            json!([
                [1, 1, "1... e5??"],
                [1, 2, "2. a3?!"],
                [3, 0, "40... a1=R+?"],
                [3, 1, "41. Kf2?"]
            ])
        );
        assert_eq!(
            club.mistakes(Some("Ada"), 1)?,
            json!([[1, 2, "2. a3?!"], [3, 0, "40... a1=R+?"]])
        );
        assert_eq!(
            club.mistakes(Some("Ada"), 2)?,
            json!([[3, 0, "40... a1=R+?"]])
        );
        assert_eq!(club.mistakes(Some("Ad"), 1)?, json!([]));
        assert_eq!(club.list(None, 1)?["next"], Value::Null);
        assert_eq!(
            club.list(None, 9)?,
            json!({"type":"ListExercises","exercises":[],"next":null})
        );
        Ok(())
    }

    #[test]
    fn an_exercise_shows_the_position_and_not_the_better_move() -> io::Result<()> {
        let club = Club::new(GAMES_OF_ADA)?;
        let mut first = club.list(None, 1)?["exercises"][0].take();
        let moves = first["position"]["legalMoves"].take();
        assert_eq!(moves.as_array().unwrap().len(), 20);
        assert_eq!(
            first,
            json!({
                "number":1,"ply":1,"white":"Ada","black":"Ben","date":"2024.03.01",
                "mistake":"1... e5??",
                "position":{
                    "fen":"rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
                    "turn":"black","inCheck":false,"legalMoves":null,
                    "lastMove":{"from":"e2","to":"e4"}
                }
            })
        );
        let start = club.list(None, 3)?["exercises"][0].take();
        assert_eq!(start["date"], Value::Null);
        assert_eq!(start["position"]["lastMove"], Value::Null);
        Ok(())
    }

    #[test]
    fn a_better_move_ends_the_exercise_with_every_better_line() -> io::Result<()> {
        let club = Club::new(GAMES_OF_ADA)?;
        let lines = json!([
            {"moves":"1... c5 2. Nf3 d6","evaluation":"+0.20"},
            {"moves":"1... e6","evaluation":null}
        ]);
        let mut solved = club.answer(1, 1, &squares("e7", "e6"))?;
        assert_eq!(
            solved["position"]["lastMove"],
            json!({"from":"e7","to":"e6"})
        );
        solved["position"].take();
        assert_eq!(
            solved,
            json!({"type":"Solution","notation":"1... e6","position":null,"lines":lines})
        );
        let given_up = club.answer(1, 1, &Value::Null)?;
        assert_eq!(given_up["notation"], "1... c5");
        assert_eq!(given_up["lines"], lines);
        assert_eq!(
            given_up["position"]["fen"],
            "rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2"
        );
        Ok(())
    }

    #[test]
    fn a_wrong_move_does_not_tell_the_better_one() -> io::Result<()> {
        let club = Club::new(GAMES_OF_ADA)?;
        assert_eq!(
            club.answer(1, 1, &squares("e7", "e5"))?,
            json!({"type":"Mistake"})
        );
        // The annotator judged this variation wrong too.
        assert_eq!(
            club.answer(1, 1, &squares("f7", "f6"))?,
            json!({"type":"Other","notation":"1... f6"})
        );
        let promote = |piece| json!({"from":"a2","to":"a1","promotion":piece});
        assert_eq!(
            club.answer(3, 0, &promote("rook"))?,
            json!({"type":"Mistake"})
        );
        assert_eq!(club.answer(3, 0, &promote("queen"))?["type"], "Solution");
        for (number, ply) in [(1, 0), (1, 3), (1, 4), (2, 0), (9, 0)] {
            assert_eq!(
                club.answer(number, ply, &Value::Null)
                    .unwrap_err()
                    .to_string(),
                "This position is no longer in the database. Choose the database again."
            );
        }
        Ok(())
    }

    #[test]
    fn a_long_list_names_the_game_to_continue_from() -> io::Result<()> {
        let game = "[White \"Ada\"]\n[Black \"Ben\"]\n\n1. e4 $2 (1. d4) *\n\n";
        let club = Club::new(&game.repeat(51))?;
        let first = club.list(None, 1)?;
        assert_eq!(first["exercises"].as_array().unwrap().len(), 50);
        assert_eq!(first["next"], 51);
        let last = club.list(None, 51)?;
        assert_eq!(last["exercises"][0]["number"], 51);
        assert_eq!(last["next"], Value::Null);
        Ok(())
    }

    #[test]
    fn the_player_with_the_most_games_owns_the_collection() -> io::Result<()> {
        let club = Club::new(GAMES_OF_ADA)?;
        let players =
            |club: &Club| club.ask(json!({"type":"ListExercisePlayers","path":club.path()}));
        assert_eq!(
            players(&club)?,
            json!({
                "type":"ListExercisePlayers","players":["Ada","Cora","Ben"],"owner":"Ada",
                "puzzles":false
            })
        );
        let two = Club::new("[White \"Ada\"]\n[Black \"Ben\"]\n\n1. e4 *\n")?;
        assert_eq!(players(&two)?["owner"], Value::Null);
        Ok(())
    }
}
