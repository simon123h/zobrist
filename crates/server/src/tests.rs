mod activity;
mod analyses;
mod diagnostics;
mod downloads;
mod editor;
#[cfg(unix)]
mod engine;
mod feedback;
mod invitations;
mod log;
mod mail;
mod plans;
mod puzzles;
mod reports;
mod storage;
mod tiers;
mod training;
mod workos;

use std::fs;
use std::path::Path;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use clap::Parser;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use shakmaty::{Chess, Outcome};
use tempfile::TempDir;
use tower::ServiceExt;
use zobrist_core::game::{GameBuilder, Tag};
use zobrist_store::DatabaseWriter;

use crate::reports::Reports;

fn arguments(config: &Path, options: &[&str]) -> crate::Arguments {
    crate::Arguments::try_parse_from(
        ["zobrist-server", "--config", config.to_str().unwrap()]
            .into_iter()
            .chain(options.iter().copied()),
    )
    .unwrap()
}

fn router(config: &Path, web: Option<&Path>) -> Result<Router, Box<dyn std::error::Error>> {
    let mut settings = arguments(config, &["--port", "8134"]);
    settings.web = web.map(Path::to_owned);
    crate::router(&settings, Reports::default(), workos::exchange)
}

const START: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const E4: &str = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1";
const E5: &str = "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2";
const NF3: &str = "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2";

fn access_code() -> String {
    let mut random = [0; 32];
    getrandom::fill(&mut random).unwrap();
    hex::encode(random)
}

fn library(directory: &Path) -> (String, String) {
    let mut club = DatabaseWriter::create(&directory.join("club.zobrist")).unwrap();
    let mut other = GameBuilder::new(Vec::new(), Chess::default());
    other.play("d4".parse().unwrap()).unwrap();
    let game = other.finish(Outcome::Unknown);
    club.push(&game).unwrap();
    let tags = [
        ("White", "Ada"),
        ("Black", "Bob"),
        ("Event", "Club"),
        ("Date", "2026.??.??"),
    ]
    .map(|(name, value)| Tag {
        name: name.into(),
        value: value.into(),
    });
    let mut line = GameBuilder::new(tags.to_vec(), Chess::default());
    for san in ["e4", "e5", "Nf3"] {
        line.play(san.parse().unwrap()).unwrap();
    }
    club.push(&line.finish("1-0".parse().unwrap())).unwrap();
    club.finish().unwrap();

    let mut archive = DatabaseWriter::create(&directory.join("archive.zobrist")).unwrap();
    for _ in 0..101 {
        archive.push(&game).unwrap();
    }
    archive.finish().unwrap();

    let alice = access_code();
    let bob = access_code();
    let config = json!({
        "collections": [
            {"id":"club", "name":"Club games", "path":"club.zobrist"},
            {"id":"archive", "name":"Archive", "path":directory.join("archive.zobrist")}
        ],
        "users": [
            {"id":"alice", "name":"Alice", "codeSha256":hex::encode(Sha256::digest(&alice)), "collections":["club"]},
            {"id":"bob", "name":"Bob", "codeSha256":hex::encode(Sha256::digest(&bob)), "collections":["archive"]}
        ]
    });
    fs::write(directory.join("config.json"), config.to_string()).unwrap();
    (alice, bob)
}

struct Preview {
    app: Router,
    alice: String,
    bob: String,
    directory: TempDir,
}

impl Preview {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let (alice, bob) = library(directory.path());
        let app = router(&directory.path().join("config.json"), None).unwrap();
        Self {
            app,
            alice,
            bob,
            directory,
        }
    }

    async fn api(&self, request: Request<Body>, status: StatusCode) -> Value {
        let response = self.app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert!(
            !response
                .headers()
                .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN)
        );
        let body = to_bytes(response.into_body(), 100_000).await.unwrap();
        let value: Value = serde_json::from_slice(&body).unwrap();
        if status.is_client_error() {
            assert_eq!(value.as_object().unwrap().len(), 1);
            assert_ne!(value["error"].as_str().unwrap(), "");
        }
        value
    }

    async fn get(&self, uri: &str, code: &str, status: StatusCode) -> Value {
        let request = Request::get(uri)
            .header(header::AUTHORIZATION, format!("Bearer {code}"))
            .body(Body::empty())
            .unwrap();
        self.api(request, status).await
    }
}

