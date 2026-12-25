use std::fs;
use std::path::PathBuf;
use std::time::{Duration, UNIX_EPOCH};

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{Preview, router};

pub(super) const LIST: &str = "/api/analyses";
pub(super) const PGN: &str = "1. e4 {Centre} c5 2. c3 *";
pub(super) const SECOND: &str = "1. e4 {Change} c5 2. Nf3 *";

pub(super) fn save(uri: &str, code: &str, data: &Value) -> Request<Body> {
    Request::builder()
        .method(if uri == LIST { "POST" } else { "PUT" })
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {code}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(data.to_string()))
        .unwrap()
}

impl Preview {
    pub(super) async fn create_analysis(&self) -> String {
        let data = json!({"title":"Alapin", "pgn":PGN});
        let response = self
            .api(save(LIST, &self.alice, &data), StatusCode::OK)
            .await;
        assert_eq!(response["version"], 1);
        assert_eq!(response["pgn"], PGN);
        response["id"].as_str().unwrap().to_owned()
    }

    pub(super) fn alice_analysis(&self, id: &str) -> PathBuf {
        self.directory
            .path()
            .join("config.json.analyses")
            .join(hex::encode(Sha256::digest("alice")))
            .join(id)
    }
}

#[tokio::test]
async fn a_damaged_latest_version_only_hides_its_own_analysis() {
    let preview = Preview::new();
    let damaged = preview.create_analysis().await;
    let version = preview.alice_analysis(&damaged).join("2.json");
    fs::write(&version, b"{\"title\":\"Private notes\"").unwrap();
    let intact = preview.create_analysis().await;
    assert_eq!(
        preview.get(LIST, &preview.alice, StatusCode::OK).await,
        json!({
            "items":[{"id":intact,"title":"Alapin","version":1}],
            "damaged":[{"id":damaged,"version":2}],
            "warning":"Some saved analyses are hidden because their latest version is damaged."
        })
    );
    assert_eq!(
        preview.get(LIST, &preview.bob, StatusCode::OK).await,
        json!({"items":[]})
    );
    let uri = format!("{LIST}/{damaged}");
    assert_eq!(
        preview
            .get(&uri, &preview.alice, StatusCode::INTERNAL_SERVER_ERROR)
            .await,
        json!({"error":"Cannot access the analysis history."})
    );
    assert_eq!(
        preview
            .get(&format!("{uri}/versions/1"), &preview.alice, StatusCode::OK)
            .await["pgn"],
        PGN
    );
    assert_eq!(fs::read(version).unwrap(), b"{\"title\":\"Private notes\"");
}

#[tokio::test]
async fn an_analysis_file_read_error_still_fails_the_list() {
    let preview = Preview::new();
    let id = preview.create_analysis().await;
    fs::create_dir(preview.alice_analysis(&id).join("2.json")).unwrap();
    assert_eq!(
        preview
            .get(LIST, &preview.alice, StatusCode::INTERNAL_SERVER_ERROR)
            .await,
        json!({"error":"Cannot access the analysis history."})
    );
}

#[tokio::test]
async fn a_second_device_sees_the_same_history_and_restore_preserves_both_versions() {
    let mut preview = Preview::new();
    let id = preview.create_analysis().await;
    let uri = format!("{LIST}/{id}");
    let edit = json!({"title":"Sicilian", "pgn":SECOND, "version":1});
    let answer = preview
        .api(save(&uri, &preview.alice, &edit), StatusCode::OK)
        .await;
    assert_eq!(answer["version"], 2);
    preview.app = router(&preview.directory.path().join("config.json"), None).unwrap();
    assert_eq!(
        preview.get(LIST, &preview.alice, StatusCode::OK).await,
        json!({"items":[{"id":id,"title":"Sicilian","version":2}]})
    );
    let old = preview
        .get(&format!("{uri}/versions/1"), &preview.alice, StatusCode::OK)
        .await;
    assert_eq!(old["pgn"], PGN);
    let restore = json!({"title":old["title"], "pgn":old["pgn"], "version":2});
    let restored = preview
        .api(save(&uri, &preview.alice, &restore), StatusCode::OK)
        .await;
    assert_eq!(
        restored,
        json!({"title":"Alapin","pgn":PGN,"id":id,"version":3})
    );
    assert_eq!(
        preview
            .get(&format!("{uri}/versions/2"), &preview.alice, StatusCode::OK)
            .await,
        answer
    );
    assert_eq!(
        preview.get(&uri, &preview.alice, StatusCode::OK).await,
        restored
    );
}

