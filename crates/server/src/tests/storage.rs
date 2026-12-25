use std::fs;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt as _;

use super::analyses::{LIST, PGN, SECOND, save};
use super::{Preview, router};

const ACCOUNTS: &str = "/api/admin/accounts";
pub(super) const ONE: &str =
    "workos:f3e11feade7a88e6c0532ad312001651c6c341d383c09a752761815fd8f79ba2";

impl Preview {
    /// Alice administers. Every analysis below takes one block of 4,096 bytes.
    pub(super) fn administered(settings: &Value) -> Self {
        let mut preview = Self::new();
        preview.configure(settings);
        preview
    }

    pub(super) fn configure(&mut self, settings: &Value) {
        let path = self.directory.path().join("config.json");
        let mut config: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        config["users"][0]["administrator"] = json!(true);
        for (name, value) in settings.as_object().unwrap() {
            config[name] = value.clone();
        }
        fs::write(&path, config.to_string()).unwrap();
        self.app = router(&path, None).unwrap();
    }

    fn decision(&self, id: &str, standing: &Value) -> Request<Body> {
        Request::put(format!("{ACCOUNTS}/{id}"))
            .header(header::AUTHORIZATION, format!("Bearer {}", self.alice))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(standing.to_string()))
            .unwrap()
    }

    pub(super) async fn decide(&self, id: &str, standing: &Value, status: StatusCode) -> Value {
        self.api(self.decision(id, standing), status).await
    }
}

fn draft(title: &str) -> Value {
    json!({"title":title,"pgn":PGN})
}

fn active(storage_bytes: u64) -> Value {
    json!({"state":"active","storageBytes":storage_bytes})
}

fn small() -> Value {
    json!({"storage":{"totalBytes":20480,"accountBytes":8192}})
}

fn google(sign_up: &str) -> Value {
    json!({
        "workos":{"clientId":"client_preview","collections":["archive"]},
        "storage":{"totalBytes":24576,"accountBytes":8192},
        "signUp":sign_up
    })
}

#[tokio::test]
async fn a_new_sign_in_waits_until_an_administrator_approves_it() {
    let mut preview = Preview::administered(&google("approval"));
    let browser = preview.login("One").await;
    assert_eq!(
        preview.api(browser.get("/api/me"), StatusCode::OK).await,
        json!({"id":ONE,"name":"Alice","email":"same@example.test","state":"waiting",
            "usedBytes":0,"administrator":false,"tier":"free","collections":[]})
    );
    for request in [
        browser.get(LIST),
        browser.get("/api/collections/archive/games/1"),
        browser.get(ACCOUNTS),
        browser.get("/api/unknown"),
        browser.save("English"),
    ] {
        assert_eq!(
            preview.api(request, StatusCode::FORBIDDEN).await,
            json!({"error":"This account waits for approval."})
        );
    }

    let register = preview.decide(ONE, &active(4096), StatusCode::OK).await;
    assert_eq!(register["assignedBytes"], 8192 + 8192 + 4096);
    preview.api(browser.save("English"), StatusCode::OK).await;
    let profile = preview.api(browser.get("/api/me"), StatusCode::OK).await;
    assert_eq!(
        profile,
        json!({"id":ONE,"name":"Alice","email":"same@example.test","state":"active",
            "storageBytes":4096,"usedBytes":4096,"administrator":false,"tier":"free",
            "collections":[{"id":"archive","name":"Archive"}]})
    );

    preview.configure(&json!({}));
    let browser = preview.login("One").await;
    assert_eq!(
        preview.api(browser.get("/api/me"), StatusCode::OK).await,
        profile
    );
}

