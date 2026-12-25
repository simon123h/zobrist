use std::ffi::OsString;
use std::fs;
use std::thread;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt as _;

use super::analyses::{LIST, save};
use super::{NF3, Preview, START, access_code, router};
use crate::analyses::GAMES;

const EDITOR: &str = "/api/analysis-editor";
const REFERENCE: &str = "1. e4 e5 2. Nf3 Nc6 *";
const PETROV: &str = "1. e4 e5 2. Nf3 Nc6 (2... Nf6 {Petrov [%cal Gg8f6]}) *";

fn request(code: &str, body: String) -> Request<Body> {
    Request::post(EDITOR)
        .header(header::AUTHORIZATION, format!("Bearer {code}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body))
        .unwrap()
}

fn files(preview: &Preview) -> Vec<OsString> {
    let mut names: Vec<_> = fs::read_dir(preview.directory.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    names.sort();
    names
}

impl Preview {
    async fn edit(&self, pgn: &str, place: &Value, action: &Value) -> Value {
        let body = json!({"pgn":pgn, "place":place, "action":action});
        self.api(request(&self.alice, body.to_string()), StatusCode::OK)
            .await
    }

    // The refusal status is not specified. The second send checks the error envelope with
    // whatever client error the first one returned.
    async fn refuse(&self, body: String) {
        let start: String = body.chars().take(120).collect();
        let first = request(&self.alice, body.clone());
        let status = self.app.clone().oneshot(first).await.unwrap().status();
        assert!(
            status.is_client_error() && status != StatusCode::UNAUTHORIZED,
            "{status} for {start}"
        );
        self.api(request(&self.alice, body), status).await;
    }
}

#[tokio::test]
async fn selecting_a_move_requires_an_account_and_keeps_the_pgn_bytes() {
    let preview = Preview::new();
    let nf3 = json!([0, 0, 0]);
    let select = json!({"type":"Select"});
    let body = json!({"pgn":REFERENCE, "place":nf3, "action":select}).to_string();
    let anonymous = Request::post(EDITOR)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.clone()))
        .unwrap();
    preview.api(anonymous, StatusCode::UNAUTHORIZED).await;
    preview
        .api(request(&access_code(), body), StatusCode::UNAUTHORIZED)
        .await;

    let answer = preview.edit(REFERENCE, &nf3, &select).await;
    assert_eq!(answer["pgn"], REFERENCE);
    let picture = &answer["picture"];
    assert_eq!(picture["place"], nf3);
    assert_eq!(picture["fen"], NF3);
    assert_eq!(picture["turn"], "black");
    assert_eq!(picture["lastMove"], json!({"from":"g1", "to":"f3"}));
    assert_eq!(
        picture["opening"],
        json!({"code":"C40", "name":"King's Knight Opening"})
    );
    assert_eq!(picture["hasNextMove"], true);
    assert_eq!(picture["inVariation"], false);
    let notation = picture["notation"].as_array().unwrap();
    assert_eq!(notation.len(), 4);
    assert_eq!(notation[2]["text"], "Nf3");
    assert_eq!(notation[2]["place"], nf3);
    assert!(
        picture["legalMoves"]
            .as_array()
            .unwrap()
            .contains(&json!({"from":"g8", "to":"f6", "promotion":false}))
    );
}

#[tokio::test]
async fn a_novelty_shows_as_n_behind_the_signs_of_the_move_and_the_position() {
    let preview = Preview::new();
    let pgn = "1. e4 $146 $7 $10 $1 $16 $3 $13 $2 $14 $4 $15 $5 $17 $6 $18 $19 $36 e5 $146 *";
    let answer = preview
        .edit(pgn, &json!([0]), &json!({"type":"Select"}))
        .await;
    assert_eq!(answer["pgn"], pgn);
    let notation = &answer["picture"]["notation"];
    assert_eq!(
        notation[0]["symbols"],
        json!([
            "!", "!!", "?", "??", "!?", "?!", "=", "±", "∞", "⩲", "⩱", "∓", "+-", "-+", "N", "$7",
            "$36"
        ])
    );
    assert_eq!(notation[1]["symbols"], json!(["N"]));
}

#[tokio::test]
async fn a_new_variation_keeps_its_comment_and_arrow_after_saving_and_reopening() {
    let mut preview = Preview::new();
    let game = "/api/collections/club/games/2";
    let reference = preview.get(game, &preview.alice, StatusCode::OK).await;
    let draft = json!({"title":"Open game", "pgn":REFERENCE});
    let created = preview
        .api(save(LIST, &preview.alice, &draft), StatusCode::OK)
        .await;
    let uri = format!("{LIST}/{}", created["id"].as_str().unwrap());
    let nf6 = json!([0, 0, 0, 1]);
    let arrows = json!([{"color":"green", "from":"g8", "to":"f6"}]);

    let play = json!({"type":"Play", "uci":"g8f6"});
    let played = preview.edit(REFERENCE, &json!([0, 0, 0]), &play).await;
    assert_eq!(played["picture"]["place"], nf6);
    assert_eq!(played["picture"]["inVariation"], true);
    let reply = &played["picture"]["notation"][3];
    assert_eq!(reply["text"], "Nc6");
    assert_eq!(reply["place"], json!([0, 0, 0, 0]));
    assert_eq!(reply["variations"][0][0]["text"], "Nf6");
    assert_eq!(reply["variations"][0][0]["place"], nf6);

    let comment = json!({"type":"SetComment", "text":"Petrov"});
    let commented = preview
        .edit(played["pgn"].as_str().unwrap(), &nf6, &comment)
        .await;
    assert_eq!(commented["picture"]["comment"], "Petrov");
    let shapes = json!({"type":"SetShapes", "arrows":arrows, "squares":[]});
    let marked = preview
        .edit(commented["pgn"].as_str().unwrap(), &nf6, &shapes)
        .await;
    assert_eq!(marked["picture"]["place"], nf6);
    assert_eq!(marked["picture"]["comment"], "Petrov");
    assert_eq!(marked["picture"]["arrows"], arrows);
    let edited = marked["pgn"].as_str().unwrap();
    // Only Select promises the input bytes. An edit may end the rewritten PGN with a line break.
    assert_eq!(edited.trim_end(), PETROV);

    let update = json!({"title":"Petrov", "pgn":edited, "version":1});
    preview
        .api(save(&uri, &preview.alice, &update), StatusCode::OK)
        .await;
    preview.app = router(&preview.directory.path().join("config.json"), None).unwrap();
    let reopened = preview.get(&uri, &preview.alice, StatusCode::OK).await;
    assert_eq!(reopened["version"], 2);
    assert_eq!(reopened["pgn"], edited);
    let pgn = reopened["pgn"].as_str().unwrap();
    let select = json!({"type":"Select"});
    let variation = preview.edit(pgn, &nf6, &select).await;
    assert_eq!(variation["pgn"], edited);
    assert_eq!(variation["picture"]["turn"], "white");
    assert_eq!(
        variation["picture"]["lastMove"],
        json!({"from":"g8", "to":"f6"})
    );
    assert_eq!(variation["picture"]["comment"], "Petrov");
    assert_eq!(variation["picture"]["arrows"], arrows);
    assert_eq!(variation["picture"]["squares"], json!([]));
    let main = preview.edit(pgn, &json!([0, 0, 0, 0]), &select).await;
    assert_eq!(main["picture"]["lastMove"], json!({"from":"b8", "to":"c6"}));
    assert_eq!(main["picture"]["inVariation"], false);
    assert_eq!(main["picture"]["comment"], "");
    assert_eq!(main["picture"]["arrows"], json!([]));

    let original = preview
        .get(&format!("{uri}/versions/1"), &preview.alice, StatusCode::OK)
        .await;
    assert_eq!(original["pgn"], REFERENCE);
    assert_eq!(
        preview.get(game, &preview.alice, StatusCode::OK).await,
        reference
    );
}

#[tokio::test]
async fn a_variation_can_be_promoted_or_deleted_and_a_line_cut_short() {
    let preview = Preview::new();
    for (place, action, pgn, selected) in [
        (
            json!([0, 0, 0, 1]),
            "PromoteVariation",
            "1. e4 e5 2. Nf3 Nf6 {Petrov [%cal Gg8f6]} (2... Nc6) *",
            json!([0, 0, 0, 0]),
        ),
        (
            json!([0, 0, 0, 1]),
            "DeleteVariation",
            REFERENCE,
            json!([0, 0, 0]),
        ),
        (
            json!([0, 0, 0]),
            "DeleteRest",
            "1. e4 e5 2. Nf3 *",
            json!([0, 0, 0]),
        ),
    ] {
        let answer = preview.edit(PETROV, &place, &json!({"type":action})).await;
        assert_eq!(answer["pgn"].as_str().unwrap().trim_end(), pgn, "{action}");
        assert_eq!(answer["picture"]["place"], selected, "{action}");
    }
}

#[tokio::test]
async fn refused_requests_return_a_client_error_and_write_nothing() {
    let preview = Preview::new();
    let before = files(&preview);
    let nf3 = json!([0, 0, 0]);
    let select = json!({"type":"Select"});
    let at = |place: &Value, action: Value| {
        json!({"pgn":REFERENCE, "place":place, "action":action}).to_string()
    };
    let open = |pgn: &str| json!({"pgn":pgn, "place":[], "action":select}).to_string();
    let comments = format!("{{{}}} ", "x".repeat(1_000_000)).repeat(6);
    for body in [
        at(&nf3, json!({"type":"Play", "uci":"g8g6"})),
        at(&nf3, json!({"type":"Play", "uci":"knight"})),
        at(&nf3, json!({"type":"Play"})),
        at(&nf3, json!({"type":"SetComment"})),
        at(&nf3, json!({"type":"SetComment", "text":"}"})),
        at(
            &nf3,
            json!({"type":"SetShapes", "arrows":[{"color":"green", "from":"g8", "to":"z9"}], "squares":[]}),
        ),
        at(
            &nf3,
            json!({"type":"SetShapes", "arrows":[], "squares":[{"color":"purple", "square":"f6"}]}),
        ),
        at(&nf3, json!({"type":"Castle"})),
        at(&nf3, json!({})),
        at(&json!([0, 0, 0, 0, 0]), select.clone()),
        at(&json!([0, 1]), select.clone()),
        at(
            &json!([0, 1]),
            json!({"type":"SetComment", "text":"Petrov"}),
        ),
        at(&json!([-1]), select.clone()),
        at(&json!("0,0,0"), select.clone()),
        open(""),
        open("1. e5 *"),
        open("1. e4 *\n\n1. d4 *"),
        open(&format!("{comments}*")),
        json!({"pgn":REFERENCE}).to_string(),
        "{".to_owned(),
    ] {
        preview.refuse(body).await;
    }
    let accepted = preview.edit(REFERENCE, &nf3, &select).await;
    assert_eq!(accepted["pgn"], REFERENCE);
    assert_eq!(
        preview.get(LIST, &preview.alice, StatusCode::OK).await,
        json!({"items":[]})
    );
    assert_eq!(files(&preview), before);
}

#[tokio::test]
async fn an_empty_game_can_be_opened_and_started_without_writing_a_file() {
    let preview = Preview::new();
    let before = files(&preview);
    let start = json!([]);
    let opened = preview.edit("*", &start, &json!({"type":"Select"})).await;
    assert_eq!(opened["pgn"], "*");
    let picture = &opened["picture"];
    for (field, expected) in [
        ("place", json!([])),
        ("tags", json!([])),
        ("result", json!("unknown")),
        ("fen", json!(START)),
        ("turn", json!("white")),
        ("inCheck", json!(false)),
        ("comment", json!("")),
        ("startComments", json!([])),
        ("notation", json!([])),
        ("inVariation", json!(false)),
        ("hasNextMove", json!(false)),
        ("lastMove", Value::Null),
        ("moveSymbol", Value::Null),
        ("positionSymbol", Value::Null),
        ("squares", json!([])),
        ("arrows", json!([])),
    ] {
        assert_eq!(picture.get(field), Some(&expected), "{field}");
    }
    assert_eq!(picture["legalMoves"].as_array().unwrap().len(), 20);

    let play = json!({"type":"Play", "uci":"e2e4"});
    let played = preview.edit("*", &start, &play).await;
    assert_eq!(played["pgn"].as_str().unwrap().trim_end(), "1. e4 *");
    assert_eq!(played["picture"]["place"], json!([0]));
    assert_eq!(
        played["picture"]["fen"],
        "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"
    );
    assert_eq!(played["picture"]["notation"][0]["text"], "e4");
    assert_eq!(played["picture"]["hasNextMove"], false);
    assert_eq!(files(&preview), before);
}

#[tokio::test]
async fn a_refused_comment_says_what_to_change() {
    let preview = Preview::new();
    let too_long = "x".repeat(1024 * 1024 + 1);
    for (text, message) in [
        (
            "Better is {5. d4}",
            "Your comment contains }, which PGN cannot store. Remove it to go on.",
        ),
        (
            &too_long,
            "Your comment is too long or contains text that PGN cannot store. Change it to go on.",
        ),
    ] {
        let body =
            json!({"pgn":REFERENCE, "place":[0], "action":{"type":"SetComment", "text":text}});
        let refused = preview
            .api(
                request(&preview.alice, body.to_string()),
                StatusCode::UNPROCESSABLE_ENTITY,
            )
            .await;
        assert_eq!(refused, json!({"error":message}));
    }
}

#[tokio::test]
async fn edits_leave_room_for_the_analysis_title_without_blocking_selection() {
    let preview = Preview::new();
    let comment = "x".repeat(1_048_552);
    let pgn = format!("1. e4 {{{comment}}} e5 {{{comment}}} *");
    let place = json!([0, 0]);
    let select = json!({"pgn":pgn,"place":place,"action":{"type":"Select"}});
    let response = preview
        .app
        .clone()
        .oneshot(request(&preview.alice, select.to_string()))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(response.into_body(), 8_000_000)
        .await
        .unwrap();
    let selected: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(selected["pgn"].as_str(), Some(pgn.as_str()));
    let play = json!({"pgn":pgn,"place":place,"action":{"type":"Play","uci":"g1f3"}});
    preview
        .api(
            request(&preview.alice, play.to_string()),
            StatusCode::PAYLOAD_TOO_LARGE,
        )
        .await;
}

#[tokio::test]
async fn the_editor_refuses_a_game_that_is_too_long_to_save() {
    let preview = Preview::new();
    let body = |plies: usize| {
        json!({"pgn":format!("{}*", "-- ".repeat(plies)), "place":[], "action":{"type":"Select"}})
            .to_string()
    };
    // A game within the limit can still have an answer that is too large.
    for (plies, status) in [
        (50_000, StatusCode::PAYLOAD_TOO_LARGE),
        (50_001, StatusCode::UNPROCESSABLE_ENTITY),
    ] {
        preview
            .api(request(&preview.alice, body(plies)), status)
            .await;
    }
}

#[tokio::test]
async fn at_most_four_games_are_read_at_a_time() {
    let preview = Preview::new();
    let edit = json!({"pgn":REFERENCE, "place":[], "action":{"type":"Select"}}).to_string();
    let draft = json!({"title":"Open game", "pgn":REFERENCE});
    let places = GAMES.acquire_many(4).await.unwrap();
    assert_eq!(GAMES.available_permits(), 0);
    let waiting = [
        request(&preview.alice, edit),
        save(LIST, &preview.alice, &draft),
    ]
    .map(|request| tokio::spawn(preview.app.clone().oneshot(request)));
    // Without the limit both answers take a few milliseconds.
    tokio::task::spawn_blocking(|| thread::sleep(Duration::from_millis(300)))
        .await
        .unwrap();
    for answer in &waiting {
        assert!(!answer.is_finished());
    }
    drop(places);
    for answer in waiting {
        assert_eq!(answer.await.unwrap().unwrap().status(), StatusCode::OK);
    }
}
