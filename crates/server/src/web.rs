use std::fs;
use std::io;
use std::path::Path;

use axum::Router;
use axum::body::Bytes;
use axum::http::{HeaderValue, header};
use axum::response::{Html, IntoResponse as _};
use axum::routing::get;

/// The sets that a player can choose under Settings.
const PIECE_SETS: [&str; 6] = [
    "cburnett", "merida", "mpchess", "chessnut", "studio", "firi",
];

pub(super) fn routes(directory: &Path) -> io::Result<Router> {
    // Register the files once so request paths are never used for file access.
    let directory = directory.canonicalize()?;
    let web = directory.join("web.html");
    let index = if web.try_exists()? {
        web
    } else {
        directory.join("index.html")
    };
    if !index.symlink_metadata()?.is_file() {
        return Err(io::Error::other("Expected a regular web entry file."));
    }
    let html = Bytes::from(fs::read(index)?);
    let index = get(move || async move { Html(html) });
    let mut routes = Router::new()
        .route("/", index.clone())
        .route("/index.html", index);
    for set in PIECE_SETS {
        let pieces = directory.join("pieces").join(set);
        if !pieces.try_exists()? {
            continue;
        }
        if pieces.canonicalize()? != pieces {
            return Err(io::Error::other("Expected a local piece set."));
        }
        let license = pieces.join("LICENSE.txt");
        if license.try_exists()? && license.symlink_metadata()?.is_file() {
            let text = fs::read_to_string(license)?;
            routes = routes.route(
                &format!("/pieces/{set}/LICENSE.txt"),
                get(move || async move { text }),
            );
        }
        for side in ['w', 'b'] {
            for kind in ['K', 'Q', 'R', 'B', 'N', 'P'] {
                let name = format!("{side}{kind}.svg");
                let path = pieces.join(&name);
                if path.try_exists()? && path.symlink_metadata()?.is_file() {
                    let image = Bytes::from(fs::read(path)?);
                    routes =
                        routes.route(
                            &format!("/pieces/{set}/{name}"),
                            get(move || async move {
                                ([(header::CONTENT_TYPE, "image/svg+xml")], image)
                            }),
                        );
                }
            }
        }
    }
    let assets = directory.join("assets");
    if !assets.try_exists()? {
        return Ok(routes);
    }
    if assets.canonicalize()? != assets {
        return Err(io::Error::other("Expected a local assets directory."));
    }
    for entry in fs::read_dir(assets)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !entry.file_type()?.is_file()
            || name.starts_with('.')
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        {
            continue;
        }
        let content_type = match entry
            .path()
            .extension()
            .and_then(|extension| extension.to_str())
        {
            Some("js") => "text/javascript",
            Some("css") => "text/css",
            Some("svg") => "image/svg+xml",
            Some("png") => "image/png",
            Some("webp") => "image/webp",
            Some("woff2") => "font/woff2",
            Some("wasm") => "application/wasm",
            Some("txt") if matches!(name, "inter-license.txt" | "stockfish-license.txt") => {
                "text/plain; charset=utf-8"
            }
            _ => continue,
        };
        let bytes = Bytes::from(fs::read(entry.path())?);
        routes = routes.route(
            &format!("/assets/{name}"),
            get(move || async move {
                let mut response = ([(header::CONTENT_TYPE, content_type)], bytes).into_response();
                if content_type == "application/wasm" {
                    // An engine is large, and its name changes with its content.
                    response.headers_mut().insert(
                        header::CACHE_CONTROL,
                        HeaderValue::from_static("public, max-age=31536000, immutable"),
                    );
                }
                response
            }),
        );
    }
    Ok(routes)
}
