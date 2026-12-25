//! The exchange between the web client and an engine in the browser.

use serde_json::{Value, json};
use zobrist_browser::{BrowserEngine, EngineControls};

const GAME: &str = "1. e4 e5 2. Nf3 (2. f4) Nc6 *";

fn searching(pgn: &str, place: Vec<usize>, line_count: u8) -> Result<BrowserEngine, String> {
    let mut engine = BrowserEngine::new(pgn, place, false, line_count, "{}")?;
    for line in [
        "id name Stockfish 19 Lite",
        "option name Hash type spin default 16 min 1 max 1024",
        "option name MultiPV type spin default 1 min 1 max 256",
        "uciok",
        "readyok",
    ] {
        engine.receive(line)?;
    }
    Ok(engine)
}

fn picture(engine: &BrowserEngine) -> Value {
    let text = engine.picture().unwrap_or_default();
    serde_json::from_str(&text).unwrap_or_default()
}

/// The evaluation and the notation of each line.
fn lines(engine: &BrowserEngine) -> Value {
    let picture = picture(engine);
    picture["lines"].as_array().map_or(Value::Null, |lines| {
        lines
            .iter()
            .map(|line| json!([line["evaluation"], line["notation"]]))
            .collect()
    })
}

#[test]
fn starts_a_search_with_the_moves_before_the_position() {
    let mut engine = searching(GAME, vec![0, 0, 1], 2).unwrap();
    assert_eq!(
        engine.take_commands(),
        [
            "uci",
            "setoption name MultiPV value 2",
            "isready",
            "position startpos moves e2e4 e7e5 f2f4",
            "go infinite",
        ]
    );
    assert_eq!(engine.take_commands(), Vec::<String>::new());
}

#[test]
fn an_engine_has_loaded_once_it_introduced_itself() {
    let mut engine = BrowserEngine::new(GAME, vec![], false, 1, "{}").unwrap();
    engine.receive("id name Stockfish 19 Lite").unwrap();
    assert!(!engine.identified());
    engine.receive("uciok").unwrap();
    assert!(engine.identified());
}

#[test]
fn shows_lines_as_the_desktop_app_does() {
    let mut engine = searching(GAME, vec![0], 2).unwrap();
    for line in [
        "info depth 14 multipv 1 score cp -31 wdl 80 910 10 nodes 900 nps 459910 pv e7e5 g1f3",
        "info depth 14 multipv 2 score mate 3 nodes 1000 nps 460000 pv c7c5",
    ] {
        engine.receive(line).unwrap();
    }
    assert_eq!(
        picture(&engine),
        json!({
            "type": "Searching",
            "name": "Stockfish 19 Lite",
            "depth": 14,
            "nodes": 1000,
            "nodes_per_second": 460_000,
            "threads": null,
            "hash": 16,
            "line_count": 2,
            "maximum_lines": 5,
            "lines": [
                {
                    "moves": ["e7e5", "g1f3"],
                    "evaluation": "+0.31",
                    "chances": "47% (+1 =91 −8)",
                    "notation": "1... e5 2. Nf3",
                    "steps": [
                        {
                            "text": "1... e5",
                            "fen": "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
                            "lastMove": {"from": "e7", "to": "e5"}
                        },
                        {
                            "text": "2. Nf3",
                            "fen": "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2",
                            "lastMove": {"from": "g1", "to": "f3"}
                        }
                    ]
                },
                {
                    "moves": ["c7c5"],
                    "evaluation": "Black mates in 3",
                    "chances": null,
                    "notation": "1... c5",
                    "steps": [{
                        "text": "1... c5",
                        "fen": "rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
                        "lastMove": {"from": "c7", "to": "c5"}
                    }]
                }
            ],
            "ending": null
        })
    );
}

#[test]
fn a_threat_is_searched_with_the_other_side_to_move() {
    let mut engine = BrowserEngine::new(GAME, vec![0, 0], true, 1, "{}").unwrap();
    for line in ["uciok", "readyok", "info depth 9 score cp 90 pv d8h4 g2g3"] {
        engine.receive(line).unwrap();
    }
    assert_eq!(
        engine.take_commands()[2..],
        [
            "position fen rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 2",
            "go infinite"
        ]
    );
    assert_eq!(lines(&engine), json!([["−0.90", "2... Qh4 3. g3"]]));
}

#[test]
fn a_side_in_check_has_no_threat_to_look_for() {
    let check = "1. e4 f5 2. Qh5+ *";
    let mut engine = BrowserEngine::new(check, vec![0; 3], true, 1, "{}").unwrap();
    for line in ["uciok", "readyok"] {
        engine.receive(line).unwrap();
    }
    assert_eq!(
        engine.take_commands()[2],
        "position startpos moves e2e4 f7f5 d1h5"
    );
}

/// What Stockfish 19 lite says to `uci`, without the options that change nothing here.
const INTRODUCTION: [&str; 7] = [
    "id name Stockfish 19 Lite WASM",
    "option name Threads type spin default 1 min 1 max 1",
    "option name Hash type spin default 16 min 1 max 33554432",
    "option name MultiPV type spin default 1 min 1 max 256",
    "option name Skill Level type spin default 20 min 0 max 20",
    "option name EvalFile type string default nn-61e7af4bb97d.nnue",
    "uciok",
];

fn controls() -> EngineControls {
    EngineControls::new(INTRODUCTION.map(str::to_owned).into())
}

