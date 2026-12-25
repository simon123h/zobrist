//! Exercise stored evaluation lookups against a local site with the fixture build.
#![cfg(feature = "fixture")]

use std::io::{self, BufRead as _, BufReader, Write as _};
use std::net::{TcpListener, TcpStream};
use std::num::NonZeroI32;
use std::process::Command;

use reqwest::Url;
use zobrist_online::{CloudProvider, CloudScore, FetchError, TablebaseOutcome, lookup_cloud};

const CHILD: &str = "ZOBRIST_CLOUD_TEST_CHILD";
const START: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const AFTER_E4: &str = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1";
const RUY_LOPEZ: &str = "r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3";
const BEFORE_FOOLS_MATE: &str = "rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2";
const KING_TAKES_QUEEN: &str = "4k3/3Q4/8/8/8/8/8/K7 b - - 17 42";
const QUEEN_AGAINST_KING: &str = "8/8/8/4k3/8/8/3q4/7K b - - 0 1";

type TestResult = Result<(), Box<dyn std::error::Error>>;

/// One request as the fixture site understood it.
#[derive(Debug, PartialEq, Eq)]
enum Asked {
    /// A read-only `querypv` lookup of this FEN with learning off.
    ChessDb(String),
    /// A read-only `queryall` lookup of this FEN with learning off.
    ChessDbMoves(String),
    /// A five-line evaluation lookup of this FEN.
    Lichess(String),
    /// Anything a lookup must never send.
    Other(String),
}

#[test]
fn chessdb_returns_its_lines_from_whites_view_and_remembers_them() -> TestResult {
    with_site(
        &[
            (200, "score:-1,depth:36,pv:g8f6|e1g1|f6e4\n"),
            (
                200,
                "move:g8f6,score:-1,rank:2,note:!|move:a7a6,score:-15,rank:2,note:!",
            ),
        ],
        &[
            Asked::ChessDb(RUY_LOPEZ.into()),
            Asked::ChessDbMoves(RUY_LOPEZ.into()),
        ],
        || {
            for _ in 0..2 {
                let evaluation = lookup_cloud(CloudProvider::ChessDb, RUY_LOPEZ)
                    .unwrap()
                    .unwrap();
                assert_eq!(evaluation.depth(), Some(36));
                assert_eq!(
                    evaluation.into_lines(),
                    vec![
                        (
                            CloudScore::Centipawns(1),
                            vec!["g8f6".to_owned(), "e1g1".to_owned(), "f6e4".to_owned()]
                        ),
                        (CloudScore::Centipawns(15), vec!["a7a6".to_owned()])
                    ]
                );
            }
        },
    )
}

#[test]
fn chessdb_reports_a_mate_for_black_as_a_black_win() -> TestResult {
    with_site(
        &[(200, "score:29999,depth:1,pv:d8h4")],
        &[
            Asked::ChessDb(BEFORE_FOOLS_MATE.into()),
            Asked::ChessDbMoves(BEFORE_FOOLS_MATE.into()),
        ],
        || {
            let evaluation = lookup_cloud(CloudProvider::ChessDb, BEFORE_FOOLS_MATE)
                .unwrap()
                .unwrap();
            assert_eq!(evaluation.depth(), Some(1));
            assert_eq!(
                evaluation.into_lines(),
                vec![(
                    CloudScore::Mate(NonZeroI32::new(-1).unwrap()),
                    vec!["d8h4".to_owned()]
                )]
            );
        },
    )
}

#[test]
fn chessdb_answers_a_drawn_endgame_from_its_tablebase() -> TestResult {
    with_site(
        &[(200, "score:0,depth:0,pv:e8d7")],
        &[
            Asked::ChessDb(KING_TAKES_QUEEN.into()),
            Asked::ChessDbMoves(KING_TAKES_QUEEN.into()),
        ],
        || {
            for _ in 0..2 {
                let evaluation = lookup_cloud(CloudProvider::ChessDb, KING_TAKES_QUEEN)
                    .unwrap()
                    .unwrap();
                assert_eq!(evaluation.depth(), None);
                assert_eq!(
                    evaluation.into_lines(),
                    vec![(
                        CloudScore::Tablebase(TablebaseOutcome::Draw),
                        vec!["e8d7".to_owned()]
                    )]
                );
            }
        },
    )
}

