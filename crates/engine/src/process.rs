//! The child process of an engine.

use std::io;
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

pub(super) struct Process(Child);

impl Process {
    /// Starts the executable. Its output and its input come beside it.
    pub(super) fn start(path: &Path) -> io::Result<(Self, ChildStdout, ChildStdin)> {
        let mut command = Command::new(path);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt as _;

            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let (Some(output), Some(input)) = (child.stdout.take(), child.stdin.take()) else {
            drop(child.kill());
            drop(child.wait());
            return Err(io::Error::other("Could not open the engine pipes."));
        };
        Ok((Self(child), output, input))
    }

    pub(super) fn has_ended(&mut self) -> bool {
        matches!(self.0.try_wait(), Ok(Some(_)))
    }

    pub(super) fn kill(&mut self) {
        drop(self.0.kill());
        drop(self.0.wait());
    }
}
