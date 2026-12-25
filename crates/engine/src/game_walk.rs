//! The way through the main line of a game, without the program that evaluates its positions.

use std::collections::BTreeMap;
use std::time::Duration;

use shakmaty::uci::UciMove;
use shakmaty::{Chess, Position as _};
use zobrist_core::editor::GameEditor;
use zobrist_core::game::{Game, Move};

use super::game_analysis::{Verdict, after_first_move, judged, judgement, known};
use super::{AnalysedGame, Conversation, LineCount, Mistake, Position};

/// Collects a verdict on each position of the main line, in order.
pub(super) struct GameWalk {
    game: Game,
    moves: Vec<Move>,
    /// The position before each move and the one after the last. A game without moves has none.
    positions: Vec<Chess>,
    /// A verdict and the engine's line for each position up to now.
    seen: Vec<(Verdict, Vec<UciMove>)>,
}

impl GameWalk {
    pub(super) fn new(game: Game) -> Self {
        let mut moves = Vec::new();
        let mut positions = Vec::new();
        for step in game.steps() {
            if positions.is_empty() {
                positions.push(game.start_position().clone());
            }
            moves.push(step.node().played());
            positions.push(step.position_after());
        }
        Self {
            game,
            moves,
            positions,
            seen: Vec::new(),
        }
    }

    pub(super) fn start(&self) -> &Chess {
        self.game.start_position()
    }

    /// The next position without a verdict and the moves up to it.
    pub(super) fn next(&self) -> Option<(&[Move], &Chess)> {
        let ply = self.seen.len();
        Some((self.moves.get(..ply)?, self.positions.get(ply)?))
    }

    pub(super) fn record(&mut self, verdict: Verdict, better: Vec<UciMove>) {
        self.seen.push((verdict, better));
    }

    /// What the verdicts say about the game, once there is one for each position.
    pub(super) fn analysed(&self) -> AnalysedGame {
        let mut losses = [Vec::new(), Vec::new()];
        let mut mistakes = Vec::new();
        let played = self.moves.iter().zip(&self.positions);
        for (ply, ((played, position), verdicts)) in played.zip(self.seen.windows(2)).enumerate() {
            let ([(earlier, better), (later, _)], Move::Legal(_)) = (verdicts, played) else {
                continue;
            };
            let side = position.turn();
            let change = earlier.worth() - later.worth();
            let loss = side.fold_wb(change, -change).max(0).unsigned_abs();
            losses[side.fold_wb(0, 1)].push(loss);
            let choice = better
                .first()
                .and_then(|coordinates| coordinates.to_move(position).ok());
            if let Some(choice) = choice
                && *played != Move::Legal(choice)
                && let Some(evaluation) = earlier.recorded()
                && let Some(symbol) = judgement(side, *earlier, *later)
            {
                mistakes.push(Mistake {
                    ply,
                    side,
                    symbol,
                    better: better.clone(),
                    evaluation: after_first_move(evaluation),
                });
            }
        }
        let evaluations: Vec<_> = self
            .seen
            .iter()
            .skip(1)
            .map(|(verdict, _)| verdict.recorded())
            .collect();
        let [white_loss, black_loss] = losses.map(|losses| average(&losses));
        let mut editor = GameEditor::new(self.game.clone());
        editor.record_evaluations(&evaluations);
        AnalysedGame {
            game: editor.into_game(),
            evaluations,
            mistakes,
            white_loss,
            black_loss,
        }
    }
}

/// Evaluates a whole game with a program that someone else runs, as [`Conversation`] follows a
/// board with one. The program has to be new, because an evaluation must not depend on the games
/// before.
pub struct GameConversation {
    walk: GameWalk,
    conversation: Conversation,
    revision: usize,
}

impl GameConversation {
    /// Begins the exchange with a program that thinks for this long about each position. The
    /// values override the program's own settings.
    pub fn start(
        game: Game,
        thinking_time: Duration,
        values: BTreeMap<String, String>,
    ) -> Result<(Self, Vec<String>), &'static str> {
        let walk = GameWalk::new(game);
        let first = Position::after(walk.start(), &[], walk.start());
        let (conversation, mut commands) =
            Conversation::start("Engine", 0, first, LineCount(1), values);
        let mut game = Self {
            walk,
            conversation: conversation.with_thinking_time(thinking_time),
            revision: 0,
        };
        commands.extend(game.go_on()?);
        Ok((game, commands))
    }

    /// Reads one line of the program's output.
    pub fn receive(&mut self, line: &str) -> Result<Vec<String>, String> {
        let mut commands = self.conversation.receive(line)?;
        let Some((moves, position)) = self.walk.next() else {
            return Ok(commands);
        };
        let snapshot = self.conversation.snapshot()?;
        if !snapshot.finished {
            return Ok(commands);
        }
        let line = snapshot.lines.first().ok_or_else(|| {
            let search = Position::after(self.walk.start(), moves, position);
            format!("The engine gave no evaluation for “{}”.", search.command)
        })?;
        let (verdict, better) = judged(line, position);
        self.walk.record(verdict, better);
        commands.extend(self.go_on()?);
        Ok(commands)
    }

    /// Whether the program has introduced itself, so that it surely runs.
    #[must_use]
    pub fn identified(&self) -> bool {
        self.conversation.identified()
    }

    /// Positions that have their verdict.
    #[must_use]
    pub fn done(&self) -> usize {
        self.walk.seen.len()
    }

    /// Whether every position of the main line has its verdict.
    #[must_use]
    pub fn finished(&self) -> bool {
        self.walk.next().is_none()
    }

    /// The result, once the walk is finished.
    #[must_use]
    pub fn analysed(&self) -> Option<AnalysedGame> {
        self.finished().then(|| self.walk.analysed())
    }

    /// Asks for the next position that needs an engine.
    fn go_on(&mut self) -> Result<Vec<String>, &'static str> {
        while let Some((moves, position)) = self.walk.next() {
            let Some(verdict) = known(position) else {
                let search = Position::after(self.walk.start(), moves, position);
                self.revision = self.revision.strict_add(1);
                return self
                    .conversation
                    .set_search(self.revision, search, LineCount(1));
            };
            self.walk.record(verdict, Vec::new());
        }
        Ok(Vec::new())
    }
}

fn average(losses: &[u32]) -> Option<u32> {
    let count = u32::try_from(losses.len()).ok()?;
    // Each loss is at most 2000, so a sum could only overflow after two million moves.
    let sum = losses.iter().sum::<u32>();
    (sum + count / 2).checked_div(count)
}