#[tokio::test]
async fn every_api_route_requires_one_valid_bearer_header() {
    let preview = Preview::new();
    for uri in [
        "/api",
        "/api/",
        "/api/unknown",
        "/api/me",
        "/api/collections/club/position?page=0",
        "/api/collections/club/games/1",
        "/api/collections/club/download",
        &format!("/api/me?code={}", preview.alice),
    ] {
        let request = Request::get(uri).body(Body::empty()).unwrap();
        preview.api(request, StatusCode::UNAUTHORIZED).await;
    }
    preview
        .get("/api/me", &access_code(), StatusCode::UNAUTHORIZED)
        .await;
    let wrong = Request::get("/api/me")
        .header(header::AUTHORIZATION, format!("Basic {}", preview.alice))
        .body(Body::empty())
        .unwrap();
    preview.api(wrong, StatusCode::UNAUTHORIZED).await;
    let duplicate = Request::get("/api/me")
        .header(header::AUTHORIZATION, format!("Bearer {}", preview.alice))
        .header(header::AUTHORIZATION, format!("Bearer {}", preview.bob))
        .body(Body::empty())
        .unwrap();
    preview.api(duplicate, StatusCode::UNAUTHORIZED).await;
    let post = Request::post("/api/collections/club/games/1")
        .header(header::AUTHORIZATION, format!("Bearer {}", preview.alice))
        .body(Body::empty())
        .unwrap();
    preview.api(post, StatusCode::METHOD_NOT_ALLOWED).await;
}

#[tokio::test]
async fn each_user_only_sees_and_opens_their_own_collections() {
    let preview = Preview::new();
    assert_eq!(
        preview.get("/api/me", &preview.alice, StatusCode::OK).await,
        json!({"id":"alice","name":"Alice","state":"active","storageBytes":1_073_741_824,
            "usedBytes":0,"administrator":false,"tier":"free","collections":[{"id":"club","name":"Club games"}]})
    );
    assert_eq!(
        preview.get("/api/me", &preview.bob, StatusCode::OK).await,
        json!({"id":"bob","name":"Bob","state":"active","storageBytes":1_073_741_824,
            "usedBytes":0,"administrator":false,"tier":"free","collections":[{"id":"archive","name":"Archive"}]})
    );
    for (code, foreign) in [(&preview.alice, "archive"), (&preview.bob, "club")] {
        for resource in ["position", "games/1"] {
            for id in [foreign, "missing", "..%2Fclub.zobrist"] {
                let uri = format!("/api/collections/{id}/{resource}");
                assert_eq!(
                    preview.get(&uri, code, StatusCode::NOT_FOUND).await,
                    json!({"error":"Collection not found."})
                );
            }
        }
    }
}

#[tokio::test]
async fn optional_descriptions_are_shown_only_for_granted_collections() {
    let mut preview = Preview::new();
    let root = preview.directory.path();
    DatabaseWriter::create(&root.join("rating-gap.zobrist"))
        .unwrap()
        .finish()
        .unwrap();
    let path = root.join("config.json");
    let mut config: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    config["collections"] = json!([
        {"id":"archive", "name":"All Games", "path":"archive.zobrist"},
        {"id":"club", "name":"Club & Amateur Games", "description":"Games from club players.", "path":"club.zobrist"},
        {"id":"rating-gap", "name":"Rating Disparity", "description":"At least 300 Elo apart.", "path":"rating-gap.zobrist"}
    ]);
    config["users"][0]["collections"] = json!(["archive", "club", "rating-gap"]);
    config["users"][1]["collections"] = json!(["club"]);
    fs::write(&path, config.to_string()).unwrap();
    preview.app = router(&path, None).unwrap();

    assert_eq!(
        preview.get("/api/me", &preview.alice, StatusCode::OK).await,
        json!({"id":"alice","name":"Alice","state":"active","storageBytes":1_073_741_824,
            "usedBytes":0,"administrator":false,"tier":"free","collections":[
            {"id":"archive","name":"All Games"},
            {"id":"club","name":"Club & Amateur Games","description":"Games from club players."},
            {"id":"rating-gap","name":"Rating Disparity","description":"At least 300 Elo apart."}
        ]})
    );
    assert_eq!(
        preview.get("/api/me", &preview.bob, StatusCode::OK).await,
        json!({"id":"bob","name":"Bob","state":"active","storageBytes":1_073_741_824,
            "usedBytes":0,"administrator":false,"tier":"free","collections":[
            {"id":"club","name":"Club & Amateur Games","description":"Games from club players."}
        ]})
    );

    let position = "/api/collections/rating-gap/position";
    assert_eq!(
        preview.get(position, &preview.alice, StatusCode::OK).await,
        json!({"fen":START,"moves":[],"games":[],"total":0})
    );
    for uri in [position, "/api/collections/rating-gap/games/1"] {
        assert_eq!(
            preview.get(uri, &preview.bob, StatusCode::NOT_FOUND).await,
            json!({"error":"Collection not found."})
        );
    }
}

