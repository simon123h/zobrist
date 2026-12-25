//! The evaluation of every position in a game, and what each side lost with its moves.

use std::collections::BTreeMap;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

use shakmaty::uci::UciMove;
use shakmaty::{Chess, Color, KnownOutcome, Outcome, Position as _};
use zobrist_core::comment::Evaluation;
use zobrist_core::editor::{GameEditor, MoveSymbol, PlayError};
use zobrist_core::game::{Game, Move};

use super::game_walk::GameWalk;
use super::{Event, Line, Options, Position, Program, Report, Score, Share, handshake};

/// An engine program that evaluates whole games, one position after the other.
pub struct GameAnalyser {
    program: Program,
    thinking_time: Duration,
    /// Absent if the program cannot play Chess960, else whether it does so now.
    chess960: Option<bool>,
}

/// A game with an evaluation after each move of its main line.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AnalysedGame {
    /// The game. Everything but its evaluations is as it was before.
    pub game: Game,
    /// The evaluation after each move of the main line. A checkmate has none.
    pub evaluations: Vec<Option<Evaluation>>,
    /// The moves that spoiled the game, in order. They are not marked in the game.
    pub mistakes: Vec<Mistake>,
    /// What White lost per move on average, in centipawns. Absent without a White move.
    pub white_loss: Option<u32>,
    /// What Black lost per move on average, in centipawns. Absent without a Black move.
    pub black_loss: Option<u32>,
}

/// A move of the main line that cost its side clearly more than the engine's choice.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mistake {
    /// Number of moves before it.
    pub ply: usize,
    /// The side that played it.
    pub side: Color,
    /// [`MoveSymbol::Dubious`], [`MoveSymbol::Mistake`] or [`MoveSymbol::Blunder`].
    pub symbol: MoveSymbol,
    /// The start of the engine's line instead of the move. It has at least one move.
    pub better: Vec<UciMove>,
    /// The evaluation after the first move of the better line. Absent if that move mates.
    pub evaluation: Option<Evaluation>,
}

/// How one move does against another in the same position.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Standing {
    /// It keeps clearly more winning chances.
    Better,
    /// Neither move is clearly better.
    Equal,
    /// It costs clearly more. The limit is that of [`MoveSymbol::Dubious`].
    Worse,
}

/// What the engine holds of a move beside another one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Comparison {
    /// How the move does against the other one.
    pub standing: Standing,
    /// The evaluation after the move. A checkmate has none.
    pub evaluation: Option<Evaluation>,
    /// The evaluation after the other move. A checkmate has none.
    pub other: Option<Evaluation>,
    /// The start of the engine's line after the move. Empty if the move ends the game.
    pub reply: Vec<UciMove>,
}

impl AnalysedGame {
    /// Gives each mistake its symbol and the better line.
    pub fn mark_mistakes(&self, editor: &mut GameEditor) -> Result<(), PlayError> {
        self.mistakes.iter().try_for_each(|mistake| {
            editor.mark_mistake(
                mistake.ply,
                mistake.symbol,
                &mistake.better,
                mistake.evaluation,
            )
        })
    }

    /// Puts the result into an open game in one undo step. The player may have edited the game in
    /// the meantime. New comments, variations and moves at the end stay, and the marks of an
    /// earlier analysis make way. A game that no longer has the analysed moves stays as it is,
    /// and the answer tells the player why.
    pub fn add_to(&self, editor: &mut GameEditor) -> Result<(), &'static str> {
        let moves =
            |game: &Game| -> Vec<Move> { game.steps().map(|step| step.node().played()).collect() };
        let current = editor.game();
        if current.start_position() != self.game.start_position()
            || !moves(current).starts_with(&moves(&self.game))
        {
            return Err("The moves changed while the engine worked. Analyse the game again.");
        }
        editor
            .in_one_step(|editor| {
                editor.take_back_mistakes();
                editor.record_evaluations(&self.evaluations);
                self.mark_mistakes(editor)
            })
            .map_err(|_| "A mistake could not be marked.")
    }
}

impl GameAnalyser {
    /// Starts an engine that thinks for this long about each position. Overrides that no longer
    /// match its options are left out.
    pub fn start(
        path: &Path,
        values: BTreeMap<String, String>,
        share: Option<Share>,
        thinking_time: Duration,
    ) -> io::Result<Self> {
        let mut options = Options::default();
        let (program, _) = handshake(path, |line| options.observe(line))?;
        let (_, supports_chess960) = options.board_controls();
        let analyser = Self {
            program,
            thinking_time,
            chess960: supports_chess960.then_some(false),
        };
        for command in options.commands(&options.with_share(values, share)) {
            analyser.send(&command)?;
        }
        Ok(analyser)
    }

