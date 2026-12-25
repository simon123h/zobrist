use std::fs;
use std::path::PathBuf;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};

use super::Preview;
use super::storage::ONE;

const ACCOUNTS: &str = "/api/admin/accounts";
const LIMITS: &str = "/api/admin/limits";

/// Alice administers, and an account gets 8,192 bytes until somebody changes the plans.
fn preview() -> Preview {
    Preview::administered(&json!({
        "workos":{"clientId":"client_preview"}, "signUp":"approval",
        "storage":{"totalBytes":65536,"accountBytes":8192}
    }))
}

fn limits(free: u64, plus: u64, total: u64) -> Value {
    json!({"freeBytes":free,"plusBytes":plus,"totalBytes":total})
}

fn restart(preview: &mut Preview) {
    preview.configure(&json!({}));
}

impl Preview {
    async fn change(&self, method: &str, uri: &str, body: &Value, status: StatusCode) -> Value {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::AUTHORIZATION, format!("Bearer {}", self.alice))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        self.api(request, status).await
    }

    async fn set_limits(&self, limits: &Value, status: StatusCode) -> Value {
        self.change("PUT", LIMITS, limits, status).await
    }

    async fn set_tier(&self, id: &str, tier: &str, status: StatusCode) -> Value {
        let uri = format!("{ACCOUNTS}/{id}/tier");
        self.change("PUT", &uri, &json!({"tier":tier}), status)
            .await
    }

    /// The limit of each account, and whether it follows its plan.
    async fn storage(&self) -> Vec<(String, u64, bool)> {
        let register = self.get(ACCOUNTS, &self.alice, StatusCode::OK).await;
        register["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|account| {
                (
                    account["name"].as_str().unwrap().to_owned(),
                    account["storageBytes"].as_u64().unwrap(),
                    account["byPlan"] == true,
                )
            })
            .collect()
    }

    fn shared(&self, name: &str) -> PathBuf {
        self.directory
            .path()
            .join("config.json.analyses")
            .join(name)
    }
}

fn storage(alice: (u64, bool), bob: (u64, bool)) -> Vec<(String, u64, bool)> {
    vec![
        ("Alice".into(), alice.0, alice.1),
        ("Bob".into(), bob.0, bob.1),
    ]
}

#[tokio::test]
async fn accounts_follow_their_plan_also_after_a_restart() {
    let mut preview = preview();
    let register = preview.get(ACCOUNTS, &preview.alice, StatusCode::OK).await;
    for (name, bytes) in [
        ("freeBytes", 8192),
        ("plusBytes", 8192),
        ("totalBytes", 65536),
    ] {
        assert_eq!(register[name], bytes);
    }
    assert_eq!(preview.storage().await, storage((8192, true), (8192, true)));

    preview.set_tier("bob", "plus", StatusCode::OK).await;
    let register = preview
        .set_limits(&limits(4096, 20480, 40960), StatusCode::OK)
        .await;
    assert_eq!(register["freeBytes"], 4096);
    assert_eq!(register["plusBytes"], 20480);
    assert_eq!(register["totalBytes"], 40960);
    assert_eq!(register["assignedBytes"], 24576);
    for _ in 0..2 {
        assert_eq!(
            preview.storage().await,
            storage((4096, true), (20480, true))
        );
        restart(&mut preview);
    }
    assert_eq!(
        preview.get("/api/me", &preview.bob, StatusCode::OK).await,
        json!({"id":"bob","name":"Bob","state":"active","storageBytes":20480,"usedBytes":0,
        "administrator":false,"tier":"plus","collections":[
            {"id":"archive","name":"Archive"}
        ]})
    );
    preview.set_tier("bob", "free", StatusCode::OK).await;
    assert_eq!(preview.storage().await, storage((4096, true), (4096, true)));
}

