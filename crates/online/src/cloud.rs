//! On-demand lookups of stored evaluations at Lichess and `ChessDB`.

use std::collections::VecDeque;
use std::num::NonZeroI32;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;

use super::{
    CHESSDB_COOLDOWN, Endpoint, FetchError, MIN_COOLDOWN, TablebaseOutcome, read_response, request,
};

/// A public site that stores evaluations of standard chess positions.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CloudProvider {
    /// The Lichess evaluation database.
    Lichess,
    /// The Chess Cloud Database at chessdb.cn.
    ChessDb,
}

/// Stored score from White's point of view, including when Black moves next.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CloudScore {
    /// Hundredths of a pawn.
    Centipawns(i32),
    /// Signed moves to mate. A negative value means Black wins.
    Mate(NonZeroI32),
    /// The tablebase result from White's perspective.
    Tablebase(TablebaseOutcome),
}

/// The stored search depth, when a search produced the answer, and its principal variations.
///
/// Only a checked response can supply an evaluation.
///
/// ```compile_fail
/// use zobrist_online::CloudEvaluation;
/// let empty = CloudEvaluation { depth: Some(0), lines: vec![] };
/// ```
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CloudEvaluation {
    depth: Option<u32>,
    lines: Vec<(CloudScore, Vec<String>)>,
}

struct Cached {
    fen: String,
    saved: Instant,
    evaluation: Option<CloudEvaluation>,
}

struct Lookups {
    recent: VecDeque<Cached>,
    last_attempt: Option<Instant>,
}

impl Lookups {
    const fn new() -> Mutex<Self> {
        Mutex::new(Self {
            recent: VecDeque::new(),
            last_attempt: None,
        })
    }
}

// Each provider keeps its own answers and click guard, so neither replaces or delays the other.
static LICHESS: Mutex<Lookups> = Lookups::new();
static CHESSDB: Mutex<Lookups> = Lookups::new();

/// Look up one standard chess position at one provider. A missing evaluation is a cacheable
/// answer. Never queue requests behind a previous click or another site operation.
pub fn lookup_cloud(
    provider: CloudProvider,
    fen: &str,
) -> Result<Option<CloudEvaluation>, FetchError> {
    let mut lookups = match provider {
        CloudProvider::Lichess => &LICHESS,
        CloudProvider::ChessDb => &CHESSDB,
    }
    .try_lock()
    .map_err(|_| FetchError::Unavailable)?;
    let Lookups {
        recent,
        last_attempt,
    } = &mut *lookups;
    recent.retain(|entry| entry.saved.elapsed() < Duration::from_secs(300));
    if let Some(entry) = recent.iter().find(|entry| entry.fen == fen) {
        return Ok(entry.evaluation.clone());
    }
    if last_attempt.is_some_and(|time| time.elapsed() < Duration::from_secs(2)) {
        return Err(FetchError::Unavailable);
    }
    *last_attempt = Some(Instant::now());
    let timeout = Some(Duration::from_secs(10));
    let answer = match provider {
        CloudProvider::Lichess => {
            match request(
                Endpoint::Cloud(fen),
                "application/json",
                timeout,
                read_response,
            ) {
                Ok(bytes) => CloudEvaluation::from_response(&bytes, fen)
                    .map(Some)
                    .ok_or(FetchError::Unavailable),
                Err(FetchError::NotFound) => Ok(None),
                Err(error) => Err(error),
            }
        }
        CloudProvider::ChessDb => {
            match ask_chessdb("querypv", fen, timeout, CloudEvaluation::from_chessdb) {
                Ok(Some(mut evaluation)) => {
                    // Without an answer to this one, the best line still stands.
                    let others = Some(Duration::from_secs(5));
                    if let Ok(moves) = ask_chessdb("queryall", fen, others, chessdb_moves) {
                        evaluation.add_moves(moves);
                    }
                    Ok(Some(evaluation))
                }
                answer => answer,
            }
        }
    };
    let evaluation = match answer {
        Ok(evaluation) => evaluation,
        Err(FetchError::RateLimited) => {
            // The site-wide cooldown takes precedence over our brief click guard.
            *last_attempt = None;
            return Err(FetchError::RateLimited);
        }
        Err(error) => return Err(error),
    };
    if recent.len() == 32 {
        recent.pop_front();
    }
    recent.push_back(Cached {
        fen: fen.to_owned(),
        saved: Instant::now(),
        evaluation: evaluation.clone(),
    });
    Ok(evaluation)
}

