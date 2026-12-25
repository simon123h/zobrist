//! The Stockfish inside the app, which stands in for a child process on a phone.

use std::io::{self, PipeReader, PipeWriter};
use std::path::Path;
use std::time::Duration;

use zobrist_stockfish::Pipes;

pub(super) struct Process;

#[expect(
    clippy::unused_self,
    reason = "The child process of a computer has the same methods and needs all of this"
)]
impl Process {
    /// Starts Stockfish, whatever the path says, because a phone has no other engine.
    pub(super) fn start(_path: &Path) -> io::Result<(Self, PipeReader, PipeWriter)> {
        // An analysis that was just closed can need a moment to end.
        let Pipes { commands, answers } = zobrist_stockfish::start(Duration::from_secs(2))?;
        Ok((Self, answers, commands))
    }

    pub(super) fn has_ended(&mut self) -> bool {
        zobrist_stockfish::has_ended()
    }

    /// Nothing can end a part of the app by force. It ends by itself once its pipes are closed,
    /// which happens when the program is dropped.
    pub(super) fn kill(&mut self) {}
}