    /// Evaluates the main line and tells `on_position` after each of its positions. The final
    /// position of a finished game needs no engine. Answers nothing once `stop` is set, even
    /// during a search, and the program is then of no more use.
    pub fn analyse(
        &mut self,
        game: Game,
        stop: &AtomicBool,
        mut on_position: impl FnMut(),
    ) -> io::Result<Option<AnalysedGame>> {
        // An evaluation must not depend on the games before this one.
        self.send("ucinewgame")?;
        let mut walk = GameWalk::new(game);
        while let Some((moves, position)) = walk.next() {
            let Some((verdict, better)) = self.evaluate(walk.start(), moves, position, stop)?
            else {
                return Ok(None);
            };
            walk.record(verdict, better);
            on_position();
        }
        Ok(Some(walk.analysed()))
    }

    /// Compares a move with another one at the editor's place. Answers nothing once `stop` is
    /// set, as [`Self::analyse`] does.
    pub fn compare(
        &mut self,
        editor: &GameEditor,
        candidate: shakmaty::Move,
        other: shakmaty::Move,
        stop: &AtomicBool,
    ) -> io::Result<Option<Comparison>> {
        self.send("ucinewgame")?;
        let mut evaluate = |choice| {
            let mut moves = editor.moves_to_place();
            moves.push(Move::Legal(choice));
            let mut position = editor.position().clone();
            position.play_unchecked(choice);
            self.evaluate(editor.game().start_position(), &moves, &position, stop)
        };
        let Some((verdict, reply)) = evaluate(candidate)? else {
            return Ok(None);
        };
        let Some((other, _)) = evaluate(other)? else {
            return Ok(None);
        };
        let side = editor.position().turn();
        let standing = if judgement(side, other, verdict).is_some() {
            Standing::Worse
        } else if judgement(side, verdict, other).is_some() {
            Standing::Better
        } else {
            Standing::Equal
        };
        Ok(Some(Comparison {
            standing,
            evaluation: verdict.recorded(),
            other: other.recorded(),
            reply,
        }))
    }

    /// The move that the engine plays at the editor's place, as in a game. Below its full strength
    /// that is often not the first move of its best line. Answers nothing once `stop` is set, as
    /// [`Self::analyse`] does.
    pub fn choose_move(
        &mut self,
        editor: &GameEditor,
        stop: &AtomicBool,
    ) -> io::Result<Option<shakmaty::Move>> {
        let position = editor.position();
        let search = Position::after(
            editor.game().start_position(),
            &editor.moves_to_place(),
            position,
        );
        let mut chosen = None;
        let answered = self.search(&search, stop, |line| {
            if let Some(answer) = line.trim_start().strip_prefix("bestmove") {
                chosen = answer
                    .split_ascii_whitespace()
                    .next()
                    .and_then(|text| text.parse::<UciMove>().ok())
                    .and_then(|coordinates| coordinates.to_move(position).ok());
            }
        })?;
        if !answered {
            return Ok(None);
        }
        chosen
            .map(Some)
            .ok_or_else(|| io::Error::other("The engine gave no legal move."))
    }

    /// The verdict on a position and the engine's line from there, which a finished game lacks.
    fn evaluate(
        &mut self,
        start: &Chess,
        moves: &[Move],
        position: &Chess,
        stop: &AtomicBool,
    ) -> io::Result<Option<(Verdict, Vec<UciMove>)>> {
        if stop.load(Ordering::Acquire) {
            return Ok(None);
        }
        if let Some(verdict) = known(position) {
            return Ok(Some((verdict, Vec::new())));
        }
        let search = Position::after(start, moves, position);
        let mut report = Report::default();
        let answered = self.search(&search, stop, |line| {
            let mut words = line.split_ascii_whitespace().peekable();
            if words.next() == Some("info") {
                report.update(words, 1);
            }
        })?;
        if !answered {
            return Ok(None);
        }
        let (_, line) = report.lines.first_key_value().ok_or_else(|| {
            io::Error::other(format!(
                "The engine gave no evaluation for “{}”.",
                search.command
            ))
        })?;
        Ok(Some(judged(line, position)))
    }