fn ask_chessdb<T>(
    action: &str,
    fen: &str,
    timeout: Option<Duration>,
    read: impl FnOnce(&[u8], &str) -> Result<T, FetchError>,
) -> Result<T, FetchError> {
    let endpoint = Endpoint::ChessDb(action, fen);
    let bytes = request(endpoint, "text/plain", timeout, read_response).map_err(|error| {
        // ChessDB names an unknown position in the body, never with a missing page.
        if error == FetchError::NotFound {
            FetchError::Unavailable
        } else {
            error
        }
    })?;
    let answer = read(&bytes, fen);
    // ChessDB reports its limit in the body of a successful response.
    if matches!(answer, Err(FetchError::RateLimited))
        && let Ok(mut cooldown) = CHESSDB_COOLDOWN.lock()
    {
        *cooldown = Some((Instant::now(), MIN_COOLDOWN));
    }
    answer
}

/// The words of a `ChessDB` reply, unless they report the request limit.
fn chessdb_reply(bytes: &[u8]) -> Result<&str, FetchError> {
    let reply = std::str::from_utf8(bytes)
        .map_err(|_| FetchError::Unavailable)?
        .trim_matches(|character: char| character.is_ascii_whitespace() || character == '\0');
    if reply == "rate limit exceeded" {
        return Err(FetchError::RateLimited);
    }
    Ok(reply)
}

/// The number of pieces, and 1 or -1 for the side to move.
fn pieces_and_side(fen: &str) -> Option<(usize, i32)> {
    let mut fields = fen.split(' ');
    let board = fields.next()?;
    let side = match fields.next()? {
        "w" => 1,
        "b" => -1,
        _ => return None,
    };
    let pieces = board.bytes().filter(u8::is_ascii_alphabetic).count();
    Some((pieces, side))
}

/// `won` is the result when the score favours the side to move.
fn tablebase_result(won: TablebaseOutcome, score: i32, white: i32) -> CloudScore {
    CloudScore::Tablebase(if score.signum() * white > 0 {
        won
    } else {
        won.opposite()
    })
}

/// A `ChessDB` score of the side to move, turned to White's side.
fn searched_score(score: i32, white: i32) -> Option<CloudScore> {
    Some(match score.unsigned_abs() {
        // A mate in n plies scores 30000 - n.
        distance @ 25_001..30_000 => {
            let moves = i32::try_from((30_000 - distance).div_ceil(2)).ok()?;
            CloudScore::Mate(NonZeroI32::new(moves * score.signum() * white)?)
        }
        // A tablebase result at the end of the stored line stays below its base.
        20_001..=25_000 => tablebase_result(TablebaseOutcome::Win, score, white),
        10_001..=20_000 => tablebase_result(TablebaseOutcome::WinOrDraw, score, white),
        0..=10_000 => CloudScore::Centipawns(score * white),
        _ => return None,
    })
}

/// Read the known moves of a `ChessDB` `queryall` reply, the best one first. The reply has no
/// continuation for them.
fn chessdb_moves(bytes: &[u8], fen: &str) -> Result<Vec<(CloudScore, String)>, FetchError> {
    let (pieces, white) = pieces_and_side(fen).ok_or(FetchError::Unavailable)?;
    let known = |record: &str| {
        let field = |name| {
            record
                .split(',')
                .find_map(|field| field.strip_prefix(name)?.strip_prefix(':'))
        };
        let score = field("score")?.parse::<i32>().ok()?;
        let mut score = searched_score(score, white)?;
        // The tablebase answers with a result only.
        if pieces <= 7 && !matches!(score, CloudScore::Tablebase(_)) {
            if score != CloudScore::Centipawns(0) {
                return None;
            }
            score = CloudScore::Tablebase(TablebaseOutcome::Draw);
        }
        Some((score, field("move")?.to_owned()))
    };
    Ok(chessdb_reply(bytes)?.split('|').filter_map(known).collect())
}