#[tokio::test]
async fn the_versions_of_an_analysis_tell_when_they_were_saved_and_how_large_they_are() {
    let preview = Preview::new();
    let id = preview.create_analysis().await;
    let uri = format!("{LIST}/{id}");
    let edit = json!({"title":"Sicilian", "pgn":SECOND, "version":1});
    preview
        .api(save(&uri, &preview.alice, &edit), StatusCode::OK)
        .await;
    // A copy of the files can lose their times, so the first version has the later one here.
    for (version, time) in [(1, 1_798_214_400), (2, 1_798_210_800)] {
        fs::File::options()
            .write(true)
            .open(preview.alice_analysis(&id).join(format!("{version}.json")))
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(time))
            .unwrap();
    }
    let versions = format!("{uri}/versions");
    // The stored JSON repeats the ID of 32 characters beside the title and the PGN.
    assert_eq!(
        preview.get(&versions, &preview.alice, StatusCode::OK).await,
        json!([
            {"version":2,"time":1_798_210_800,"bytes":107},
            {"version":1,"time":1_798_214_400,"bytes":104}
        ])
    );
    for (uri, code) in [
        (versions, &preview.bob),
        (
            format!("{LIST}/{}/versions", "0".repeat(32)),
            &preview.alice,
        ),
        (format!("{LIST}/unknown/versions"), &preview.alice),
    ] {
        assert_eq!(
            preview.get(&uri, code, StatusCode::NOT_FOUND).await,
            json!({"error":"Analysis not found."})
        );
    }
}

#[tokio::test]
async fn a_long_history_lists_its_newest_200_versions() {
    let preview = Preview::new();
    let id = preview.create_analysis().await;
    let folder = preview.alice_analysis(&id);
    for version in 2..=203 {
        fs::write(folder.join(format!("{version}.json")), "damaged").unwrap();
    }
    let answer = preview
        .get(
            &format!("{LIST}/{id}/versions"),
            &preview.alice,
            StatusCode::OK,
        )
        .await;
    let versions = answer.as_array().unwrap();
    assert_eq!(versions.len(), 200);
    assert_eq!(versions[0]["version"], 203);
    assert_eq!(versions[0]["bytes"], 7);
    assert_eq!(versions[199]["version"], 4);
}

#[tokio::test]
async fn restoring_an_analysis_does_not_make_an_old_draft_current() {
    let preview = Preview::new();
    let id = preview.create_analysis().await;
    let uri = format!("{LIST}/{id}");
    let draft = json!({"title":"Closed Sicilian","pgn":"1. e4 c5 2. Nc3 *","version":1});

    let edit = json!({"title":"Sicilian","pgn":SECOND,"version":1});
    preview
        .api(save(&uri, &preview.alice, &edit), StatusCode::OK)
        .await;
    let restore = json!({"title":"Alapin","pgn":PGN,"version":2});
    preview
        .api(save(&uri, &preview.alice, &restore), StatusCode::OK)
        .await;

    preview
        .api(save(&uri, &preview.alice, &draft), StatusCode::CONFLICT)
        .await;
    assert_eq!(
        preview.get(&uri, &preview.alice, StatusCode::OK).await,
        json!({"id":id,"title":"Alapin","pgn":PGN,"version":3})
    );
    for (version, title, pgn) in [(1, "Alapin", PGN), (2, "Sicilian", SECOND)] {
        let path = format!("{uri}/versions/{version}");
        assert_eq!(
            preview.get(&path, &preview.alice, StatusCode::OK).await,
            json!({"id":id,"title":title,"pgn":pgn,"version":version})
        );
    }
}