    /// Searches one position for the thinking time and reads every line up to the engine's move.
    /// Returns false if `stop` was set before that.
    fn search(
        &mut self,
        search: &Position,
        stop: &AtomicBool,
        read: impl FnMut(&str),
    ) -> io::Result<bool> {
        if self.chess960.unwrap_or(false) != search.chess960 {
            if self.chess960.is_none() {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "This engine does not support Chess960 castling.",
                ));
            }
            self.send(&format!(
                "setoption name UCI_Chess960 value {}",
                search.chess960
            ))?;
            self.chess960 = Some(search.chess960);
        }
        self.send("isready")?;
        if !self.wait_for("readyok", Duration::ZERO, stop, |_| ())? {
            return Ok(false);
        }
        self.send(&search.command)?;
        self.send(&format!("go movetime {}", self.thinking_time.as_millis()))?;
        self.wait_for("bestmove", self.thinking_time, stop, read)
    }

    fn send(&self, command: &str) -> io::Result<()> {
        self.program
            .write
            .send(command.to_owned())
            .map_err(|_| disconnected())
    }

    /// Reads up to an answer that starts with this word. An engine may take longer than
    /// `expected`, but not for ever. Returns false if `stop` was set before the answer.
    fn wait_for(
        &self,
        answer: &str,
        expected: Duration,
        stop: &AtomicBool,
        mut read: impl FnMut(&str),
    ) -> io::Result<bool> {
        const STOP_CHECK: Duration = Duration::from_millis(50);
        let deadline = Instant::now() + expected + Duration::from_secs(5);
        while !stop.load(Ordering::Acquire) {
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::TimedOut,
                        "The engine did not answer in time.",
                    )
                })?;
            match self.program.receive.recv_timeout(remaining.min(STOP_CHECK)) {
                Ok(Event::Output(line)) => {
                    read(&line);
                    if line.split_ascii_whitespace().next() == Some(answer) {
                        return Ok(true);
                    }
                }
                Ok(Event::SearchChanged) | Err(RecvTimeoutError::Timeout) => {}
                Ok(Event::Disconnected) | Err(RecvTimeoutError::Disconnected) => {
                    return Err(disconnected());
                }
            }
        }
        Ok(false)
    }
}

/// The verdict on a finished game, which needs no engine.
pub(super) fn known(position: &Chess) -> Option<Verdict> {
    let Outcome::Known(outcome) = position.outcome() else {
        return None;
    };
    Some(match outcome {
        KnownOutcome::Decisive { winner } => Verdict::Mated { winner },
        KnownOutcome::Draw => Verdict::Open(Evaluation::Centipawns(0)),
    })
}

/// The verdict that an engine's best line stands for, and the start of that line.
pub(super) fn judged(line: &Line, position: &Chess) -> (Verdict, Vec<UciMove>) {
    let white = |value: i32| position.turn().fold_wb(value, value.saturating_neg());
    let (evaluation, limit) = match line.score {
        Score::Centipawns(value) => (Evaluation::Centipawns(white(value)), SHOWN_MOVES),
        // A mate explains itself only at its end.
        Score::Mate(moves) => (Evaluation::Mate(white(moves)), usize::MAX),
    };
    let better = legal_moves(&line.moves, position, limit);
    (Verdict::Open(evaluation), better)
}

/// The end of a long line says little, because the engine has hardly looked at it.
const SHOWN_MOVES: usize = 8;

/// The moves of an engine's line up to the first that cannot be played.
fn legal_moves(line: &[String], position: &Chess, limit: usize) -> Vec<UciMove> {
    let mut position = position.clone();
    line.iter()
        .take(limit)
        .map_while(|text| {
            let coordinates: UciMove = text.parse().ok()?;
            position.play_unchecked(coordinates.to_move(&position).ok()?);
            Some(coordinates)
        })
        .collect()
}

/// Judges a move by the winning chances it cost, on a scale from -1 to 1. A pawn matters in a
/// level game and hardly in a decided one. The limits are those of Lichess, like the curve.
pub(super) fn judgement(side: Color, before: Verdict, after: Verdict) -> Option<MoveSymbol> {
    let change = before.chances() - after.chances();
    match side.fold_wb(change, -change) {
        lost if lost >= 0.3 => Some(MoveSymbol::Blunder),
        lost if lost >= 0.2 => Some(MoveSymbol::Mistake),
        lost if lost >= 0.1 => Some(MoveSymbol::Dubious),
        _ => None,
    }
}

/// The evaluation of a better line once its first move is played. A mate can only be the side's
/// own, because a side that is being mated has nothing more to lose.
pub(super) fn after_first_move(before: Evaluation) -> Option<Evaluation> {
    match before {
        Evaluation::Mate(1 | -1) => None,
        Evaluation::Mate(moves) => Some(Evaluation::Mate(moves - moves.signum())),
        Evaluation::Centipawns(_) => Some(before),
    }
}

#[derive(Clone, Copy)]
pub(super) enum Verdict {
    Mated { winner: Color },
    Open(Evaluation),
}

impl Verdict {
    /// Checkmate counts like a mate that is about to come.
    fn evaluation(self) -> Evaluation {
        match self {
            Self::Open(evaluation) => evaluation,
            Self::Mated { winner } => Evaluation::Mate(winner.fold_wb(1, -1)),
        }
    }

    pub(super) fn worth(self) -> i32 {
        self.evaluation().limited_centipawns()
    }

    fn chances(self) -> f64 {
        self.evaluation().winning_chances()
    }

    /// The board shows a mate, and `[%eval]` has no value for it.
    pub(super) fn recorded(self) -> Option<Evaluation> {
        match self {
            Self::Open(evaluation) => Some(evaluation),
            Self::Mated { .. } => None,
        }
    }
}

fn disconnected() -> io::Error {
    io::Error::other("The engine disconnected.")
}
