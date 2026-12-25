//! The connection to the program that runs the engine. It uses a Unix socket, so the rights of
//! that file decide who may use the engine, and nobody can reach it over the network.

use std::io;
use std::path::Path;
use std::time::Duration;

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt as _, StreamExt as _};
use tokio::sync::watch;
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use zobrist_engine::remote::{Program, Progress, Report, Request};

use super::{MESSAGE_BYTES, SENDING};

#[cfg(unix)]
type Stream = tokio::net::UnixStream;
/// A placeholder, because only Unix has the program.
#[cfg(not(unix))]
type Stream = tokio::io::DuplexStream;

/// An engine may have to start on another computer first.
const STARTING: Duration = Duration::from_mins(1);
/// The program answers a ping every 30 seconds, so without two answers it is gone.
const SILENCE: Duration = Duration::from_secs(75);

pub(super) struct Ears(SplitStream<WebSocketStream<Stream>>);

pub(super) struct Mouth(SplitSink<WebSocketStream<Stream>, Message>);

/// Begins to use the engine. Nothing if the program does not answer in time.
pub(super) async fn call(socket: &Path) -> Option<(Program, Ears, Mouth)> {
    timeout(STARTING, async {
        let config = WebSocketConfig::default()
            .max_message_size(Some(MESSAGE_BYTES))
            .max_frame_size(Some(MESSAGE_BYTES));
        let stream = connect(socket).await.ok()?;
        let (connection, _) =
            tokio_tungstenite::client_async_with_config("ws://engine/", stream, Some(config))
                .await
                .ok()?;
        let (mouth, ears) = connection.split();
        let mut ears = Ears(ears);
        match ears.next().await? {
            Report::Started(program) => Some((program, ears, Mouth(mouth))),
            Report::Snapshot(_) | Report::Refused { .. } => None,
        }
    })
    .await
    .ok()?
}

#[cfg(unix)]
async fn connect(socket: &Path) -> io::Result<Stream> {
    Stream::connect(socket).await
}

#[cfg(not(unix))]
async fn connect(_: &Path) -> io::Result<Stream> {
    Err(io::ErrorKind::Unsupported.into())
}

impl Ears {
    async fn next(&mut self) -> Option<Report> {
        loop {
            if let Message::Text(text) = timeout(SILENCE, self.0.next()).await.ok()??.ok()? {
                return serde_json::from_str(&text).ok();
            }
        }
    }

    /// Keeps the newest lines until the program or the engine ends.
    pub(super) async fn listen(&mut self, newest: &watch::Sender<Option<Progress>>) {
        // The server has read every position itself, so the program never refuses one.
        while let Some(Report::Snapshot(progress)) = self.next().await {
            newest.send_replace(Some(progress));
        }
    }
}

impl Mouth {
    async fn send(&mut self, message: Message) -> Option<()> {
        timeout(SENDING, self.0.send(message)).await.ok()?.ok()
    }

    pub(super) async fn say(&mut self, request: &Request) -> Option<()> {
        let text = serde_json::to_string(request).ok()?;
        self.send(Message::text(text)).await
    }

    pub(super) async fn ping(&mut self) -> Option<()> {
        self.send(Message::Ping(Vec::new().into())).await
    }
}