#[tokio::test]
async fn a_large_analysis_can_be_restored_with_its_version_number() {
    use axum::body::to_bytes;
    use tower::ServiceExt as _;

    let preview = Preview::new();
    let comment = "x".repeat(1_048_552);
    let pgn = format!("1. e4 {{{comment}}} e5 {{{comment}}} *");
    let mut draft = json!({"title":"A","pgn":pgn});
    let too_large = json!({"title":"A".repeat(32),"pgn":pgn});
    preview
        .api(
            save(LIST, &preview.alice, &too_large),
            StatusCode::PAYLOAD_TOO_LARGE,
        )
        .await;
    let create = save(LIST, &preview.alice, &draft);
    let created = preview.app.clone().oneshot(create).await.unwrap();
    assert_eq!(created.status(), StatusCode::OK);
    let bytes = to_bytes(created.into_body(), 3_000_000).await.unwrap();
    let original: Value = serde_json::from_slice(&bytes).unwrap();
    let uri = format!("{LIST}/{}", original["id"].as_str().unwrap());
    let edit = json!({"title":"Short","pgn":PGN,"version":1});
    preview
        .api(save(&uri, &preview.alice, &edit), StatusCode::OK)
        .await;
    draft["version"] = json!(2);
    let restore = save(&uri, &preview.alice, &draft);
    let restored = preview.app.oneshot(restore).await.unwrap();
    assert_eq!(restored.status(), StatusCode::OK);
    let bytes = to_bytes(restored.into_body(), 3_000_000).await.unwrap();
    let restored: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(restored["version"], 3);
    assert_eq!(restored["pgn"], original["pgn"]);
}

#[tokio::test]
async fn a_second_account_cannot_read_or_change_a_private_analysis() {
    let preview = Preview::new();
    let uri = format!("{LIST}/{}", preview.create_analysis().await);
    assert_eq!(
        preview.get(LIST, &preview.bob, StatusCode::OK).await,
        json!({"items":[]})
    );
    preview.get(&uri, &preview.bob, StatusCode::NOT_FOUND).await;
    preview
        .get(
            &format!("{uri}/versions/1"),
            &preview.bob,
            StatusCode::NOT_FOUND,
        )
        .await;
    let edit = json!({"title":"Other","pgn":SECOND,"version":1});
    preview
        .api(save(&uri, &preview.bob, &edit), StatusCode::NOT_FOUND)
        .await;
    let original = preview.get(&uri, &preview.alice, StatusCode::OK).await;
    assert_eq!(original["pgn"], PGN);
    assert_eq!(original["version"], 1);
    preview.get(LIST, "", StatusCode::UNAUTHORIZED).await;
    preview
        .get(
            &format!("{LIST}/..%2Fconfig.json"),
            &preview.alice,
            StatusCode::NOT_FOUND,
        )
        .await;
}

#[tokio::test]
async fn a_concurrent_save_cannot_replace_the_first_writer() {
    let preview = Preview::new();
    let uri = format!("{LIST}/{}", preview.create_analysis().await);
    let send = |title: &str| {
        let request = save(
            &uri,
            &preview.alice,
            &json!({"title":title,"pgn":SECOND,"version":1}),
        );
        tower::ServiceExt::oneshot(preview.app.clone(), request)
    };
    let (a, b) = tokio::join!(send("A"), send("B"));
    let statuses = (a.unwrap().status(), b.unwrap().status());
    let saved = preview.get(&uri, &preview.alice, StatusCode::OK).await;
    assert_eq!(saved["version"], 2);
    match saved["title"].as_str().unwrap() {
        "A" => assert_eq!(statuses, (StatusCode::OK, StatusCode::CONFLICT)),
        title => {
            assert_eq!(title, "B");
            assert_eq!(statuses, (StatusCode::CONFLICT, StatusCode::OK));
        }
    }
}

