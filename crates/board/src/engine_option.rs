//! The settings of an engine, as the settings dialog draws them.

use std::collections::BTreeMap;

use serde::Serialize;
use ts_rs::TS;
use zobrist_engine::Share;

/// One setting with its value.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct EngineOption {
    name: String,
    kind: String,
    value: String,
    initial: String,
    min: Option<i32>,
    max: Option<i32>,
    /// The largest number of threads or megabytes that this computer carries well.
    comfortable: Option<i32>,
    choices: Vec<String>,
    managed: Option<String>,
}

/// The most that an engine can use here without slowing the computer down.
#[derive(Clone, Copy)]
pub struct Comfortable {
    /// Search threads.
    pub threads: i32,
    /// Megabytes of the hash table.
    pub hash: i32,
}

impl EngineOption {
    /// The settings with the player's values, and those values that differ from the initial ones.
    /// A value that the engine does not accept gives way to the initial one.
    #[must_use]
    pub fn with_values(
        options: Vec<zobrist_engine::EngineOption>,
        values: &BTreeMap<String, String>,
        share: Option<Share>,
        comfortable: Comfortable,
    ) -> (Vec<Self>, BTreeMap<String, String>) {
        let mut overrides = BTreeMap::new();
        let mut settings = Vec::new();
        for mut option in options {
            let comfortable = match option.name.to_ascii_lowercase().as_str() {
                "threads" => Some(comfortable.threads),
                "hash" => Some(comfortable.hash),
                _ => None,
            };
            if let Some(value) = share.and_then(|share| option.suggested(share)) {
                option.initial = value;
            }
            let value = values
                .iter()
                .find(|(name, _)| option.name.eq_ignore_ascii_case(name))
                .map(|(_, value)| value)
                .filter(|value| option.accepts(value))
                .unwrap_or(&option.initial)
                .clone();
            if value != option.initial {
                overrides.insert(option.name.clone(), value.clone());
            }
            settings.push(Self {
                name: option.name,
                kind: option.kind,
                value,
                initial: option.initial,
                min: option.min,
                max: option.max,
                comfortable,
                choices: option.choices,
                managed: option.managed,
            });
        }
        (settings, overrides)
    }
}
