//! What an administrator can see and decide about the accounts of the server.

use axum::extract::rejection::{JsonRejection, PathRejection};
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, put};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use tokio::task::spawn_blocking;

use crate::storage::{Decision, PlanLimits, Refusal, Register, Storage, Tier};
use crate::{ApiError, User};

pub(super) const NOT_FOUND: ApiError = ApiError(StatusCode::NOT_FOUND, "Account not found.");
const FAILED: ApiError = ApiError(
    StatusCode::INTERNAL_SERVER_ERROR,
    "Cannot change the account.",
);

pub(super) fn routes(storage: Storage) -> Router {
    Router::new()
        .route("/admin/accounts", get(list).post(invite))
        .route("/admin/accounts/invited/{email}", delete(uninvite))
        .route("/admin/accounts/{id}", put(decide))
        .route("/admin/accounts/{id}/tier", put(set_tier))
        .route("/admin/limits", put(set_limits))
        .route_layer(middleware::from_fn_with_state(storage.clone(), authorize))
        .with_state(storage)
}

pub(super) async fn authorize(
    State(storage): State<Storage>,
    Extension(user): Extension<User>,
    request: Request,
    next: Next,
) -> Response {
    if storage.is_administrator(&user.id) {
        next.run(request).await
    } else {
        ApiError(StatusCode::FORBIDDEN, "Only for administrators.").into_response()
    }
}

async fn list(State(storage): State<Storage>) -> Json<Register> {
    Json(storage.register())
}

async fn decide(
    State(storage): State<Storage>,
    Extension(user): Extension<User>,
    id: Result<Path<String>, PathRejection>,
    decision: Result<Json<Decision>, JsonRejection>,
) -> Result<Json<Register>, ApiError> {
    let Path(id) = id.map_err(|_| NOT_FOUND)?;
    let Json(decision) =
        decision.map_err(|error| ApiError(error.status(), "Invalid account state."))?;
    change(storage, move |storage| {
        storage.decide(&user.id, &id, decision)
    })
    .await
}

async fn set_limits(
    State(storage): State<Storage>,
    Extension(user): Extension<User>,
    limits: Result<Json<PlanLimits>, JsonRejection>,
) -> Result<Json<Register>, ApiError> {
    let Json(limits) = limits.map_err(|error| ApiError(error.status(), "Invalid limits."))?;
    change(storage, move |storage| storage.set_limits(&user.id, limits)).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    tier: Tier,
}

async fn set_tier(
    State(storage): State<Storage>,
    Extension(user): Extension<User>,
    id: Result<Path<String>, PathRejection>,
    choice: Result<Json<Choice>, JsonRejection>,
) -> Result<Json<Register>, ApiError> {
    let Path(id) = id.map_err(|_| NOT_FOUND)?;
    let Json(Choice { tier }) =
        choice.map_err(|error| ApiError(error.status(), "Invalid plan."))?;
    change(storage, move |storage| {
        storage.set_tier(&user.id, &id, tier)
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Invitation {
    email: String,
    storage_bytes: Option<u64>,
}

async fn invite(
    State(storage): State<Storage>,
    Extension(user): Extension<User>,
    invitation: Result<Json<Invitation>, JsonRejection>,
) -> Result<Json<Register>, ApiError> {
    let Json(Invitation {
        email,
        storage_bytes,
    }) = invitation.map_err(|error| ApiError(error.status(), "Invalid account."))?;
    if !is_address(&email) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "Enter an email address."));
    }
    change(storage, move |storage| {
        storage.invite(&user.id, &email, storage_bytes)
    })
    .await
}

async fn uninvite(
    State(storage): State<Storage>,
    Extension(user): Extension<User>,
    email: Result<Path<String>, PathRejection>,
) -> Result<Json<Register>, ApiError> {
    let Path(email) = email.map_err(|_| NOT_FOUND)?;
    change(storage, move |storage| storage.uninvite(&user.id, &email)).await
}

/// The sign-in service decides which addresses exist. This only catches a slip.
fn is_address(email: &str) -> bool {
    email.len() <= 254
        && !email.contains(|character: char| character.is_whitespace() || character.is_control())
        && email.split_once('@').is_some_and(|(name, domain)| {
            !name.is_empty() && !domain.is_empty() && !domain.contains('@')
        })
}

async fn change(
    storage: Storage,
    change: impl FnOnce(&Storage) -> Result<(), Refusal> + Send + 'static,
) -> Result<Json<Register>, ApiError> {
    spawn_blocking(move || {
        change(&storage)?;
        Ok(Json(storage.register()))
    })
    .await
    .map_err(|_| FAILED)?
    .map_err(|refusal| match refusal {
        Refusal::Unknown => NOT_FOUND,
        Refusal::Taken => ApiError(
            StatusCode::CONFLICT,
            "This address already has an account or is already on the list.",
        ),
        Refusal::Administrator => ApiError(
            StatusCode::CONFLICT,
            "An administrator cannot be blocked here.",
        ),
        Refusal::Decided => ApiError(
            StatusCode::BAD_REQUEST,
            "An account can only be active or blocked.",
        ),
        Refusal::Total => ApiError(
            StatusCode::CONFLICT,
            "The server does not have this much storage left to give.",
        ),
        Refusal::Failed => FAILED,
    })
}
