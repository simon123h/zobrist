//! Requests and complete answers in the format that the view sends and receives.

use serde_json::{Value, json};
use zobrist_app::ipc::{Games, Request};

fn ask(games: &mut Games, request: Value) -> serde_json::Result<Value> {
    let request = serde_json::from_value(request)?;
    let mut response = serde_json::to_value(games.answer(request))?;
    // The board offers these moves as a set. Compare every entry, including duplicates.
    for path in [
        "/picture/legalMoves",
        "/change/picture/legalMoves",
        "/opened/picture/legalMoves",
    ] {
        if let Some(moves) = response.pointer_mut(path).and_then(Value::as_array_mut) {
            moves.sort_by(|left, right| {
                (left["from"].as_str(), left["to"].as_str())
                    .cmp(&(right["from"].as_str(), right["to"].as_str()))
            });
        }
    }
    Ok(response)
}

#[track_caller]
fn assert_picture(games: &mut Games, request: Value, picture: &Value) -> serde_json::Result<()> {
    let expected = json!({"type": request["type"], "picture": picture});
    assert_eq!(ask(games, request)?, expected);
    Ok(())
}

fn play(
    games: &mut Games,
    coordinates: &str,
    promotion: Option<&str>,
) -> serde_json::Result<Value> {
    let (from, to) = coordinates.split_at(2);
    ask(
        games,
        json!({"type": "PlayMove", "game": 1, "from": from, "to": to, "promotion": promotion}),
    )
}

fn play_line(games: &mut Games, moves: &str) -> serde_json::Result<Value> {
    let mut answer = ask(games, json!({"type": "NewGame"}))?;
    for coordinates in moves.split_whitespace() {
        answer = play(games, coordinates, None)?;
    }
    Ok(answer)
}

fn legal_moves(coordinates: &str) -> Vec<Value> {
    coordinates
        .split_whitespace()
        .map(|entry| {
            let (from, to) = entry.trim_end_matches('=').split_at(2);
            json!({"from": from, "to": to, "promotion": entry.ends_with('=')})
        })
        .collect()
}

fn main_line(notation: &str) -> Vec<Value> {
    let length = notation.split_whitespace().count();
    notation
        .split_whitespace()
        .enumerate()
        .map(|(ply, text)| {
            let place = vec![0; ply + 1];
            let side = if ply.is_multiple_of(2) {
                "white"
            } else {
                "black"
            };
            json!({"place": place, "number": ply / 2 + 1, "side": side, "text": text,
                   "inVariation": false, "hasNextMove": ply + 1 < length,
                   "moveSymbol": null, "positionSymbol": null,
                   "commentsBefore": [], "commentsAfter": [], "symbols": [], "variations": []})
        })
        .collect()
}