#[tokio::test]
async fn a_limit_by_hand_wins_until_it_is_taken_back() {
    let mut preview = preview();
    let by_hand = json!({"state":"active","storageBytes":12288});
    preview.decide("bob", &by_hand, StatusCode::OK).await;
    preview
        .set_limits(&limits(4096, 20480, 65536), StatusCode::OK)
        .await;
    preview.set_tier("bob", "plus", StatusCode::OK).await;
    for _ in 0..2 {
        assert_eq!(
            preview.storage().await,
            storage((4096, true), (12288, false))
        );
        restart(&mut preview);
    }
    preview
        .decide("bob", &json!({"state":"blocked"}), StatusCode::OK)
        .await;
    preview
        .set_limits(&limits(4096, 16384, 65536), StatusCode::OK)
        .await;
    preview
        .decide("bob", &json!({"state":"active"}), StatusCode::OK)
        .await;
    assert_eq!(
        preview.storage().await,
        storage((4096, true), (16384, true))
    );
}

#[tokio::test]
async fn an_account_from_before_keeps_its_limit_and_an_older_server_reads_a_new_record() {
    let mut preview = preview();
    let record = preview.alice_analysis("").join("account.json");
    let old = r#"{"id":"alice","name":"Alice","tier":"free","state":"active","storageBytes":8192}"#;
    fs::create_dir_all(record.parent().unwrap()).unwrap();
    fs::write(&record, old).unwrap();
    restart(&mut preview);
    preview
        .set_limits(&limits(4096, 4096, 65536), StatusCode::OK)
        .await;
    assert_eq!(
        preview.storage().await,
        storage((8192, false), (4096, true))
    );
    assert_eq!(fs::read_to_string(&record).unwrap(), old);

    preview
        .decide("alice", &json!({"state":"active"}), StatusCode::OK)
        .await;
    let new: Value = serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
    assert_eq!(
        new,
        json!({"id":"alice","name":"Alice","tier":"free","state":"active",
            "storageBytes":4096,"byPlan":true})
    );
}

#[tokio::test]
async fn plans_never_promise_more_than_the_total_and_can_always_be_lowered() {
    let preview = preview();
    let refused = json!({"error":"The server does not have this much storage left to give."});
    preview.set_tier("bob", "plus", StatusCode::OK).await;
    for too_much in [
        // Each plan fits, but not both accounts together.
        limits(8192, 12288, 16384),
        limits(4096, 20480, 16384),
        limits(20480, 4096, 16384),
        limits(u64::MAX, u64::MAX, u64::MAX - 1),
    ] {
        assert_eq!(
            preview.set_limits(&too_much, StatusCode::CONFLICT).await,
            refused
        );
    }
    assert_eq!(preview.storage().await, storage((8192, true), (8192, true)));
    // The total may go below what is given already. Then nobody gets more.
    preview
        .set_limits(&limits(8192, 8192, 8192), StatusCode::OK)
        .await;
    assert_eq!(
        preview
            .set_limits(&limits(8192, 8193, 8193), StatusCode::CONFLICT)
            .await,
        refused
    );
    preview
        .set_limits(&limits(4096, 8192, 8192), StatusCode::OK)
        .await;
    assert_eq!(preview.storage().await, storage((4096, true), (8192, true)));

    // Another plan has to fit as well.
    assert_eq!(
        preview
            .set_tier("alice", "plus", StatusCode::CONFLICT)
            .await,
        refused
    );
    preview.set_tier("bob", "free", StatusCode::OK).await;
}

#[tokio::test]
async fn an_account_from_the_configuration_keeps_its_limit_when_the_total_is_lowered() {
    let mut preview = preview();
    preview
        .set_limits(&limits(8192, 8192, 8192), StatusCode::OK)
        .await;
    for _ in 0..2 {
        assert_eq!(preview.storage().await, storage((8192, true), (8192, true)));
        restart(&mut preview);
    }
    preview
        .set_limits(&limits(4096, 4096, 8192), StatusCode::OK)
        .await;
    assert_eq!(preview.storage().await, storage((4096, true), (4096, true)));
}