#[tokio::test]
async fn an_administrator_sees_every_account_and_nobody_else_does() {
    let preview = Preview::administered(&small());
    preview.create_analysis().await;
    assert_eq!(
        preview.get(ACCOUNTS, &preview.alice, StatusCode::OK).await,
        json!({
            "totalBytes":20480, "assignedBytes":16384, "freeBytes":8192, "plusBytes":8192,
            "invited":[],
            "accounts":[
                {"id":"alice","name":"Alice","state":"active","storageBytes":8192,
                 "byPlan":true,"usedBytes":4096,"administrator":true,"tier":"free"},
                {"id":"bob","name":"Bob","state":"active","storageBytes":8192,
                 "byPlan":true,"usedBytes":0,"administrator":false,"tier":"free"}
            ]
        })
    );
    assert_eq!(
        preview
            .get(ACCOUNTS, &preview.bob, StatusCode::FORBIDDEN)
            .await,
        json!({"error":"Only for administrators."})
    );
    let request = Request::put(format!("{ACCOUNTS}/bob"))
        .header(header::AUTHORIZATION, format!("Bearer {}", preview.bob))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(active(12288).to_string()))
        .unwrap();
    preview.api(request, StatusCode::FORBIDDEN).await;
    let bob = preview.get("/api/me", &preview.bob, StatusCode::OK).await;
    assert_eq!(bob["storageBytes"], 8192);
}

#[tokio::test]
async fn every_version_counts_and_a_full_account_keeps_what_it_has() {
    let preview = Preview::administered(&small());
    let id = preview.create_analysis().await;
    let uri = format!("{LIST}/{id}");
    let edit = json!({"title":"Sicilian","pgn":SECOND,"version":1});
    preview
        .api(save(&uri, &preview.alice, &edit), StatusCode::OK)
        .await;
    let next = json!({"title":"Third","pgn":PGN,"version":2});
    for request in [
        save(&uri, &preview.alice, &next),
        save(LIST, &preview.alice, &draft("Other")),
    ] {
        assert_eq!(
            preview.api(request, StatusCode::PAYLOAD_TOO_LARGE).await,
            json!({"error":"Your storage is full. This version was not saved."})
        );
    }
    assert_eq!(
        preview.get(LIST, &preview.alice, StatusCode::OK).await,
        json!({"items":[{"id":id,"title":"Sicilian","version":2}]})
    );
    assert_eq!(
        fs::read_dir(preview.alice_analysis(&id)).unwrap().count(),
        2
    );
    // The limit of one account never stops another.
    preview
        .api(save(LIST, &preview.bob, &draft("Mine")), StatusCode::OK)
        .await;

    preview
        .decide("alice", &active(12288), StatusCode::OK)
        .await;
    preview
        .api(save(&uri, &preview.alice, &next), StatusCode::OK)
        .await;
}

#[tokio::test]
async fn a_refused_save_gives_its_space_back() {
    let preview = Preview::administered(&small());
    let uri = format!("{LIST}/{}", preview.create_analysis().await);
    let stale = json!({"title":"Stale","pgn":PGN,"version":7});
    let invalid = json!({"title":"Invalid","pgn":"1. e5 *"});
    preview
        .api(save(&uri, &preview.alice, &stale), StatusCode::CONFLICT)
        .await;
    preview
        .api(
            save(LIST, &preview.alice, &invalid),
            StatusCode::UNPROCESSABLE_ENTITY,
        )
        .await;
    let send = |title: &str| {
        let edit = json!({"title":title,"pgn":SECOND,"version":1});
        let request = save(&uri, &preview.alice, &edit);
        tower::ServiceExt::oneshot(preview.app.clone(), request)
    };
    let (first, second) = tokio::join!(send("A"), send("B"));
    let saved = [first, second]
        .into_iter()
        .filter(|answer| answer.as_ref().unwrap().status() == StatusCode::OK)
        .count();
    assert_eq!(saved, 1);
    let alice = preview.get("/api/me", &preview.alice, StatusCode::OK).await;
    assert_eq!(alice["usedBytes"], 8192);
}

