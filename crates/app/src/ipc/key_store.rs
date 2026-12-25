//! Secrets of the player in the key store of the system.
//!
//! An error of the store can carry the stored bytes, so none of them leaves this module.

use std::io;
use std::sync::Arc;

use keyring_core::{CredentialStore, Entry, Error};

/// What the app keeps there.
#[derive(Clone, Copy)]
pub(super) enum Secret {
    AnthropicKey,
    OpenAiKey,
}

/// The entries of this app. Without a store of the system, nothing is ever saved.
pub(super) struct KeyStore {
    pub(super) store: Option<Arc<CredentialStore>>,
    pub(super) app: String,
}

impl KeyStore {
    pub(super) fn of_system(app: &str) -> Self {
        // The window tests run beside each other and must not reach the player's own secrets.
        let store = if cfg!(feature = "webdriver") {
            None
        } else {
            system_store()
        };
        Self {
            store,
            app: app.to_owned(),
        }
    }

    fn entry(&self, secret: Secret) -> Option<Entry> {
        // The player sees these names in the key store.
        let name = match secret {
            Secret::AnthropicKey => "Anthropic API key",
            Secret::OpenAiKey => "OpenAI API key",
        };
        Entry::new_in_store(self.store.as_ref()?, &self.app, name).ok()
    }

    pub(super) fn read(&self, secret: Secret) -> io::Result<Option<String>> {
        let Some(entry) = self.entry(secret) else {
            return Ok(None);
        };
        match entry.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(Error::NoEntry) => Ok(None),
            Err(_) => Err(io::Error::other(
                "Zobrist could not read from the key store of this computer. Unlock the key store and restart Zobrist, or connect again.",
            )),
        }
    }

    /// Whether the value will still be there after a restart.
    pub(super) fn save(&self, secret: Secret, value: &str) -> bool {
        self.entry(secret)
            .is_some_and(|entry| entry.set_password(value).is_ok())
    }

    pub(super) fn remove(&self, secret: Secret) -> io::Result<()> {
        let Some(entry) = self.entry(secret) else {
            return Ok(());
        };
        match entry.delete_credential() {
            Ok(()) | Err(Error::NoEntry) => Ok(()),
            Err(_) => Err(io::Error::other(
                "Zobrist could not delete from the key store of this computer. Unlock the key store and try again.",
            )),
        }
    }
}

#[cfg(target_os = "linux")]
fn system_store() -> Option<Arc<CredentialStore>> {
    dbus_secret_service_keyring_store::Store::new()
        .ok()
        .map(|store| store as Arc<CredentialStore>)
}

#[cfg(target_os = "macos")]
fn system_store() -> Option<Arc<CredentialStore>> {
    apple_native_keyring_store::keychain::Store::new()
        .ok()
        .map(|store| store as Arc<CredentialStore>)
}

#[cfg(windows)]
fn system_store() -> Option<Arc<CredentialStore>> {
    windows_native_keyring_store::Store::new()
        .ok()
        .map(|store| store as Arc<CredentialStore>)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn system_store() -> Option<Arc<CredentialStore>> {
    None
}
