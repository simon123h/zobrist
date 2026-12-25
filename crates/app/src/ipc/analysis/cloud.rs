//! Stored evaluations belong to a position independently of any local search.

use serde::{Deserialize, Serialize};
use shakmaty::{CastlingMode, Chess, Color, EnPassantMode, Position, fen::Fen, uci::UciMove};
use ts_rs::TS;
use zobrist_engine::Score;
use zobrist_online::{
    CloudEvaluation, CloudProvider, CloudScore, FetchError, TablebaseOutcome, lookup_cloud,
};

use super::super::{FirstStep, Games, Response};
use super::{AnalysisLine, VariationAnswer};

/// A site whose stored evaluations the player can run as a cloud engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
pub enum CloudEngine {
    /// The Lichess evaluation database.
    Lichess,
    /// The Chess Cloud Database at chessdb.cn.
    #[serde(rename = "ChessDB")]
    ChessDb,
}

impl CloudEngine {
    /// The site and its service as messages name them.
    fn names(self) -> (&'static str, &'static str) {
        match self {
            Self::Lichess => ("Lichess", "Lichess Cloud"),
            Self::ChessDb => ("ChessDB", "ChessDB"),
        }
    }
}

/// A single snapshot, never a running engine.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
pub enum CloudAnswer {
    /// Lines replayed from the requested position.
    Evaluated {
        /// Depth of the stored search. A tablebase answer has none.
        depth: Option<u32>,
        /// Ranked legal variations.
        lines: Vec<AnalysisLine>,
    },
    /// The provider has no stored analysis for this position.
    Missing,
    /// The position changed or the lookup failed.
    Refused {
        /// Explanation for the player.
        reason: String,
    },
}

impl CloudAnswer {
    fn from_lookup(
        provider: CloudEngine,
        result: Result<Option<CloudEvaluation>, FetchError>,
        position: &Chess,
    ) -> Self {
        let (site, service) = provider.names();
        let reason = match result {
            Ok(Some(evaluation)) => {
                let depth = evaluation.depth();
                let mut lines = Vec::new();
                for (score, moves) in evaluation.into_lines() {
                    let evaluation = match score {
                        CloudScore::Centipawns(value) => {
                            Score::Centipawns(value).for_white(Color::White)
                        }
                        CloudScore::Mate(value) => Score::Mate(value.get()).for_white(Color::White),
                        CloudScore::Tablebase(outcome) => match outcome {
                            TablebaseOutcome::Win => "White wins",
                            TablebaseOutcome::Loss => "Black wins",
                            TablebaseOutcome::Draw => "Draw",
                            TablebaseOutcome::CursedWin => {
                                "Draw (White wins without the 50-move rule)"
                            }
                            TablebaseOutcome::BlessedLoss => {
                                "Draw (Black wins without the 50-move rule)"
                            }
                            TablebaseOutcome::WinOrDraw => "White wins or draws (50-move rule)",
                            TablebaseOutcome::LossOrDraw => "Black wins or draws (50-move rule)",
                            TablebaseOutcome::Unknown => "Unknown",
                        }
                        .to_owned(),
                    };
                    if let Some(line) = AnalysisLine::replay(moves, evaluation, position)
                        && !lines
                            .iter()
                            .any(|other: &AnalysisLine| other.notation == line.notation)
                    {
                        lines.push(line);
                    }
                }
                if !lines.is_empty() {
                    return Self::Evaluated { depth, lines };
                }
                format!("{site} returned no legal variations.")
            }
            Ok(None) => return Self::Missing,
            Err(FetchError::RateLimited) => {
                format!("{site} has paused requests. Wait at least a minute.")
            }
            Err(_) => format!("{service} is unavailable. Try again later."),
        };
        Self::Refused { reason }
    }
}

fn changed() -> Response {
    Response::LookupCloud {
        answer: CloudAnswer::Refused {
            reason: "The board position has changed.".into(),
        },
    }
}

/// One lookup of the displayed position at one provider.
#[derive(Clone, Copy, Deserialize, TS)]
pub struct CloudLookup {
    /// The open board.
    game: usize,
    /// Position at the click.
    revision: usize,
    /// The only site that receives the position.
    provider: CloudEngine,
}

/// One of a board's stored lines, named by the lookup that returned it.
#[derive(Clone, Deserialize, TS)]
pub struct CloudVariation {
    /// The open board.
    game: usize,
    /// Position at the lookup.
    revision: usize,
    /// The site that returned the line.
    provider: CloudEngine,
    /// The complete selected continuation.
    moves: Vec<String>,
}

