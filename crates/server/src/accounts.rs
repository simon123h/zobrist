use std::collections::{HashMap, HashSet};
use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::http::{HeaderMap, header};
use constant_time_eq::constant_time_eq_32;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zobrist_store::Database;

use crate::origin::Origin;
use crate::storage::{Limits, SignUp, Storage};
use crate::workos::{NONCE, WorkOs, account_id, provider_id};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    collections: Vec<CollectionConfig>,
    users: Vec<UserConfig>,
    workos: Option<WorkOsConfig>,
    #[serde(default)]
    sign_up: SignUp,
    #[serde(default)]
    storage: Limits,
    /// Whether players can agree to share what they use.
    #[serde(default)]
    activity: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkOsConfig {
    client_id: String,
    #[serde(default)]
    collections: Vec<String>,
    /// `WorkOS` user IDs.
    #[serde(default)]
    administrators: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CollectionConfig {
    id: String,
    name: String,
    description: Option<String>,
    path: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UserConfig {
    id: String,
    name: String,
    code_sha256: String,
    collections: Vec<String>,
    #[serde(default)]
    administrator: bool,
}

pub(super) struct Accounts {
    codes: Vec<([u8; 32], User)>,
    pub(super) workos: Option<Arc<WorkOs>>,
    pub(super) storage: Storage,
    pub(super) activity: bool,
}

#[derive(Clone)]
pub(super) struct User {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) collections: Vec<Collection>,
}

#[derive(Clone, Serialize)]
pub(super) struct Collection {
    id: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip)]
    database: Database,
}

impl User {
    pub(super) fn database(&self, id: &str) -> Option<Database> {
        self.collections
            .iter()
            .find(|collection| collection.id == id)
            .map(|collection| collection.database.clone())
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

impl Accounts {
    pub(super) fn load(path: &Path, origin: Origin) -> Result<Self, Box<dyn Error>> {
        let config: Config = serde_json::from_slice(&fs::read(path)?)?;
        let directory = path.parent().ok_or("Missing configuration directory.")?;
        let mut library = HashMap::new();
        for collection in config.collections {
            if !valid_id(&collection.id) || library.contains_key(&collection.id) {
                return Err("Invalid or duplicate collection ID.".into());
            }
            let path = directory.join(collection.path);
            let database = Database::open(&path)
                .map_err(|error| format!("Cannot open collection {}: {error}", collection.id))?;
            library.insert(
                collection.id.clone(),
                Collection {
                    id: collection.id,
                    name: collection.name,
                    description: collection.description,
                    database,
                },
            );
        }

        let grants = |ids: Vec<String>| {
            ids.into_iter()
                .map(|id| library.get(&id).cloned().ok_or("Unknown collection ID."))
                .collect::<Result<Vec<_>, _>>()
        };
        let mut codes = Vec::new();
        let mut ids = HashSet::new();
        let mut hashes = HashSet::new();
        let mut administrators = HashSet::new();
        for user in config.users {
            if !valid_id(&user.id) || !ids.insert(user.id.to_ascii_lowercase()) {
                return Err("Invalid or duplicate user ID.".into());
            }
            let mut hash = [0; 32];
            hex::decode_to_slice(user.code_sha256, &mut hash)
                .map_err(|_| "Expected a SHA-256 hash in hexadecimal.")?;
            if !hashes.insert(hash) {
                return Err("Duplicate access code hash.".into());
            }
            if user.administrator {
                administrators.insert(user.id.clone());
            }
            codes.push((
                hash,
                User {
                    id: user.id,
                    name: user.name,
                    collections: grants(user.collections)?,
                },
            ));
        }
        let workos = config.workos;
        if let Some(settings) = &workos {
            if !settings
                .client_id
                .strip_prefix("client_")
                .is_some_and(valid_id)
            {
                return Err("Invalid WorkOS client ID.".into());
            }
            for user in &settings.administrators {
                if !provider_id(user, "user_") {
                    return Err("Invalid WorkOS user ID.".into());
                }
                administrators.insert(account_id(&settings.client_id, user));
            }
        }
        let storage = Storage::open(
            path.with_added_extension("analyses"),
            config.storage,
            config.sign_up,
            administrators,
        )?;
        for (_, user) in &codes {
            storage.grant(&user.id, &user.name)?;
        }
        let workos = workos
            .map(|settings| {
                let workos = WorkOs::new(
                    settings.client_id,
                    grants(settings.collections)?,
                    origin,
                    storage.clone(),
                );
                workos.map(Arc::new).ok_or("Cannot create a sign-in key.")
            })
            .transpose()?;
        Ok(Self {
            codes,
            workos,
            storage,
            activity: config.activity,
        })
    }

    pub(super) fn identify(&self, headers: &HeaderMap) -> Option<User> {
        if !headers.contains_key(header::AUTHORIZATION) {
            return self.workos.as_ref()?.identify(headers);
        }
        if headers.contains_key(NONCE) {
            return None;
        }
        let mut values = headers.get_all(header::AUTHORIZATION).iter();
        let (scheme, code) = values.next()?.to_str().ok()?.split_once(' ')?;
        if values.next().is_some()
            || !scheme.eq_ignore_ascii_case("Bearer")
            || code.len() < 32
            || code.contains(char::is_whitespace)
        {
            return None;
        }
        let hash = Sha256::digest(code.as_bytes()).into();
        self.codes
            .iter()
            .find(|(expected, _)| constant_time_eq_32(expected, &hash))
            .map(|(_, user)| user.clone())
    }
}
