//! The messages between an app, the web server and a computer that runs an engine.

use std::error::Error;

use serde_json::{Value, json};
use zobrist_core::editor::{GameEditor, Place};
use zobrist_core::pgn::{Entry, read_games};
use zobrist_engine::remote::{Answer, Follow, Program, Progress, Reason, Report, Request};
use zobrist_engine::{Chances, Line, LineCount, Score};

type Outcome<T> = Result<T, Box<dyn Error>>;

/// The UCI command for a message from an app, and whether it needs Chess960.
fn command(message: Value) -> Outcome<Option<(String, bool)>> {
    let Request::Follow(follow) = serde_json::from_value(message)? else {
        return Err("expected a position".into());
    };
    Ok(follow
        .position()
        .map(|position| (position.command, position.chess960)))
}

/// What an app sends for the position after this many moves of the game.
fn ask(pgn: &str, moves: usize) -> Outcome<Value> {
    let mut editor = None;
    read_games(pgn.as_bytes(), |entry| {
        if let Entry::Game { game, .. } = entry {
            editor = Some(GameEditor::new(*game));
        }
    })?;
    let mut editor = editor.ok_or("expected a game")?;
    editor
        .go_to(Place(vec![0; moves]))
        .map_err(|_| "expected more moves")?;
    let follow = Follow::new(
        7,
        editor.game().start_position(),
        &editor.moves_to_place(),
        editor.position(),
        LineCount::try_from(3)?,
    );
    Ok(serde_json::to_value(Request::Follow(follow))?)
}

#[test]
fn an_app_asks_for_the_moves_from_the_usual_start() {
    let message = ask("1. e4 e5 2. Nf3 *", 2).unwrap();
    assert_eq!(
        message,
        json!({"type":"follow", "search":7, "moves":["e2e4", "e7e5"], "lines":3, "chess960":false})
    );
    assert_eq!(
        command(message).unwrap(),
        Some(("position startpos moves e2e4 e7e5".to_owned(), false))
    );
}

#[test]
fn an_app_asks_for_the_moves_from_another_start() {
    let message = ask(
        "[SetUp \"1\"]\n[FEN \"4k3/8/8/8/8/8/4P3/4K2R w K - 0 1\"]\n\n1. O-O Kd7 *",
        1,
    )
    .unwrap();
    assert_eq!(
        message,
        json!({
            "type":"follow", "search":7, "start":"4k3/8/8/8/8/8/4P3/4K2R w K - 0 1",
            "moves":["e1g1"], "lines":3, "chess960":false,
        })
    );
    assert_eq!(
        command(message).unwrap(),
        Some((
            "position fen 4k3/8/8/8/8/8/4P3/4K2R w K - 0 1 moves e1g1".to_owned(),
            false
        ))
    );
}

#[test]
fn castling_of_chess960_keeps_its_own_notation() {
    let message = json!({
        "type":"follow", "search":1, "start":"4k3/8/8/8/8/8/8/1R2K1R1 w GB - 0 1",
        "moves":["e1g1"], "lines":1, "chess960":true,
    });
    assert_eq!(
        command(message.clone()).unwrap(),
        Some((
            "position fen 4k3/8/8/8/8/8/8/1R2K1R1 w KQ - 0 1 moves e1g1".to_owned(),
            true
        ))
    );
    let mut usual = message;
    usual["chess960"] = json!(false);
    assert_eq!(command(usual).unwrap(), None);
}

#[test]
fn the_counters_of_a_start_stay_small_enough_for_stockfish() {
    for (counters, told) in [
        ("149 4999", "149 4999"),
        ("40000 200000", "150 5000"),
        ("4294967295 4294967295", "150 5000"),
    ] {
        let start = format!("4k3/8/8/8/8/8/8/4K3 w - - {counters}");
        let message = json!({
            "type":"follow", "search":1, "start":start, "moves":["e1e2"], "lines":1,
        });
        assert_eq!(
            command(message).unwrap(),
            Some((
                format!("position fen 4k3/8/8/8/8/8/8/4K3 w - - {told} moves e1e2"),
                false
            ))
        );
    }
}