impl Games {
    pub(in crate::ipc) fn cloud(&self, lookup: CloudLookup) -> FirstStep {
        let CloudLookup {
            game,
            revision,
            provider,
        } = lookup;
        let Some(open) = self
            .open_games
            .get(&game)
            .filter(|open| open.position.revision == revision)
        else {
            return FirstStep::Answer(Box::new(changed()));
        };
        let position = open.editor.position().clone();
        if position.castles().mode() != CastlingMode::Standard {
            return FirstStep::Answer(Box::new(Response::LookupCloud {
                answer: CloudAnswer::Refused {
                    reason: format!("{} supports standard chess here.", provider.names().1),
                },
            }));
        }
        let fen = Fen::from_position(&position, EnPassantMode::Legal).to_string();
        let site = match provider {
            CloudEngine::Lichess => CloudProvider::Lichess,
            CloudEngine::ChessDb => CloudProvider::ChessDb,
        };
        FirstStep::blocking_work(move || {
            let answer = CloudAnswer::from_lookup(provider, lookup_cloud(site, &fen), &position);
            move |games: &mut Games| games.show_cloud(game, revision, provider, answer)
        })
    }

    fn show_cloud(
        &mut self,
        game: usize,
        revision: usize,
        provider: CloudEngine,
        answer: CloudAnswer,
    ) -> Response {
        let Some(open) = self
            .open_games
            .get_mut(&game)
            .filter(|open| open.position.revision == revision)
        else {
            return changed();
        };
        if let CloudAnswer::Evaluated { lines, .. } = &answer {
            // The other provider's lines for this position stay available beside these.
            let stored = &mut open.position.cloud_lines;
            stored.retain(|(source, _)| *source != provider);
            stored.extend(lines.iter().map(|line| (provider, line.moves.clone())));
        }
        Response::LookupCloud { answer }
    }