#[tokio::test]
async fn new_accounts_follow_the_plan_unless_their_limit_is_given() {
    let mut preview = preview();
    let invitation = |email: &str| json!({"email":email});
    preview
        .change(
            "POST",
            ACCOUNTS,
            &invitation("same@example.test"),
            StatusCode::OK,
        )
        .await;
    let register = preview
        .change(
            "POST",
            ACCOUNTS,
            &invitation("other@example.test"),
            StatusCode::OK,
        )
        .await;
    assert_eq!(register["assignedBytes"], 32768);
    let register = preview
        .set_limits(&limits(4096, 4096, 65536), StatusCode::OK)
        .await;
    assert_eq!(register["assignedBytes"], 16384);
    let own = json!({"email":"own@example.test","storageBytes":8192});
    preview.change("POST", ACCOUNTS, &own, StatusCode::OK).await;
    // Older servers refuse any other member and then do not start.
    let invited = json!([
        {"email":"same@example.test","storageBytes":4096},
        {"email":"other@example.test","storageBytes":4096},
        {"email":"own@example.test","storageBytes":8192}
    ]);
    let stored: Value =
        serde_json::from_slice(&fs::read(preview.shared("invited.json")).unwrap()).unwrap();
    assert_eq!(stored, invited);
    restart(&mut preview);
    let register = preview.get(ACCOUNTS, &preview.alice, StatusCode::OK).await;
    assert_eq!(register["invited"], invited);

    preview.login("One").await;
    preview
        .set_limits(&limits(12288, 12288, 65536), StatusCode::OK)
        .await;
    let register = preview.get(ACCOUNTS, &preview.alice, StatusCode::OK).await;
    assert_eq!(register["accounts"][2]["id"], ONE);
    assert_eq!(register["accounts"][2]["storageBytes"], 12288);
    assert_eq!(register["accounts"][2]["byPlan"], true);
    assert_eq!(
        register["invited"],
        json!([
            {"email":"other@example.test","storageBytes":12288},
            {"email":"own@example.test","storageBytes":8192}
        ])
    );
}

#[tokio::test]
async fn an_invitation_that_an_older_server_replaced_keeps_its_own_limit() {
    let mut preview = preview();
    for email in ["replaced@example.test", "same@example.test"] {
        let follows_the_plan = json!({"email":email});
        preview
            .change("POST", ACCOUNTS, &follows_the_plan, StatusCode::OK)
            .await;
    }
    // Older servers know this file only, so they leave the list of those that follow the plan.
    fs::write(
        preview.shared("invited.json"),
        r#"[{"email":"same@example.test","storageBytes":8192},
            {"email":"replaced@example.test","storageBytes":12288}]"#,
    )
    .unwrap();
    restart(&mut preview);
    let register = preview
        .set_limits(&limits(4096, 4096, 65536), StatusCode::OK)
        .await;
    assert_eq!(
        register["invited"],
        json!([
            {"email":"same@example.test","storageBytes":4096},
            {"email":"replaced@example.test","storageBytes":12288}
        ])
    );
}

#[tokio::test]
async fn an_invitation_follows_its_plan_after_a_stop_between_the_two_files() {
    let mut preview = preview();
    let follows_the_plan = json!({"email":"same@example.test"});
    preview
        .change("POST", ACCOUNTS, &follows_the_plan, StatusCode::OK)
        .await;
    let before = fs::read(preview.shared("invited.json")).unwrap();
    preview
        .set_limits(&limits(4096, 4096, 65536), StatusCode::OK)
        .await;
    let another = json!({"email":"another@example.test"});
    preview
        .change("POST", ACCOUNTS, &another, StatusCode::OK)
        .await;
    // The server stopped after it wrote the list of those that follow the plan.
    fs::write(preview.shared("invited.json"), before).unwrap();
    restart(&mut preview);
    let register = preview.get(ACCOUNTS, &preview.alice, StatusCode::OK).await;
    assert_eq!(
        register["invited"],
        json!([{"email":"same@example.test","storageBytes":4096}])
    );
}

