//! Inserting or citing a game from a collection or a PGN file on an open board.

use std::io;
use std::num::NonZeroU64;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use zobrist_core::editor::{InsertGameError, Place};

use super::database_collection::{chosen, library::keep_reference};
use super::game_file::SaveHistory;
use super::{FirstStep, GamePicture, Games, Response};

const CLOSED: &str = "This board is closed.";

/// A stored game for the notation of an open board.
#[derive(Clone, Deserialize, TS)]
pub struct InsertedGame {
    /// The open board that receives the moves.
    game: usize,
    /// Collection or PGN file containing the game. It stays unchanged.
    path: PathBuf,
    /// Present for a PGN file: the version its list was read from.
    #[ts(optional)]
    pgn_version: Option<String>,
    /// The original game number.
    #[ts(type = "number")]
    number: NonZeroU64,
}

/// What inserting a game did to the open board.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum InsertGameAnswer {
    /// All new moves became one undoable edit.
    Inserted {
        /// The game with the new moves and the board still at its place.
        picture: Box<GamePicture>,
        /// The place that the first new move follows.
        after: Vec<usize>,
    },
    /// The board already has every move of the game.
    Present,
    /// The board stays as it was.
    Refused {
        /// A sentence for the player.
        reason: String,
    },
}

/// What citing a game did.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum CiteGameAnswer {
    /// The current place names the game, and Reference Games holds it.
    Cited {
        /// The game with the citation and the board still at its place.
        picture: Box<GamePicture>,
        /// Whether the place did not name the game before.
        new: bool,
        /// The collection Reference Games.
        database: PathBuf,
    },
    /// The board stays as it was.
    Refused {
        /// A sentence for the player.
        reason: String,
    },
}

impl InsertedGame {
    pub(super) fn cite(self, games: &Games, history: &SaveHistory) -> FirstStep {
        let refused = |reason: &str| Response::CiteGame {
            answer: CiteGameAnswer::Refused {
                reason: reason.to_owned(),
            },
        };
        if !games.open_games.contains_key(&self.game) {
            return FirstStep::Answer(Box::new(refused(CLOSED)));
        }
        let Some(directory) = history.profile().map(Path::to_owned) else {
            return FirstStep::Answer(Box::new(refused("The database list is unavailable.")));
        };
        FirstStep::blocking_work(move || {
            // The copy comes first, so that no citation leads nowhere.
            let kept = chosen(&self.path, self.pgn_version.as_deref(), &[self.number]).and_then(
                |mut games| {
                    let cited = games.remove(0);
                    if cited.citation().is_empty() {
                        return Err(io::Error::other(
                            "This game has no players, event or web address to cite.",
                        ));
                    }
                    let database = keep_reference(&directory, cited.clone())?;
                    Ok((cited, database))
                },
            );
            move |games: &mut Games| match (kept, games.open_games.get_mut(&self.game)) {
                (Err(error), _) => refused(&error.to_string()),
                (_, None) => refused(CLOSED),
                (Ok((cited, database)), Some(open)) => {
                    let new = open.edit(|editor| editor.cite_game(&cited));
                    Response::CiteGame {
                        answer: CiteGameAnswer::Cited {
                            picture: Box::new(open.picture()),
                            new,
                            database,
                        },
                    }
                }
            }
        })
    }