    pub(in crate::ipc) fn add_cloud_variation(&mut self, row: &CloudVariation) -> VariationAnswer {
        let CloudVariation {
            game,
            revision,
            provider,
            moves,
        } = row;
        let Some(open) = self.open_games.get_mut(game) else {
            return VariationAnswer::Refused;
        };
        if open.position.revision != *revision
            || !open
                .position
                .cloud_lines
                .iter()
                .any(|(source, line)| source == provider && line == moves)
        {
            return VariationAnswer::Refused;
        }
        let Ok(moves) = moves
            .iter()
            .map(|text| text.parse::<UciMove>())
            .collect::<Result<Vec<_>, _>>()
        else {
            return VariationAnswer::Refused;
        };
        VariationAnswer::insert(open, &moves)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::ipc::{MoveSquares, Request};
    use zobrist_board::LineStep;

    fn stored(position: &Chess, depth: u32, lines: &serde_json::Value) -> CloudEvaluation {
        let fen = Fen::from_position(position, EnPassantMode::Legal).to_string();
        let reply = json!({"fen":fen, "depth":depth, "knodes":100, "pvs":lines});
        CloudEvaluation::from_response(reply.to_string().as_bytes(), &fen).unwrap()
    }

    fn step(text: &str, fen: &str, [from, to]: [&str; 2]) -> LineStep {
        LineStep {
            text: text.into(),
            fen: fen.into(),
            last_move: Some(MoveSquares {
                from: from.into(),
                to: to.into(),
            }),
        }
    }

    #[test]
    fn black_to_move_keeps_white_scores_and_replays_lichess_castling() {
        let position = "r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3"
            .parse::<Fen>()
            .unwrap()
            .into_position(CastlingMode::Standard)
            .unwrap();
        let evaluation = stored(
            &position,
            60,
            &json!([
                {"moves":"g8f6 e1h1","cp":18},
                {"moves":"a7a6 b5a8","cp":19}
            ]),
        );
        assert_eq!(
            CloudAnswer::from_lookup(CloudEngine::Lichess, Ok(Some(evaluation)), &position),
            CloudAnswer::Evaluated {
                depth: Some(60),
                lines: vec![AnalysisLine {
                    moves: vec!["g8f6".into(), "e1h1".into()],
                    evaluation: "+0.18".into(),
                    chances: None,
                    notation: "3... Nf6 4. O-O".into(),
                    steps: vec![
                        step(
                            "3... Nf6",
                            "r1bqkb1r/pppp1ppp/2n2n2/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4",
                            ["g8", "f6"]
                        ),
                        step(
                            "4. O-O",
                            "r1bqkb1r/pppp1ppp/2n2n2/1B2p3/4P3/5N2/PPPP1PPP/RNBQ1RK1 b kq - 5 4",
                            ["e1", "g1"]
                        )
                    ],
                }],
            }
        );
    }

    #[test]
    fn mate_and_missing_evaluations_are_distinct() {
        let position = "8/8/8/8/8/5kq1/8/7K b - - 0 1"
            .parse::<Fen>()
            .unwrap()
            .into_position(CastlingMode::Standard)
            .unwrap();
        let evaluation = stored(&position, 1, &json!([{"moves":"g3g2","mate":-1}]));
        assert_eq!(
            CloudAnswer::from_lookup(CloudEngine::Lichess, Ok(Some(evaluation)), &position),
            CloudAnswer::Evaluated {
                depth: Some(1),
                lines: vec![AnalysisLine {
                    moves: vec!["g3g2".into()],
                    evaluation: "Black mates in 1".into(),
                    chances: None,
                    notation: "1... Qg2#".into(),
                    steps: vec![step(
                        "1... Qg2#",
                        "8/8/8/8/8/5k2/6q1/7K w - - 1 2",
                        ["g3", "g2"]
                    )],
                }],
            }
        );
        assert_eq!(
            CloudAnswer::from_lookup(CloudEngine::Lichess, Ok(None), &position),
            CloudAnswer::Missing
        );
        assert_eq!(
            CloudAnswer::from_lookup(
                CloudEngine::Lichess,
                Err(FetchError::RateLimited),
                &position
            ),
            CloudAnswer::Refused {
                reason: "Lichess has paused requests. Wait at least a minute.".into(),
            }
        );
    }

    #[test]
    fn chessdb_replays_standard_castling_and_names_itself_in_every_refusal() {
        let position = "r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3"
            .parse::<Fen>()
            .unwrap()
            .into_position(CastlingMode::Standard)
            .unwrap();
        let line = |moves: &str| {
            let evaluation = stored(&position, 36, &json!([{"moves":moves,"cp":1}]));
            CloudAnswer::from_lookup(CloudEngine::ChessDb, Ok(Some(evaluation)), &position)
        };
        assert_eq!(
            line("g8f6 e1g1 f6e4"),
            CloudAnswer::Evaluated {
                depth: Some(36),
                lines: vec![AnalysisLine {
                    moves: vec!["g8f6".into(), "e1g1".into(), "f6e4".into()],
                    evaluation: "+0.01".into(),
                    chances: None,
                    notation: "3... Nf6 4. O-O Nxe4".into(),
                    steps: vec![
                        step(
                            "3... Nf6",
                            "r1bqkb1r/pppp1ppp/2n2n2/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4",
                            ["g8", "f6"]
                        ),
                        step(
                            "4. O-O",
                            "r1bqkb1r/pppp1ppp/2n2n2/1B2p3/4P3/5N2/PPPP1PPP/RNBQ1RK1 b kq - 5 4",
                            ["e1", "g1"]
                        ),
                        step(
                            "Nxe4",
                            "r1bqkb1r/pppp1ppp/2n5/1B2p3/4n3/5N2/PPPP1PPP/RNBQ1RK1 w kq - 0 5",
                            ["f6", "e4"]
                        )
                    ],
                }],
            }
        );
        let refused = |reason: &str| CloudAnswer::Refused {
            reason: reason.into(),
        };
        assert_eq!(
            line("g8f6 e1g1 f6f6"),
            refused("ChessDB returned no legal variations.")
        );
        assert_eq!(
            CloudAnswer::from_lookup(CloudEngine::ChessDb, Ok(None), &position),
            CloudAnswer::Missing
        );
        for (provider, error, reason) in [
            (
                CloudEngine::ChessDb,
                FetchError::RateLimited,
                "ChessDB has paused requests. Wait at least a minute.",
            ),
            (
                CloudEngine::ChessDb,
                FetchError::Unavailable,
                "ChessDB is unavailable. Try again later.",
            ),
            (
                CloudEngine::Lichess,
                FetchError::Unavailable,
                "Lichess Cloud is unavailable. Try again later.",
            ),
        ] {
            assert_eq!(
                CloudAnswer::from_lookup(provider, Err(error), &position),
                refused(reason)
            );
        }
    }

    fn line(squares: [&str; 2], evaluation: &str, notation: &str, fen: &str) -> CloudAnswer {
        CloudAnswer::Evaluated {
            depth: None,
            lines: vec![AnalysisLine {
                moves: vec![squares.concat()],
                evaluation: evaluation.into(),
                chances: None,
                notation: notation.into(),
                steps: vec![step(notation, fen, squares)],
            }],
        }
    }

    #[test]
    fn a_chessdb_endgame_names_the_tablebase_result_and_shows_no_depth() {
        let answer = |fen: &str, reply: &str| {
            let position = fen
                .parse::<Fen>()
                .unwrap()
                .into_position::<Chess>(CastlingMode::Standard)
                .unwrap();
            let evaluation = CloudEvaluation::from_chessdb(reply.as_bytes(), fen);
            CloudAnswer::from_lookup(CloudEngine::ChessDb, evaluation, &position)
        };
        let king_takes_queen = "4k3/3Q4/8/8/8/8/8/K7 b - - 17 42";
        assert_eq!(
            answer(king_takes_queen, "score:0,depth:0,pv:e8d7"),
            line(
                ["e8", "d7"],
                "Draw",
                "42... Kxd7",
                "8/3k4/8/8/8/8/8/K7 w - - 0 43"
            )
        );
        assert_eq!(
            answer(king_takes_queen, "score:0,depth:0,pv:e8e7"),
            CloudAnswer::Refused {
                reason: "ChessDB returned no legal variations.".into(),
            }
        );
        assert_eq!(
            answer(
                "8/8/8/4k3/8/8/3q4/7K b - - 0 1",
                "score:24996,depth:-4,pv:e5e4"
            ),
            line(
                ["e5", "e4"],
                "Black wins",
                "1... Ke4",
                "8/8/8/8/4k3/8/3q4/7K w - - 1 2"
            )
        );
        assert_eq!(
            answer(
                "8/8/8/4k3/8/8/3q4/7K w - - 0 1",
                "score:-24995,depth:5,pv:h1g1"
            ),
            line(
                ["h1", "g1"],
                "Black wins",
                "1. Kg1",
                "8/8/8/4k3/8/8/3q4/6K1 b - - 1 1"
            )
        );
        // The tablebase answers even a mate in one with a result, not a mate distance.
        assert_eq!(
            answer(
                "8/8/8/8/8/5kq1/8/7K b - - 0 1",
                "score:24999,depth:-1,pv:g3g2"
            ),
            line(
                ["g3", "g2"],
                "Black wins",
                "1... Qg2#",
                "8/8/8/8/8/5k2/6q1/7K w - - 1 2"
            )
        );
        assert_eq!(
            answer(
                "6N1/5KR1/2n5/8/8/8/2n5/1k6 w - - 0 1",
                "score:19517,depth:-483,pv:f7e6"
            ),
            line(
                ["f7", "e6"],
                "White wins or draws (50-move rule)",
                "1. Ke6",
                "6N1/6R1/2n1K3/8/8/8/2n5/1k6 b - - 1 1"
            )
        );
        assert_eq!(
            answer(
                "7k/3Q4/8/8/4K3/8/8/8 w - - 0 1",
                "score:24995,depth:-5,pv:e4f5"
            ),
            line(
                ["e4", "f5"],
                "White wins",
                "1. Kf5",
                "7k/3Q4/8/5K2/8/8/8/8 b - - 1 1"
            )
        );
        let white_defends = "7K/3q4/8/8/4k3/8/8/8 w - - 0 1";
        assert_eq!(
            answer(white_defends, "score:-19880,depth:120,pv:h8g8"),
            line(
                ["h8", "g8"],
                "Black wins or draws (50-move rule)",
                "1. Kg8",
                "6K1/3q4/8/8/4k3/8/8/8 b - - 1 1"
            )
        );
    }

    #[test]
    fn each_provider_adds_only_its_own_lines_and_neither_replaces_the_other() {
        let mut games = Games::default();
        let Response::NewGame { game, .. } = games.answer(Request::NewGame) else {
            unreachable!()
        };
        let answer = |provider, moves: &str| {
            CloudAnswer::from_lookup(
                provider,
                Ok(Some(stored(
                    &Chess::default(),
                    20,
                    &json!([{"moves":moves,"cp":23}]),
                ))),
                &Chess::default(),
            )
        };
        let add = |provider, moves: &[&str]| {
            Request::AddCloudVariation(CloudVariation {
                game,
                revision: 0,
                provider,
                moves: moves.iter().map(|&text| text.to_owned()).collect(),
            })
        };
        let refused = Response::AddCloudVariation {
            answer: VariationAnswer::Refused,
        };
        let (lichess, chessdb) = (CloudEngine::Lichess, CloudEngine::ChessDb);
        games.show_cloud(game, 0, lichess, answer(lichess, "e2e4 c7c5"));
        assert_eq!(games.answer(add(chessdb, &["e2e4", "c7c5"])), refused);
        games.show_cloud(game, 0, chessdb, answer(chessdb, "d2d4 d7d5"));
        games.show_cloud(game, 0, chessdb, CloudAnswer::Missing);
        assert_eq!(games.answer(add(lichess, &["d2d4", "d7d5"])), refused);
        assert_eq!(games.answer(add(chessdb, &["e2e4", "c7c5"])), refused);
        for (provider, moves) in [(lichess, ["e2e4", "c7c5"]), (chessdb, ["d2d4", "d7d5"])] {
            assert!(matches!(
                games.answer(add(provider, &moves)),
                Response::AddCloudVariation {
                    answer: VariationAnswer::Added { .. }
                }
            ));
        }
        games.show_cloud(game, 0, chessdb, answer(chessdb, "g1f3"));
        assert_eq!(games.answer(add(chessdb, &["d2d4", "d7d5"])), refused);
        assert_eq!(
            games.answer(add(lichess, &["e2e4", "c7c5"])),
            Response::AddCloudVariation {
                answer: VariationAnswer::Present
            }
        );
        assert_eq!(
            games.answer(Request::LookupCloud(CloudLookup {
                game,
                revision: 1,
                provider: chessdb,
            })),
            changed()
        );
    }

    #[test]
    fn only_a_complete_returned_line_on_its_original_board_can_be_added() {
        let mut games = Games::default();
        let Response::NewGame { game, .. } = games.answer(Request::NewGame) else {
            unreachable!()
        };
        let Response::NewGame { game: other, .. } = games.answer(Request::NewGame) else {
            unreachable!()
        };
        let moves = vec!["e2e4".to_owned(), "c7c5".to_owned()];
        let evaluation = || {
            CloudAnswer::from_lookup(
                CloudEngine::Lichess,
                Ok(Some(stored(
                    &Chess::default(),
                    20,
                    &json!([{"moves":"e2e4 c7c5","cp":23}]),
                ))),
                &Chess::default(),
            )
        };
        let add = |game, moves| {
            Request::AddCloudVariation(CloudVariation {
                game,
                revision: 0,
                provider: CloudEngine::Lichess,
                moves,
            })
        };
        let refused = Response::AddCloudVariation {
            answer: VariationAnswer::Refused,
        };
        games.show_cloud(game, 0, CloudEngine::Lichess, evaluation());
        assert_eq!(games.answer(add(other, moves.clone())), refused);
        assert_eq!(games.answer(add(game, vec!["e2e4".into()])), refused);
        assert!(matches!(
            games.answer(add(game, moves.clone())),
            Response::AddCloudVariation {
                answer: VariationAnswer::Added { .. }
            }
        ));
        assert_eq!(
            games.answer(add(game, moves.clone())),
            Response::AddCloudVariation {
                answer: VariationAnswer::Present
            }
        );
        assert!(matches!(
            games.answer(Request::SetStartPosition {
                game,
                fen: Some(
                    "8/8/8/8/8/5kq1/8/7K b - - 0 1"
                        .parse::<Fen>()
                        .unwrap()
                        .into_position(CastlingMode::Standard)
                        .unwrap(),
                ),
            }),
            Response::SetStartPosition {
                change: Some(crate::ipc::PositionChange { refused: false, .. })
            }
        ));
        assert_eq!(
            games.show_cloud(game, 0, CloudEngine::Lichess, evaluation()),
            changed()
        );
        assert_eq!(
            games.answer(Request::LookupCloud(CloudLookup {
                game,
                revision: 0,
                provider: CloudEngine::Lichess,
            })),
            changed()
        );
        assert_eq!(games.answer(add(game, moves)), refused);
    }
}
