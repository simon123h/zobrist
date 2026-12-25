//! Stockfish as a part of the app. It speaks UCI through two pipes, like a program would.
//!
//! The crate is empty where Stockfish was not compiled in. `build.rs` says when that is.

#![cfg(stockfish)]

use std::io::{self, ErrorKind, PipeReader, PipeWriter};
use std::os::fd::IntoRawFd as _;
use std::sync::{Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// The Stockfish that runs now or ran last. There is room for one, because it talks through the
/// standard streams of the whole process.
static LATEST: Mutex<Option<JoinHandle<()>>> = Mutex::new(None);

/// The pipes to a running Stockfish. It ends when it reads `quit` or when the commands are dropped.
pub struct Pipes {
    /// Takes the commands, one in each line.
    pub commands: PipeWriter,
    /// Gives the answers, one in each line.
    pub answers: PipeReader,
}

#[expect(
    unsafe_code,
    reason = "Stockfish is C++ and is called through its C interface"
)]
mod bridge {
    unsafe extern "C" {
        /// Takes over both descriptors and returns once the engine has ended.
        fn zobrist_stockfish_run(input: i32, output: i32);
    }

    /// Runs one engine to its end.
    pub(super) fn run(input: i32, output: i32) {
        // SAFETY: `start` hands over two open descriptors that nothing else owns, and it never lets
        // two calls overlap.
        unsafe { zobrist_stockfish_run(input, output) }
    }
}

/// Starts Stockfish. A Stockfish that was told to end gets `patience` to do so. One that goes on
/// running keeps its place, and the start fails.
pub fn start(patience: Duration) -> io::Result<Pipes> {
    let deadline = Instant::now() + patience;
    let mut latest = loop {
        let latest = LATEST.lock().unwrap_or_else(PoisonError::into_inner);
        if latest.as_ref().is_none_or(JoinHandle::is_finished) {
            break latest;
        }
        drop(latest);
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                ErrorKind::ResourceBusy,
                "Stockfish is already analysing something else. Stop that analysis first.",
            ));
        }
        thread::sleep(Duration::from_millis(5));
    };
    let (input, commands) = io::pipe()?;
    let (answers, output) = io::pipe()?;
    *latest = Some(
        thread::Builder::new()
            .name("stockfish".to_owned())
            // What a program gets for its main function.
            .stack_size(8 * 1024 * 1024)
            .spawn(move || bridge::run(input.into_raw_fd(), output.into_raw_fd()))?,
    );
    Ok(Pipes { commands, answers })
}

/// Whether no Stockfish runs.
#[must_use]
pub fn has_ended() -> bool {
    LATEST
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_ref()
        .is_none_or(JoinHandle::is_finished)
}