#[test]
fn a_start_or_a_move_that_is_not_legal_gives_no_position() {
    for (start, moves) in [
        (None, vec!["e2e5"]),
        (None, vec!["e2e4", "e2e4"]),
        (None, vec!["e2e4 ponder"]),
        (None, vec!["0000"]),
        (None, vec!["P@e4"]),
        (
            None,
            vec!["e2e4\nsetoption name Debug Log File value /tmp/log"],
        ),
        (Some("startpos"), vec![]),
        (Some("8/8/8/8/8/8/8/8 w - - 0 1"), vec![]),
        (Some("4k3/8/8/8/8/8/8/8 w - - 0 1"), vec![]),
        (Some("P3k3/8/8/8/8/8/8/4K3 w - - 0 1"), vec![]),
        // The side to move could take the king.
        (Some("4k3/8/8/8/8/8/8/4RK2 w - - 0 1"), vec![]),
        (Some("QQQQkQQQ/QQQQQQQQ/8/8/8/8/8/4K3 b - - 0 1"), vec![]),
    ] {
        let message = json!({
            "type":"follow", "search":1, "start":start, "moves":moves, "lines":1,
        });
        assert_eq!(command(message.clone()).unwrap(), None, "{message}");
    }
}

#[test]
fn a_message_outside_the_format_is_no_request() {
    for message in [
        json!({"type":"follow", "search":1, "moves":[], "lines":0}),
        json!({"type":"follow", "search":1, "moves":[], "lines":6}),
        json!({"type":"follow", "search":-1, "moves":[], "lines":1}),
        json!({"type":"follow", "moves":[], "lines":1}),
        json!({"type":"follow", "search":1, "lines":1}),
        json!({"type":"quit"}),
        json!("continue"),
    ] {
        assert!(
            serde_json::from_value::<Request>(message.clone()).is_err(),
            "{message}"
        );
    }
    assert_eq!(
        serde_json::from_value::<Request>(json!({"type":"continue"})).unwrap(),
        Request::Continue
    );
}

#[test]
fn reports_keep_their_format() {
    let lines = LineCount::try_from(5).unwrap();
    for (report, message) in [
        (
            Report::Started(Program {
                name: "Stockfish 19".to_owned(),
                threads: Some(2),
                hash: None,
                maximum_lines: lines,
            }),
            json!({
                "type":"started", "name":"Stockfish 19", "threads":2, "hash":null,
                "maximumLines":5,
            }),
        ),
        (
            Report::Snapshot(Progress {
                search: 7,
                depth: Some(31),
                nodes: Some(84_000_000),
                nodes_per_second: None,
                finished: false,
                lines: vec![
                    Line {
                        score: Score::Centipawns(31),
                        chances: Some(Chances {
                            wins: 80,
                            draws: 910,
                            losses: 10,
                        }),
                        moves: vec!["e2e4".to_owned()],
                    },
                    Line {
                        score: Score::Mate(-3),
                        chances: None,
                        moves: vec!["f2f3".to_owned(), "e7e5".to_owned()],
                    },
                ],
            }),
            json!({
                "type":"snapshot", "search":7, "depth":31, "nodes":84_000_000,
                "nodesPerSecond":null, "finished":false,
                "lines":[
                    {
                        "score":{"centipawns":31},
                        "chances":{"wins":80, "draws":910, "losses":10}, "moves":["e2e4"],
                    },
                    {"score":{"mate":-3}, "chances":null, "moves":["f2f3", "e7e5"]},
                ],
            }),
        ),
        (
            Report::Refused { search: 7 },
            json!({"type":"refused", "search":7}),
        ),
    ] {
        assert_eq!(serde_json::to_value(&report).unwrap(), message);
        assert_eq!(serde_json::from_value::<Report>(message).unwrap(), report);
    }
}

#[test]
fn answers_keep_their_format() {
    for (answer, message) in [
        (
            Answer::Started {
                program: Program {
                    name: "Stockfish 19".to_owned(),
                    threads: Some(2),
                    hash: Some(512),
                    maximum_lines: LineCount::try_from(5).unwrap(),
                },
                seconds_left: 3600,
            },
            json!({
                "type":"started", "name":"Stockfish 19", "threads":2, "hash":512,
                "maximumLines":5, "secondsLeft":3600,
            }),
        ),
        (
            Answer::Refused { search: 7 },
            json!({"type":"refused", "search":7}),
        ),
        (
            Answer::Asking { seconds: 180 },
            json!({"type":"asking", "seconds":180}),
        ),
        (
            Answer::Ended {
                reason: Reason::SharedHours,
            },
            json!({"type":"ended", "reason":"sharedHours"}),
        ),
    ] {
        assert_eq!(serde_json::to_value(&answer).unwrap(), message);
        assert_eq!(serde_json::from_value::<Answer>(message).unwrap(), answer);
    }
    let reasons = [
        (Reason::Busy, "busy"),
        (Reason::Idle, "idle"),
        (Reason::TimeLimit, "timeLimit"),
        (Reason::Hours, "hours"),
        (Reason::SignedOut, "signedOut"),
        (Reason::Replaced, "replaced"),
        (Reason::Unavailable, "unavailable"),
    ];
    for (reason, word) in reasons {
        assert_eq!(serde_json::to_value(reason).unwrap(), json!(word));
    }
}