impl CloudEvaluation {
    /// Puts moves without a continuation below the stored line, up to five lines in all.
    fn add_moves(&mut self, moves: Vec<(CloudScore, String)>) {
        for (score, text) in moves {
            if self.lines.len() < 5 && !self.lines.iter().any(|(_, line)| line[0] == text) {
                self.lines.push((score, vec![text]));
            }
        }
    }

    /// Depth in plies. An answer read straight from a tablebase has no search depth.
    #[must_use]
    pub fn depth(&self) -> Option<u32> {
        self.depth
    }

    /// Take the scored UCI variations in the provider's order for legal replay on the board.
    #[must_use]
    pub fn into_lines(self) -> Vec<(CloudScore, Vec<String>)> {
        self.lines
    }

    /// Read up to five stored variations from the Lichess response for this exact FEN.
    #[must_use]
    pub fn from_response(bytes: &[u8], fen: &str) -> Option<Self> {
        let result: Value = serde_json::from_slice(bytes).ok()?;
        if result["fen"].as_str()? != fen {
            return None;
        }
        let depth = u32::try_from(result["depth"].as_u64()?).ok()?;
        let lines = result["pvs"]
            .as_array()?
            .iter()
            .take(5)
            .filter_map(|row| {
                let score = match (row.get("cp"), row.get("mate")) {
                    (Some(value), None) => {
                        CloudScore::Centipawns(i32::try_from(value.as_i64()?).ok()?)
                    }
                    (None, Some(value)) => {
                        let moves = i32::try_from(value.as_i64()?).ok()?;
                        CloudScore::Mate(NonZeroI32::new(moves)?)
                    }
                    _ => return None,
                };
                let moves: Vec<_> = row["moves"]
                    .as_str()?
                    .split_ascii_whitespace()
                    .take(257)
                    .map(str::to_owned)
                    .collect();
                (1..=256).contains(&moves.len()).then_some((score, moves))
            })
            .collect::<Vec<_>>();
        (depth > 0 && !lines.is_empty()).then_some(Self {
            depth: Some(depth),
            lines,
        })
    }

