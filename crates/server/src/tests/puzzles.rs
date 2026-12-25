use std::fs::{self, File};
use std::path::Path;
use std::time::Duration;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::response::Response;
use serde_json::{Value, json};
use tower::ServiceExt;

use super::{Preview, arguments, workos};
use crate::reports::Reports;

const LIST: &str = "/api/puzzles/packages";
/// The SHA-256 of "easy puzzles" and of "hard puzzles".
const EASY: &str = "080f008bfaf4dca7cefae4f09a2f55055f57d13c2e4e9b30525797a4719832f6";
const HARD: &str = "b311695d977d8eeb8ce98ee78d4464b4956b18c0edca1c1e9b7d83bb96326782";

fn list(packages: &Value) -> Value {
    json!({"source":"Lichess puzzle database","license":"CC0","packages":packages})
}

fn folder(root: &Path) -> String {
    let folder = root.join("puzzles");
    fs::create_dir(&folder).unwrap();
    fs::write(folder.join(EASY), "easy puzzles").unwrap();
    fs::write(folder.join(HARD), "hard puzzles").unwrap();
    let packages = json!([
        {"id":"rating-800-1","minRating":800,"maxRating":999,"formatVersion":1,"bytes":12,"sha256":EASY},
        {"id":"rating-2400-1","minRating":2400,"maxRating":null,"formatVersion":1,"bytes":12,"sha256":HARD}
    ]);
    fs::write(folder.join("puzzles.json"), list(&packages).to_string()).unwrap();
    folder.to_str().unwrap().to_owned()
}

fn request(sha256: &str, code: &str) -> Request<Body> {
    Request::get(format!("{LIST}/{sha256}"))
        .header(header::AUTHORIZATION, format!("Bearer {code}"))
        .body(Body::empty())
        .unwrap()
}

fn part(sha256: &str, code: &str, range: &str) -> Request<Body> {
    let mut request = request(sha256, code);
    request
        .headers_mut()
        .insert(header::RANGE, range.parse().unwrap());
    request
}

fn wait(response: &Response) -> u64 {
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    response.headers()[header::RETRY_AFTER]
        .to_str()
        .unwrap()
        .parse()
        .unwrap()
}

