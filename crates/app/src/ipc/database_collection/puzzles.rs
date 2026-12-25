//! Stored games that start from a set position as puzzles, whose solution the player finds move by
//! move, and how the player did on them.

use std::collections::BTreeMap;
use std::io;
use std::num::NonZeroU64;
use std::path::{Path, PathBuf};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use zobrist_core::comment::MoveReadings;
use zobrist_core::game::Game;
use zobrist_core::puzzle::{FirstMove, Puzzle as PuzzleLine};
use zobrist_core::recall::{self, Standing};

use super::exercises::{EXERCISES, GAMES};
use super::{database_error, open_database};
use crate::ipc::file_collection::{lock_collection, publish_collection, read_list};
use crate::ipc::{
    ExerciseMove, ExercisePosition, PuzzleAnswer, PuzzleResult, Response, comment_texts,
};

const RESULTS: &str = "puzzle-training.json";

/// Which puzzles to find.
#[derive(Deserialize, TS)]
pub struct PuzzleQuery {
    /// Collection containing the puzzles.
    path: PathBuf,
    /// The first game to look at.
    #[ts(type = "number")]
    from: NonZeroU64,
    /// Whether to find also the puzzles that the player knows for now.
    all: bool,
}

/// A move to judge in one puzzle.
#[derive(Deserialize, TS)]
pub struct PuzzleQuestion {
    /// Collection containing the puzzle.
    path: PathBuf,
    /// Original game number.
    #[ts(type = "number")]
    number: NonZeroU64,
    /// The right moves of the player so far. The replies follow from them.
    found: Vec<ExerciseMove>,
    /// The next move on the board. Without one the player gives up.
    played: Option<ExerciseMove>,
    /// Whether the player already missed this puzzle. Only the first try counts.
    missed: bool,
}

/// A position whose solution the player looks for. It does not tell the solution.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct Puzzle {
    #[ts(type = "number")]
    number: NonZeroU64,
    /// What the tags for the players or the event say, or nothing.
    name: Option<String>,
    /// What the collection says before the first move, or nothing.
    task: String,
    position: ExercisePosition,
    /// What the last try came to, or nothing before the first one.
    last: Option<PuzzleResult>,
}

/// The first try of one visit to a puzzle. It is never changed, so the tries of several devices can
/// be put together.
#[derive(Debug, Deserialize, Serialize)]
struct Try {
    /// Chosen at random.
    id: String,
    /// In seconds since 1970.
    at: u64,
    solved: bool,
}

/// The tries in their order by puzzle. A puzzle is its position, because it is the same one in every
/// collection.
type Results = BTreeMap<String, Vec<Try>>;

fn name(game: &Game) -> Option<String> {
    let known = |name| {
        game.tag(name)
            .filter(|value| !matches!(*value, "" | "?"))
            .map(str::to_owned)
    };
    match (known("White"), known("Black")) {
        (Some(white), Some(black)) => Some(format!("{white} – {black}")),
        (white, black) => white.or(black).or_else(|| known("Event")),
    }
}

fn read_results(directory: &Path) -> io::Result<Results> {
    read_list(
        &directory.join(RESULTS),
        "your puzzle results",
        "Your databases are untouched. Restore the file from a backup, or move it aside to start again.",
        |bytes| Ok(serde_json::from_slice(bytes)?),
    )
}

fn record(directory: &Path, key: String, solved: bool, now: u64) -> io::Result<()> {
    let mut id = [0; 12];
    getrandom::fill(&mut id).map_err(io::Error::other)?;
    let _lock = lock_collection(directory, "puzzle-training.lock")?;
    let mut results = read_results(directory)?;
    results.entry(key).or_default().push(Try {
        id: URL_SAFE_NO_PAD.encode(id),
        at: now,
        solved,
    });
    publish_collection(&directory.join(RESULTS), &results)
}