#[test]
fn chessdb_reports_a_tablebase_win_for_black_as_whites_loss() -> TestResult {
    with_site(
        &[(200, "score:24996,depth:-4,pv:e5e4")],
        &[
            Asked::ChessDb(QUEEN_AGAINST_KING.into()),
            Asked::ChessDbMoves(QUEEN_AGAINST_KING.into()),
        ],
        || {
            let evaluation = lookup_cloud(CloudProvider::ChessDb, QUEEN_AGAINST_KING)
                .unwrap()
                .unwrap();
            assert_eq!(evaluation.depth(), None);
            assert_eq!(
                evaluation.into_lines(),
                vec![(
                    CloudScore::Tablebase(TablebaseOutcome::Loss),
                    vec!["e5e4".to_owned()]
                )]
            );
        },
    )
}

#[test]
fn a_search_score_for_a_tablebase_position_is_an_error() -> TestResult {
    with_site(
        &[(200, "score:9870,depth:12,pv:e5e4")],
        &[Asked::ChessDb(QUEEN_AGAINST_KING.into())],
        || {
            assert_eq!(
                lookup_cloud(CloudProvider::ChessDb, QUEEN_AGAINST_KING),
                Err(FetchError::Unavailable)
            );
        },
    )
}

#[test]
fn an_unknown_chessdb_position_is_a_remembered_miss_beside_the_lichess_answer() -> TestResult {
    with_site(
        &[
            (200, "unknown"),
            (
                200,
                r#"{"fen":"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1","depth":50,"knodes":9,"pvs":[{"moves":"e2e4","cp":18}]}"#,
            ),
        ],
        &[Asked::ChessDb(START.into()), Asked::Lichess(START.into())],
        || {
            for _ in 0..2 {
                assert_eq!(lookup_cloud(CloudProvider::ChessDb, START), Ok(None));
                let lichess = lookup_cloud(CloudProvider::Lichess, START)
                    .unwrap()
                    .unwrap();
                assert_eq!(lichess.depth(), Some(50));
                assert_eq!(
                    lichess.into_lines(),
                    vec![(CloudScore::Centipawns(18), vec!["e2e4".to_owned()])]
                );
            }
        },
    )
}

#[test]
fn an_invalid_chessdb_line_is_an_error_and_the_next_position_is_not_sent() -> TestResult {
    with_site(
        &[(200, "score:12,depth:40,pv:")],
        &[Asked::ChessDb(START.into())],
        || {
            assert_eq!(
                lookup_cloud(CloudProvider::ChessDb, START),
                Err(FetchError::Unavailable)
            );
            assert_eq!(
                lookup_cloud(CloudProvider::ChessDb, AFTER_E4),
                Err(FetchError::Unavailable)
            );
        },
    )
}

#[test]
fn a_chessdb_pause_stops_its_lookups_and_leaves_lichess_available() -> TestResult {
    with_site(
        &[(200, "rate limit exceeded"), (404, "")],
        &[Asked::ChessDb(START.into()), Asked::Lichess(START.into())],
        || {
            assert_eq!(
                lookup_cloud(CloudProvider::ChessDb, START),
                Err(FetchError::RateLimited)
            );
            assert_eq!(
                lookup_cloud(CloudProvider::ChessDb, AFTER_E4),
                Err(FetchError::RateLimited)
            );
            assert_eq!(lookup_cloud(CloudProvider::Lichess, START), Ok(None));
        },
    )
}

