//! Evidence for the selected move and the first novelty supported by the reference.

use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use shakmaty::{Chess, Position};
use ts_rs::TS;
use zobrist_core::game::Move;
use zobrist_store::ReferenceCount;

use super::database_collection::{database_error, numbered_move, open_database};
use super::{FirstStep, Games, OpenGame, Response};

/// Check the displayed branch through the selected move against one collection.
#[derive(Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseLineQuery {
    game: usize,
    revision: usize,
    edit_revision: usize,
    path: PathBuf,
}

/// Evidence for the selected move and any earlier break in reference coverage.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum DatabaseLineAnswer {
    /// The entire selected branch was checked in one pass over the source.
    Checked {
        /// The move immediately before the cursor.
        selected: ReferenceMove,
        /// The first earlier supported novelty, or the earliest gap in coverage.
        earlier: Option<ReferenceMove>,
    },
    /// There is no reliable result for this request.
    Refused {
        /// Explanation for the player.
        reason: String,
    },
}

/// A move in its original move numbering, with evidence from this source only.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct ReferenceMove {
    notation: String,
    evidence: Evidence,
}

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
enum Evidence {
    Played { games: usize },
    Novelty { alternatives: usize },
    NoContinuation,
    MissingPosition,
}

impl DatabaseLineQuery {
    pub(super) fn check(self, games: &Games) -> FirstStep {
        let Self {
            game,
            revision,
            edit_revision,
            path,
        } = self;
        let current = move |open: &OpenGame| {
            open.position.revision == revision && open.editor.edit_revision() == edit_revision
        };
        let changed = || Response::CheckDatabaseLine {
            answer: DatabaseLineAnswer::Refused {
                reason: "The selected line has changed.".to_owned(),
            },
        };
        let Some(open) = games.open_games.get(&game).filter(|open| current(open)) else {
            return FirstStep::Answer(Box::new(changed()));
        };
        let start = open.editor.game().start_position().clone();
        let moves = open.editor.moves_to_place();
        FirstStep::blocking_work(move || {
            let answer = check_line(&path, start, &moves).unwrap_or_else(|error| {
                DatabaseLineAnswer::Refused {
                    reason: error.to_string(),
                }
            });
            move |games: &mut Games| {
                if games.open_games.get(&game).is_some_and(current) {
                    Response::CheckDatabaseLine { answer }
                } else {
                    changed()
                }
            }
        })
    }
}

fn check_line(path: &Path, mut position: Chess, moves: &[Move]) -> io::Result<DatabaseLineAnswer> {
    let mut line = Vec::with_capacity(moves.len());
    for played in moves {
        let Move::Legal(legal) = *played else {
            return Ok(DatabaseLineAnswer::Refused {
                reason: "This line passes a turn, so it cannot be checked for novelties."
                    .to_owned(),
            });
        };
        line.push((position.clone(), legal));
        position.play_unchecked(legal);
    }
    let Some((selected, earlier)) = line.split_last() else {
        return Ok(DatabaseLineAnswer::Refused {
            reason: "Select a move to check.".to_owned(),
        });
    };
    let counts = open_database(path)?
        .reference_counts(&line)
        .map_err(database_error)?;
    let Some((&last, previous)) = counts.split_last() else {
        return Err(io::Error::other("The reference check was incomplete."));
    };
    let describe =
        |(position, played): &(Chess, shakmaty::Move), count: ReferenceCount| ReferenceMove {
            notation: numbered_move(position, *played),
            evidence: if count.played > 0 {
                Evidence::Played {
                    games: count.played,
                }
            } else if count.continued > 0 {
                Evidence::Novelty {
                    alternatives: count.continued,
                }
            } else if count.reached > 0 {
                Evidence::NoContinuation
            } else {
                Evidence::MissingPosition
            },
        };
    Ok(DatabaseLineAnswer::Checked {
        selected: describe(selected, last),
        earlier: earlier
            .iter()
            .zip(previous)
            .filter(|(_, count)| count.played == 0)
            // A setup position can leave the opening unknown but cover a later move.
            .min_by_key(|(_, count)| count.continued == 0)
            .map(|(step, &count)| describe(step, count)),
    })
}

#[cfg(test)]
mod tests {
    use std::{env, fs, io, path::Path, process};

    use serde_json::{Value, json};

    use super::{DatabaseLineQuery, FirstStep, Games};
    use crate::ipc::Request;

    fn check(games: &mut Games, path: &Path, place: &[usize]) -> Value {
        let board = games.answer(Request::GoTo {
            game: 1,
            place: place.to_vec(),
        });
        let picture = &serde_json::to_value(board).unwrap()["picture"];
        assert_eq!(picture["place"], json!(place));
        let request = serde_json::from_value(json!({
            "type": "CheckDatabaseLine", "game": 1, "path": path,
            "revision": picture["revision"], "editRevision": picture["editRevision"]
        }))
        .unwrap();
        serde_json::to_value(games.answer(request)).unwrap()["answer"].take()
    }

