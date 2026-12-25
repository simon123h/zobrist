//! The saved games that the web client shows on the page Files.

use serde_json::{Value, json};
use zobrist_browser::saved_game;

#[test]
fn a_saved_game_has_its_tags_its_notation_and_a_position_after_each_move() {
    let pgn = "[White \"Ada\"]\n[Black \"Ben\"]\n\n1. e4 {Centre [%csl Gd5]} (1. d4) e5 1-0";
    let answer: Value = serde_json::from_str(&saved_game(pgn).unwrap()).unwrap();
    assert_eq!(answer["game"]["number"], 1);
    assert_eq!(answer["game"]["result"], "whiteWin");
    assert_eq!(
        answer["game"]["tags"],
        json!([{"name":"White","value":"Ada"},{"name":"Black","value":"Ben"}])
    );
    assert_eq!(
        answer["game"]["notation"][0]["commentsAfter"],
        json!(["Centre"])
    );
    let positions = answer["positions"].as_array().unwrap();
    let places: Vec<_> = positions
        .iter()
        .map(|position| &position["place"])
        .collect();
    assert_eq!(json!(places), json!([[], [0], [1], [0, 0]]));
    assert_eq!(
        positions[1],
        json!({
            "place": [0],
            "fen": "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
            "lastMove": {"from":"e2","to":"e4"},
            "squares": [{"color":"green","square":"d5"}],
            "arrows": []
        })
    );
}

#[test]
fn a_text_that_is_not_one_complete_game_is_refused() {
    for pgn in ["", "1. e4 e4 *", "1. e4 *\n\n1. d4 *"] {
        assert_eq!(
            saved_game(pgn),
            Err("This is not one complete PGN game.".to_owned()),
            "{pgn}"
        );
    }
}

#[test]
fn a_game_that_no_board_can_open_is_refused_before_it_fills_the_memory() {
    let line = "Nf3 Nf6 Ng1 Ng8 ".repeat(1_250);
    assert_eq!(
        saved_game(&format!("{line}*")).map(|answer| answer.len()),
        Err("This game is too large for Zobrist in the browser.".to_owned())
    );
}