#[test]
fn a_lichess_pause_leaves_chessdb_available() -> TestResult {
    with_site(
        &[(429, ""), (200, "score:31,depth:44,pv:e2e4|e7e5")],
        &[
            Asked::Lichess(START.into()),
            Asked::ChessDb(START.into()),
            Asked::ChessDbMoves(START.into()),
        ],
        || {
            assert_eq!(
                lookup_cloud(CloudProvider::Lichess, START),
                Err(FetchError::RateLimited)
            );
            let evaluation = lookup_cloud(CloudProvider::ChessDb, START)
                .unwrap()
                .unwrap();
            assert_eq!(evaluation.depth(), Some(44));
            assert_eq!(
                evaluation.into_lines(),
                vec![(
                    CloudScore::Centipawns(31),
                    vec!["e2e4".to_owned(), "e7e5".to_owned()]
                )]
            );
        },
    )
}

fn with_site(
    replies: &'static [(u16, &'static str)],
    expected: &[Asked],
    exercise: fn(),
) -> TestResult {
    if std::env::var_os(CHILD).is_some() {
        exercise();
        return Ok(());
    }
    // Only the child uses the fixture port, so concurrent tests keep their own origin.
    let site = TcpListener::bind(("127.0.0.1", 0))?;
    let port = site.local_addr()?.port();
    let fixture = std::thread::spawn(move || serve(&site, replies));
    let thread = std::thread::current();
    let test_name = thread
        .name()
        .ok_or_else(|| io::Error::other("Missing test name"))?;
    let child = Command::new(std::env::current_exe()?)
        .args(["--exact", test_name])
        .env(CHILD, "1")
        .env("ZOBRIST_TEST_EXPORT_PORT", port.to_string())
        .status()?;
    drop(TcpStream::connect(("127.0.0.1", port))?);
    let requests = fixture
        .join()
        .map_err(|_| io::Error::other("Fixture failed"))??;
    assert!(child.success());
    assert_eq!(requests, expected);
    Ok(())
}

fn serve(site: &TcpListener, replies: &[(u16, &str)]) -> io::Result<Vec<Asked>> {
    let mut requests = Vec::new();
    for stream in site.incoming() {
        let mut stream = stream?;
        let headers = BufReader::new(&stream)
            .lines()
            .take_while(|line| !matches!(line, Ok(value) if value.is_empty()))
            .collect::<io::Result<Vec<_>>>()?;
        let Some(first) = headers.first() else {
            break;
        };
        let (status, body) = replies.get(requests.len()).copied().unwrap_or((500, ""));
        requests.push(asked(first, &headers[1..]));
        write!(
            stream,
            "HTTP/1.1 {status} Fixture\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )?;
    }
    Ok(requests)
}

fn asked(first: &str, headers: &[String]) -> Asked {
    let private = headers.iter().any(|line| {
        line.split_once(':').is_some_and(|(name, _)| {
            name.eq_ignore_ascii_case("Authorization") || name.eq_ignore_ascii_case("Cookie")
        })
    });
    let target = first
        .strip_prefix("GET ")
        .and_then(|rest| rest.strip_suffix(" HTTP/1.1"))
        .and_then(|target| Url::parse(&format!("http://127.0.0.1{target}")).ok());
    let Some(url) = target.filter(|_| !private) else {
        return Asked::Other(first.to_owned());
    };
    let fields: Vec<_> = url.query_pairs().collect();
    let fields: Vec<_> = fields
        .iter()
        .map(|(name, value)| (name.as_ref(), value.as_ref()))
        .collect();
    match (url.path(), fields.as_slice()) {
        ("/cdb.php", [("action", "querypv"), ("board", fen), ("learn", "0")]) => {
            Asked::ChessDb((*fen).to_owned())
        }
        ("/cdb.php", [("action", "queryall"), ("board", fen), ("learn", "0")]) => {
            Asked::ChessDbMoves((*fen).to_owned())
        }
        ("/api/cloud-eval", [("fen", fen), ("multiPv", "5")]) => Asked::Lichess((*fen).to_owned()),
        _ => Asked::Other(first.to_owned()),
    }
}
