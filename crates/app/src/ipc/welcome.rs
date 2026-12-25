//! The welcome of a player who starts the app on this device for the first time.

use std::fs::{self, File};
use std::io;
use std::path::Path;

use serde::Deserialize;
use ts_rs::TS;

use super::Response;

/// The file exists from the first start until the player has been welcomed. A profile from before
/// the welcome lacks it, so an update welcomes nobody.
const PENDING: &str = "welcome-pending";

/// Remember that the profile in `directory` is new and its player still has to be welcomed.
pub(super) fn expect_new_player(directory: &Path) -> io::Result<()> {
    File::create(directory.join(PENDING)).map(drop)
}

/// Requests about the welcome of a new player.
#[derive(Deserialize, TS)]
#[serde(tag = "type")]
pub enum WelcomeRequest {
    /// Ask whether the player still has to be welcomed.
    IsNewPlayer,
    /// The player has finished or left the welcome.
    EndWelcome,
}

impl WelcomeRequest {
    /// Answer from the desktop app's local data directory.
    pub fn answer(self, directory: &Path) -> io::Result<Response> {
        let pending = directory.join(PENDING);
        match self {
            Self::IsNewPlayer => Ok(Response::IsNewPlayer {
                new: pending.try_exists()?,
            }),
            Self::EndWelcome => match fs::remove_file(pending) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
                _ => Ok(Response::EndWelcome),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{env, process};

    use serde_json::{Value, json};

    use super::*;
    use crate::ipc::{DesktopRequest, lock_profile};

    fn ask(request: &str, directory: &Path) -> io::Result<Value> {
        let DesktopRequest::Welcome(request) = serde_json::from_value(json!({"type": request}))?
        else {
            return Err(io::Error::other("Expected a request about the welcome."));
        };
        Ok(json!(request.answer(directory)?))
    }

    #[test]
    fn a_new_player_is_welcome_until_the_welcome_ends() -> io::Result<()> {
        let root = env::temp_dir().join(format!("zobrist-welcome-{}", process::id()));
        let new = |new: bool| json!({"type":"IsNewPlayer","new":new});

        // A profile from before the welcome.
        let old = root.join("old");
        fs::create_dir_all(&old)?;
        drop(lock_profile(&old)?);
        assert_eq!(ask("IsNewPlayer", &old)?, new(false));

        let first = root.join("first");
        drop(lock_profile(&first)?);
        assert_eq!(ask("IsNewPlayer", &first)?, new(true));
        drop(lock_profile(&first)?);
        assert_eq!(ask("IsNewPlayer", &first)?, new(true));
        assert_eq!(ask("EndWelcome", &first)?, json!({"type":"EndWelcome"}));
        assert_eq!(ask("IsNewPlayer", &first)?, new(false));
        assert_eq!(ask("EndWelcome", &first)?, json!({"type":"EndWelcome"}));
        fs::remove_dir_all(root)
    }
}