#[test]
fn the_settings_stay_within_what_a_browser_can_give() {
    let shown =
        |kept: &str| -> Value { serde_json::from_str(&controls().show(kept).unwrap()).unwrap() };
    let settings = shown(r#"{"Hash":"64"}"#);
    assert_eq!(
        settings[1],
        json!({
            "name": "Hash", "kind": "spin", "value": "64", "initial": "16",
            "min": 1, "max": 1024, "comfortable": 256, "choices": [], "managed": null
        })
    );
    assert_eq!(settings[0]["max"], 1);
    // In the order of the dialog: Threads, Hash, then the others by name.
    assert_eq!(settings[2]["name"], "EvalFile");
    assert_eq!(
        settings[2]["managed"],
        "The engine brings its network with it."
    );
    assert_eq!(shown("damaged")[1]["value"], "16");
}

#[test]
fn only_changed_and_valid_settings_are_kept() {
    let controls = controls();
    assert_eq!(
        controls
            .save(r#"{"Hash":"64","Skill Level":"20"}"#)
            .as_deref(),
        Ok(r#"{"Hash":"64"}"#)
    );
    assert_eq!(controls.save("{}").as_deref(), Ok("{}"));
    for refused in [r#"{"Hash":"2048"}"#, r#"{"EvalFile":"other.nnue"}"#] {
        assert!(
            controls
                .save(refused)
                .unwrap_err()
                .starts_with("Invalid setting for")
        );
    }
}

#[test]
fn a_kept_hash_that_would_end_the_engine_is_left_out() {
    let kept = r#"{"Hash":"2048","Skill Level":"3"}"#;
    let mut engine = BrowserEngine::new(GAME, vec![], false, 1, kept).unwrap();
    engine.take_commands();
    for line in INTRODUCTION {
        engine.receive(line).unwrap();
    }
    assert_eq!(
        engine.take_commands(),
        [
            "setoption name Skill Level value 3",
            "setoption name MultiPV value 1",
            "isready",
        ]
    );
}

#[test]
fn the_next_start_applies_the_kept_settings() {
    let kept = r#"{"Hash":"64","Skill Level":"3"}"#;
    let mut engine = BrowserEngine::new(GAME, vec![], false, 1, kept).unwrap();
    engine.take_commands();
    for line in INTRODUCTION {
        engine.receive(line).unwrap();
    }
    assert_eq!(
        engine.take_commands(),
        [
            "setoption name Hash value 64",
            "setoption name Skill Level value 3",
            "setoption name MultiPV value 1",
            "isready",
        ]
    );
    assert_eq!(picture(&engine)["hash"], 64);
    // A page can lose or damage what it kept.
    assert!(BrowserEngine::new(GAME, vec![], false, 1, "damaged").is_ok());
}

#[test]
fn a_position_without_legal_moves_names_its_ending() {
    let mate = "1. e4 f6 2. d4 g5 3. Qh5# 1-0";
    let mut engine = searching(mate, vec![0; 5], 1).unwrap();
    engine.receive("info depth 0 score mate 0").unwrap();
    engine.receive("bestmove (none)").unwrap();
    assert_eq!(picture(&engine)["ending"], "Checkmate");
    assert_eq!(lines(&engine), json!([]));

    engine.follow(mate, vec![0; 4], false, 1).unwrap();
    assert_eq!(picture(&engine).get("ending"), Some(&Value::Null));

    let stalemate = "[SetUp \"1\"]\n[FEN \"7k/8/8/8/8/8/8/4KQ2 w - - 0 1\"]\n\n1. Qf7 1/2-1/2";
    engine.follow(stalemate, vec![0], false, 1).unwrap();
    assert_eq!(picture(&engine)["ending"], "Stalemate");
}

#[test]
fn a_move_clears_the_lines_and_drops_what_the_old_search_still_says() {
    let mut engine = searching(GAME, vec![], 1).unwrap();
    engine
        .receive("info depth 9 score cp 30 pv e2e4 e7e5")
        .unwrap();
    engine.take_commands();

    engine.follow(GAME, vec![0], false, 1).unwrap();
    assert_eq!(engine.take_commands(), ["stop"]);
    engine
        .receive("info depth 10 score cp 30 pv e2e4 e7e5")
        .unwrap();
    assert_eq!(lines(&engine), json!([]));

    engine.receive("bestmove e2e4").unwrap();
    assert_eq!(
        engine.take_commands(),
        ["position startpos moves e2e4", "go infinite"]
    );
    engine.receive("info depth 1 score cp -20 pv e7e5").unwrap();
    assert_eq!(lines(&engine), json!([["+0.20", "1... e5"]]));
}

#[test]
fn a_comment_leaves_the_search_running() {
    let mut engine = searching(GAME, vec![0], 1).unwrap();
    engine.receive("info depth 9 score cp 0 pv e7e5").unwrap();
    engine.take_commands();
    engine
        .follow("1. e4 {best by test} e5 2. Nf3 *", vec![0], false, 1)
        .unwrap();
    assert_eq!(engine.take_commands(), Vec::<String>::new());
    assert_eq!(lines(&engine), json!([["+0.00", "1... e5"]]));
}

#[test]
fn refuses_a_game_a_place_or_a_line_count_that_it_cannot_follow() {
    let refusal =
        |pgn, place, line_count| BrowserEngine::new(pgn, place, false, line_count, "{}").err();
    assert_eq!(
        refusal("1. e5 *", vec![], 1).as_deref(),
        Some("The engine cannot read this game.")
    );
    assert_eq!(
        refusal(GAME, vec![0, 7], 1).as_deref(),
        Some("The engine cannot find this move.")
    );
    assert_eq!(
        refusal(GAME, vec![], 6).as_deref(),
        Some("Choose between one and five engine lines.")
    );
}