#[tokio::test]
async fn limits_never_exceed_the_total_and_can_always_be_lowered() {
    let mut preview = Preview::administered(&small());
    assert_eq!(
        preview
            .decide("bob", &active(12289), StatusCode::CONFLICT)
            .await,
        json!({"error":"The server does not have this much storage left to give."})
    );
    preview
        .decide("bob", &active(u64::MAX), StatusCode::CONFLICT)
        .await;
    let register = preview.decide("bob", &active(12288), StatusCode::OK).await;
    assert_eq!(register["assignedBytes"], 20480);

    preview.configure(&json!({"storage":{"totalBytes":8192,"accountBytes":8192}}));
    let register = preview.get(ACCOUNTS, &preview.alice, StatusCode::OK).await;
    assert_eq!(register["accounts"][1]["storageBytes"], 12288);
    // Bob already holds more than the lowered total, so nothing is left for Alice.
    assert_eq!(register["accounts"][0]["storageBytes"], 0);
    preview.decide("bob", &active(12288), StatusCode::OK).await;
    preview.decide("bob", &active(4096), StatusCode::OK).await;
    preview.decide("alice", &active(4096), StatusCode::OK).await;
    preview
        .decide("alice", &active(4097), StatusCode::CONFLICT)
        .await;
}

#[tokio::test]
async fn a_block_ends_access_at_once_and_survives_a_restart() {
    let mut preview = Preview::administered(&small());
    let blocked = json!({"state":"blocked","storageBytes":8192});
    let id = preview
        .api(save(LIST, &preview.bob, &draft("Mine")), StatusCode::OK)
        .await["id"]
        .clone();
    preview.decide("bob", &blocked, StatusCode::OK).await;
    for _ in 0..2 {
        assert_eq!(
            preview.get(LIST, &preview.bob, StatusCode::FORBIDDEN).await,
            json!({"error":"This account is blocked."})
        );
        assert_eq!(
            preview.get("/api/me", &preview.bob, StatusCode::OK).await,
            json!({"id":"bob","name":"Bob","state":"blocked","storageBytes":8192,
                "usedBytes":4096,"administrator":false,"tier":"free","collections":[]})
        );
        preview.configure(&json!({}));
    }
    preview.decide("bob", &active(8192), StatusCode::OK).await;
    assert_eq!(
        preview.get(LIST, &preview.bob, StatusCode::OK).await,
        json!({"items":[{"id":id,"title":"Mine","version":1}]})
    );
}

#[tokio::test]
async fn invalid_decisions_change_nothing() {
    let preview = Preview::administered(&small());
    let before = preview.get(ACCOUNTS, &preview.alice, StatusCode::OK).await;
    for (id, standing, status) in [
        ("bob", json!({"state":"waiting"}), StatusCode::BAD_REQUEST),
        (
            "bob",
            json!({"storageBytes":4096}),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            "bob",
            json!({"state":"active","storageBytes":-1}),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            "bob",
            json!({"state":"administrator"}),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            "alice",
            json!({"state":"blocked","storageBytes":0}),
            StatusCode::CONFLICT,
        ),
        ("nobody", active(0), StatusCode::NOT_FOUND),
        ("%FF", active(0), StatusCode::NOT_FOUND),
    ] {
        preview.decide(id, &standing, status).await;
    }
    assert_eq!(
        preview.get(ACCOUNTS, &preview.alice, StatusCode::OK).await,
        before
    );
}

#[tokio::test]
async fn an_open_server_approves_accounts_while_it_has_room() {
    let preview = Preview::administered(&google("open"));
    let first = preview.login("One").await;
    let profile = preview.api(first.get("/api/me"), StatusCode::OK).await;
    assert_eq!(profile["state"], "active");
    assert_eq!(profile["storageBytes"], 8192);
    let second = preview.login("Two").await;
    let profile = preview.api(second.get("/api/me"), StatusCode::OK).await;
    assert_eq!(profile["state"], "waiting");

    // Once there is room again, the next sign-in succeeds.
    preview.decide("bob", &active(0), StatusCode::OK).await;
    let second = preview.login("Two").await;
    let profile = preview.api(second.get("/api/me"), StatusCode::OK).await;
    assert_eq!(profile["state"], "active");
}

