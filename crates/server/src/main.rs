//! Shared reference searches and private, versioned analyses for the web client.

mod accounts;
mod activity;
mod administration;
mod analyses;
mod diagnostics;
mod downloads;
mod editor;
mod engine;
mod feedback;
mod log;
mod mail;
mod origin;
mod puzzles;
mod references;
mod reports;
mod storage;
mod training;
mod web;
mod workos;

#[cfg(test)]
mod tests;

use std::error::Error;
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Extension, Json, Router};
use clap::Parser;
use serde::Serialize;
use serde_json::json;
use tokio::net::TcpListener;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

use accounts::{Accounts, Collection, User};
use diagnostics::SaveDiagnostics;
use downloads::Bucket;
use engine::{SignIn, TimeLeft};
use mail::Mail;
use origin::Origin;
use reports::Reports;
use storage::{Overview, Standing};

#[derive(Parser)]
#[command(about = "Serve a zobrist library locally or behind an HTTPS reverse proxy")]
struct Arguments {
    /// JSON file listing collections, users and access code hashes.
    #[arg(long)]
    config: PathBuf,
    /// Listener IP address. Any address other than 127.0.0.1 requires --public-origin.
    #[arg(long, default_value_t = IpAddr::V4(Ipv4Addr::LOCALHOST))]
    bind: IpAddr,
    /// External HTTPS origin served by the reverse proxy, with an optional port.
    #[arg(long, value_parser = Origin::public)]
    public_origin: Option<Origin>,
    /// TCP port to listen on.
    #[arg(long)]
    port: u16,
    /// Unix socket of the program that runs an engine for the players.
    #[arg(long, default_value = "/run/zobrist-engine/socket")]
    engine_socket: PathBuf,
    /// Directory containing the built web client.
    #[arg(long)]
    web: Option<PathBuf>,
    /// Directory containing `puzzles.json` and the puzzle packages that it lists.
    #[arg(long)]
    puzzles: Option<PathBuf>,
    /// Set from `ZOBRIST_SAVE_DIAGNOSTICS`, never from the command line.
    #[arg(skip)]
    save_diagnostics: Option<SaveDiagnostics>,
    /// Only tests replace this, so that they send nothing.
    #[arg(skip = Arc::new(mail::resend) as mail::Post)]
    post: mail::Post,
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let mut arguments = Arguments::parse();
    arguments.save_diagnostics = SaveDiagnostics::from_environment()?;
    let app = router(&arguments, Reports::from_environment()?, workos::exchange)?;
    let listener = TcpListener::bind((arguments.bind, arguments.port)).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

fn router(
    arguments: &Arguments,
    reports: Reports,
    exchange: workos::Exchange,
) -> Result<Router, Box<dyn Error>> {
    if arguments.bind != Ipv4Addr::LOCALHOST && arguments.public_origin.is_none() {
        return Err("Binding outside 127.0.0.1 requires --public-origin.".into());
    }
    let origin = arguments.public_origin.clone().unwrap_or(Origin::Local);
    let accounts = Arc::new(Accounts::load(&arguments.config, origin)?);
    let storage = accounts.storage.clone();
    let auth = workos::routes(accounts.workos.clone(), arguments.port, exchange)?;
    let mail = Mail::open(
        storage.shared_file("email.json"),
        arguments.post.clone(),
        storage.log().clone(),
    );
    let web_errors = reports.web.is_some();
    let engine = engine::Remote::open(storage.clone(), arguments.engine_socket.clone());
    let hours = engine.clone();
    let me = move |Extension(user): Extension<User>, Extension(profile): Extension<Profile>| async move {
        let active = matches!(profile.account.standing(), Standing::Active { .. });
        let engine = active.then(|| hours.time_left(&user.id)).flatten();
        let mut response = Json(Me { profile, engine }).into_response();
        if web_errors {
            response
                .headers_mut()
                .insert("x-zobrist-web-errors", HeaderValue::from_static("1"));
        }
        response
    };
    let api = Router::new()
        .route("/me", get(me))
        .merge(references::routes())
        .merge(downloads::routes(Bucket::beside(&arguments.config)?))
        .merge(analyses::routes(
            storage.clone(),
            arguments.save_diagnostics.clone(),
        ))
        .merge(editor::routes())
        .merge(training::routes(storage.clone()))
        .merge(feedback::routes(storage.clone(), mail.clone()))
        .merge(log::routes(storage.clone()))
        .merge(mail::routes(storage.clone(), mail))
        .merge(engine::routes(engine.clone(), storage.clone()))
        .merge(if accounts.activity {
            activity::routes(storage.clone())
        } else {
            Router::new()
        })
        .merge(match &arguments.puzzles {
            Some(directory) => puzzles::routes(directory)?,
            None => Router::new(),
        })
        .merge(administration::routes(storage))
        .fallback(|| async { ApiError(StatusCode::NOT_FOUND, "Unknown endpoint.") });
    let api = reports
        .attach(api)
        .method_not_allowed_fallback(|| async {
            ApiError(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed.")
        })
        .layer(middleware::from_fn_with_state(accounts, authenticate));
    let mut app = auth
        .nest_service("/api", api)
        .merge(engine::connection(engine));
    if let Some(directory) = &arguments.web {
        app = app.merge(web::routes(directory)?);
    }
    if let Some(origin) = &arguments.public_origin {
        app = origin.protect(app);
    }
    Ok(app)
}

/// The answer of `/me`.
#[derive(Serialize)]
struct Me {
    #[serde(flatten)]
    profile: Profile,
    /// Only for an active account that has the engine on the server.
    #[serde(skip_serializing_if = "Option::is_none")]
    engine: Option<TimeLeft>,
}

/// Only an active account learns which collections it may read.
#[derive(Clone, Serialize)]
struct Profile {
    #[serde(flatten)]
    account: Overview,
    collections: Vec<Collection>,
}

async fn authenticate(
    State(accounts): State<Arc<Accounts>>,
    mut request: Request,
    next: Next,
) -> Response {
    let identified = accounts
        .identify(request.headers())
        .and_then(|user| Some((accounts.storage.account(&user.id)?, user)));
    let response = if let Some((account, user)) = identified {
        let refusal = match account.standing() {
            Standing::Active { .. } => None,
            Standing::Waiting => Some("This account waits for approval."),
            Standing::Blocked { .. } => Some("This account is blocked."),
        };
        let own_state = request.method() == Method::GET && request.uri().path() == "/me";
        if let Some(message) = refusal.filter(|_| !own_state) {
            return no_store(ApiError(StatusCode::FORBIDDEN, message).into_response());
        }
        request.extensions_mut().insert(Profile {
            account,
            collections: if refusal.is_none() {
                user.collections.clone()
            } else {
                Vec::new()
            },
        });
        let sign_in = SignIn::new(accounts.clone(), request.headers().clone());
        request.extensions_mut().insert(sign_in);
        request.headers_mut().remove(header::AUTHORIZATION);
        request.headers_mut().remove(header::COOKIE);
        request.headers_mut().remove(workos::NONCE);
        request.extensions_mut().insert(user);
        next.run(request).await
    } else {
        let mut response =
            ApiError(StatusCode::UNAUTHORIZED, "Invalid access code.").into_response();
        response
            .headers_mut()
            .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        response
    };
    no_store(response)
}

fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// For requests to the few services that the server uses. It follows no redirect to another one.
fn https_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .new_agent()
}

struct ApiError(StatusCode, &'static str);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}