impl Preview {
    fn start_with_puzzles(&mut self, folder: &str) -> Result<(), String> {
        let config = self.directory.path().join("config.json");
        let settings = arguments(&config, &["--port", "8134", "--puzzles", folder]);
        self.app = crate::router(&settings, Reports::default(), workos::exchange)
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    fn with_puzzles(settings: &Value) -> Self {
        let mut preview = Self::administered(settings);
        let folder = folder(preview.directory.path());
        preview.start_with_puzzles(&folder).unwrap();
        preview
    }

    /// The large package and the small one together are exactly 1 GB.
    fn with_one_gigabyte() -> Self {
        let mut preview = Self::new();
        let folder = folder(preview.directory.path());
        let large = Path::new(&folder).join("large");
        File::create(large).unwrap().set_len(999_999_988).unwrap();
        let packages = json!([
            {"bytes":999_999_988,"sha256":"large"},
            {"bytes":12,"sha256":EASY}
        ]);
        let path = Path::new(&folder).join("puzzles.json");
        fs::write(path, list(&packages).to_string()).unwrap();
        preview.start_with_puzzles(&folder).unwrap();
        preview
    }

    async fn start_download(&self, request: Request<Body>) -> Response {
        self.app.clone().oneshot(request).await.unwrap()
    }

    async fn download(&self, request: Request<Body>, status: StatusCode) -> (Response, String) {
        let (parts, body) = self.start_download(request).await.into_parts();
        assert_eq!(parts.status, status);
        assert_eq!(
            parts.headers[header::CONTENT_TYPE],
            "application/octet-stream"
        );
        assert_eq!(parts.headers[header::CACHE_CONTROL], "no-store");
        let bytes = to_bytes(body, 100).await.unwrap();
        assert_eq!(
            parts.headers[header::CONTENT_LENGTH],
            bytes.len().to_string()
        );
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        (Response::from_parts(parts, Body::empty()), text)
    }
}

#[tokio::test]
async fn a_player_gets_the_list_and_whole_packages() {
    let preview = Preview::with_puzzles(&json!({}));
    assert_eq!(
        preview.get(LIST, &preview.bob, StatusCode::OK).await,
        json!({"source":"Lichess puzzle database","license":"CC0","packages":[
            {"id":"rating-800-1","minRating":800,"maxRating":999,"formatVersion":1,"bytes":12,
             "sha256":EASY,"url":format!("/api/puzzles/packages/{EASY}")},
            {"id":"rating-2400-1","minRating":2400,"maxRating":null,"formatVersion":1,"bytes":12,
             "sha256":HARD,"url":format!("/api/puzzles/packages/{HARD}")}
        ]})
    );
    for (sha256, text) in [(EASY, "easy puzzles"), (HARD, "hard puzzles")] {
        let request = request(sha256, &preview.bob);
        assert_eq!(preview.download(request, StatusCode::OK).await.1, text);
    }
    for unknown in [&"0".repeat(64), "puzzles.json", "..%2Fconfig.json"] {
        let answer = preview
            .api(request(unknown, &preview.bob), StatusCode::NOT_FOUND)
            .await;
        assert_eq!(answer, json!({"error":"Puzzle package not found."}));
    }
}

#[tokio::test]
async fn a_broken_download_goes_on_where_it_stopped() {
    let preview = Preview::with_puzzles(&json!({}));
    let rest = part(EASY, &preview.bob, "bytes=5-");
    let (response, text) = preview.download(rest, StatusCode::PARTIAL_CONTENT).await;
    assert_eq!(text, "puzzles");
    assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes 5-11/12");
    for range in ["bytes=12-", "bytes=0-1,3-4"] {
        let answer = preview
            .api(
                part(EASY, &preview.bob, range),
                StatusCode::RANGE_NOT_SATISFIABLE,
            )
            .await;
        assert_eq!(
            answer,
            json!({"error":"This puzzle package has no such range."})
        );
    }
}

#[tokio::test]
async fn an_account_that_waits_gets_no_puzzles() {
    let preview = Preview::with_puzzles(&json!({"workos":{"clientId":"client_preview"}}));
    let browser = preview.login("One").await;
    let package = format!("{LIST}/{EASY}");
    for uri in [LIST, package.as_str()] {
        assert_eq!(
            preview.api(browser.get(uri), StatusCode::FORBIDDEN).await,
            json!({"error":"This account waits for approval."})
        );
        let anonymous = Request::get(uri).body(Body::empty()).unwrap();
        preview.api(anonymous, StatusCode::UNAUTHORIZED).await;
    }
}

#[tokio::test]
async fn an_account_downloads_two_packages_at_a_time() {
    let preview = Preview::with_puzzles(&json!({}));
    let first = preview.start_download(request(EASY, &preview.bob)).await;
    let second = preview.start_download(request(HARD, &preview.bob)).await;
    assert_eq!(second.status(), StatusCode::OK);
    let third = preview.start_download(request(EASY, &preview.bob)).await;
    assert_eq!(wait(&third), 5);
    let other = request(EASY, &preview.alice);
    preview.download(other, StatusCode::OK).await;

    to_bytes(first.into_body(), 100).await.unwrap();
    let again = request(EASY, &preview.bob);
    preview.download(again, StatusCode::OK).await;
    drop(second);
    let missing = part(EASY, &preview.bob, "bytes=12-");
    preview
        .api(missing, StatusCode::RANGE_NOT_SATISFIABLE)
        .await;
    let both = [
        preview.start_download(request(EASY, &preview.bob)).await,
        preview.start_download(request(HARD, &preview.bob)).await,
    ];
    assert!(both.iter().all(|answer| answer.status() == StatusCode::OK));
}

#[tokio::test]
async fn an_account_downloads_one_gigabyte_a_day() {
    let preview = Preview::with_one_gigabyte();
    let running = preview.start_download(request("large", &preview.bob)).await;
    assert_eq!(running.status(), StatusCode::OK);
    wait(&preview.start_download(request("large", &preview.bob)).await);
    drop(running);
    let small = request(EASY, &preview.bob);
    preview.download(small, StatusCode::OK).await;
    let whole = preview.start_download(request("large", &preview.bob)).await;
    to_bytes(whole.into_body(), 1_000_000_000).await.unwrap();
    let refused = preview.start_download(request(EASY, &preview.bob)).await;
    let seconds = wait(&refused);
    assert!((86_000..=86_400).contains(&seconds), "{seconds}");
    let other = request(EASY, &preview.alice);
    preview.download(other, StatusCode::OK).await;
}

#[tokio::test(start_paused = true)]
async fn a_download_from_yesterday_frees_nothing_of_today() {
    let preview = Preview::with_one_gigabyte();
    let yesterday = preview.start_download(request("large", &preview.bob)).await;
    tokio::time::advance(Duration::from_hours(24)).await;
    let today = preview.start_download(request("large", &preview.bob)).await;
    assert_eq!(today.status(), StatusCode::OK);
    drop(yesterday);
    let another = preview.start_download(request("large", &preview.bob)).await;
    assert_eq!(wait(&another), 86_400);
}

#[tokio::test]
async fn a_folder_that_differs_from_its_list_is_refused() {
    let mut preview = Preview::new();
    let folder = folder(preview.directory.path());
    let easy = Path::new(&folder).join(EASY);
    let packages = Path::new(&folder).join("puzzles.json");
    let (easy_name, packages_name) = (easy.display(), packages.display());
    fs::write(&easy, "easy").unwrap();
    assert_eq!(
        preview.start_with_puzzles(&folder).unwrap_err(),
        format!("{easy_name}: Expected a file of 12 bytes.")
    );
    fs::remove_file(&easy).unwrap();
    let error = preview.start_with_puzzles(&folder).unwrap_err();
    assert!(error.starts_with(&format!("{easy_name}: ")), "{error}");
    fs::write(&packages, "{}").unwrap();
    let error = preview.start_with_puzzles(&folder).unwrap_err();
    assert_eq!(
        error,
        format!("{packages_name}: missing field `packages` at line 1 column 2")
    );
}

#[tokio::test]
async fn a_server_without_puzzles_says_so() {
    let preview = Preview::new();
    let package = format!("{LIST}/{EASY}");
    for uri in [LIST, package.as_str()] {
        assert_eq!(
            preview.get(uri, &preview.bob, StatusCode::NOT_FOUND).await,
            json!({"error":"Unknown endpoint."})
        );
    }
}