impl PuzzleQuery {
    pub(super) fn list(self, directory: &Path, now: u64) -> io::Result<Response> {
        let Self { path, from, all } = self;
        let results = read_results(directory)?;
        let database = open_database(&path)?;
        let mut puzzles = Vec::new();
        let mut known = 0;
        let mut due = None;
        let mut number = from;
        for game in database.games_starting_at(from).map_err(database_error)? {
            let game = game.map_err(database_error)?;
            if let Some(puzzle) = PuzzleLine::of(&game, FirstMove::Player) {
                let tries = results.get(&puzzle.key()).into_iter().flatten();
                let standing = Standing::after(tries.map(|Try { id, at, solved }| recall::Try {
                    id,
                    at: *at,
                    solved: *solved,
                }));
                let back = standing
                    .and_then(|standing| standing.known_until)
                    .filter(|back| !all && *back > now);
                if let Some(back) = back {
                    known += 1;
                    due = Some(due.map_or(back, |due: u64| due.min(back)));
                } else {
                    puzzles.push(Puzzle {
                        number,
                        name: name(&game),
                        task: comment_texts(puzzle.comments(), &mut MoveReadings::default())
                            .join(" "),
                        position: puzzle.position().into(),
                        last: standing.map(|standing| PuzzleResult::of(standing.solved)),
                    });
                }
            }
            number = number.saturating_add(1);
            if puzzles.len() >= EXERCISES || number.get() - from.get() >= GAMES {
                break;
            }
        }
        Ok(Response::ListPuzzles {
            puzzles,
            seen: number.get() - 1,
            known,
            due,
            next: (number.get() <= database.game_count()).then_some(number),
        })
    }
}

