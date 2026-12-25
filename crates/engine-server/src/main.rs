//! Runs a UCI engine for a zobrist server and apart from it, so that a faulty engine can neither
//! read nor slow down what the server does. The server speaks for the player, whom this program
//! never learns about.

#[cfg(unix)]
mod host;

use std::path::PathBuf;
#[cfg(unix)]
use std::{fs, io, path::Path};

use clap::Parser;
#[cfg(unix)]
use tokio::net::UnixListener;

#[derive(Parser)]
#[command(about = "Run a chess engine for a zobrist server on this computer")]
#[cfg_attr(not(unix), expect(dead_code, reason = "only Unix has the socket"))]
struct Arguments {
    /// The UCI engine to run.
    #[arg(long)]
    engine: PathBuf,
    /// Unix socket to create. Whoever may write to it can use the engine.
    #[arg(long)]
    socket: PathBuf,
    /// Search threads of the engine.
    #[arg(long)]
    threads: u32,
    /// Megabytes for the hash table of the engine.
    #[arg(long)]
    hash: u32,
}

#[cfg(unix)]
#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    use std::collections::BTreeMap;

    let arguments = Arguments::parse();
    let host = host::Host::new(
        arguments.engine,
        BTreeMap::from([
            ("Threads".to_owned(), arguments.threads.to_string()),
            ("Hash".to_owned(), arguments.hash.to_string()),
        ]),
    )?;
    let listener = listen(&arguments.socket)?;
    axum::serve(listener, host::router(host)).await
}

/// Creates the socket, also in the place of one that a killed program left behind.
#[cfg(unix)]
fn listen(path: &Path) -> io::Result<UnixListener> {
    use std::os::unix::fs::FileTypeExt as _;
    use std::os::unix::net::UnixStream;

    let abandoned = || {
        let socket = fs::symlink_metadata(path).is_ok_and(|file| file.file_type().is_socket());
        socket
            && UnixStream::connect(path)
                .is_err_and(|error| error.kind() == io::ErrorKind::ConnectionRefused)
    };
    match UnixListener::bind(path) {
        Err(error) if error.kind() == io::ErrorKind::AddrInUse && abandoned() => {
            fs::remove_file(path)?;
            UnixListener::bind(path)
        }
        result => result,
    }
}

#[cfg(not(unix))]
fn main() -> Result<(), &'static str> {
    Arguments::parse();
    Err("This program needs a system with Unix sockets.")
}
