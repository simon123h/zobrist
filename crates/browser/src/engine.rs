//! Board analysis for the web client. The page runs the engine in a worker and only carries its
//! lines here and the commands back.

use std::collections::BTreeMap;

use shakmaty::Chess;
use wasm_bindgen::prelude::wasm_bindgen;
use zobrist_board::{AnalysisState, Comfortable, EngineOption};
use zobrist_core::editor::{GameEditor, Place};
use zobrist_engine::{Conversation, LineCount, Position, read_options, validate_options};

use crate::games::read_game;

/// One engine from its start until the page ends its worker.
#[wasm_bindgen]
pub struct BrowserEngine {
    conversation: Conversation,
    commands: Vec<String>,
    revision: usize,
    search: Position,
    root: Chess,
}

#[wasm_bindgen]
impl BrowserEngine {
    /// Begins to analyse the position at this place in a PGN game, or what its opponent threatens
    /// there. The settings are those that `EngineControls` wrote for the page to keep.
    #[wasm_bindgen(constructor)]
    pub fn new(
        pgn: &str,
        place: Vec<usize>,
        threat: bool,
        line_count: u8,
        settings: &str,
    ) -> Result<Self, String> {
        let (search, root) = position_at(pgn, place, threat)?;
        let (conversation, commands) = Conversation::start(
            "Engine",
            0,
            search.clone(),
            LineCount::try_from(line_count)?,
            kept(settings),
        );
        Ok(Self {
            conversation,
            commands,
            revision: 0,
            search,
            root,
        })
    }

    /// Follows the board. An edit that leaves the moves up to this place alone changes nothing.
    pub fn follow(
        &mut self,
        pgn: &str,
        place: Vec<usize>,
        threat: bool,
        line_count: u8,
    ) -> Result<(), String> {
        let line_count = LineCount::try_from(line_count)?;
        let (search, root) = position_at(pgn, place, threat)?;
        if search != self.search {
            self.revision = self.revision.strict_add(1);
            self.search = search;
            self.root = root;
        }
        self.commands.extend(self.conversation.set_search(
            self.revision,
            self.search.clone(),
            line_count,
        )?);
        Ok(())
    }

    /// Reads one line of the engine's output.
    pub fn receive(&mut self, line: &str) -> Result<(), String> {
        self.commands.extend(self.conversation.receive(line)?);
        Ok(())
    }

    /// Hands out the commands that the engine has not been sent yet.
    #[wasm_bindgen(js_name = takeCommands)]
    pub fn take_commands(&mut self) -> Vec<String> {
        std::mem::take(&mut self.commands)
    }

    /// Whether the engine has introduced itself. Until then it can still fail to load.
    #[must_use]
    pub fn identified(&self) -> bool {
        self.conversation.identified()
    }

    /// The analysis of the position that the engine follows, as the JSON of `AnalysisState`.
    pub fn picture(&self) -> Result<String, String> {
        let snapshot = self.conversation.snapshot()?;
        json(&AnalysisState::searching(snapshot, &self.root))
    }
}

/// The settings that the engine offers in a browser.
#[wasm_bindgen]
pub struct EngineControls {
    options: Vec<zobrist_engine::EngineOption>,
}

#[wasm_bindgen]
impl EngineControls {
    /// Reads them from what the engine said up to `uciok`.
    #[wasm_bindgen(constructor)]
    #[must_use]
    #[expect(
        clippy::needless_pass_by_value,
        reason = "JavaScript hands over an array of texts only as a whole."
    )]
    pub fn new(output: Vec<String>) -> Self {
        let mut options = read_options(output.iter().map(String::as_str));
        for option in &mut options {
            match option.name.as_str() {
                "Hash" => option.max = option.max.map(|max| max.min(MOST_HASH)),
                "EvalFile" => {
                    option.managed = Some("The engine brings its network with it.".to_owned());
                }
                _ => {}
            }
        }
        Self { options }
    }

    /// The settings with the values that the page kept, as the JSON of a list of `EngineOption`.
    pub fn show(&self, settings: &str) -> Result<String, String> {
        json(&self.with_values(&kept(settings)).0)
    }

    /// Checks the player's values, a JSON object of names and values. Answers what the page has to
    /// keep of them.
    pub fn save(&self, values: &str) -> Result<String, String> {
        let values = serde_json::from_str(values).map_err(|error| error.to_string())?;
        validate_options(&self.options, &values).map_err(|error| error.to_string())?;
        json(&self.with_values(&values).1)
    }

    fn with_values(
        &self,
        values: &BTreeMap<String, String>,
    ) -> (Vec<EngineOption>, BTreeMap<String, String>) {
        let comfortable = Comfortable {
            threads: 1,
            hash: 256,
        };
        EngineOption::with_values(self.options.clone(), values, None, comfortable)
    }
}

/// Megabytes of hash table that fit into the memory of one WebAssembly module. The engine claims
/// to support more and ends when it gets 2048.
const MOST_HASH: i32 = 1024;

/// Reads what the page kept. A page can lose or damage it, and the engine then starts with its
/// own settings.
pub(crate) fn kept(settings: &str) -> BTreeMap<String, String> {
    let mut settings: BTreeMap<String, String> = serde_json::from_str(settings).unwrap_or_default();
    settings.retain(|name, value| {
        name != "Hash" || value.parse().is_ok_and(|hash: i32| hash <= MOST_HASH)
    });
    settings
}

pub(crate) fn json(value: &impl serde::Serialize) -> Result<String, String> {
    serde_json::to_string(value).map_err(|error| error.to_string())
}

fn position_at(pgn: &str, place: Vec<usize>, threat: bool) -> Result<(Position, Chess), String> {
    let game = read_game(pgn).map_err(|_| "The engine cannot read this game.")?;
    let mut editor = GameEditor::new(game);
    editor
        .go_to(Place(place))
        .map_err(|_| "The engine cannot find this move.")?;
    if threat && let Some(threat) = Position::threat(editor.position()) {
        return Ok(threat);
    }
    let search = Position::after(
        editor.game().start_position(),
        &editor.moves_to_place(),
        editor.position(),
    );
    Ok((search, editor.position().clone()))
}