#[tokio::test]
async fn who_waited_with_another_plan_gets_its_limit_with_the_first_access() {
    let mut preview = preview();
    preview
        .set_limits(&limits(4096, 12288, 65536), StatusCode::OK)
        .await;
    preview.login("One").await;
    preview.set_tier(ONE, "plus", StatusCode::OK).await;
    preview.configure(&json!({"signUp":"open"}));
    preview.login("One").await;
    for _ in 0..2 {
        let register = preview.get(ACCOUNTS, &preview.alice, StatusCode::OK).await;
        assert_eq!(register["accounts"][2]["storageBytes"], 12288);
        assert_eq!(register["accounts"][2]["byPlan"], true);
        assert_eq!(register["assignedBytes"], 20480);
        restart(&mut preview);
    }
}

#[tokio::test]
async fn only_an_administrator_changes_the_limits_and_the_log_names_each_change() {
    let preview = preview();
    let request = Request::put(LIMITS)
        .header(header::AUTHORIZATION, format!("Bearer {}", preview.bob))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(limits(1, 1, 1).to_string()))
        .unwrap();
    assert_eq!(
        preview.api(request, StatusCode::FORBIDDEN).await,
        json!({"error":"Only for administrators."})
    );
    for invalid in [
        json!({"freeBytes":4096,"plusBytes":4096}),
        json!({"freeBytes":-1,"plusBytes":4096,"totalBytes":4096}),
        json!({"freeBytes":1,"plusBytes":1,"totalBytes":1,"price":1}),
    ] {
        assert_eq!(
            preview
                .set_limits(&invalid, StatusCode::UNPROCESSABLE_ENTITY)
                .await,
            json!({"error":"Invalid limits."})
        );
    }
    preview
        .set_limits(&limits(1, 65537, 65536), StatusCode::CONFLICT)
        .await;
    for _ in 0..2 {
        preview
            .set_limits(&limits(4096, 12288, 65536), StatusCode::OK)
            .await;
    }
    preview
        .decide(
            "bob",
            &json!({"state":"active","storageBytes":4096}),
            StatusCode::OK,
        )
        .await;
    preview
        .decide("bob", &json!({"state":"active"}), StatusCode::OK)
        .await;
    let log = preview
        .get("/api/admin/log", &preview.alice, StatusCode::OK)
        .await;
    let entries: Vec<Value> = log["entries"]
        .as_array()
        .unwrap()
        .iter()
        .cloned()
        .map(|mut entry| {
            entry.as_object_mut().unwrap().remove("time");
            entry
        })
        .collect();
    assert_eq!(
        entries,
        [
            json!({"by":"alice","kind":"storageChanged","account":"bob","storageBytes":4096,
                "byPlan":true}),
            json!({"by":"alice","kind":"storageChanged","account":"bob","storageBytes":4096}),
            json!({"by":"alice","kind":"limitsChanged","freeBytes":4096,"plusBytes":12288,
                "totalBytes":65536}),
        ]
    );
}

#[tokio::test]
async fn limits_that_cannot_be_kept_change_nothing_and_unusable_ones_stop_the_start() {
    let preview = preview();
    let file = preview.shared("limits.json");
    fs::create_dir_all(&file).unwrap();
    assert_eq!(
        preview
            .set_limits(
                &limits(4096, 4096, 65536),
                StatusCode::INTERNAL_SERVER_ERROR
            )
            .await,
        json!({"error":"Cannot change the account."})
    );
    assert_eq!(preview.storage().await, storage((8192, true), (8192, true)));
    fs::remove_dir(&file).unwrap();
    let config = preview.directory.path().join("config.json");
    for unusable in ["{", r#"{"freeBytes":2,"plusBytes":1,"totalBytes":1}"#] {
        fs::write(&file, unusable).unwrap();
        assert!(super::router(&config, None).is_err());
    }
}