#[tokio::test]
async fn an_administrator_from_the_configuration_needs_no_approval() {
    let mut preview = Preview::administered(&google("approval"));
    let browser = preview.login("One").await;
    preview
        .decide(
            ONE,
            &json!({"state":"blocked","storageBytes":4096}),
            StatusCode::OK,
        )
        .await;
    preview.configure(&json!({
        "workos":{"clientId":"client_preview","administrators":["user_One"]}
    }));
    preview
        .api(browser.get("/api/me"), StatusCode::UNAUTHORIZED)
        .await;
    let browser = preview.login("One").await;
    let profile = preview.api(browser.get("/api/me"), StatusCode::OK).await;
    assert_eq!(profile["state"], "active");
    assert_eq!(profile["administrator"], true);
    preview.api(browser.get(ACCOUNTS), StatusCode::OK).await;
}

#[tokio::test]
async fn analyses_from_before_the_first_record_count() {
    let settings = json!({"clientId":"client_preview"});
    let mut preview = Preview::google(settings);
    let browser = preview.login("One").await;
    let saved = preview.api(browser.save("English"), StatusCode::OK).await;
    let account = hex::encode(<sha2::Sha256 as sha2::Digest>::digest(ONE));
    let folder = preview.directory.path().join("config.json.analyses");
    fs::remove_file(folder.join(account).join("account.json")).unwrap();

    preview.configure(&json!({}));
    let browser = preview.login("One").await;
    let profile = preview.api(browser.get("/api/me"), StatusCode::OK).await;
    assert_eq!(profile["usedBytes"], 4096);
    let uri = format!("{LIST}/{}", saved["id"].as_str().unwrap());
    assert_eq!(preview.api(browser.get(&uri), StatusCode::OK).await, saved);
}

#[tokio::test]
async fn at_most_ten_thousand_accounts_wait() {
    let mut preview = Preview::administered(&google("approval"));
    let waiting = preview.login("One").await;
    let analyses = preview.directory.path().join("config.json.analyses");
    for number in 2..10_000 {
        let id = format!("workos:{number}");
        let folder = analyses.join(hex::encode(<sha2::Sha256 as sha2::Digest>::digest(&id)));
        fs::create_dir(&folder).unwrap();
        let record = json!({"id":id,"name":"Someone","email":"a@example.test","state":"waiting"});
        fs::write(folder.join("account.json"), record.to_string()).unwrap();
    }
    preview.configure(&json!({}));
    preview.login("Two").await;
    let attempt = preview.start().await;
    preview
        .reject(attempt.callback("Member1"), "/?login=failed")
        .await;
    // Whoever already waits can still sign in and see that.
    drop(waiting);
    preview.login("One").await;
    // The answer lists every account, which is more than `decide` reads.
    let response = preview
        .app
        .clone()
        .oneshot(preview.decision(ONE, &active(0)))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    preview.login("Member1").await;
}

#[test]
fn unusable_records_and_limits_stop_the_start() {
    let preview = Preview::new();
    let path = preview.directory.path().join("config.json");
    let original = fs::read(&path).unwrap();
    let mut config: Value = serde_json::from_slice(&original).unwrap();
    for storage in [
        json!({"totalBytes":4096,"accountBytes":8192}),
        json!({"totalBytes":4096}),
        json!({"totalBytes":-1,"accountBytes":0}),
    ] {
        config["storage"] = storage;
        fs::write(&path, config.to_string()).unwrap();
        assert!(router(&path, None).is_err());
    }
    let mut config: Value = serde_json::from_slice(&original).unwrap();
    config["workos"] = json!({"clientId":"client_preview","administrators":["one@example.test"]});
    fs::write(&path, config.to_string()).unwrap();
    assert!(router(&path, None).is_err());

    fs::write(&path, original).unwrap();
    let folder = preview.alice_analysis("");
    fs::create_dir_all(&folder).unwrap();
    let foreign = json!({"id":"bob","name":"Bob","state":"active","storageBytes":1});
    for record in ["{".to_owned(), foreign.to_string()] {
        fs::write(folder.join("account.json"), record).unwrap();
        assert!(router(&path, None).is_err());
    }
}