    pub(super) fn insert(self) -> FirstStep {
        FirstStep::blocking_work(move || {
            let read = chosen(&self.path, self.pgn_version.as_deref(), &[self.number]);
            move |games: &mut Games| {
                let refused = |reason: &str| InsertGameAnswer::Refused {
                    reason: reason.to_owned(),
                };
                let answer = match (read.as_deref(), games.open_games.get_mut(&self.game)) {
                    (Err(error), _) => refused(&error.to_string()),
                    (Ok([inserted]), Some(open)) => {
                        match open.edit(|editor| editor.insert_game(inserted)) {
                            Ok(Some(Place(after))) => InsertGameAnswer::Inserted {
                                picture: Box::new(open.picture()),
                                after,
                            },
                            Ok(None) => InsertGameAnswer::Present,
                            Err(InsertGameError::NeverMeets) => refused(
                                "This game starts from another position and never reaches the one on the board.",
                            ),
                            Err(InsertGameError::NullMove) => {
                                refused("This game passes a turn, so its moves cannot be inserted.")
                            }
                            Err(InsertGameError::TooDeep) => {
                                refused("The variations of this board are nested too deeply.")
                            }
                        }
                    }
                    (Ok(_), _) => refused(CLOSED),
                };
                Response::InsertGame { answer }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use std::{fs, io};

    use serde_json::{Value, json};
    use tauri::async_runtime::block_on;
    use zobrist_store::{Database, import_pgn, list_pgn_games};

    use super::*;
    use crate::ipc::{Request, SharedGames, pgn_text};

    const MODEL_GAMES: &str = r#"[Event "Harbor Open"]
[Date "1990.05.01"]
[White "Ada"]
[Black "Ben"]
[Result "1-0"]

1. e4 e5 {Solid} 2. Nf3 1-0

[White "Cora"]
[SetUp "1"]
[FEN "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"]
[Result "*"]

1. e4 *

[White "Dan"]
[Result "*"]

1. e4 -- 2. d4 *
"#;

    #[test]
    fn a_game_of_a_collection_or_a_pgn_file_becomes_a_variation_of_the_open_board() -> io::Result<()>
    {
        let directory = tempfile::tempdir()?;
        let pgn = directory.path().join("Model.pgn");
        let club = directory.path().join("Club.zobrist");
        fs::write(&pgn, MODEL_GAMES)?;
        import_pgn(&pgn, &club, |_| Ok(())).unwrap();
        let bytes = fs::read(&club)?;
        let (_, _, version) = list_pgn_games(&pgn)?;
        for source in [
            json!({"path": club}),
            json!({"path": pgn, "pgn_version": version}),
        ] {
            let mut games = Games::default();
            let game = games.open_pgn("1. e4 c5 *").0.unwrap().game;
            let insert = |games: &mut Games, game: usize, number: u64| -> io::Result<Value> {
                let mut request = json!({"type": "InsertGame", "game": game, "number": number});
                for (name, value) in source.as_object().unwrap() {
                    request[name] = value.clone();
                }
                let request: Request = serde_json::from_value(request)?;
                Ok(json!(games.answer(request))["answer"].take())
            };
            let text =
                |games: &mut Games| json!(games.answer(Request::GamePgn { game }))["text"].take();
            let inserted = insert(&mut games, game, 1)?;
            assert_eq!(inserted["type"], "Inserted");
            assert_eq!(inserted["after"], json!([0]));
            assert_eq!(inserted["picture"]["place"], json!([]));
            let after = "1. e4 c5 (1... e5 2. Nf3 {Ada – Ben, Harbor Open, 1990.05.01, 1-0}) *\n";
            assert_eq!(text(&mut games), after);
            assert_eq!(insert(&mut games, game, 1)?, json!({"type": "Present"}));
            for (game, number, reason) in [
                (
                    game,
                    2,
                    "This game starts from another position and never reaches the one on the board.",
                ),
                (
                    game,
                    3,
                    "This game passes a turn, so its moves cannot be inserted.",
                ),
                (game + 1, 1, "This board is closed."),
            ] {
                assert_eq!(
                    insert(&mut games, game, number)?,
                    json!({"type": "Refused", "reason": reason})
                );
            }
            assert_eq!(insert(&mut games, game, 4)?["type"], "Refused");
            assert_eq!(text(&mut games), after);
            assert_eq!(
                json!(games.answer(Request::Undo { game }))["picture"]["place"],
                json!([])
            );
            assert_eq!(text(&mut games), "1. e4 c5 *\n");
        }
        assert_eq!(fs::read(&club)?, bytes);
        assert_eq!(fs::read_to_string(&pgn)?, MODEL_GAMES);
        Ok(())
    }

    #[test]
    fn a_cited_game_is_named_on_the_board_and_kept_once_in_reference_games() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let profile = directory.path().join("profile");
        fs::create_dir(&profile)?;
        let pgn = directory.path().join("Model.pgn");
        let club = directory.path().join("Club.zobrist");
        fs::write(&pgn, format!("{MODEL_GAMES}\n1. d4 *\n"))?;
        import_pgn(&pgn, &club, |_| Ok(())).unwrap();
        let bytes = [fs::read(&club)?, fs::read(&pgn)?];
        let (_, _, version) = list_pgn_games(&pgn)?;
        let games = SharedGames::with_history(Ok(profile.clone()));
        let ask = |request: Value| -> io::Result<Value> {
            let request: Request = serde_json::from_value(request)?;
            Ok(json!(
                block_on(games.answer(request)).map_err(io::Error::other)?
            ))
        };
        let database = profile.join("Databases").join("Reference Games.zobrist");
        let kept = || -> io::Result<Vec<String>> {
            let mut database = Database::open(&database).unwrap();
            let games = database.games().unwrap();
            games.map(|game| pgn_text(&game.unwrap())).collect()
        };

        let game = ask(json!({"type": "NewGame"}))?["game"].take();
        let nameless = ask(json!({"type": "CiteGame", "game": game, "path": club, "number": 4}))?;
        assert_eq!(
            nameless["answer"],
            json!({
                "type": "Refused",
                "reason": "This game has no players, event or web address to cite."
            })
        );
        let closed = ask(json!({"type": "CiteGame", "game": 99, "path": club, "number": 1}))?;
        assert_eq!(
            closed["answer"],
            json!({"type": "Refused", "reason": "This board is closed."})
        );
        assert!(!database.exists());

        for (source, number, new) in [
            (json!({"path": club}), 1, true),
            (json!({"path": pgn, "pgn_version": version}), 1, false),
            (json!({"path": database}), 1, false),
            (json!({"path": pgn, "pgn_version": version}), 2, true),
        ] {
            let mut request = json!({"type": "CiteGame", "game": game, "number": number});
            for (name, value) in source.as_object().unwrap() {
                request[name] = value.clone();
            }
            let answer = ask(request)?["answer"].take();
            assert_eq!(answer["type"], "Cited");
            assert_eq!(answer["new"], new);
            assert_eq!(answer["database"], json!(database));
        }
        assert_eq!(
            ask(json!({"type": "GamePgn", "game": game}))?["text"],
            "{Ada – Ben, Harbor Open, 1990.05.01, 1-0} {Cora – ?} *\n"
        );
        let texts = kept()?;
        assert_eq!(texts.len(), 2);
        assert!(texts[0].contains("1. e4 e5 {Solid} 2. Nf3 1-0"));
        assert!(texts[1].contains("[White \"Cora\"]"));
        let listed: Value = serde_json::from_slice(&fs::read(profile.join("databases.json"))?)?;
        assert_eq!(listed, json!([database]));
        let cards: Value = serde_json::from_slice(&fs::read(profile.join("library.json"))?)?;
        assert_eq!(
            cards[database.to_string_lossy().as_ref()]["role"],
            "Reference"
        );

        // A collection that the player took out of Files is found and listed again.
        fs::write(profile.join("databases.json"), "[]")?;
        ask(json!({"type": "CiteGame", "game": game, "path": club, "number": 1}))?;
        let listed: Value = serde_json::from_slice(&fs::read(profile.join("databases.json"))?)?;
        assert_eq!(listed, json!([database]));
        assert_eq!(kept()?, texts);
        assert_eq!([fs::read(&club)?, fs::read(&pgn)?], bytes);
        Ok(())
    }
}
