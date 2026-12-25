//! The engine and the connection that it works for.

use std::collections::BTreeMap;
use std::io;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use axum::routing::any;
use tokio::sync::Semaphore;
use tokio::task::spawn_blocking;
use tokio::time::{Instant, MissedTickBehavior, interval, timeout, timeout_at};
use zobrist_engine::Engine;
use zobrist_engine::remote::{Program, Progress, Report, Request};

#[cfg(test)]
mod tests;

/// A game of more than a thousand moves fits. Nothing else in a message can be long.
const MESSAGE_BYTES: usize = 64 * 1024;
/// How often the newest lines go out.
const PICTURE: Duration = Duration::from_millis(250);
/// The server ends an analysis itself. These limits hold if it fails to.
const LONGEST: Duration = Duration::from_hours(1);
/// The server sends a ping every 30 seconds, so without two of them it is gone.
const SILENCE: Duration = Duration::from_secs(75);
/// How long the server may take to accept a message.
const SENDING: Duration = Duration::from_secs(10);

pub(super) struct Host {
    path: PathBuf,
    settings: BTreeMap<String, String>,
    program: Program,
    /// Held by the connection whose engine runs, until that engine has ended.
    seat: Semaphore,
}

pub(super) fn router(host: Host) -> Router {
    Router::new()
        .route("/", any(connect))
        .with_state(Arc::new(host))
}

async fn connect(State(host): State<Arc<Host>>, upgrade: WebSocketUpgrade) -> Response {
    upgrade
        .max_message_size(MESSAGE_BYTES)
        .max_frame_size(MESSAGE_BYTES)
        .on_upgrade(async move |socket| host.serve(socket).await)
}

impl Host {
    pub(super) fn new(path: PathBuf, settings: BTreeMap<String, String>) -> io::Result<Self> {
        Ok(Self {
            program: Program::introduce(&path, &settings)?,
            path,
            settings,
            seat: Semaphore::new(1),
        })
    }

    async fn serve(&self, socket: WebSocket) {
        let Ok(_seat) = self.seat.acquire().await else {
            return;
        };
        let mut engine = None;
        drop(timeout(LONGEST, self.converse(socket, &mut engine)).await);
        // The engine gets a second to stop, which must not hold up the only thread.
        drop(spawn_blocking(move || drop(engine)).await);
    }

    /// Follows the newest position until the connection or the engine ends.
    async fn converse(&self, mut socket: WebSocket, running: &mut Option<Engine>) -> Option<()> {
        send(&mut socket, &Report::Started(self.program.clone())).await?;
        let mut picture = interval(PICTURE);
        picture.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut shown = None;
        let mut heard = Instant::now();
        loop {
            tokio::select! {
                message = timeout_at(heard + SILENCE, socket.recv()) => {
                    heard = Instant::now();
                    let Message::Text(text) = message.ok()??.ok()? else {
                        continue;
                    };
                    let Request::Follow(follow) = serde_json::from_str(&text).ok()? else {
                        continue;
                    };
                    let search = follow.search;
                    let Some(position) = follow.position() else {
                        send(&mut socket, &Report::Refused { search }).await?;
                        continue;
                    };
                    if let Some(engine) = running {
                        engine.set_search(search, position, follow.lines);
                    } else {
                        let engine = Engine::start_with_options(
                            &self.path,
                            search,
                            position,
                            follow.lines,
                            self.settings.clone(),
                            None,
                        );
                        *running = Some(engine.ok()?);
                    }
                }
                _ = picture.tick() => {
                    let Some(engine) = running else {
                        continue;
                    };
                    let progress = Progress::from(engine.snapshot().ok()?);
                    if shown.as_ref() != Some(&progress) {
                        send(&mut socket, &Report::Snapshot(progress.clone())).await?;
                        shown = Some(progress);
                    }
                }
            }
        }
    }
}

/// Hands over a message, or nothing if the server no longer takes any.
async fn send(socket: &mut WebSocket, report: &Report) -> Option<()> {
    let text = serde_json::to_string(report).ok()?;
    timeout(SENDING, socket.send(Message::text(text)))
        .await
        .ok()?
        .ok()
}