impl PuzzleQuestion {
    pub(super) fn answer(self, directory: &Path, now: u64) -> io::Result<Response> {
        let Self {
            path,
            number,
            found,
            played,
            missed,
        } = self;
        let gone = || {
            io::Error::other("This puzzle is no longer in the database. Choose the database again.")
        };
        let game = open_database(&path)?
            .game(number)
            .map_err(database_error)?
            .ok_or_else(gone)?;
        let puzzle = PuzzleLine::of(&game, FirstMove::Player).ok_or_else(gone)?;
        let found: Vec<_> = found.into_iter().map(Into::into).collect();
        let judgement = puzzle.judge(&found, played.map(Into::into).as_ref());
        let answer = PuzzleAnswer::from(judgement.ok_or_else(gone)?);
        if let Some(solved) = answer.result(played.is_none())
            && !missed
        {
            record(directory, puzzle.key(), solved, now)?;
        }
        Ok(Response::AnswerPuzzle { answer })
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use serde_json::{Value, json};

    use super::*;
    use crate::ipc::DatabaseRequest;

    /// Puzzles in games 1, 3 and 4, and games that are none.
    const BOOK: &str = "\
[White \"Mate in two\"]\n[Black \"?\"]\n[SetUp \"1\"]\n\
[FEN \"6k1/3r1ppp/8/8/8/8/5PPP/RR4K1 w - - 0 30\"]\n\n\
{White takes the back rank. [%cal Ga1a8]} 30. Ra8+ (30. Rb8+ Rd8 31. Rxd8#) (30. h3 $2 h6) \
30... Rd8 31. Rxd8# *\n\n\
[White \"Ada\"]\n[Black \"Ben\"]\n\n1. e4 e5 *\n\n\
[Event \"Endings\"]\n[SetUp \"1\"]\n[FEN \"4k3/8/8/8/8/8/p7/4K3 b - - 0 40\"]\n\n\
40... a1=Q+ 41. Kd2 Qb2+ 42. Kd3 *\n\n\
[White \"Ada\"]\n[Black \"Ben\"]\n[SetUp \"1\"]\n\
[FEN \"6k1/5ppp/8/8/8/8/5PPP/RR4K1 w - - 0 30\"]\n\n30. Ra8# *\n\n\
[White \"No solution\"]\n[SetUp \"1\"]\n[FEN \"4k3/8/8/8/8/8/p7/4K3 b - - 0 40\"]\n\n*\n\n\
[White \"A game with a mistake\"]\n[SetUp \"1\"]\n[FEN \"4k3/8/8/8/8/8/p7/4K3 b - - 0 40\"]\n\n\
40... Kd7 $4 *\n\n\
[White \"Chess960\"]\n[Variant \"Chess960\"]\n[SetUp \"1\"]\n\
[FEN \"bnrkqrnb/pppppppp/8/8/8/8/PPPPPPPP/BNRKQRNB w KQkq - 0 1\"]\n\n1. e4 *\n";

    struct Club(tempfile::TempDir);

    impl Club {
        fn new(pgn: &str) -> io::Result<Self> {
            let club = Self(tempfile::tempdir()?);
            let source = club.0.path().join("Book.pgn");
            fs::write(&source, pgn)?;
            club.ask(json!({"type":"ImportDatabase","source":source,"destination":club.path()}))?;
            Ok(club)
        }

        fn path(&self) -> PathBuf {
            self.0.path().join("Book.zobrist")
        }

        fn ask(&self, request: Value) -> io::Result<Value> {
            let request: DatabaseRequest = serde_json::from_value(request)?;
            Ok(json!(request.apply(self.0.path(), None)?))
        }

        fn list(&self, from: u64) -> io::Result<Value> {
            self.ask(json!({"type":"ListPuzzles","path":self.path(),"from":from,"all":true}))
        }

        fn answer(&self, number: u64, found: &[Value], played: &Value) -> io::Result<Value> {
            let mut answer = self.ask(json!({
                "type":"AnswerPuzzle","path":self.path(),"number":number,"found":found,
                "played":played,"missed":false
            }))?;
            Ok(answer["answer"].take())
        }

        fn starts_with_a_puzzle(&self) -> io::Result<Value> {
            let mut answer = self.ask(json!({"type":"ListExercisePlayers","path":self.path()}))?;
            Ok(answer["puzzles"].take())
        }
    }

    fn squares(from: &str, to: &str) -> Value {
        json!({"from":from,"to":to,"promotion":null})
    }

    /// The answer with only the FEN of each position.
    fn short(mut answer: Value) -> Value {
        for position in ["after", "position"] {
            if let Some(position) = answer.get_mut(position) {
                *position = position["fen"].take();
            }
        }
        answer
    }

    #[test]
    fn a_puzzle_shows_its_position_and_not_its_solution() -> io::Result<()> {
        let club = Club::new(BOOK)?;
        let mut list = club.list(1)?;
        let moves = list["puzzles"][0]["position"]["legalMoves"].take();
        assert!(moves.as_array().unwrap().len() > 20);
        assert_eq!(
            list["puzzles"][0],
            json!({
                "number":1,"name":"Mate in two","task":"White takes the back rank.",
                "position":{
                    "fen":"6k1/3r1ppp/8/8/8/8/5PPP/RR4K1 w - - 0 30",
                    "turn":"white","inCheck":false,"legalMoves":null,"lastMove":null
                },
                "last":null
            })
        );
        Ok(())
    }

    #[test]
    fn only_a_solution_from_a_set_position_is_a_puzzle() -> io::Result<()> {
        let club = Club::new(BOOK)?;
        let list = club.list(1)?;
        let puzzles = list["puzzles"].as_array().unwrap().iter();
        assert_eq!(
            puzzles
                .map(|puzzle| json!([puzzle["number"], puzzle["name"], puzzle["task"]]))
                .collect::<Value>(),
            json!([
                [1, "Mate in two", "White takes the back rank."],
                [3, "Endings", ""],
                [4, "Ada – Ben", ""]
            ])
        );
        assert_eq!(json!([list["seen"], list["next"]]), json!([7, null]));
        assert_eq!(club.starts_with_a_puzzle()?, true);
        assert_eq!(Club::new("1. e4 *\n")?.starts_with_a_puzzle()?, false);
        for number in [2, 5, 6, 7, 9] {
            assert_eq!(
                club.answer(number, &[], &Value::Null)
                    .unwrap_err()
                    .to_string(),
                "This puzzle is no longer in the database. Choose the database again."
            );
        }
        Ok(())
    }

    #[test]
    fn the_player_finds_each_move_and_the_solution_replies() -> io::Result<()> {
        let club = Club::new(BOOK)?;
        let first = squares("a1", "a8");
        let answer = club.answer(1, &[], &first)?;
        assert_eq!(
            answer["position"]["lastMove"],
            json!({"from":"d7","to":"d8"})
        );
        assert_eq!(
            short(answer),
            json!({
                "type":"Reply","notation":"30. Ra8+",
                "after":"R5k1/3r1ppp/8/8/8/8/5PPP/1R4K1 b - - 1 30",
                "position":"R2r2k1/5ppp/8/8/8/8/5PPP/1R4K1 w - - 2 31"
            })
        );
        assert_eq!(
            short(club.answer(1, &[first], &squares("a8", "d8"))?),
            json!({
                "type":"Solved","notation":"31. Rxd8#",
                "solution":"30. Ra8+ Rd8 31. Rxd8#",
                "position":"3R2k1/5ppp/8/8/8/8/5PPP/1R4K1 b - - 0 31"
            })
        );
        Ok(())
    }

    #[test]
    fn a_variation_is_another_right_answer_unless_it_is_judged_wrong() -> io::Result<()> {
        let club = Club::new(BOOK)?;
        let other = squares("b1", "b8");
        assert_eq!(club.answer(1, &[], &other)?["type"], "Reply");
        assert_eq!(
            club.answer(1, &[other], &squares("b8", "d8"))?["solution"],
            "30. Rb8+ Rd8 31. Rxd8#"
        );
        assert_eq!(
            club.answer(1, &[], &squares("h2", "h3"))?,
            json!({"type":"Wrong","notation":"30. h3"})
        );
        assert_eq!(
            club.answer(1, &[], &squares("g1", "f1"))?,
            json!({"type":"Wrong","notation":"30. Kf1"})
        );
        Ok(())
    }

    #[test]
    fn a_checkmate_that_the_solution_does_not_hold_solves_the_puzzle() -> io::Result<()> {
        let club = Club::new(BOOK)?;
        assert_eq!(
            short(club.answer(4, &[], &squares("b1", "b8"))?),
            json!({
                "type":"Solved","notation":"30. Rb8#","solution":"30. Ra8#",
                "position":"1R4k1/5ppp/8/8/8/8/5PPP/R5K1 b - - 1 30"
            })
        );
        Ok(())
    }

    #[test]
    fn giving_up_shows_the_rest_up_to_the_last_move_of_the_player() -> io::Result<()> {
        let club = Club::new(BOOK)?;
        let solution = json!({
            "type":"Solved","notation":"40... a1=Q+",
            "solution":"40... a1=Q+ 41. Kd2 Qb2+",
            "position":"4k3/8/8/8/8/8/1q1K4/8 w - - 2 42"
        });
        assert_eq!(short(club.answer(3, &[], &Value::Null)?), solution);
        let queen = json!({"from":"a2","to":"a1","promotion":"queen"});
        assert_eq!(
            short(club.answer(3, std::slice::from_ref(&queen), &Value::Null)?),
            json!({
                "type":"Solved","notation":"41... Qb2+",
                "solution":solution["solution"],"position":solution["position"]
            })
        );
        // The move after the last one of the player asks for nothing.
        assert_eq!(
            club.answer(3, &[queen], &squares("a1", "b2"))?["type"],
            "Solved"
        );
        Ok(())
    }

    #[test]
    fn a_long_list_names_the_game_to_continue_from() -> io::Result<()> {
        let puzzle =
            "[SetUp \"1\"]\n[FEN \"4k3/8/8/8/8/8/p7/4K3 b - - 0 40\"]\n\n40... a1=Q+ *\n\n";
        let club = Club::new(&format!("1. e4 *\n\n{}", puzzle.repeat(51)))?;
        let first = club.list(1)?;
        assert_eq!(first["puzzles"].as_array().unwrap().len(), 50);
        assert_eq!(json!([first["seen"], first["next"]]), json!([51, 52]));
        let last = club.list(52)?;
        assert_eq!(last["puzzles"][0]["number"], 52);
        assert_eq!(last["puzzles"][0]["name"], Value::Null);
        assert_eq!(json!([last["seen"], last["next"]]), json!([52, null]));
        Ok(())
    }

    const NOON: u64 = 1_800_000_000;
    const HOUR: u64 = 60 * 60;
    /// Two puzzles of one move after a game that is none.
    const PAIR: &str = "\
1. e4 *\n\n\
[SetUp \"1\"]\n[FEN \"4k3/8/8/8/8/8/p7/4K3 b - - 0 40\"]\n\n40... a1=Q+ *\n\n\
[SetUp \"1\"]\n[FEN \"6k1/5ppp/8/8/8/8/5PPP/RR4K1 w - - 0 30\"]\n\n30. Ra8# *\n";

    impl Club {
        /// The numbers of the puzzles left with their last results, those that are known, and when
        /// the first of them comes back.
        fn left(&self, all: bool, now: u64) -> io::Result<Value> {
            let query: PuzzleQuery =
                serde_json::from_value(json!({"path":self.path(),"from":1,"all":all}))?;
            let list = json!(query.list(self.0.path(), now)?);
            assert_eq!(list["seen"], 3);
            let puzzles = list["puzzles"].as_array().unwrap().iter();
            let puzzles: Value = puzzles
                .map(|puzzle| json!([puzzle["number"], puzzle["last"]]))
                .collect();
            Ok(json!([puzzles, list["known"], list["due"]]))
        }

        fn mate(&self, from: &str, to: &str, missed: bool, now: u64) -> io::Result<Value> {
            let question: PuzzleQuestion = serde_json::from_value(json!({
                "path":self.path(),"number":3,"found":[],"played":squares(from, to),"missed":missed
            }))?;
            Ok(json!(question.answer(self.0.path(), now)?)["answer"]["type"].take())
        }
    }

    #[test]
    fn a_solved_puzzle_stays_away_longer_each_time() -> io::Result<()> {
        let club = Club::new(PAIR)?;
        assert_eq!(
            club.left(false, NOON)?,
            json!([[[2, null], [3, null]], 0, null])
        );
        let mut now = NOON;
        for days in [1, 3, 7, 14, 30, 90, 90] {
            assert_eq!(club.mate("a1", "a8", false, now)?, "Solved");
            let due = now + days * 24 * HOUR - 4 * HOUR;
            // Solving it again before that day does not send it further away.
            club.mate("b1", "b8", false, due - 1)?;
            assert_eq!(club.left(false, due - 1)?, json!([[[2, null]], 1, due]));
            assert_eq!(
                club.left(false, due)?,
                json!([[[2, null], [3, "Solved"]], 0, null])
            );
            now = due;
        }
        Ok(())
    }

    #[test]
    fn only_the_first_try_counts_and_a_missed_puzzle_stays() -> io::Result<()> {
        let club = Club::new(PAIR)?;
        let missed = json!([[[2, null], [3, "Missed"]], 0, null]);
        assert_eq!(club.mate("g1", "f1", false, NOON)?, "Wrong");
        assert_eq!(club.mate("a1", "a8", true, NOON)?, "Solved");
        assert_eq!(club.left(false, NOON)?, missed);
        assert_eq!(club.mate("a1", "a8", false, NOON + 1)?, "Solved");
        let due = NOON + 1 + 20 * HOUR;
        assert_eq!(club.left(false, NOON + 1)?, json!([[[2, null]], 1, due]));
        // A miss counts also before the puzzle comes back.
        club.mate("g1", "f1", false, NOON + 2)?;
        assert_eq!(club.left(false, NOON + 2)?, missed);
        // So does a look at the solution.
        club.mate("a1", "a8", false, NOON + 3)?;
        let gives_up: PuzzleQuestion = serde_json::from_value(json!({
            "path":club.path(),"number":3,"found":[],"played":null,"missed":false
        }))?;
        gives_up.answer(club.0.path(), NOON + 4)?;
        assert_eq!(club.left(false, NOON + 4)?, missed);
        Ok(())
    }

    #[test]
    fn a_right_move_before_the_last_one_is_no_result() -> io::Result<()> {
        let club = Club::new(BOOK)?;
        let first = squares("a1", "a8");
        club.answer(1, &[], &first)?;
        assert!(!club.0.path().join(RESULTS).try_exists()?);
        club.answer(1, &[first], &squares("a8", "d8"))?;
        assert_eq!(club.list(1)?["puzzles"][0]["last"], "Solved");
        Ok(())
    }

    #[test]
    fn all_puzzles_can_be_seen_and_know_their_results_in_every_collection() -> io::Result<()> {
        let club = Club::new(PAIR)?;
        club.mate("a1", "a8", false, NOON)?;
        let all = json!([[[2, null], [3, "Solved"]], 0, null]);
        assert_eq!(club.left(true, NOON)?, all);
        let copy = club.0.path().join("Copy.zobrist");
        fs::copy(club.path(), &copy)?;
        let list = club.ask(json!({"type":"ListPuzzles","path":copy,"from":1,"all":true}))?;
        assert_eq!(list["puzzles"][1]["last"], "Solved");
        Ok(())
    }

    #[test]
    fn each_try_is_kept_with_an_id_of_its_own() -> io::Result<()> {
        let club = Club::new(PAIR)?;
        club.mate("a1", "a8", false, NOON)?;
        club.mate("g1", "f1", false, NOON + 1)?;
        let file = club.0.path().join(RESULTS);
        let mut saved: Value = serde_json::from_slice(&fs::read(&file)?)?;
        let tries = &mut saved["6k1/5ppp/8/8/8/8/5PPP/RR4K1 w - -"];
        let ids = [tries[0]["id"].take(), tries[1]["id"].take()];
        assert!(ids.iter().all(|id| id.as_str().unwrap().len() == 16));
        assert_ne!(ids[0], ids[1]);
        assert_eq!(
            *tries,
            json!([
                {"id":null,"at":NOON,"solved":true},
                {"id":null,"at":NOON + 1,"solved":false}
            ])
        );
        fs::write(&file, b"not json")?;
        assert_eq!(
            club.left(false, NOON).unwrap_err().to_string(),
            format!(
                "Could not read your puzzle results at {}. Your databases are untouched. Restore the file from a backup, or move it aside to start again.",
                file.display()
            )
        );
        assert_eq!(fs::read(&file)?, b"not json");
        Ok(())
    }
}
