use std::fs;
use std::os::unix::fs::PermissionsExt as _;

use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{UnixListener, UnixStream};

use super::*;

/// A server's connection to a script in place of the engine.
async fn connection() -> UnixStream {
    let directory = tempfile::tempdir().unwrap();
    let engine = directory.path().join("engine");
    fs::write(
        &engine,
        "#!/bin/sh\nwhile read -r command; do case $command in uci) echo uciok ;; isready) echo readyok ;; quit) exit ;; esac done\n",
    )
    .unwrap();
    fs::set_permissions(&engine, fs::Permissions::from_mode(0o700)).unwrap();
    let host = Host::new(engine, BTreeMap::new()).unwrap();
    let socket = directory.path().join("socket");
    let listener = UnixListener::bind(&socket).unwrap();
    tokio::spawn(async { axum::serve(listener, router(host)).await });
    let mut server = UnixStream::connect(socket).await.unwrap();
    server
        .write_all(
            b"GET / HTTP/1.1\r\nHost: engine\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
              Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
        )
        .await
        .unwrap();
    server
}

// The clock of these tests jumps to the next event whenever nothing else is left to do.

#[tokio::test(start_paused = true)]
async fn a_silent_server_loses_the_connection_after_75_seconds() {
    let start = Instant::now();
    let mut heard = Vec::new();
    connection().await.read_to_end(&mut heard).await.unwrap();
    assert!(String::from_utf8_lossy(&heard).contains(r#""type":"started""#));
    assert_eq!(start.elapsed().as_secs(), 75);
}

#[tokio::test(start_paused = true)]
async fn a_connection_ends_after_an_hour_even_if_the_server_keeps_it_alive() {
    let start = Instant::now();
    let (mut answers, mut server) = connection().await.into_split();
    let pings = async {
        // An empty ping with the mask that every message of a client needs.
        while server.write_all(&[0x89, 0x80, 0, 0, 0, 0]).await.is_ok() {
            tokio::time::sleep(Duration::from_secs(30)).await;
        }
    };
    let mut heard = Vec::new();
    tokio::select! {
        () = pings => {}
        // The end can be a reset, because the last pings were never read.
        end = answers.read_to_end(&mut heard) => drop(end),
    }
    assert_eq!(start.elapsed().as_secs(), 3600);
}