    /// Read the one stored line of a `ChessDB` `querypv` reply to this FEN.
    /// `ChessDB` scores the side to move, so Black's scores change sides here.
    ///
    /// # Errors
    ///
    /// Returns [`FetchError::RateLimited`] when the reply reports the request limit, and
    /// [`FetchError::Unavailable`] when it is not an answer for this position.
    pub fn from_chessdb(bytes: &[u8], fen: &str) -> Result<Option<Self>, FetchError> {
        let reply = chessdb_reply(bytes)?;
        // A finished game has no continuation to store.
        if matches!(reply, "unknown" | "checkmate" | "stalemate") {
            return Ok(None);
        }
        let (pieces, white) = pieces_and_side(fen).ok_or(FetchError::Unavailable)?;
        let line = || {
            let (score, rest) = reply.strip_prefix("score:")?.split_once(",depth:")?;
            let (depth, moves) = rest.split_once(",pv:")?;
            let score = score.parse::<i32>().ok()?;
            let depth = depth.parse::<i32>().ok()?;
            let (score, depth) = if pieces <= 7 {
                // ChessDB answers these positions from its tablebase without a search. The depth
                // field then holds the signed DTZ after the best move, and the score is that DTZ
                // on a base that names the result: 25000 for a win, 20000 for a win that the
                // 50-move rule may prevent.
                let won = match (score.checked_sub(depth)?, score.signum(), depth.signum()) {
                    (0, 0, 0) => TablebaseOutcome::Draw,
                    (25_000, 1, -1 | 0) | (-25_000, -1, 0 | 1) => TablebaseOutcome::Win,
                    (20_000, 1, -1 | 0) | (-20_000, -1, 0 | 1) => TablebaseOutcome::WinOrDraw,
                    _ => return None,
                };
                (tablebase_result(won, score, white), None)
            } else {
                let depth = u32::try_from(depth).ok().filter(|&plies| plies > 0)?;
                (searched_score(score, white)?, Some(depth))
            };
            let moves: Vec<_> = moves.split('|').take(257).map(str::to_owned).collect();
            (moves.len() <= 256 && moves.iter().all(|text| !text.is_empty())).then(|| Self {
                depth,
                lines: vec![(score, moves)],
            })
        };
        line().map(Some).ok_or(FetchError::Unavailable)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_scored_lines_for_the_requested_position_survive() {
        let reply = br#"{"fen":"position","depth":41,"pvs":[
            {"moves":"e2e4"},{"moves":"d2d4","cp":0,"mate":1},
            {"moves":" ","cp":5},{"moves":"g1f3","cp":0},{"moves":"c2c4","mate":-4},
            {"moves":"f2f4","cp":9}
        ]}"#;
        assert_eq!(CloudEvaluation::from_response(reply, "elsewhere"), None);
        assert_eq!(
            CloudEvaluation::from_response(reply, "position"),
            Some(CloudEvaluation {
                depth: Some(41),
                lines: vec![
                    (CloudScore::Centipawns(0), vec!["g1f3".into()]),
                    (
                        CloudScore::Mate(NonZeroI32::new(-4).unwrap()),
                        vec!["c2c4".into()]
                    ),
                ],
            })
        );
        for invalid in [
            r#"{"fen":"x","depth":9,"pvs":[]}"#,
            r#"{"fen":"x","depth":9,"pvs":[{"moves":"e2e4"}]}"#,
            r#"{"fen":"x","depth":9,"pvs":[{"moves":"e2e4","cp":"12"}]}"#,
            r#"{"fen":"x","depth":9,"pvs":[{"moves":"e2e4","mate":0}]}"#,
            r#"{"fen":"x","pvs":[{"moves":"e2e4","cp":12}]}"#,
        ] {
            assert_eq!(
                CloudEvaluation::from_response(invalid.as_bytes(), "x"),
                None
            );
        }
    }

    const WHITE_TO_MOVE: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
    const BLACK_TO_MOVE: &str = "r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3";

    fn chessdb(reply: &str, fen: &str) -> Result<Option<CloudEvaluation>, FetchError> {
        CloudEvaluation::from_chessdb(reply.as_bytes(), fen)
    }

    fn chessdb_score(score: &str, fen: &str) -> CloudScore {
        let reply = format!("score:{score},depth:9,pv:a2a3");
        chessdb(&reply, fen).unwrap().unwrap().into_lines()[0].0
    }

    #[test]
    fn chessdb_scores_turn_to_whites_view_and_mates_count_in_moves() {
        assert_eq!(
            chessdb("score:-1,depth:36,pv:g8f6|e1g1|f6e4", BLACK_TO_MOVE),
            Ok(Some(CloudEvaluation {
                depth: Some(36),
                lines: vec![(
                    CloudScore::Centipawns(1),
                    vec!["g8f6".into(), "e1g1".into(), "f6e4".into()]
                )],
            }))
        );
        assert_eq!(
            chessdb("score:12,depth:40,pv:e2e4\n\0", WHITE_TO_MOVE),
            Ok(Some(CloudEvaluation {
                depth: Some(40),
                lines: vec![(CloudScore::Centipawns(12), vec!["e2e4".into()])],
            }))
        );
        for (score, fen, mate) in [
            ("29999", WHITE_TO_MOVE, 1),
            ("29999", BLACK_TO_MOVE, -1),
            ("-29998", WHITE_TO_MOVE, -1),
            ("-29998", BLACK_TO_MOVE, 1),
            ("29997", WHITE_TO_MOVE, 2),
            ("-29996", BLACK_TO_MOVE, 2),
        ] {
            assert_eq!(
                chessdb_score(score, fen),
                CloudScore::Mate(NonZeroI32::new(mate).unwrap()),
                "{score} {fen}"
            );
        }
        assert_eq!(
            chessdb_score("10000", WHITE_TO_MOVE),
            CloudScore::Centipawns(10000)
        );
        assert_eq!(
            chessdb_score("-10000", BLACK_TO_MOVE),
            CloudScore::Centipawns(10000)
        );
    }

    #[test]
    fn chessdb_lines_that_end_in_a_tablebase_keep_its_result_and_their_depth() {
        for (score, fen, outcome) in [
            ("25000", WHITE_TO_MOVE, TablebaseOutcome::Win),
            ("-24990", BLACK_TO_MOVE, TablebaseOutcome::Win),
            ("20001", BLACK_TO_MOVE, TablebaseOutcome::Loss),
            ("-24871", WHITE_TO_MOVE, TablebaseOutcome::Loss),
            ("20000", WHITE_TO_MOVE, TablebaseOutcome::WinOrDraw),
            ("-19874", BLACK_TO_MOVE, TablebaseOutcome::WinOrDraw),
            ("10001", BLACK_TO_MOVE, TablebaseOutcome::LossOrDraw),
            ("-19990", WHITE_TO_MOVE, TablebaseOutcome::LossOrDraw),
        ] {
            assert_eq!(
                chessdb_score(score, fen),
                CloudScore::Tablebase(outcome),
                "{score} {fen}"
            );
        }
        assert_eq!(
            chessdb("score:24990,depth:9,pv:a2a3", WHITE_TO_MOVE)
                .unwrap()
                .unwrap()
                .depth(),
            Some(9)
        );
    }

    const SEVEN_PIECES_WHITE: &str = "8/8/4k3/8/2pP4/2P5/4K3/2R1r3 w - - 0 60";
    const KING_TAKES_QUEEN: &str = "4k3/3Q4/8/8/8/8/8/K7 b - - 17 42";

    #[test]
    fn chessdb_endgames_report_the_tablebase_result_without_a_depth() {
        let answer = |reply: &str, fen, outcome, first: &str| {
            assert_eq!(
                chessdb(reply, fen),
                Ok(Some(CloudEvaluation {
                    depth: None,
                    lines: vec![(CloudScore::Tablebase(outcome), vec![first.to_owned()])],
                })),
                "{reply} {fen}"
            );
        };
        let (white, black) = (SEVEN_PIECES_WHITE, KING_TAKES_QUEEN);
        answer(
            "score:0,depth:0,pv:e8d7\n\0",
            black,
            TablebaseOutcome::Draw,
            "e8d7",
        );
        answer(
            "score:0,depth:0,pv:c1e1",
            white,
            TablebaseOutcome::Draw,
            "c1e1",
        );
        for (reply, mover, opponent) in [
            (
                "score:24989,depth:-11,pv:e2e1",
                TablebaseOutcome::Win,
                TablebaseOutcome::Loss,
            ),
            (
                "score:25000,depth:0,pv:e2e1",
                TablebaseOutcome::Win,
                TablebaseOutcome::Loss,
            ),
            (
                "score:-24996,depth:4,pv:e2e1",
                TablebaseOutcome::Loss,
                TablebaseOutcome::Win,
            ),
            (
                "score:-25000,depth:0,pv:e2e1",
                TablebaseOutcome::Loss,
                TablebaseOutcome::Win,
            ),
            (
                "score:19874,depth:-126,pv:e2e1",
                TablebaseOutcome::WinOrDraw,
                TablebaseOutcome::LossOrDraw,
            ),
            (
                "score:-19899,depth:101,pv:e2e1",
                TablebaseOutcome::LossOrDraw,
                TablebaseOutcome::WinOrDraw,
            ),
        ] {
            answer(reply, white, mover, "e2e1");
            answer(reply, black, opponent, "e2e1");
        }
        for invalid in [
            "score:12,depth:3,pv:e8d7",
            "score:0,depth:3,pv:e8d7",
            "score:0,depth:-25000,pv:e8d7",
            "score:0,depth:,pv:e8d7",
            "score:24989,depth:11,pv:e8d7",
            "score:24989,depth:-10,pv:e8d7",
            "score:25011,depth:11,pv:e8d7",
            "score:-24996,depth:-4,pv:e8d7",
            "score:29999,depth:1,pv:e8d7",
            "score:-2147483648,depth:1,pv:e8d7",
            "score:0,depth:0,pv:",
        ] {
            assert_eq!(
                chessdb(invalid, black),
                Err(FetchError::Unavailable),
                "{invalid:?}"
            );
        }
    }

    #[test]
    fn the_known_moves_follow_the_stored_line_and_none_comes_twice() {
        let mut evaluation = chessdb("score:-1,depth:36,pv:b8c6|g1f3", BLACK_TO_MOVE)
            .unwrap()
            .unwrap();
        let reply =
            b"move:b8c6,score:-1,rank:2,note:! (30-13),winrate:1.73,drawrate:96.40,lossrate:1.87|\
move:e7e5,score:-3,rank:2,note:! (31-01),winrate:1.6,drawrate:96.4,lossrate:2.0|\
move:a7a6,score:??,rank:0,note:? (??-??)|\
move:g7g5,score:-29998,rank:0,note:?|\
move:c7c5,score:-24990,rank:0,note:?|\
move:e7e6,score:-19990,rank:0,note:?|\
move:c7c6,score:-9,rank:0,note:?\0";
        evaluation.add_moves(chessdb_moves(reply, BLACK_TO_MOVE).unwrap());
        assert_eq!(evaluation.depth(), Some(36));
        assert_eq!(
            evaluation.into_lines(),
            [
                (
                    CloudScore::Centipawns(1),
                    vec!["b8c6".to_owned(), "g1f3".into()]
                ),
                (CloudScore::Centipawns(3), vec!["e7e5".into()]),
                (
                    CloudScore::Mate(NonZeroI32::new(1).unwrap()),
                    vec!["g7g5".into()]
                ),
                (
                    CloudScore::Tablebase(TablebaseOutcome::Win),
                    vec!["c7c5".into()]
                ),
                (
                    CloudScore::Tablebase(TablebaseOutcome::WinOrDraw),
                    vec!["e7e6".into()]
                ),
            ]
        );
    }

    #[test]
    fn the_known_moves_of_an_endgame_report_results() {
        assert_eq!(
            chessdb_moves(
                b"move:e2e1,score:24996,rank:2,note:! (W-0000)|move:c1e1,score:0,rank:0,note:? (D-0000)|move:c1c2,score:-19990,rank:0,note:?|move:c1d1,score:12,rank:0,note:?",
                SEVEN_PIECES_WHITE
            ),
            Ok(vec![
                (
                    CloudScore::Tablebase(TablebaseOutcome::Win),
                    "e2e1".to_owned()
                ),
                (
                    CloudScore::Tablebase(TablebaseOutcome::Draw),
                    "c1e1".into()
                ),
                (
                    CloudScore::Tablebase(TablebaseOutcome::LossOrDraw),
                    "c1c2".into()
                ),
            ])
        );
        assert_eq!(chessdb_moves(b"unknown", WHITE_TO_MOVE), Ok(vec![]));
        assert_eq!(
            chessdb_moves(b"rate limit exceeded", WHITE_TO_MOVE),
            Err(FetchError::RateLimited)
        );
    }

    #[test]
    fn chessdb_keeps_unknown_positions_apart_from_invalid_replies() {
        for missing in [
            "unknown",
            "unknown\n",
            "unknown\0",
            "checkmate",
            "stalemate",
        ] {
            assert_eq!(chessdb(missing, WHITE_TO_MOVE), Ok(None), "{missing:?}");
        }
        assert_eq!(
            chessdb("rate limit exceeded", WHITE_TO_MOVE),
            Err(FetchError::RateLimited)
        );
        for invalid in [
            "",
            "invalid board",
            "nobestmove",
            r#"{"status":"ok","score":12,"depth":40,"pv":["e2e4"]}"#,
            "score:12,depth:40",
            "score:12,depth:40,pv:",
            "score:12,depth:40,pv:e2e4||d7d5",
            "score:12,depth:0,pv:e2e4",
            "score:12,depth:-1,pv:e2e4",
            "score:twelve,depth:40,pv:e2e4",
            "score:30000,depth:1,pv:e2e4",
            "score:-30001,depth:1,pv:e2e4",
            "depth:40,score:12,pv:e2e4",
        ] {
            assert_eq!(
                chessdb(invalid, WHITE_TO_MOVE),
                Err(FetchError::Unavailable),
                "{invalid:?}"
            );
        }
        assert_eq!(
            chessdb("score:12,depth:40,pv:e2e4", "position"),
            Err(FetchError::Unavailable)
        );
        assert_eq!(
            CloudEvaluation::from_chessdb(b"score:12,depth:40,pv:\xff", WHITE_TO_MOVE),
            Err(FetchError::Unavailable)
        );
        let moves = |count| format!("score:12,depth:40,pv:{}", vec!["a2a3"; count].join("|"));
        assert_eq!(
            chessdb(&moves(256), WHITE_TO_MOVE)
                .unwrap()
                .unwrap()
                .into_lines()[0]
                .1
                .len(),
            256
        );
        assert_eq!(
            chessdb(&moves(257), WHITE_TO_MOVE),
            Err(FetchError::Unavailable)
        );
    }
}