#[tokio::test]
async fn different_configuration_files_have_separate_histories() {
    let mut preview = Preview::new();
    preview.create_analysis().await;
    let config = preview.directory.path().join("config.json");
    let second = config.with_extension("second");
    std::fs::copy(config, &second).unwrap();
    preview.app = router(&second, None).unwrap();
    assert_eq!(
        preview.get(LIST, &preview.alice, StatusCode::OK).await,
        json!({"items":[]})
    );
}

#[tokio::test]
async fn malformed_paths_return_json_errors() {
    let preview = Preview::new();
    for path in ["/api/analyses/%FF", "/api/analyses/game/versions/%FF"] {
        preview
            .get(path, &preview.alice, StatusCode::NOT_FOUND)
            .await;
    }
}

#[tokio::test]
async fn a_refused_title_says_what_is_wrong_with_it() {
    let preview = Preview::new();
    let refusal = async |draft: Value| {
        preview
            .api(save(LIST, &preview.alice, &draft), StatusCode::BAD_REQUEST)
            .await
    };
    for (title, message) in [
        ("   ".to_owned(), "Enter a title."),
        (
            "a".repeat(201),
            "The title is longer than 200 characters. Shorten it.",
        ),
        (
            "Two\nlines".to_owned(),
            "The title contains a character that cannot be stored. Type it again.",
        ),
    ] {
        assert_eq!(
            refusal(json!({"title":title, "pgn":PGN})).await,
            json!({"error":message})
        );
    }
    assert_eq!(
        refusal(json!({"title":"Study", "pgn":PGN, "version":1})).await,
        json!({"error":"Invalid version."})
    );
    let longest = json!({"title":"ä".repeat(200), "pgn":PGN});
    preview
        .api(save(LIST, &preview.alice, &longest), StatusCode::OK)
        .await;
}

#[tokio::test]
async fn invalid_input_does_not_create_history() {
    let preview = Preview::new();
    for pgn in [
        "",
        "1. e5 *",
        "1. e4 *\n\n1. d4 *",
        "1. e4 e5 *\n1. Nf3 Nc6 *",
        "1. e4 * 1... c5",
        "[White \"E\"]",
        "1. e4",
        "1. e4 (1. d4",
        "1. e4 (1. d4 *",
        "1. e4 (1. d4 *)",
        "1. e4 ) e5 *",
    ] {
        let draft = json!({"title":"Study","pgn":pgn});
        preview
            .api(
                save(LIST, &preview.alice, &draft),
                StatusCode::UNPROCESSABLE_ENTITY,
            )
            .await;
    }
    preview
        .api(
            save(LIST, &preview.alice, &json!({"title":" ", "pgn":PGN})),
            StatusCode::BAD_REQUEST,
        )
        .await;
    assert_eq!(
        preview.get(LIST, &preview.alice, StatusCode::OK).await,
        json!({"items":[]})
    );
    assert!(
        !preview
            .directory
            .path()
            .join("config.json.analyses")
            .exists()
    );
    let uri = format!("{LIST}/{}", preview.create_analysis().await);
    let invalid = json!({"title":"Study","version":1,"pgn":"1. e4 e5 *\n1. Nf3 Nc6 *"});
    preview
        .api(
            save(&uri, &preview.alice, &invalid),
            StatusCode::UNPROCESSABLE_ENTITY,
        )
        .await;
    let unclosed = json!({"title":"Study","version":1,"pgn":"1. e4 (1. d4 *"});
    preview
        .api(
            save(&uri, &preview.alice, &unclosed),
            StatusCode::UNPROCESSABLE_ENTITY,
        )
        .await;
    let nested = json!({"title":"Variations","pgn":"1. e4 (1. d4 (1. c4) d5) e5 *"});
    preview
        .api(save(LIST, &preview.alice, &nested), StatusCode::OK)
        .await;
    let valid = json!({"title":"Study","version":1,"pgn":"[Event \"*\"]\n\n1. e4 {1-0 or 0-1?} *"});
    preview
        .api(save(&uri, &preview.alice, &valid), StatusCode::OK)
        .await;
}
