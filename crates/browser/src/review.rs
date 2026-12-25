//! The engine's way through the main line of an open game. The page runs the engine in a worker of
//! its own for it.

use std::time::Duration;

use wasm_bindgen::prelude::wasm_bindgen;
use zobrist_engine::{AnalysedGame, GameConversation};

use crate::engine::kept;
use crate::games::read_game;

/// One analysis of a whole game from the start of its engine until the page ends the worker.
#[wasm_bindgen]
pub struct BrowserReview {
    conversation: GameConversation,
    commands: Vec<String>,
}

#[wasm_bindgen]
impl BrowserReview {
    /// Begins to analyse a PGN game with this many milliseconds for each position. The settings
    /// are those that `EngineControls` wrote for the page to keep.
    #[wasm_bindgen(constructor)]
    pub fn new(pgn: &str, thinking_time: u32, settings: &str) -> Result<Self, String> {
        let game = read_game(pgn).map_err(|_| "The engine cannot read this game.")?;
        let thinking_time = Duration::from_millis(thinking_time.into());
        let (conversation, commands) =
            GameConversation::start(game, thinking_time, kept(settings))?;
        Ok(Self {
            conversation,
            commands,
        })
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

    /// Positions of the main line that the engine has seen.
    #[must_use]
    pub fn done(&self) -> usize {
        self.conversation.done()
    }

    /// Whether the engine has seen every position.
    #[must_use]
    pub fn finished(&self) -> bool {
        self.conversation.finished()
    }
}

impl BrowserReview {
    pub(crate) fn analysed(&self) -> Option<AnalysedGame> {
        self.conversation.analysed()
    }
}