    #[test]
    fn checks_the_selected_variation_and_distinguishes_gaps_from_novelties() -> io::Result<()> {
        let root = env::temp_dir().join(format!("zobrist-reference-line-{}", process::id()));
        fs::create_dir(&root)?;
        let source = root.join("source.pgn");
        let path = root.join("source.zobrist");
        fs::write(
            &source,
            concat!(
                "[Event \"Main line\"]\n\n1. e4 e5 (1... c5 2. Nf3) 2. Nf3 Nc6 *\n\n",
                "[Event \"Repetition\"]\n\n1. Nf3 Nf6 2. Ng1 Ng8 3. d4 d5 4. Nf3 Nf6 5. c4 *\n\n",
                "[Event \"Ends here\"]\n\n1. c4 *\n",
            ),
        )?;
        zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
        let mut games = Games::default();
        let _opening = games.answer(Request::OpenPgnText {
            text:
                "1. e4 (1. d4 Nf6 2. Nf3 d5 3. c4) (1. c4 e5) (1. b4) e5 (1... c5 2. Nf3) 2. Nf3 *"
                    .to_owned(),
        });
        assert_eq!(check(&mut games, &path, &[])["type"], "Refused");
        let sicilian =
            json!({"notation": "1... c5", "evidence": {"type": "Novelty", "alternatives": 1}});
        assert_eq!(
            check(&mut games, &path, &[0, 1]),
            json!({
                "type": "Checked", "selected": sicilian, "earlier": null
            })
        );
        let other = root.join("other.zobrist");
        fs::write(&source, "[Event \"Sicilian\"]\n\n1. e4 c5 *\n")?;
        zobrist_store::import_pgn(&source, &other, |_| Ok(())).unwrap();
        assert_eq!(
            check(&mut games, &other, &[0, 1])["selected"]["evidence"],
            json!({"type": "Played", "games": 1})
        );
        assert_eq!(
            check(&mut games, &path, &[0, 1, 0]),
            json!({
                "type": "Checked", "earlier": sicilian,
                "selected": {"notation": "2. Nf3", "evidence": {"type": "MissingPosition"}}
            })
        );
        assert_eq!(
            check(&mut games, &path, &[2, 0])["selected"]["evidence"]["type"],
            "NoContinuation"
        );
        // The repeat in the second game counts once and its later d4 is evidence.
        assert_eq!(
            check(&mut games, &path, &[3])["selected"]["evidence"]["alternatives"],
            3
        );
        assert_eq!(
            check(&mut games, &path, &[1])["selected"]["evidence"]["type"],
            "Played"
        );
        assert_eq!(
            check(&mut games, &path, &[1, 0, 0, 0, 0]),
            json!({
                "type": "Checked",
                "earlier": {"notation": "1... Nf6", "evidence": {"type": "Novelty", "alternatives": 1}},
                "selected": {"notation": "3. c4", "evidence": {"type": "Played", "games": 1}}
            })
        );
        assert_eq!(
            check(&mut games, &root.join("missing.zobrist"), &[0])["type"],
            "Refused"
        );
        fs::remove_dir_all(root)
    }

    #[test]
    fn a_missing_start_does_not_hide_the_first_supported_novelty() -> io::Result<()> {
        let root = env::temp_dir().join(format!("zobrist-reference-gap-{}", process::id()));
        fs::create_dir(&root)?;
        let source = root.join("after-e4.pgn");
        let path = root.join("after-e4.zobrist");
        fs::write(
            &source,
            concat!(
                "[SetUp \"1\"]\n",
                "[FEN \"rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1\"]\n\n",
                "1... e5 *\n"
            ),
        )?;
        zobrist_store::import_pgn(&source, &path, |_| Ok(())).unwrap();
        let mut games = Games::default();
        let _opening = games.answer(Request::OpenPgnText {
            text: "1. e4 c5 (1... e5) 2. Nf3 *".to_owned(),
        });
        let after_knight = check(&mut games, &path, &[0, 0, 0]);
        let after_known_move = check(&mut games, &path, &[0, 1]);
        fs::remove_dir_all(root)?;
        assert_eq!(
            after_knight,
            json!({
                "type": "Checked",
                "earlier": {"notation": "1... c5", "evidence": {"type": "Novelty", "alternatives": 1}},
                "selected": {"notation": "2. Nf3", "evidence": {"type": "MissingPosition"}}
            })
        );
        assert_eq!(
            after_known_move,
            json!({
                "type": "Checked",
                "earlier": {"notation": "1. e4", "evidence": {"type": "MissingPosition"}},
                "selected": {"notation": "1... e5", "evidence": {"type": "Played", "games": 1}}
            })
        );
        Ok(())
    }

    #[test]
    fn refuses_a_result_if_the_player_navigated_while_it_was_running() -> io::Result<()> {
        let mut games = Games::default();
        let _opening = games.answer(Request::OpenPgnText {
            text: "1. e4 e5 *".to_owned(),
        });
        let _selected = games.answer(Request::GoTo {
            game: 1,
            place: vec![0],
        });
        let current = &games.open_games[&1];
        let query = DatabaseLineQuery {
            path: Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../store/tests/fixtures/clean.zobrist"),
            game: 1,
            revision: current.position.revision,
            edit_revision: current.editor.edit_revision(),
        };
        let FirstStep::BlockingWork(work) = query.check(&games) else {
            return Err(io::Error::other("expected a background lookup"));
        };
        let finish = work();
        let _changed = games.answer(Request::GoTo {
            game: 1,
            place: vec![0, 0],
        });
        assert_eq!(
            serde_json::to_value(finish(&mut games))?["answer"],
            json!({
                "type": "Refused", "reason": "The selected line has changed."
            })
        );
        Ok(())
    }
}