fn start_picture() -> Value {
    json!({
        "revision": 0, "editRevision": 0, "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        "tablebaseUnavailableReason": "This lookup supports at most 7 pieces (32 on the board).",
        "turn": "white", "inCheck": false,
        "legalMoves": legal_moves("a2a3 a2a4 b1a3 b1c3 b2b3 b2b4 c2c3 c2c4 d2d3 d2d4
                                  e2e3 e2e4 f2f3 f2f4 g1f3 g1h3 g2g3 g2g4 h2h3 h2h4"),
        "canUndo": false, "canRedo": false, "inVariation": false, "hasNextMove": false,
        "tags": [], "result": "unknown", "squares": [], "arrows": [],
        "file": null, "unsaved": false,
        "comment": "", "startComments": [], "moveSymbol": null, "positionSymbol": null,
        "lastMove": null, "place": [], "notation": []
    })
}

fn after_e4() -> Value {
    json!({
        "revision": 1, "editRevision": 1, "fen": "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
        "opening": {"code": "B00", "name": "King's Pawn Game"},
        "tablebaseUnavailableReason": "This lookup supports at most 7 pieces (32 on the board).",
        "turn": "black", "inCheck": false,
        "legalMoves": legal_moves("a7a5 a7a6 b7b5 b7b6 b8a6 b8c6 c7c5 c7c6 d7d5 d7d6
                                  e7e5 e7e6 f7f5 f7f6 g7g5 g7g6 g8f6 g8h6 h7h5 h7h6"),
        "canUndo": true, "canRedo": false, "inVariation": false, "hasNextMove": false,
        "tags": [], "result": "unknown", "squares": [], "arrows": [],
        "file": null, "unsaved": true,
        "comment": "", "startComments": [], "moveSymbol": null, "positionSymbol": null,
        "lastMove": {"from": "e2", "to": "e4"}, "place": [0],
        "notation": [{"place": [0], "number": 1, "side": "white", "text": "e4",
                      "inVariation": false, "hasNextMove": false, "moveSymbol": null, "positionSymbol": null,
                      "commentsBefore": [], "commentsAfter": [], "symbols": [], "variations": []}]
    })
}

fn after_c5_in_variation() -> Value {
    let notation = json!([
        {"place": [0], "number": 1, "side": "white", "text": "e4",
         "inVariation": false, "hasNextMove": true, "moveSymbol": null, "positionSymbol": null,
         "commentsBefore": [], "commentsAfter": [], "symbols": [], "variations": []},
        {"place": [0, 0], "number": 1, "side": "black", "text": "e5",
         "inVariation": false, "hasNextMove": false, "moveSymbol": null, "positionSymbol": null,
         "commentsBefore": [], "commentsAfter": [], "symbols": [], "variations": [
            [{"place": [0, 1], "number": 1, "side": "black", "text": "c5",
              "inVariation": true, "hasNextMove": false, "moveSymbol": null, "positionSymbol": null,
              "commentsBefore": [], "commentsAfter": [], "symbols": [], "variations": []}]
        ]}
    ]);
    json!({
        "revision": 4, "editRevision": 3, "fen": "rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
        "opening": {"code": "B20", "name": "Sicilian Defense"},
        "tablebaseUnavailableReason": "This lookup supports at most 7 pieces (32 on the board).",
        "turn": "white", "inCheck": false,
        "legalMoves": legal_moves("a2a3 a2a4 b1a3 b1c3 b2b3 b2b4 c2c3 c2c4 d1e2 d1f3 d1g4 d1h5 d2d3 d2d4
                                  e1e2 e4e5 f1a6 f1b5 f1c4 f1d3 f1e2 f2f3 f2f4 g1e2 g1f3 g1h3 g2g3 g2g4 h2h3 h2h4"),
        "canUndo": true, "canRedo": false, "inVariation": true, "hasNextMove": false,
        "tags": [], "result": "unknown", "squares": [], "arrows": [],
        "file": null, "unsaved": true,
        "comment": "", "startComments": [], "moveSymbol": null, "positionSymbol": null,
        "lastMove": {"from": "c7", "to": "c5"}, "place": [0, 1],
        "notation": notation
    })
}

#[test]
fn answers_the_version_request_with_the_version_of_the_crate() -> serde_json::Result<()> {
    // A release PR changes the version and nothing else, so a literal here would fail it.
    assert_eq!(
        ask(&mut Games::default(), json!({"type": "Version"}))?,
        json!({"type": "Version", "version": env!("CARGO_PKG_VERSION")})
    );
    Ok(())
}

#[test]
fn each_new_game_has_its_own_position_and_number_even_after_closing_a_game()
-> serde_json::Result<()> {
    let mut games = Games::default();
    for number in [1, 2] {
        assert_eq!(
            ask(&mut games, json!({"type": "NewGame"}))?,
            json!({"type": "NewGame", "game": number, "picture": start_picture()})
        );
    }

    assert_eq!(
        play(&mut games, "e2e5", None)?,
        json!({"type": "PlayMove", "picture": start_picture()})
    );
    assert_eq!(
        play(&mut games, "e2e4", None)?,
        json!({"type": "PlayMove", "picture": after_e4()})
    );
    assert_eq!(
        ask(&mut games, json!({"type": "GoTo", "game": 2, "place": []}))?,
        json!({"type": "GoTo", "picture": start_picture()})
    );

    assert_eq!(
        ask(&mut games, json!({"type": "CloseGame", "game": 1}))?,
        json!({"type": "CloseGame"})
    );
    assert_eq!(
        play(&mut games, "e2e4", None)?,
        json!({"type": "PlayMove", "picture": null})
    );
    assert_eq!(
        ask(&mut games, json!({"type": "GoTo", "game": 1, "place": []}))?,
        json!({"type": "GoTo", "picture": null})
    );
    for request in [
        json!({"type": "Undo", "game": 1}),
        json!({"type": "Redo", "game": 1}),
        json!({"type": "PromoteVariation", "game": 1}),
        json!({"type": "DeleteVariation", "game": 1}),
        json!({"type": "DeleteRest", "game": 1}),
        json!({"type": "SetTag", "game": 1, "tag": "White", "text": "Alpha"}),
        json!({"type": "SetResult", "game": 1, "result": "draw"}),
        json!({"type": "SetComment", "game": 1, "text": "Closed"}),
        json!({"type": "SetShapes", "game": 1, "squares": [],
               "arrows": [{"color": "red", "from": "d1", "to": "h5"}]}),
        json!({"type": "SetMoveSymbol", "game": 1, "symbol": "!"}),
        json!({"type": "SetPositionSymbol", "game": 1, "symbol": "+-"}),
    ] {
        assert_picture(&mut games, request, &Value::Null)?;
    }
    assert!(
        ask(
            &mut games,
            json!({"type": "SetShapes", "game": 1, "squares": [],
                   "arrows": [{"color": "red", "from": "d1", "to": "d1"}]}),
        )
        .is_err()
    );
    assert_eq!(
        ask(&mut games, json!({"type": "GoTo", "game": 2, "place": []}))?,
        json!({"type": "GoTo", "picture": start_picture()})
    );
    assert_eq!(
        ask(&mut games, json!({"type": "NewGame"}))?,
        json!({"type": "NewGame", "game": 3, "picture": start_picture()})
    );
    Ok(())
}

#[test]
fn rejects_malformed_requests_at_the_wire() {
    for request in [
        json!({"type": "PlayMove", "game": 1, "from": "e9", "to": "e4", "promotion": null}),
        json!({"type": "PlayMove", "game": 1, "from": "e2", "to": "z4", "promotion": null}),
        json!({"type": "PlayMove", "game": 1, "from": "h7", "to": "g8", "promotion": "king"}),
        json!({"type": "PlayMove", "game": 1, "from": "h7", "to": "g8", "promotion": "pawn"}),
        json!({"type": "GoTo", "game": 1, "place": [-1]}),
        json!({"type": "SetStartPosition", "game": 1}),
        json!({"type": "SetStartPosition", "game": 1, "fen": null}),
        json!({"type": "SetTag", "game": 1, "tag": "Result", "text": "1-0"}),
        json!({"type": "SetTag", "game": 1, "tag": "FEN", "text": "position"}),
        json!({"type": "SetResult", "game": 1, "result": "other"}),
        json!({"type": "SetMoveSymbol", "game": 1, "symbol": "="}),
        json!({"type": "SetPositionSymbol", "game": 1, "symbol": "!"}),
        json!({"type": "SetShapes", "game": 1,
               "squares": [{"color": "purple", "square": "a1"}], "arrows": []}),
        json!({"type": "SetShapes", "game": 1,
               "squares": [{"color": "red", "square": "i1"}], "arrows": []}),
        json!({"type": "SetShapes", "game": 1, "squares": [],
               "arrows": [{"color": "purple", "from": "a1", "to": "b2"}]}),
        json!({"type": "SetShapes", "game": 1, "squares": [],
               "arrows": [{"color": "green", "from": "a0", "to": "b2"}]}),
        json!({"type": "SetShapes", "game": 1, "squares": [],
               "arrows": [{"color": "blue", "from": "a1", "to": "b9"}]}),
        json!({"type": "SetShapes", "game": 1, "squares": [],
               "arrows": [{"color": "yellow", "from": "a1", "to": "a1"}]}),
    ] {
        assert!(serde_json::from_value::<Request>(request).is_err());
    }
}

#[test]
fn setting_game_data_returns_the_ordered_tags_and_result() -> serde_json::Result<()> {
    let mut games = Games::default();
    ask(&mut games, json!({"type": "NewGame"}))?;

    let mut expected = start_picture();
    expected["canUndo"] = json!(true);
    expected["tags"] = json!([{"name": "White", "value": "Alpha"}]);
    expected["editRevision"] = json!(1);
    expected["unsaved"] = json!(true);
    assert_picture(
        &mut games,
        json!({"type": "SetTag", "game": 1, "tag": "White", "text": "Alpha"}),
        &expected,
    )?;
    for (result, marker, revision) in [
        ("draw", "1/2-1/2", 2),
        ("whiteWin", "1-0", 3),
        ("blackWin", "0-1", 4),
        ("unknown", "*", 5),
    ] {
        expected["editRevision"] = json!(revision);
        expected["tags"] = json!([
            {"name": "White", "value": "Alpha"},
            {"name": "Result", "value": marker}
        ]);
        expected["result"] = json!(result);
        assert_picture(
            &mut games,
            json!({"type": "SetResult", "game": 1, "result": result}),
            &expected,
        )?;
    }
    let mut before = expected.clone();
    before["tags"][1]["value"] = json!("0-1");
    before["result"] = json!("blackWin");
    before["canRedo"] = json!(true);
    before["editRevision"] = json!(6);
    assert_picture(&mut games, json!({"type": "Undo", "game": 1}), &before)?;
    assert_picture(
        &mut games,
        json!({"type": "SetTag", "game": 1, "tag": "Date", "text": "2026.13.01"}),
        &before,
    )?;
    expected["editRevision"] = json!(7);
    assert_picture(&mut games, json!({"type": "Redo", "game": 1}), &expected)
}

#[test]
fn each_editable_tag_sets_its_own_field() -> serde_json::Result<()> {
    let mut games = Games::default();
    ask(&mut games, json!({"type": "NewGame"}))?;
    let mut expected = start_picture();
    expected["canUndo"] = json!(true);
    expected["unsaved"] = json!(true);
    let mut tags = Vec::new();
    for (name, text) in [
        ("Event", "Example"),
        ("Site", "Amsterdam"),
        ("Date", "2026.11.??"),
        ("Round", "2"),
        ("White", "Alpha"),
        ("Black", "Beta"),
    ] {
        tags.push(json!({"name": name, "value": text}));
        expected["editRevision"] = json!(tags.len());
        expected["tags"] = json!(tags);
        assert_picture(
            &mut games,
            json!({"type": "SetTag", "game": 1, "tag": name, "text": text}),
            &expected,
        )?;
    }
    Ok(())
}

#[test]
fn comments_and_symbols_follow_the_current_move() -> serde_json::Result<()> {
    let mut games = Games::default();
    play_line(&mut games, "e2e4")?;
    let mut expected = after_e4();
    expected["comment"] = json!("Best by test");
    expected["editRevision"] = json!(2);
    expected["notation"][0]["commentsAfter"] = json!(["Best by test"]);
    for text in ["Best by test", "invalid }"] {
        assert_picture(
            &mut games,
            json!({"type": "SetComment", "game": 1, "text": text}),
            &expected,
        )?;
    }

    expected["moveSymbol"] = json!("!");
    expected["notation"][0]["moveSymbol"] = json!("!");
    expected["editRevision"] = json!(3);
    expected["notation"][0]["symbols"] = json!(["!"]);
    assert_picture(
        &mut games,
        json!({"type": "SetMoveSymbol", "game": 1, "symbol": "!"}),
        &expected,
    )?;
    expected["positionSymbol"] = json!("+-");
    expected["notation"][0]["positionSymbol"] = json!("+-");
    expected["editRevision"] = json!(4);
    expected["notation"][0]["symbols"] = json!(["!", "+-"]);
    assert_picture(
        &mut games,
        json!({"type": "SetPositionSymbol", "game": 1, "symbol": "+-"}),
        &expected,
    )?;

    let mut start = start_picture();
    start["revision"] = json!(2);
    start["editRevision"] = json!(4);
    start["canUndo"] = json!(true);
    start["hasNextMove"] = json!(true);
    start["notation"] = expected["notation"].clone();
    start["unsaved"] = json!(true);
    assert_picture(
        &mut games,
        json!({"type": "GoTo", "game": 1, "place": []}),
        &start,
    )?;
    start["comment"] = json!("Start");
    start["editRevision"] = json!(5);
    start["notation"][0]["commentsBefore"] = json!(["Start"]);
    assert_picture(
        &mut games,
        json!({"type": "SetComment", "game": 1, "text": "Start"}),
        &start,
    )?;
    expected["notation"] = start["notation"].clone();
    expected["editRevision"] = json!(5);
    expected["revision"] = json!(3);
    assert_picture(
        &mut games,
        json!({"type": "GoTo", "game": 1, "place": [0]}),
        &expected,
    )?;

    expected["moveSymbol"] = Value::Null;
    expected["notation"][0]["moveSymbol"] = Value::Null;
    expected["editRevision"] = json!(6);
    expected["notation"][0]["symbols"] = json!(["+-"]);
    assert_picture(
        &mut games,
        json!({"type": "SetMoveSymbol", "game": 1, "symbol": null}),
        &expected,
    )?;
    expected["positionSymbol"] = Value::Null;
    expected["notation"][0]["positionSymbol"] = Value::Null;
    expected["editRevision"] = json!(7);
    expected["notation"][0]["symbols"] = json!([]);
    assert_picture(
        &mut games,
        json!({"type": "SetPositionSymbol", "game": 1, "symbol": null}),
        &expected,
    )?;
    expected["comment"] = json!("");
    expected["editRevision"] = json!(8);
    expected["notation"][0]["commentsAfter"] = json!([]);
    assert_picture(
        &mut games,
        json!({"type": "SetComment", "game": 1, "text": ""}),
        &expected,
    )?;
    Ok(())
}

#[test]
fn shapes_follow_the_current_place_and_leave_the_move_comment_readable() -> serde_json::Result<()> {
    let mut games = Games::default();
    play_line(&mut games, "e2e4")?;
    let mut expected = after_e4();
    expected["squares"] = json!([{"color": "green", "square": "d4"}]);
    expected["editRevision"] = json!(2);
    expected["arrows"] = json!([{"color": "blue", "from": "g1", "to": "f3"}]);
    assert_picture(
        &mut games,
        json!({"type": "SetShapes", "game": 1, "squares": expected["squares"],
               "arrows": expected["arrows"]}),
        &expected,
    )?;
    expected["comment"] = json!("Center");
    expected["editRevision"] = json!(3);
    expected["notation"][0]["commentsAfter"] = json!(["Center"]);
    assert_picture(
        &mut games,
        json!({"type": "SetComment", "game": 1, "text": "Center"}),
        &expected,
    )?;

    let mut start = start_picture();
    start["revision"] = json!(2);
    start["editRevision"] = json!(3);
    start["canUndo"] = json!(true);
    start["hasNextMove"] = json!(true);
    start["notation"] = expected["notation"].clone();
    start["unsaved"] = json!(true);
    assert_picture(
        &mut games,
        json!({"type": "GoTo", "game": 1, "place": []}),
        &start,
    )?;
    expected["revision"] = json!(3);
    assert_picture(
        &mut games,
        json!({"type": "GoTo", "game": 1, "place": [0]}),
        &expected,
    )?;

    expected["squares"] = json!([{"color": "red", "square": "a1"}]);
    expected["editRevision"] = json!(4);
    expected["arrows"] = json!([{"color": "yellow", "from": "b1", "to": "c3"}]);
    assert_picture(
        &mut games,
        json!({"type": "SetShapes", "game": 1, "squares": expected["squares"],
               "arrows": expected["arrows"]}),
        &expected,
    )?;
    expected["squares"] = json!([]);
    expected["editRevision"] = json!(5);
    expected["arrows"] = json!([]);
    assert_picture(
        &mut games,
        json!({"type": "SetShapes", "game": 1, "squares": [], "arrows": []}),
        &expected,
    )
}

#[test]
fn the_start_of_an_empty_game_has_a_comment_and_refuses_symbols() -> serde_json::Result<()> {
    let mut games = Games::default();
    ask(&mut games, json!({"type": "NewGame"}))?;
    let mut start = start_picture();
    start["canUndo"] = json!(true);
    start["comment"] = json!("Start");
    start["startComments"] = json!(["Start"]);
    start["editRevision"] = json!(1);
    start["unsaved"] = json!(true);
    assert_picture(
        &mut games,
        json!({"type": "SetComment", "game": 1, "text": "Start"}),
        &start,
    )?;
    for (kind, symbol) in [("SetMoveSymbol", "!"), ("SetPositionSymbol", "∞")] {
        assert_picture(
            &mut games,
            json!({"type": kind, "game": 1, "symbol": symbol}),
            &start,
        )?;
    }
    let mut expected = after_e4();
    expected["notation"][0]["commentsBefore"] = json!(["Start"]);
    expected["editRevision"] = json!(2);
    assert_eq!(
        play(&mut games, "e2e4", None)?,
        json!({"type": "PlayMove", "picture": expected})
    );
    Ok(())
}

#[test]
fn the_board_offers_one_promotion_and_the_player_chooses_the_piece() -> serde_json::Result<()> {
    let mut games = Games::default();
    let ready = json!({"type": "PlayMove", "picture": {
        "revision": 8, "editRevision": 8, "fen": "rnbqkbnr/1ppppp1P/8/p7/8/8/PPPPPPP1/RNBQKBNR w KQkq - 0 5",
        "opening": {"code": "A00", "name": "Kádas Opening: Schneider Gambit"},
        "tablebaseUnavailableReason": "This lookup supports at most 7 pieces (30 on the board).",
        "turn": "white", "inCheck": false,
        "legalMoves": legal_moves("a2a3 a2a4 b1a3 b1c3 b2b3 b2b4 c2c3 c2c4 d2d3 d2d4 e2e3 e2e4
                                  f2f3 f2f4 g1f3 g1h3 g2g3 g2g4 h1h2 h1h3 h1h4 h1h5 h1h6 h7g8="),
        "canUndo": true, "canRedo": false, "inVariation": false, "hasNextMove": false,
        "tags": [], "result": "unknown", "squares": [], "arrows": [],
        "file": null, "unsaved": true,
        "comment": "", "startComments": [], "moveSymbol": null, "positionSymbol": null,
        "lastMove": {"from": "a6", "to": "a5"}, "place": [0, 0, 0, 0, 0, 0, 0, 0],
        "notation": main_line("h4 g5 hxg5 h6 gxh6 a6 h7 a5")
    }});
    assert_eq!(
        play_line(&mut games, "h2h4 g7g5 h4g5 h7h6 g5h6 a7a6 h6h7 a6a5")?,
        ready
    );
    assert_eq!(play(&mut games, "h7g8", None)?, ready);
    assert_eq!(
        play(&mut games, "h7g8", Some("knight"))?,
        json!({"type": "PlayMove", "picture": {
            "revision": 9, "editRevision": 9, "fen": "rnbqkbNr/1ppppp2/8/p7/8/8/PPPPPPP1/RNBQKBNR b KQkq - 0 5",
            "opening": {"code": "A00", "name": "Kádas Opening: Schneider Gambit"},
            "tablebaseUnavailableReason": "This lookup supports at most 7 pieces (29 on the board).",
            "turn": "black", "inCheck": false,
            "legalMoves": legal_moves("a5a4 a8a6 a8a7 b7b5 b7b6 b8a6 b8c6 c7c5 c7c6 d7d5 d7d6 e7e5 e7e6
                                      f7f5 f7f6 f8g7 f8h6 h8g8 h8h1 h8h2 h8h3 h8h4 h8h5 h8h6 h8h7"),
            "canUndo": true, "canRedo": false, "inVariation": false, "hasNextMove": false,
            "tags": [], "result": "unknown", "squares": [], "arrows": [],
            "file": null, "unsaved": true,
            "comment": "", "startComments": [], "moveSymbol": null, "positionSymbol": null,
            "lastMove": {"from": "h7", "to": "g8"}, "place": [0, 0, 0, 0, 0, 0, 0, 0, 0],
            "notation": main_line("h4 g5 hxg5 h6 gxh6 a6 h7 a5 hxg8=N")
        }})
    );
    Ok(())
}

#[test]
fn both_castling_gestures_give_the_same_picture_and_the_board_offers_one() -> serde_json::Result<()>
{
    for gesture in ["e1g1", "e1h1"] {
        let mut games = Games::default();
        assert_eq!(
            play_line(&mut games, "e2e4 e7e5 g1f3 b8c6 f1c4 f8c5")?,
            json!({"type": "PlayMove", "picture": {
                "revision": 6, "editRevision": 6, "fen": "r1bqk1nr/pppp1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4",
                "opening": {"code": "C50", "name": "Italian Game: Giuoco Piano"},
                "tablebaseUnavailableReason": "This lookup supports at most 7 pieces (32 on the board).",
                "turn": "white", "inCheck": false,
                "legalMoves": legal_moves("a2a3 a2a4 b1a3 b1c3 b2b3 b2b4 c2c3 c4a6 c4b3 c4b5 c4d3 c4d5 c4e2
                                          c4e6 c4f1 c4f7 d1e2 d2d3 d2d4 e1e2 e1f1 e1g1 f3d4 f3e5 f3g1 f3g5
                                          f3h4 g2g3 g2g4 h1f1 h1g1 h2h3 h2h4"),
                "canUndo": true, "canRedo": false, "inVariation": false, "hasNextMove": false,
                "tags": [], "result": "unknown", "squares": [], "arrows": [],
                "file": null, "unsaved": true,
                "comment": "", "startComments": [], "moveSymbol": null, "positionSymbol": null,
                "lastMove": {"from": "f8", "to": "c5"}, "place": [0, 0, 0, 0, 0, 0],
                "notation": main_line("e4 e5 Nf3 Nc6 Bc4 Bc5")
            }})
        );
        assert_eq!(
            play(&mut games, gesture, None)?,
            json!({"type": "PlayMove", "picture": {
                "revision": 7, "editRevision": 7, "fen": "r1bqk1nr/pppp1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQ1RK1 b kq - 5 4",
                "opening": {"code": "C50", "name": "Italian Game: Giuoco Piano"},
                "tablebaseUnavailableReason": "This lookup supports at most 7 pieces (32 on the board).",
                "turn": "black", "inCheck": false,
                "legalMoves": legal_moves("a7a5 a7a6 a8b8 b7b5 b7b6 c5a3 c5b4 c5b6 c5d4 c5d6 c5e3 c5e7 c5f2
                                          c5f8 c6a5 c6b4 c6b8 c6d4 c6e7 d7d5 d7d6 d8e7 d8f6 d8g5 d8h4
                                          e8e7 e8f8 f7f5 f7f6 g7g5 g7g6 g8e7 g8f6 g8h6 h7h5 h7h6"),
                "canUndo": true, "canRedo": false, "inVariation": false, "hasNextMove": false,
                "tags": [], "result": "unknown", "squares": [], "arrows": [],
                "file": null, "unsaved": true,
                "comment": "", "startComments": [], "moveSymbol": null, "positionSymbol": null,
                "lastMove": {"from": "e1", "to": "g1"}, "place": [0, 0, 0, 0, 0, 0, 0],
                "notation": main_line("e4 e5 Nf3 Nc6 Bc4 Bc5 O-O")
            }})
        );
    }
    Ok(())
}

#[test]
fn a_mated_side_is_in_check_and_has_no_legal_move() -> serde_json::Result<()> {
    let mut games = Games::default();
    assert_eq!(
        play_line(&mut games, "e2e4 e7e5 d1h5 b8c6 f1c4 g8f6 h5f7")?,
        json!({"type": "PlayMove", "picture": {
            "revision": 7, "editRevision": 7, "fen": "r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4",
            "opening": {"code": "C20", "name": "King's Pawn Game: Wayward Queen Attack"},
            "tablebaseUnavailableReason": "This lookup supports at most 7 pieces (31 on the board).",
            "turn": "black", "inCheck": true, "legalMoves": [],
            "canUndo": true, "canRedo": false, "inVariation": false, "hasNextMove": false,
            "tags": [], "result": "unknown", "squares": [], "arrows": [],
            "file": null, "unsaved": true,
            "comment": "", "startComments": [], "moveSymbol": null, "positionSymbol": null,
            "lastMove": {"from": "h5", "to": "f7"}, "place": [0, 0, 0, 0, 0, 0, 0],
            "notation": main_line("e4 e5 Qh5 Nc6 Bc4 Nf6 Qxf7#")
        }})
    );
    Ok(())
}

#[test]
fn going_back_keeps_the_notation_and_a_different_reply_adds_a_variation() -> serde_json::Result<()>
{
    let mut games = Games::default();
    play_line(&mut games, "e2e4 e7e5")?;
    let mut earlier = after_e4();
    earlier["revision"] = json!(3);
    earlier["editRevision"] = json!(2);
    earlier["hasNextMove"] = json!(true);
    earlier["notation"] = json!(main_line("e4 e5"));
    assert_eq!(
        ask(&mut games, json!({"type": "GoTo", "game": 1, "place": [0]}))?,
        json!({"type": "GoTo", "picture": earlier})
    );

    let variation = after_c5_in_variation();
    assert_eq!(
        play(&mut games, "c7c5", None)?,
        json!({"type": "PlayMove", "picture": variation})
    );
    assert_eq!(
        ask(
            &mut games,
            json!({"type": "GoTo", "game": 1, "place": [0, 2]})
        )?,
        json!({"type": "GoTo", "picture": variation})
    );
    Ok(())
}

#[test]
fn undo_and_redo_restore_the_board_and_report_the_available_history() -> serde_json::Result<()> {
    let mut games = Games::default();
    let played = after_e4();
    assert_eq!(
        play_line(&mut games, "e2e4")?,
        json!({"type": "PlayMove", "picture": played})
    );

    let mut undone = start_picture();
    undone["revision"] = json!(2);
    undone["editRevision"] = json!(2);
    undone["canRedo"] = json!(true);
    let mut redone = played;
    redone["revision"] = json!(3);
    redone["editRevision"] = json!(3);
    for (kind, expected) in [
        ("Undo", &undone),
        ("Undo", &undone),
        ("Redo", &redone),
        ("Redo", &redone),
    ] {
        assert_picture(&mut games, json!({"type": kind, "game": 1}), expected)?;
    }

    let mut start = start_picture();
    start["revision"] = json!(4);
    start["editRevision"] = json!(3);
    start["notation"] = json!(main_line("e4"));
    start["unsaved"] = json!(true);
    start["canUndo"] = json!(true);
    start["hasNextMove"] = json!(true);
    assert_picture(
        &mut games,
        json!({"type": "GoTo", "game": 1, "place": []}),
        &start,
    )
}

#[test]
fn time_spent_follows_the_mover_and_stays_out_of_the_notation_text() -> serde_json::Result<()> {
    let mut games = Games::default();
    ask(
        &mut games,
        json!({"type":"OpenPgnText","text":"[SetUp \"1\"]\n[FEN \"4k3/8/8/7p/6P1/8/8/2K5 w - - 0 12\"]\n\n12. Kb1 {[%emt 1:27:00] A tempo.} hxg4 {[%emt 1:19:00]} *"}),
    )?;
    let white = ask(&mut games, json!({"type":"GoTo","game":1,"place":[0]}))?;
    let black = ask(&mut games, json!({"type":"GoTo","game":1,"place":[0,0]}))?;
    assert_eq!(
        white["picture"]["notation"][0]["commentsAfter"],
        json!(["A tempo."])
    );
    assert_eq!(black["picture"]["notation"][1]["commentsAfter"], json!([]));
    for (answer, side, time) in [(white, "white", "1:27:00"), (black, "black", "1:19:00")] {
        assert_eq!(
            answer["picture"]["elapsed"],
            json!({"side":side, "time":time})
        );
        assert!(answer["picture"].get("clock").is_none());
    }
    Ok(())
}

/// Only the time readings present in the answer, so a null reading differs from a missing one.
fn recorded_times(answer: &Value) -> Value {
    ["clock", "elapsed", "previousClock", "previousElapsed"]
        .into_iter()
        .filter_map(|name| Some((name, answer["picture"].get(name)?.clone())))
        .collect()
}

#[test]
fn previous_times_come_from_the_move_before_on_the_selected_line() -> serde_json::Result<()> {
    let mut games = Games::default();
    ask(
        &mut games,
        json!({"type":"OpenPgnText","text":"1. e4 {[%clk 0:04:59]} (1. d4 {[%emt 0:00:07]} 1... d5) 1... e5 {[%clk 0:04:56] [%emt 0:00:04]} (1... c5 {[%eval -0.25]} 2. Nf3 {[%clk 0:04:40]} (2. Nc3 {[%clk 0:04:30] [%emt 0:00:29]} 2... Nc6 {[%clk 0:04:20]}) 2... d6) 2. Nf3 *"}),
    )?;
    for (place, target, times) in [
        (
            json!([0]),
            "e4",
            json!({"clock":{"side":"white","time":"0:04:59"}}),
        ),
        (
            json!([1]),
            "d4",
            json!({"elapsed":{"side":"white","time":"0:00:07"}}),
        ),
        (
            json!([1, 0]),
            "d5",
            json!({"previousElapsed":{"side":"white","time":"0:00:07"}}),
        ),
        (
            json!([0, 0]),
            "e5",
            json!({"clock":{"side":"black","time":"0:04:56"},
                   "elapsed":{"side":"black","time":"0:00:04"},
                   "previousClock":{"side":"white","time":"0:04:59"}}),
        ),
        (
            json!([0, 0, 0]),
            "f3",
            json!({"previousClock":{"side":"black","time":"0:04:56"},
                   "previousElapsed":{"side":"black","time":"0:00:04"}}),
        ),
        (
            json!([0, 1]),
            "c5",
            json!({"previousClock":{"side":"white","time":"0:04:59"}}),
        ),
        (
            json!([0, 1, 0]),
            "f3",
            json!({"clock":{"side":"white","time":"0:04:40"}}),
        ),
        (
            json!([0, 1, 0, 0]),
            "d6",
            json!({"previousClock":{"side":"white","time":"0:04:40"}}),
        ),
        (
            json!([0, 1, 1]),
            "c3",
            json!({"clock":{"side":"white","time":"0:04:30"},
                   "elapsed":{"side":"white","time":"0:00:29"}}),
        ),
        (
            json!([0, 1, 1, 0]),
            "c6",
            json!({"clock":{"side":"black","time":"0:04:20"},
                   "previousClock":{"side":"white","time":"0:04:30"},
                   "previousElapsed":{"side":"white","time":"0:00:29"}}),
        ),
    ] {
        let selected = ask(&mut games, json!({"type":"GoTo","game":1,"place":place}))?;
        assert_eq!(selected["picture"]["place"], place);
        assert_eq!(selected["picture"]["lastMove"]["to"], target);
        assert_eq!(recorded_times(&selected), times, "at {place}");
    }
    let home = ask(&mut games, json!({"type":"GoTo","game":1,"place":[]}))?;
    assert_eq!(recorded_times(&home), json!({}));
    Ok(())
}

#[test]
fn previous_times_follow_new_moves_edits_and_undo_when_black_starts() -> serde_json::Result<()> {
    let mut games = Games::default();
    ask(
        &mut games,
        json!({"type":"OpenPgnText","text":"[SetUp \"1\"]\n[FEN \"4k3/8/8/7p/6P1/8/8/2K5 b - - 0 12\"]\n\n12... hxg4 {[%clk 0:10:00] [%emt 0:00:30]} *"}),
    )?;
    let first = ask(&mut games, json!({"type":"GoTo","game":1,"place":[0]}))?;
    assert_eq!(
        recorded_times(&first),
        json!({"clock":{"side":"black","time":"0:10:00"},
               "elapsed":{"side":"black","time":"0:00:30"}})
    );

    let played = play(&mut games, "c1d2", None)?;
    let untimed = json!({"previousClock":{"side":"black","time":"0:10:00"},
                         "previousElapsed":{"side":"black","time":"0:00:30"}});
    assert_eq!(played["picture"]["place"], json!([0, 0]));
    assert_eq!(recorded_times(&played), untimed);

    let set_clock = |answer: &Value, place: Value, clock: &str| {
        let picture = &answer["picture"];
        json!({"type":"EditMove","game":1,"revision":picture["revision"],
               "editRevision":picture["editRevision"],"place":place,
               "action":{"type":"SetMoveTimes","clock":clock,"elapsed":""}})
    };
    let selected = ask(&mut games, set_clock(&played, json!([0, 0]), "0:09:00"))?;
    let timed = json!({"clock":{"side":"white","time":"0:09:00"},
                       "previousClock":{"side":"black","time":"0:10:00"},
                       "previousElapsed":{"side":"black","time":"0:00:30"}});
    assert_eq!(recorded_times(&selected), timed);

    let parent = ask(&mut games, set_clock(&selected, json!([0]), "0:08:00"))?;
    assert_eq!(parent["picture"]["place"], json!([0, 0]));
    assert_eq!(
        recorded_times(&parent),
        json!({"clock":{"side":"white","time":"0:09:00"},
               "previousClock":{"side":"black","time":"0:08:00"}})
    );

    for times in [timed, untimed] {
        let undone = ask(&mut games, json!({"type":"Undo","game":1}))?;
        assert_eq!(undone["picture"]["place"], json!([0, 0]));
        assert_eq!(recorded_times(&undone), times);
    }
    Ok(())
}

#[test]
fn move_times_typed_without_hours_are_minutes_and_seconds() -> serde_json::Result<()> {
    let mut games = Games::default();
    ask(&mut games, json!({"type":"OpenPgnText","text":"1. e4 *"}))?;
    ask(&mut games, json!({"type":"GoTo","game":1,"place":[0]}))?;
    ask(
        &mut games,
        json!({"type":"EditMove","game":1,"revision":1,"editRevision":0,"place":[0],
               "action":{"type":"SetMoveTimes","clock":"90:00","elapsed":"5:30.25"}}),
    )?;
    let saved = ask(&mut games, json!({"type":"GamePgn","game":1}))?;
    assert_eq!(
        saved["text"],
        "1. e4 {[%clk 1:30:00]} {[%emt 0:05:30.25]} *\n"
    );
    Ok(())
}

#[test]
fn move_times_change_together_and_survive_export_on_the_selected_variation()
-> serde_json::Result<()> {
    let mut games = Games::default();
    ask(
        &mut games,
        json!({"type":"OpenPgnText","text":"1. e4 e5 {[%emt 0:00:10]} (1... c5 {Plan. [%emt later] [%emt 1:19:00][%cal Gc7c5]} {} {[%eval -0.25,18] [%emt 0:02:00]}) *"}),
    )?;
    let select = |game| json!({"type":"GoTo","game":game,"place":[0,1]});
    let selected = ask(&mut games, select(1))?;
    assert_eq!(selected["picture"]["elapsed"]["time"], "1:19:00");
    let edit = |revision, clock: &str, elapsed: &str| {
        json!({"type":"EditMove","game":1,"revision":1,"editRevision":revision,"place":[0,1],
               "action":{"type":"SetMoveTimes","clock":clock,"elapsed":elapsed}})
    };
    for invalid in [
        edit(0, "0:60:00", ""),
        edit(0, "1:27:00", "0:00:60"),
        edit(0, "1:27:00", "5"),
        edit(0, "1:27:00", "5:3"),
        edit(0, "1:27:00", "-5:30"),
    ] {
        assert_picture(&mut games, invalid, &Value::Null)?;
    }
    let edited = ask(&mut games, edit(0, " 1:27:00 ", "0:03:00.50"))?;
    assert_eq!(edited["picture"]["editRevision"], 1);
    assert_picture(&mut games, edit(0, "", ""), &Value::Null)?;
    let saved = ask(&mut games, json!({"type":"GamePgn","game":1}))?;
    assert_eq!(
        saved["text"],
        "1. e4 e5 {[%emt 0:00:10]} (1... c5 {Plan. [%emt later] [%emt 0:03:00.50][%cal Gc7c5]} {} {[%eval -0.25,18] [%emt 0:02:00]} {[%clk 1:27:00]}) *\n"
    );
    ask(
        &mut games,
        json!({"type":"OpenPgnText","text":saved["text"]}),
    )?;
    let reopened = ask(&mut games, select(2))?;
    let cleared = ask(&mut games, edit(1, "1:27:00", ""))?;
    assert!(cleared["picture"].get("elapsed").is_none());
    assert_eq!(cleared["picture"]["clock"]["time"], "1:27:00");
    let remaining = ask(&mut games, json!({"type":"GamePgn","game":1}))?;
    assert_eq!(
        remaining["text"],
        "1. e4 e5 {[%emt 0:00:10]} (1... c5 {Plan. [%emt later] [%cal Gc7c5]} {} {[%eval -0.25,18]} {[%clk 1:27:00]}) *\n"
    );
    let undo = ask(&mut games, json!({"type":"Undo","game":1}))?;
    for answer in [&edited, &reopened, &undo] {
        let picture = &answer["picture"];
        assert_eq!(picture["place"], json!([0, 1]));
        assert_eq!(picture["clock"], json!({"side":"black","time":"1:27:00"}));
        assert_eq!(
            picture["elapsed"],
            json!({"side":"black","time":"0:03:00.50"})
        );
        assert_eq!(
            picture["notation"][1]["variations"][0][0]["commentsAfter"],
            json!(["Plan. [%emt later]"])
        );
    }
    Ok(())
}

#[test]
fn inline_comment_edits_keep_siblings_and_their_hidden_commands() -> serde_json::Result<()> {
    let mut games = Games::default();
    ask(
        &mut games,
        json!({"type":"OpenPgnText","text":"{Chapter} {[%csl Ge4]} {Plan [%cal Ge2e4]} 1. e4 e5 (1... c5 {First} {[%eval +0.21,17]} {Second [%clk 0:12:34]} {Third} 2. Nc3) 2. Nf3 *"}),
    )?;
    let selected = ask(&mut games, json!({"type":"GoTo","game":1,"place":[0,0,0]}))?;
    let edit = |revision: usize, place: &[usize], kind: &str, index: usize, text: &str| {
        json!({"type":"EditMove","game":1,"revision":1,"editRevision":revision,
               "place":place,"action":{"type":kind,"index":index,"text":text}})
    };
    let intro = ask(&mut games, edit(0, &[0], "SetCommentBefore", 1, "Idea"))?;
    assert_eq!(
        intro["picture"]["notation"][0]["commentsBefore"],
        json!(["Chapter", "Idea"])
    );
    for invalid in [
        edit(1, &[0], "SetCommentBefore", 2, "Outside"),
        edit(1, &[], "SetCommentBefore", 0, "Outside"),
        edit(1, &[0, 1], "SetComment", 1, "[%eval -4.00]"),
        edit(0, &[0, 1], "SetComment", 1, "Stale"),
    ] {
        assert_picture(&mut games, invalid, &Value::Null)?;
    }

    let after = ask(&mut games, edit(1, &[0, 1], "SetComment", 1, "Revised"))?;
    let cleared = ask(&mut games, edit(2, &[0, 1], "SetComment", 0, ""))?;
    let undo = ask(&mut games, json!({"type":"Undo","game":1}))?;
    let redo = ask(&mut games, json!({"type":"Redo","game":1}))?;
    for response in [&intro, &after, &cleared, &undo, &redo] {
        assert_eq!(response["picture"]["place"], json!([0, 0, 0]));
        assert_eq!(response["picture"]["fen"], selected["picture"]["fen"]);
        assert_eq!(response["picture"]["revision"], 1);
    }
    for response in [&after, &undo] {
        assert_eq!(
            response["picture"]["notation"][1]["variations"][0][0]["commentsAfter"],
            json!(["First", "Revised", "Third"])
        );
    }
    for response in [&cleared, &redo] {
        assert_eq!(
            response["picture"]["notation"][1]["variations"][0][0]["commentsAfter"],
            json!(["Revised", "Third"])
        );
    }
    let saved = ask(&mut games, json!({"type":"GamePgn","game":1}))?;
    assert_eq!(
        saved["text"],
        "{Chapter} {[%csl Ge4]} {Idea [%cal Ge2e4]} 1. e4 e5 (1... c5 {[%eval +0.21,17]} {Revised [%clk 0:12:34]} {Third} 2. Nc3) 2. Nf3 *\n"
    );
    let reopened = ask(
        &mut games,
        json!({"type":"OpenPgnText","text":saved["text"]}),
    )?;
    assert_eq!(
        reopened["opened"]["picture"]["notation"],
        redo["picture"]["notation"]
    );
    Ok(())
}

#[test]
fn inline_comment_edits_can_target_a_starting_position_without_moves() -> serde_json::Result<()> {
    let mut games = Games::default();
    ask(
        &mut games,
        json!({"type":"OpenPgnText","text":"{Chapter} {[%csl Ge4]} {Plan [%cal Ge2e4]} *"}),
    )?;
    let answer = ask(
        &mut games,
        json!({"type":"EditMove","game":1,"revision":0,"editRevision":0,"place":[],
               "action":{"type":"SetCommentBefore","index":1,"text":"Idea"}}),
    )?;
    assert_eq!(
        answer["picture"]["startComments"],
        json!(["Chapter", "Idea"])
    );
    let saved = ask(&mut games, json!({"type":"GamePgn","game":1}))?;
    assert_eq!(
        saved["text"],
        "{Chapter} {[%csl Ge4]} {Idea [%cal Ge2e4]} *\n"
    );
    Ok(())
}

#[test]
fn comments_on_both_sides_of_an_inactive_move_survive_undo_redo_and_pgn() -> serde_json::Result<()>
{
    let mut games = Games::default();
    ask(
        &mut games,
        json!({"type":"OpenPgnText","text":"1. e4 e5 ({Intro [%cal Ga1a2]} 1... c5 {Sicilian} 2. Nc3) 2. Nf3 *"}),
    )?;
    let selected = ask(&mut games, json!({"type":"GoTo","game":1,"place":[0,0,0]}))?;
    let edit = |revision: usize, place: &[usize], kind: &str, text: &str| {
        json!({"type":"EditMove","game":1,"revision":1,"editRevision":revision,
               "place":place,"action":{"type":kind,"text":text}})
    };
    let intro = ask(&mut games, edit(0, &[0, 1], "SetCommentBefore", "Consider"))?;
    assert_eq!(
        intro["picture"]["notation"][1]["variations"][0][0]["commentsBefore"],
        json!(["Consider"])
    );
    for bad in ["}", "[%clk 0:00:10]", "[%cal Ga1a2]"] {
        assert_picture(
            &mut games,
            edit(1, &[0, 1, 0], "SetCommentBefore", bad),
            &Value::Null,
        )?;
    }
    let before = ask(
        &mut games,
        edit(1, &[0, 1, 0], "SetCommentBefore", "Closed or open?"),
    )?;
    let after = ask(&mut games, edit(2, &[0, 1, 0], "SetComment", "Closed."))?;
    let undo = ask(&mut games, json!({"type":"Undo","game":1}))?;
    assert_eq!(undo["picture"]["notation"], before["picture"]["notation"]);
    let redo = ask(&mut games, json!({"type":"Redo","game":1}))?;
    assert_eq!(redo["picture"]["notation"], after["picture"]["notation"]);
    for response in [&intro, &before, &after, &undo, &redo] {
        assert_eq!(response["picture"]["place"], json!([0, 0, 0]));
        assert_eq!(response["picture"]["fen"], selected["picture"]["fen"]);
        assert_eq!(response["picture"]["revision"], 1);
    }
    let saved = ask(&mut games, json!({"type":"GamePgn","game":1}))?;
    assert_eq!(
        saved["text"],
        "1. e4 e5 ({Consider [%cal Ga1a2]} 1... c5 {Sicilian} {[%zobrist before] Closed or open?} 2. Nc3 {Closed.}) 2. Nf3 *\n"
    );
    let reopened = ask(
        &mut games,
        json!({"type":"OpenPgnText","text":saved["text"]}),
    )?;
    let line = &reopened["opened"]["picture"]["notation"][1]["variations"][0];
    assert_eq!(line[0]["commentsAfter"], json!(["Sicilian"]));
    assert_eq!(line[1]["commentsBefore"], json!(["Closed or open?"]));
    assert_eq!(line[1]["commentsAfter"], json!(["Closed."]));
    assert_eq!(
        reopened["opened"]["picture"]["notation"],
        after["picture"]["notation"]
    );
    Ok(())
}

#[test]
fn commenting_on_a_variation_preserves_the_board_and_recorded_values() -> serde_json::Result<()> {
    let mut games = Games::default();
    ask(
        &mut games,
        json!({"type":"OpenPgnText","text":"1. e4 e5 (1... c5 {Old [%clk 0:12:34]} {[%eval +0.21,17] [%cal Gc7c5]} 2. Nc3) 2. Nf3 *"}),
    )?;
    let selected = ask(&mut games, json!({"type":"GoTo","game":1,"place":[0,0,0]}))?;
    let comment = |revision: usize, text: &str| json!({"type":"EditMove","game":1,"revision":1,"editRevision":revision,"place":[0,1],"action":{"type":"SetComment","text":text}});
    let answer = ask(&mut games, comment(0, " Keep options open. "))?;
    let picture = &answer["picture"];
    assert_eq!(picture["place"], json!([0, 0, 0]));
    assert_eq!(picture["fen"], selected["picture"]["fen"]);
    assert_eq!(picture["revision"], 1);
    assert_eq!(picture["editRevision"], 1);
    assert_eq!(
        picture["notation"][1]["variations"][0][0]["commentsAfter"],
        json!(["Keep options open."])
    );
    assert_eq!(picture["comment"], "");
    assert_picture(&mut games, comment(0, "stale"), &Value::Null)?;
    for invalid in [
        "invalid }",
        "Note [%clk 0:00:01]",
        "[%eval -5.00]",
        "[%cal Ge2e4]",
        "[%csl Rd3]",
    ] {
        assert_picture(&mut games, comment(1, invalid), &Value::Null)?;
    }
    let saved = ask(&mut games, json!({"type":"GamePgn","game":1}))?;
    assert_eq!(
        saved["text"],
        "1. e4 e5 (1... c5 {Keep options open. [%clk 0:12:34] [%eval +0.21,17] [%cal Gc7c5]} 2. Nc3) 2. Nf3 *\n"
    );
    let cleared = ask(&mut games, comment(1, ""))?;
    assert_eq!(
        cleared["picture"]["notation"][1]["variations"][0][0]["commentsAfter"],
        json!([])
    );
    let undo = ask(&mut games, json!({"type":"Undo","game":1}))?;
    assert_eq!(undo["picture"]["place"], json!([0, 0, 0]));
    assert_eq!(
        undo["picture"]["notation"][1]["variations"][0][0]["commentsAfter"],
        json!(["Keep options open."])
    );
    let redo = ask(&mut games, json!({"type":"Redo","game":1}))?;
    assert_eq!(
        redo["picture"]["notation"][1]["variations"][0][0]["commentsAfter"],
        json!([])
    );
    let move_picture = ask(&mut games, json!({"type":"GoTo","game":1,"place":[0,1]}))?;
    assert_eq!(move_picture["picture"]["clock"]["time"], "0:12:34");
    assert_eq!(move_picture["picture"]["evaluation"], "+0.21");
    assert_eq!(
        move_picture["picture"]["arrows"].as_array().unwrap().len(),
        1
    );
    let note = "Try [%idea e4] and [%clk unclear]";
    let mut request = comment(4, note);
    request["revision"] = json!(2);
    let answer = ask(&mut games, request)?;
    assert_eq!(
        answer["picture"]["notation"][1]["variations"][0][0]["commentsAfter"],
        json!([note])
    );
    Ok(())
}

#[test]
fn promoting_another_line_keeps_the_selected_move_and_its_history() -> serde_json::Result<()> {
    let mut games = Games::default();
    ask(
        &mut games,
        json!({"type":"OpenPgnText", "text":"1. e4 e5 (1... c5 $1 $14 2. Nc3) 2. Nf3 *"}),
    )?;
    let selected = ask(&mut games, json!({"type":"GoTo","game":1,"place":[0,0,0]}))?;
    let promoted = ask(
        &mut games,
        json!({"type":"EditMove","game":1,"revision":1,"editRevision":0,
               "place":[0,1,0],"action":{"type":"PromoteVariation"}}),
    )?;
    let sicilian = &selected["picture"]["notation"][1]["variations"][0];
    assert_eq!(sicilian[0]["inVariation"], true);
    assert_eq!(sicilian[0]["hasNextMove"], true);
    assert_eq!(sicilian[0]["moveSymbol"], "!");
    assert_eq!(sicilian[0]["positionSymbol"], "⩲");
    assert_eq!(sicilian[1]["hasNextMove"], false);
    assert_eq!(promoted["picture"]["place"], json!([0, 1, 0]));
    assert_eq!(promoted["picture"]["fen"], selected["picture"]["fen"]);
    assert_eq!(promoted["picture"]["notation"][1]["text"], "c5");
    assert_eq!(promoted["picture"]["editRevision"], 1);
    let undone = ask(&mut games, json!({"type":"Undo","game":1}))?;
    assert_eq!(undone["picture"]["place"], json!([0, 0, 0]));
    assert_eq!(undone["picture"]["notation"][1]["text"], "e5");
    assert_eq!(undone["picture"]["editRevision"], 2);
    let redone = ask(&mut games, json!({"type":"Redo","game":1}))?;
    assert_eq!(redone["picture"]["place"], json!([0, 1, 0]));
    assert_eq!(redone["picture"]["editRevision"], 3);
    Ok(())
}

#[test]
fn move_menu_edits_only_its_target_and_rejects_an_old_picture() -> serde_json::Result<()> {
    let mut games = Games::default();
    ask(
        &mut games,
        json!({"type":"OpenPgnText", "text":"1. e4 e5 (1... c5 2. Nc3) 2. Nf3 *"}),
    )?;
    let selected = ask(&mut games, json!({"type":"GoTo","game":1,"place":[0,0]}))?;
    for (revision, action, symbols) in [
        (
            0,
            json!({"type":"SetMoveSymbol","symbol":"!"}),
            json!(["!"]),
        ),
        (
            1,
            json!({"type":"SetPositionSymbol","symbol":"±"}),
            json!(["!", "±"]),
        ),
        (
            2,
            json!({"type":"SetMoveSymbol","symbol":null}),
            json!(["±"]),
        ),
    ] {
        let answer = ask(
            &mut games,
            json!({"type":"EditMove","game":1,"revision":1,
            "editRevision":revision,"place":[0,1],"action":action}),
        )?;
        let picture = &answer["picture"];
        assert_eq!(picture["revision"], 1);
        assert_eq!(picture["place"], json!([0, 0]));
        assert_eq!(picture["fen"], selected["picture"]["fen"]);
        assert_eq!(
            picture["notation"][1]["variations"][0][0]["symbols"],
            symbols
        );
        assert_eq!(picture["notation"][1]["symbols"], json!([]));
    }
    for (revision, edit_revision, place) in [
        (0, 3, json!([0, 1])),
        (1, 2, json!([0, 1])),
        (1, 3, json!([0, 1, 0, 0])),
        (1, 3, json!([])),
    ] {
        assert_picture(
            &mut games,
            json!({"type":"EditMove","game":1,"revision":revision,"editRevision":edit_revision,
                "place":place,"action":{"type":"DeleteVariation"}}),
            &Value::Null,
        )?;
    }
    assert_picture(
        &mut games,
        json!({"type":"EditMove","game":1,"revision":1,"editRevision":3,
            "place":[0,1,0,0],"action":{"type":"DeleteRest"}}),
        &Value::Null,
    )?;
    let shortened = ask(
        &mut games,
        json!({"type":"EditMove","game":1,"revision":1,
        "editRevision":3,"place":[0,1],"action":{"type":"DeleteRest"}}),
    )?;
    assert_eq!(shortened["picture"]["place"], json!([0, 0]));
    assert_eq!(
        shortened["picture"]["notation"][1]["variations"][0][0]["hasNextMove"],
        false
    );
    assert_eq!(
        ask(&mut games, json!({"type":"GamePgn","game":1}))?["text"],
        "1. e4 e5 (1... c5 $16) 2. Nf3 *\n"
    );
    let deleted = ask(
        &mut games,
        json!({"type":"EditMove","game":1,"revision":1,
        "editRevision":4,"place":[0,1],"action":{"type":"DeleteVariation"}}),
    )?;
    assert_eq!(deleted["picture"]["place"], json!([0, 0]));
    assert_eq!(deleted["picture"]["notation"][1]["variations"], json!([]));
    Ok(())
}

#[test]
fn variation_edits_return_the_new_notation_and_place() -> serde_json::Result<()> {
    let mut games = Games::default();
    play_line(&mut games, "e2e4 e7e5")?;
    ask(&mut games, json!({"type": "GoTo", "game": 1, "place": [0]}))?;
    play(&mut games, "c7c5", None)?;

    let mut after_first_move = after_e4();
    after_first_move["revision"] = json!(5);
    after_first_move["editRevision"] = json!(4);
    after_first_move["hasNextMove"] = json!(true);
    after_first_move["notation"] = json!(main_line("e4 e5"));
    assert_picture(
        &mut games,
        json!({"type": "DeleteVariation", "game": 1}),
        &after_first_move,
    )?;
    let mut variation = after_c5_in_variation();
    variation["revision"] = json!(6);
    variation["editRevision"] = json!(5);
    variation["canRedo"] = json!(true);
    assert_picture(&mut games, json!({"type": "Undo", "game": 1}), &variation)?;

    let mut promoted = after_c5_in_variation();
    promoted["revision"] = json!(7);
    promoted["editRevision"] = json!(6);
    promoted["inVariation"] = json!(false);
    promoted["place"] = json!([0, 0]);
    promoted["notation"] = json!(main_line("e4 c5"));
    promoted["notation"][1]["variations"] = json!([[{
        "place": [0, 1], "number": 1, "side": "black", "text": "e5",
        "inVariation": true, "hasNextMove": false, "moveSymbol": null, "positionSymbol": null,
        "commentsBefore": [], "commentsAfter": [], "symbols": [], "variations": []
    }]]);
    assert_picture(
        &mut games,
        json!({"type": "PromoteVariation", "game": 1}),
        &promoted,
    )?;

    after_first_move["revision"] = json!(8);
    after_first_move["editRevision"] = json!(6);
    after_first_move["notation"] = promoted["notation"].clone();
    assert_picture(
        &mut games,
        json!({"type": "GoTo", "game": 1, "place": [0]}),
        &after_first_move,
    )?;
    let mut shortened = after_e4();
    shortened["revision"] = json!(8);
    shortened["editRevision"] = json!(7);
    for kind in ["DeleteRest", "DeleteVariation"] {
        assert_picture(&mut games, json!({"type": kind, "game": 1}), &shortened)?;
    }
    Ok(())
}

#[test]
fn setting_a_start_position_reports_the_board_or_the_refusal() -> serde_json::Result<()> {
    let mut games = Games::default();
    play_line(&mut games, "e2e4")?;
    let fen = "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1";
    let mut setup = start_picture();
    setup["revision"] = json!(2);
    setup["editRevision"] = json!(2);
    setup["fen"] = json!(fen);
    setup["tablebaseUnavailableReason"] = Value::Null;
    setup["legalMoves"] = json!(legal_moves("e1d1 e1d2 e1f1 e1f2 e2e3 e2e4"));
    setup["canUndo"] = json!(true);
    setup["tags"] = json!([{"name": "SetUp", "value": "1"}, {"name": "FEN", "value": fen}]);
    setup["unsaved"] = json!(true);
    assert_eq!(
        ask(
            &mut games,
            json!({"type": "SetStartPosition", "game": 1, "fen": fen})
        )?,
        json!({"type": "SetStartPosition", "change": {"picture": setup, "refused": false}})
    );

    for invalid in [
        "4k3/8/8/8/8/8/4P3/8 w - - 0 1",
        "4k3/8/8/8/8/8/4P3/3KK3 w - - 0 1",
        "4k3/8/8/8/8/8/4R3/4K3 w - - 0 1",
        "4k3/8/8/8/8/8/8/P3K3 w - - 0 1",
        "this is not FEN",
        "rbbqnknr/pppppppp/8/8/8/8/PPPPPPPP/RBBQNKNR w HAha - 0 1",
    ] {
        assert_eq!(
            ask(
                &mut games,
                json!({"type": "SetStartPosition", "game": 1, "fen": invalid})
            )?,
            json!({"type": "SetStartPosition", "change": {"picture": setup, "refused": true}}),
            "{invalid}"
        );
    }
    let mut restored = after_e4();
    restored["revision"] = json!(3);
    restored["editRevision"] = json!(3);
    restored["canRedo"] = json!(true);
    assert_picture(&mut games, json!({"type": "Undo", "game": 1}), &restored)
}

#[test]
fn opening_pgn_text_gives_the_first_game_and_export_keeps_its_variation() -> serde_json::Result<()>
{
    let mut games = Games::default();
    ask(&mut games, json!({"type": "NewGame"}))?;
    assert_eq!(
        ask(&mut games, json!({"type": "OpenPgnText", "text": ""}))?,
        json!({"type": "OpenPgnText", "opened": null, "further": 0})
    );
    let first = "[White \"Alpha\"]\n\n1. e4 e5 (1... c5) 2. Nf3 *\n";
    let source = format!("{first}\n[White \"Beta\"]\n\n1. d4 *");
    let mut imported = start_picture();
    imported["hasNextMove"] = json!(true);
    imported["tags"] = json!([{"name": "White", "value": "Alpha"}]);
    imported["canSaveCopy"] = json!(true);
    imported["notation"] = json!(main_line("e4 e5 Nf3"));
    imported["notation"][1]["variations"] = json!([[{
        "place": [0, 1], "number": 1, "side": "black", "text": "c5",
        "inVariation": true, "hasNextMove": false, "moveSymbol": null, "positionSymbol": null,
        "commentsBefore": [], "commentsAfter": [], "symbols": [], "variations": []
    }]]);
    assert_eq!(
        ask(&mut games, json!({"type": "OpenPgnText", "text": source}))?,
        json!({"type": "OpenPgnText", "opened": {"game": 2, "picture": imported, "problem": null}, "further": 1})
    );
    assert_eq!(
        ask(&mut games, json!({"type": "GamePgn", "game": 2}))?,
        json!({"type": "GamePgn", "text": first})
    );
    assert_eq!(
        ask(&mut games, json!({"type": "NewGame"}))?,
        json!({"type": "NewGame", "game": 3, "picture": start_picture()})
    );

    ask(&mut games, json!({"type": "CloseGame", "game": 2}))?;
    assert_eq!(
        ask(
            &mut games,
            json!({"type": "SetStartPosition", "game": 2, "fen": "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"})
        )?,
        json!({"type": "SetStartPosition", "change": null})
    );
    assert_eq!(
        ask(&mut games, json!({"type": "GamePgn", "game": 2}))?,
        json!({"type": "GamePgn", "text": null})
    );
    Ok(())
}

#[test]
fn opening_pgn_text_reports_the_first_problem_and_keeps_the_moves_before_it()
-> serde_json::Result<()> {
    for (source, moves, problem) in [
        (
            "1. e4 e5 2. Ke3 Nc6 *",
            "e4 e5",
            "illegal move \"Ke3\" at White's move 2, 2 moves kept",
        ),
        (
            "1. e4 Ke6 *",
            "e4",
            "illegal move \"Ke6\" at Black's move 1, 1 move kept",
        ),
    ] {
        let mut picture = start_picture();
        picture["hasNextMove"] = json!(true);
        picture["notation"] = json!(main_line(moves));
        picture["canSaveCopy"] = json!(true);
        assert_eq!(
            ask(
                &mut Games::default(),
                json!({"type": "OpenPgnText", "text": source})
            )?,
            json!({"type": "OpenPgnText", "opened": {"game": 1, "picture": picture, "problem": problem}, "further": 0})
        );
    }
    Ok(())
}

#[test]
fn exporting_an_open_game_reports_a_writer_error() -> serde_json::Result<()> {
    let mut games = Games::default();
    let tags = json!([{"name": "FEN", "value": "broken"}]);
    let mut picture = start_picture();
    picture["tags"] = tags.clone();
    picture["canSaveCopy"] = json!(true);
    assert_eq!(
        ask(
            &mut games,
            json!({"type": "OpenPgnText", "text": "[FEN \"broken\"]\n\n*"})
        )?,
        json!({"type": "OpenPgnText", "opened": {
            "game": 1, "picture": picture, "problem": "FEN tag is not a legal position, 0 moves kept"
        }, "further": 0})
    );
    let mut played = after_e4();
    played["tags"] = tags;
    played["canSaveCopy"] = json!(true);
    assert_eq!(
        play(&mut games, "e2e4", None)?,
        json!({"type": "PlayMove", "picture": played})
    );
    assert_eq!(
        ask(&mut games, json!({"type": "GamePgn", "game": 1}))?,
        json!({"type": "GamePgn", "error": "invalid FEN would discard the move text"})
    );
    Ok(())
}

#[test]
fn opening_pgn_text_keeps_castling_from_a_nonstandard_start() -> serde_json::Result<()> {
    let pgn = "[FEN \"rbbqnknr/pppppppp/8/8/8/8/PPPPPPPP/RBBQNKNR w HAha - 0 1\"]\n\n1. Nh3 Nh6 2. O-O e6 *\n";
    let mut games = Games::default();
    ask(&mut games, json!({"type": "OpenPgnText", "text": pgn}))?;
    assert_eq!(
        ask(&mut games, json!({"type": "GamePgn", "game": 1}))?,
        json!({"type": "GamePgn", "text": pgn})
    );
    Ok(())
}

#[test]
fn describing_position_text_preserves_all_six_fields() -> serde_json::Result<()> {
    assert_eq!(
        ask(
            &mut Games::default(),
            json!({"type": "DescribePosition", "input": {
                "type": "Fen", "fen": "r3k2r/8/8/4pP2/8/8/8/R3K2R w Kq e6 9 12"
            }})
        )?,
        json!({"type": "DescribePosition", "draft": {
            "fen": "r3k2r/8/8/4pP2/8/8/8/R3K2R w Kq e6 9 12",
            "fields": {"pieces": "r3k2r/8/8/4pP2/8/8/8/R3K2R", "turn": "white",
                "whiteShort": true, "whiteLong": false,
                "blackShort": false, "blackLong": true, "enPassant": "e6"}
        }})
    );
    Ok(())
}

#[test]
fn describing_position_fields_supplies_the_move_counters() -> serde_json::Result<()> {
    assert_eq!(
        ask(
            &mut Games::default(),
            json!({"type": "DescribePosition", "input": {
                "type": "Fields", "fields": {"pieces": "r3k2r/8/8/8/8/8/8/R3K2R", "turn": "black",
                    "whiteShort": false, "whiteLong": true,
                    "blackShort": true, "blackLong": false, "enPassant": null}
            }})
        )?,
        json!({"type": "DescribePosition", "draft": {
            "fen": "r3k2r/8/8/8/8/8/8/R3K2R b Qk - 0 1",
            "fields": {"pieces": "r3k2r/8/8/8/8/8/8/R3K2R", "turn": "black",
                "whiteShort": false, "whiteLong": true,
                "blackShort": true, "blackLong": false, "enPassant": null}
        }})
    );
    Ok(())
}

#[test]
fn describing_position_keeps_an_unfinished_position_from_text_or_fields() -> serde_json::Result<()>
{
    for input in [
        json!({"type": "Fen", "fen": "8/8/8/8/8/8/8/8 w KQkq a4 0 1"}),
        json!({"type": "Fields", "fields": {"pieces": "8/8/8/8/8/8/8/8", "turn": "white",
            "whiteShort": true, "whiteLong": true,
            "blackShort": true, "blackLong": true, "enPassant": "a4"}}),
    ] {
        assert_eq!(
            ask(
                &mut Games::default(),
                json!({"type": "DescribePosition", "input": input})
            )?,
            json!({"type": "DescribePosition", "draft": {
                "fen": "8/8/8/8/8/8/8/8 w KQkq a4 0 1",
                "fields": {"pieces": "8/8/8/8/8/8/8/8", "turn": "white",
                    "whiteShort": true, "whiteLong": true,
                    "blackShort": true, "blackLong": true, "enPassant": "a4"}
            }})
        );
    }
    Ok(())
}

#[test]
fn describing_position_returns_no_draft_for_malformed_input() -> serde_json::Result<()> {
    for fen in [
        "",
        "8/8/8/8/8/8/8 w - - 0 1",
        "8/8/8/8/8/8/8/7Kp w - - 0 1",
        "8/8/8/8/8/8/8/7X w - - 0 1",
        "8/8/8/8/8/8/8/8 w KK - 0 1",
        "8/8/8/8/8/8/8/8 black - - 0 1",
        "8/8/8/8/8/8/8/8 w - i4 0 1",
        "8/8/8/8/8/8/8/8 w - - 0",
        "8/8/8/8/8/8/8/8 w - - -1 1",
        "8/8/8/8/8/8/8/8 w - - 0 0",
    ] {
        assert_eq!(
            ask(
                &mut Games::default(),
                json!({"type": "DescribePosition", "input": {"type": "Fen", "fen": fen}})
            )?,
            json!({"type": "DescribePosition", "draft": null}),
            "{fen}"
        );
    }
    for (pieces, en_passant) in [("8/8", None), ("8/8/8/8/8/8/8/8", Some("i4"))] {
        assert_eq!(
            ask(
                &mut Games::default(),
                json!({"type": "DescribePosition", "input": {"type": "Fields", "fields": {
                    "pieces": pieces, "turn": "white", "whiteShort": false, "whiteLong": false,
                    "blackShort": false, "blackLong": false, "enPassant": en_passant
                }}})
            )?,
            json!({"type": "DescribePosition", "draft": null})
        );
    }
    Ok(())
}