#[tokio::test]
async fn position_and_game_agree_on_the_matching_ply_and_next_position() {
    let preview = Preview::new();
    let path = "/api/collections/club/position";
    let start = preview.get(path, &preview.alice, StatusCode::OK).await;
    assert_eq!(start["fen"], START);
    assert_eq!(start["total"], 2);
    assert_eq!(start["games"][0]["year"], Value::Null);
    assert_eq!(start["games"][1]["ply"], 0);
    assert_eq!(start["moves"][1]["fen"], E4);
    let uri = format!("{path}?fen={}&page=1", E5.replace(' ', "%20"));
    let matches = preview.get(&uri, &preview.alice, StatusCode::OK).await;
    assert_eq!(
        matches,
        json!({
            "fen":E5, "total":1,
            "moves":[{"san":"Nf3","fen":NF3,"games":1,"white":1,"draws":0,"black":0}],
            "games":[{"number":2,"white":"Ada","black":"Bob","event":"Club","result":"1-0","year":2026,"ply":2}]
        })
    );
    let game = preview
        .get(
            "/api/collections/club/games/2",
            &preview.alice,
            StatusCode::OK,
        )
        .await;
    assert_eq!(
        game,
        json!({
            "white":"Ada","black":"Bob","event":"Club","result":"1-0",
            "pgn":"[White \"Ada\"]\n[Black \"Bob\"]\n[Event \"Club\"]\n[Date \"2026.??.??\"]\n\n1. e4 e5 2. Nf3 1-0\n",
            "positions":[{"fen":START,"san":""},{"fen":E4,"san":"e4"},{"fen":E5,"san":"e5"},{"fen":NF3,"san":"Nf3"}]
        })
    );
    let last = format!("{path}?fen={}", NF3.replace(' ', "+"));
    let end = preview.get(&last, &preview.alice, StatusCode::OK).await;
    assert_eq!(end["moves"], json!([]));
    assert_eq!(end["games"][0]["ply"], 3);
}

#[tokio::test]
async fn pages_reuse_the_open_database_and_count_all_hits() {
    let preview = Preview::new();
    let directory = preview.directory.path();
    fs::rename(
        directory.join("archive.zobrist"),
        directory.join("moved.zobrist"),
    )
    .unwrap();
    let uri = "/api/collections/archive/position";
    let first = preview.get(uri, &preview.bob, StatusCode::OK).await;
    assert_eq!(first["games"].as_array().unwrap().len(), 100);
    assert_eq!(first["games"][99]["number"], 100);
    let next = preview
        .get(&format!("{uri}?page=2"), &preview.bob, StatusCode::OK)
        .await;
    assert_eq!(next["games"].as_array().unwrap().len(), 1);
    assert_eq!(next["games"][0]["number"], 101);
    assert_eq!(next["total"], 101);
    assert_eq!(next["moves"][0]["games"], 101);
    let game = preview
        .get(
            "/api/collections/archive/games/101",
            &preview.bob,
            StatusCode::OK,
        )
        .await;
    assert_eq!(game["positions"][1]["san"], "d4");
}

#[tokio::test]
async fn malformed_queries_and_missing_games_return_json_errors() {
    let preview = Preview::new();
    for suffix in [
        "position?fen=",
        "position?fen=invalid",
        "position?fen=8/8/8/8/8/8/8/8+w+-+-+0+1",
        "position?fen=rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR",
        "position?page=0",
        "position?page=-1",
        "position?page=no",
        "position?page=2",
        "position?page=1&page=2",
        "position?page=18446744073709551616",
        "games/0",
        "games/bad",
    ] {
        let uri = format!("/api/collections/club/{suffix}");
        preview
            .get(&uri, &preview.alice, StatusCode::BAD_REQUEST)
            .await;
    }
    preview
        .get(
            "/api/collections/club/games/3",
            &preview.alice,
            StatusCode::NOT_FOUND,
        )
        .await;
}

#[test]
fn ambiguous_accounts_and_invalid_grants_are_rejected_at_startup() {
    let directory = tempfile::tempdir().unwrap();
    library(directory.path());
    let path = directory.path().join("config.json");
    let original: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    for (field, value) in [
        ("id", json!("alice")),
        ("id", json!("../alice")),
        ("codeSha256", original["users"][0]["codeSha256"].clone()),
        ("codeSha256", json!("invalid")),
        ("collections", json!(["missing"])),
    ] {
        let mut config = original.clone();
        config["users"][1][field] = value;
        fs::write(&path, config.to_string()).unwrap();
        assert!(router(&path, None).is_err());
    }
    let mut config = original;
    config["collections"][1]["id"] = json!("club");
    fs::write(&path, config.to_string()).unwrap();
    assert!(router(&path, None).is_err());
}

#[tokio::test]
async fn web_build_can_be_served_without_renaming_its_entry() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    library(root);
    fs::write(root.join("web.html"), "Zobrist Web").unwrap();
    let app = router(&root.join("config.json"), Some(root)).unwrap();
    let request = Request::get("/").body(Body::empty()).unwrap();
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        to_bytes(response.into_body(), 100).await.unwrap(),
        "Zobrist Web"
    );
}

#[tokio::test]
async fn only_the_index_and_built_assets_are_public() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    library(root);
    fs::create_dir(root.join("assets")).unwrap();
    fs::create_dir_all(root.join("pieces/cburnett")).unwrap();
    fs::write(root.join("pieces/cburnett/wN.svg"), "knight").unwrap();
    fs::write(root.join("pieces/cburnett/other.svg"), "private").unwrap();
    fs::write(root.join("pieces/cburnett/LICENSE.txt"), "pieces").unwrap();
    fs::create_dir(root.join("pieces/merida")).unwrap();
    fs::write(root.join("pieces/merida/bQ.svg"), "queen").unwrap();
    fs::write(root.join("pieces/merida/LICENSE.txt"), "merida").unwrap();
    fs::create_dir(root.join("pieces/unknown")).unwrap();
    fs::write(root.join("pieces/unknown/wN.svg"), "private").unwrap();
    fs::write(root.join("assets/inter-license.txt"), "font").unwrap();
    fs::write(root.join("assets/stockfish-license.txt"), "engine").unwrap();
    fs::write(root.join("assets/stockfish-19.wasm"), "wasm").unwrap();
    fs::write(root.join("assets/private.txt"), "private").unwrap();
    fs::write(root.join("index.html"), "page").unwrap();
    fs::write(root.join("assets/main-123.js"), "script").unwrap();
    fs::write(root.join("assets/style.css"), "style").unwrap();
    fs::write(root.join("assets/private.json"), "{}").unwrap();
    fs::write(root.join("hidden.js"), "hidden").unwrap();
    let app = router(&root.join("config.json"), Some(root)).unwrap();
    for (uri, content, media) in [
        ("/", "page", "text/html; charset=utf-8"),
        ("/index.html", "page", "text/html; charset=utf-8"),
        ("/assets/main-123.js", "script", "text/javascript"),
        ("/assets/style.css", "style", "text/css"),
        ("/pieces/cburnett/wN.svg", "knight", "image/svg+xml"),
        (
            "/pieces/cburnett/LICENSE.txt",
            "pieces",
            "text/plain; charset=utf-8",
        ),
        ("/pieces/merida/bQ.svg", "queen", "image/svg+xml"),
        (
            "/pieces/merida/LICENSE.txt",
            "merida",
            "text/plain; charset=utf-8",
        ),
        (
            "/assets/inter-license.txt",
            "font",
            "text/plain; charset=utf-8",
        ),
        (
            "/assets/stockfish-license.txt",
            "engine",
            "text/plain; charset=utf-8",
        ),
        ("/assets/stockfish-19.wasm", "wasm", "application/wasm"),
    ] {
        let request = Request::get(uri).body(Body::empty()).unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], media);
        let kept = response.headers().get(header::CACHE_CONTROL).cloned();
        assert_eq!(kept.is_some(), media == "application/wasm");
        assert_eq!(to_bytes(response.into_body(), 100).await.unwrap(), content);
    }
    for uri in [
        "/config.json",
        "/club.zobrist",
        "/hidden.js",
        "/assets/private.json",
        "/assets/private.txt",
        "/pieces/cburnett/other.svg",
        "/pieces/unknown/wN.svg",
        "/assets/../hidden.js",
        "/assets/%2e%2e%2fhidden.js",
        "/assets/..%5chidden.js",
    ] {
        let request = Request::get(uri).body(Body::empty()).unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
    let request = Request::get("/api/me").body(Body::empty()).unwrap();
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

#[test]
fn the_listener_accepts_only_an_ip_and_a_bare_https_origin() {
    let parse = |options: &[&str]| {
        crate::Arguments::try_parse_from(
            [
                "zobrist-server",
                "--config",
                "config.json",
                "--port",
                "8135",
            ]
            .into_iter()
            .chain(options.iter().copied()),
        )
    };
    assert!(parse(&[]).is_ok());
    assert!(parse(&["--bind", "127.0.0.1"]).is_ok());
    assert!(parse(&["--bind", "localhost"]).is_err());
    for origin in [
        "https://chess.example",
        "https://chess.example:443",
        "https://chess.example:8443/",
        "https://[::1]:8443",
    ] {
        assert!(
            parse(&["--bind", "0.0.0.0", "--public-origin", origin]).is_ok(),
            "{origin}"
        );
    }
    for origin in [
        "chess.example",
        "http://chess.example",
        "https://",
        "https:chess.example",
        "https://user@chess.example",
        "https://@chess.example",
        "https://chess.example:",
        "https://chess.example:0",
        "https://chess.example:65536",
        "https://*.example",
        "https://chess.example/path",
        "https://chess.example/..",
        "https://chess.example//",
        "https://chess.example/?",
        "https://chess.example#",
        "https://chess.example\\",
    ] {
        assert!(parse(&["--public-origin", origin]).is_err(), "{origin}");
    }
}

#[test]
fn a_different_listener_address_requires_an_explicit_https_origin() {
    let directory = tempfile::tempdir().unwrap();
    library(directory.path());
    let path = directory.path().join("config.json");
    let local = arguments(&path, &["--port", "8135"]);
    assert_eq!(local.bind.to_string(), "127.0.0.1");
    assert!(crate::router(&local, Reports::default(), workos::exchange).is_ok());
    for address in ["0.0.0.0", "127.0.0.2", "::1"] {
        let options = arguments(&path, &["--port", "8135", "--bind", address]);
        assert!(crate::router(&options, Reports::default(), workos::exchange).is_err());
    }
}

#[tokio::test]
async fn the_public_origin_protects_the_web_client_and_bearer_api_without_workos() {
    let mut preview = Preview::new();
    let root = preview.directory.path();
    fs::write(root.join("web.html"), "Zobrist Web").unwrap();
    let options = arguments(
        &root.join("config.json"),
        &[
            "--port",
            "8135",
            "--public-origin",
            "https://chess.example:443",
            "--web",
            root.to_str().unwrap(),
        ],
    );
    preview.app = crate::router(&options, Reports::default(), workos::exchange).unwrap();
    for path in ["/", "/auth/session", "/api/me"] {
        let request = || {
            Request::get(path)
                .header(header::AUTHORIZATION, format!("Bearer {}", preview.alice))
                .header("X-Forwarded-Host", "chess.example")
        };
        for bad in [
            request(),
            request().header(header::HOST, "other.example"),
            request().header(header::HOST, "chess.example:8135"),
            request()
                .header(header::HOST, "chess.example")
                .header(header::HOST, "chess.example"),
            request()
                .header(header::HOST, "chess.example")
                .header(header::ORIGIN, "null"),
            request()
                .header(header::HOST, "chess.example")
                .header(header::ORIGIN, "http://chess.example"),
        ] {
            let response = preview
                .app
                .clone()
                .oneshot(bad.body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{path}");
        }
        let good = request()
            .header(header::HOST, "chess.example")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            preview.app.clone().oneshot(good).await.unwrap().status(),
            StatusCode::OK
        );
    }
    let save = || {
        Request::post("/api/analyses")
            .header(header::HOST, "chess.example:443")
            .header(header::AUTHORIZATION, format!("Bearer {}", preview.alice))
            .header(header::CONTENT_TYPE, "application/json")
    };
    let data = || Body::from(r#"{"title":"Test","pgn":"1. c4 *"}"#);
    preview
        .api(save().body(data()).unwrap(), StatusCode::FORBIDDEN)
        .await;
    preview
        .api(
            save()
                .header(header::ORIGIN, "https://other.example")
                .body(data())
                .unwrap(),
            StatusCode::FORBIDDEN,
        )
        .await;
    let valid = save()
        .header(header::ORIGIN, "https://chess.example")
        .body(data())
        .unwrap();
    assert_eq!(preview.api(valid, StatusCode::OK).await["version"], 1);
}
