//! A local UCI engine and the lines it reports for the current board position.

mod exchange;
mod game_analysis;
mod game_walk;
mod move_grades;
mod opponent;
#[cfg_attr(any(target_os = "android", target_os = "ios"), path = "built_in.rs")]
mod process;
pub mod remote;

pub use exchange::Conversation;
pub use game_analysis::{AnalysedGame, Comparison, GameAnalyser, Mistake, Standing};
pub use game_walk::GameConversation;
pub use move_grades::{MoveGrade, grade_moves};
pub use opponent::{Candidate, set_rating};

use std::collections::BTreeMap;
use std::io::{self, BufRead as _, BufReader, Read as _, Write as _};
use std::path::Path;
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use shakmaty::{
    CastlingMode, Chess, Color, EnPassantMode, Position as _, fen::Fen, san::SanPlus, uci::UciMove,
};
use zobrist_core::game::{Move, move_number};

use exchange::{Analysis, Exchange, Report};
use process::Process;

/// The evaluation in the root side-to-move's perspective.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Score {
    /// Hundredths of a pawn.
    Centipawns(i32),
    /// Moves to mate. A negative value means the opponent delivers mate.
    Mate(i32),
}

impl Score {
    /// The evaluation as a player reads it, from White's point of view. `perspective` is the
    /// side that this score favours when it is positive.
    #[must_use]
    pub fn for_white(self, perspective: Color) -> String {
        match self {
            Self::Centipawns(value) => {
                let white = perspective.fold_wb(i64::from(value), -i64::from(value));
                let sign = if white < 0 { "−" } else { "+" };
                let magnitude = white.unsigned_abs();
                format!("{sign}{}.{:02}", magnitude / 100, magnitude % 100)
            }
            Self::Mate(value) => {
                let winner = if value > 0 { perspective } else { !perspective };
                let side = winner.fold_wb("White", "Black");
                format!("{side} mates in {}", value.unsigned_abs())
            }
        }
    }
}

/// One move of a line, with the position it leads to.
pub struct Step {
    /// The move in notation, with its number where the notation of the line shows one.
    pub text: String,
    /// The legal move.
    pub chess_move: shakmaty::Move,
    /// The position after the move.
    pub position: Chess,
}

/// Plays UCI moves from `root`. Nothing if one of them is illegal.
#[must_use]
pub fn play_line(moves: &[String], root: &Chess) -> Option<Vec<Step>> {
    let mut position = root.clone();
    let mut steps = Vec::with_capacity(moves.len());
    for coordinates in moves {
        let chess_move = coordinates
            .parse::<UciMove>()
            .ok()?
            .to_move(&position)
            .ok()?;
        let number = if position.turn().is_white() || steps.is_empty() {
            format!("{} ", move_number(&position))
        } else {
            String::new()
        };
        let san = SanPlus::from_move_and_play_unchecked(&mut position, chess_move);
        steps.push(Step {
            text: format!("{number}{san}"),
            chess_move,
            position: position.clone(),
        });
    }
    Some(steps)
}

/// Writes UCI moves played from `root` as numbered notation. Nothing if one of them is illegal.
#[must_use]
pub fn numbered_moves(moves: &[String], root: &Chess) -> Option<String> {
    let steps = play_line(moves, root)?;
    let texts: Vec<_> = steps.into_iter().map(|step| step.text).collect();
    Some(texts.join(" "))
}

/// How the game ended, if this position has no legal move. An engine has no line for it.
#[must_use]
pub fn ending(position: &Chess) -> Option<&'static str> {
    if position.is_checkmate() {
        Some("Checkmate")
    } else if position.is_stalemate() {
        Some("Stalemate")
    } else {
        None
    }
}

/// A scored principal variation. The app replays the moves on its board.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Line {
    /// The engine's evaluation of this line.
    pub score: Score,
    /// How often the engine expects each result, if it says so.
    pub chances: Option<Chances>,
    /// Moves written in UCI coordinates, beginning at the search position.
    pub moves: Vec<String>,
}

/// Expected results out of a thousand games, from the perspective of the side to move.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Chances {
    /// Games won.
    pub wins: u16,
    /// Games drawn.
    pub draws: u16,
    /// Games lost.
    pub losses: u16,
}

impl Chances {
    /// White's expected score, then its wins, draws and losses, all in percent. The draws take
    /// what rounding leaves, so that the three make 100.
    #[must_use]
    pub fn for_white(self, perspective: Color) -> String {
        let percent = |games: u32| (games + 5) / 10;
        let (wins, losses) =
            perspective.fold_wb((self.wins, self.losses), (self.losses, self.wins));
        let score = (u32::from(wins) * 2 + u32::from(self.draws) + 10) / 20;
        let (wins, losses) = (percent(wins.into()), percent(losses.into()));
        let draws = 100_u32.saturating_sub(wins + losses);
        format!("{score}% (+{wins} ={draws} −{losses})")
    }
}

/// What a program may take of the computer when the player has not decided.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Share {
    /// Search threads.
    pub threads: i32,
    /// Megabytes for the hash table.
    pub hash: i32,
}

impl Share {
    /// The share for a computer with this many logical processors, cores and megabytes of memory.
    /// Where a core runs two threads, one for each core leaves the computer responsive. Otherwise
    /// one core stays free.
    #[must_use]
    pub fn of(processors: usize, cores: usize, memory: u64) -> Self {
        let threads = if (1..processors).contains(&cores) {
            cores
        } else {
            processors.saturating_sub(1).max(1)
        };
        Self {
            threads: threads.try_into().unwrap_or(i32::MAX),
            hash: match memory / 24 {
                0..32 => 16,
                32..64 => 32,
                64..128 => 64,
                128..256 => 128,
                256..512 => 256,
                512..1024 => 512,
                1024.. => 1024,
            },
        }
    }
}

/// The editor's UCI position and the castling rules used for its moves.
#[derive(Clone, PartialEq, Eq)]
pub struct Position {
    /// Full UCI position command, including the history to the current node.
    pub command: String,
    /// Nonstandard castling rights require the program's `UCI_Chess960` option.
    pub chess960: bool,
}

impl Position {
    /// The search for `position`, which these moves reached from the start of the game. The
    /// engine needs the moves too, to see repetitions.
    #[must_use]
    pub fn after(start: &Chess, moves: &[Move], position: &Chess) -> Self {
        let History {
            start,
            moves,
            chess960,
        } = History::of(start, moves, position);
        let mut command = start.map_or_else(
            || "position startpos".to_owned(),
            |fen| format!("position fen {fen}"),
        );
        if !moves.is_empty() {
            command.push_str(" moves ");
            command.push_str(&moves.join(" "));
        }
        Self { command, chess960 }
    }

    /// The search for what the opponent threatens, with the position that its lines start from.
    /// Nothing while the side to move is in check, because it cannot pass then.
    #[must_use]
    pub fn threat(position: &Chess) -> Option<(Self, Chess)> {
        let passed = position.clone().swap_turn().ok()?;
        Some((Self::after(&passed, &[], &passed), passed))
    }
}

/// How a game reached a position, in the notation of UCI.
struct History {
    /// The FEN of the start, unless the game began at the usual one.
    start: Option<String>,
    moves: Vec<String>,
    chess960: bool,
}

impl History {
    fn of(start: &Chess, moves: &[Move], position: &Chess) -> Self {
        let mode = start.castles().mode();
        let fen = |position| {
            let fen = Fen::from_position(position, EnPassantMode::Always);
            (fen != Fen::default()).then(|| fen.to_string())
        };
        let legal = moves.iter().map(|played| match *played {
            Move::Legal(chess_move) => Some(UciMove::from_move(chess_move, mode).to_string()),
            Move::Null => None,
        });
        // PGN threat annotations can pass a turn. UCI game histories contain legal moves.
        let (start, moves) = legal
            .collect::<Option<_>>()
            .map_or_else(|| (fen(position), Vec::new()), |moves| (fen(start), moves));
        Self {
            start,
            moves,
            chess960: mode == CastlingMode::Chess960,
        }
    }
}

/// Number of principal variations requested for a position. A player chooses one to five.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(try_from = "u8", into = "u8")]
pub struct LineCount(u8);

impl LineCount {
    const MOST_SHOWN: Self = Self(5);

    /// One line for each legal move. A position without a move still counts one.
    #[must_use]
    pub fn for_every_move(position: &Chess) -> Self {
        // No chess position has more than 218 legal moves.
        Self(
            u8::try_from(position.legal_moves().len())
                .unwrap_or(u8::MAX)
                .max(1),
        )
    }
}

impl TryFrom<u8> for LineCount {
    type Error = &'static str;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            1..=5 => Ok(Self(value)),
            _ => Err("Choose between one and five engine lines."),
        }
    }
}

impl From<LineCount> for u8 {
    fn from(count: LineCount) -> Self {
        count.0
    }
}

/// Ranked lines and the effective settings for one board position.
#[derive(Debug, PartialEq, Eq)]
pub struct Snapshot {
    /// The position that owns these lines.
    pub revision: usize,
    /// The UCI name, or the executable name until the engine identifies itself.
    pub name: String,
    /// Most recent search depth in plies for this search.
    pub depth: Option<u32>,
    /// Positions searched so far.
    pub nodes: Option<u64>,
    /// Most recent speed reported for this search.
    pub nodes_per_second: Option<u64>,
    /// Search threads the program was started with, if it has such a setting.
    pub threads: Option<i32>,
    /// Megabytes of its hash table, if it has such a setting.
    pub hash: Option<i32>,
    /// Line count after applying the program's limit.
    pub line_count: LineCount,
    /// Largest line count that a player can choose for this engine.
    pub maximum_lines: LineCount,
    /// Whether the engine ended this search by itself.
    pub finished: bool,
    /// The scored variations received so far, in rank order.
    pub lines: Vec<Line>,
}

enum Event {
    SearchChanged,
    Output(String),
    Disconnected,
}

struct Program {
    process: Process,
    events: SyncSender<Event>,
    receive: Receiver<Event>,
    write: Sender<String>,
}

/// Engines name authors and files in whatever encoding their system uses. Text that is not UTF-8
/// reads as Latin-1, as in a PGN file, because it must not end the analysis.
fn engine_text(line: Vec<u8>) -> String {
    String::from_utf8(line)
        .unwrap_or_else(|error| error.into_bytes().into_iter().map(char::from).collect())
}

impl Program {
    fn launch(path: &Path) -> io::Result<Self> {
        let (process, output, mut input) = Process::start(path)?;
        let (events, receive) = mpsc::sync_channel(16);
        let reader = events.clone();
        thread::spawn(move || {
            let mut output = BufReader::new(output);
            loop {
                // An executable without a newline must not grow a buffer without a limit.
                let mut line = Vec::new();
                let limit = 64 * 1024;
                match output.by_ref().take(limit).read_until(b'\n', &mut line) {
                    Ok(1..) if line.ends_with(b"\n") => {
                        if reader.send(Event::Output(engine_text(line))).is_err() {
                            return;
                        }
                    }
                    _ => break,
                }
            }
            drop(reader.send(Event::Disconnected));
        });
        let (write, commands) = mpsc::channel::<String>();
        let writer = events.clone();
        thread::spawn(move || {
            for command in commands {
                if writeln!(input, "{command}").is_err() {
                    drop(writer.send(Event::Disconnected));
                    break;
                }
            }
        });
        Ok(Self {
            process,
            events,
            receive,
            write,
        })
    }

    fn stop(&mut self, limit: Duration) {
        drop(self.write.send("quit".to_owned()));
        let deadline = Instant::now() + limit;
        while Instant::now() < deadline {
            if self.process.has_ended() {
                return;
            }
            // An engine blocked on a full output pipe cannot read `quit`.
            drop(self.receive.recv_timeout(Duration::from_millis(5)));
        }
        self.process.kill();
    }
}

impl Drop for Program {
    fn drop(&mut self) {
        if !self.process.has_ended() {
            self.stop(Duration::from_millis(150));
        }
    }
}

/// The identity fields a program supplied during the UCI handshake.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Identity {
    /// The program name and version, when reported.
    pub name: Option<String>,
    /// The author or team, when reported.
    pub author: Option<String>,
}

/// One setting declared by a UCI program during identification.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EngineOption {
    /// The program's spelling of the option name.
    pub name: String,
    /// The UCI control type.
    pub kind: String,
    /// The declared default, with an empty string for a button or an empty field.
    pub initial: String,
    /// Smallest permitted integer, for a spin control.
    pub min: Option<i32>,
    /// Largest permitted integer, for a spin control.
    pub max: Option<i32>,
    /// Permitted values of a combo control.
    pub choices: Vec<String>,
    /// Why the option cannot be set in the settings editor.
    pub managed: Option<String>,
}

/// Check a local program's UCI handshake and readiness, then exit without a search.
pub fn test_engine(path: &Path) -> io::Result<Identity> {
    handshake(path, |_| {}).map(|(_, identity)| identity)
}

/// The controls of the one engine of a phone. It has no room for a second start, so they are read
/// from the first one. A computer never fills this.
static BUILT_IN_OPTIONS: OnceLock<Vec<EngineOption>> = OnceLock::new();

/// Read a program's advertised controls without setting any options or starting a search.
pub fn engine_options(path: &Path) -> io::Result<Vec<EngineOption>> {
    if let Some(options) = BUILT_IN_OPTIONS.get() {
        return Ok(options.clone());
    }
    let mut options = Options::default();
    handshake(path, |line| options.observe(line))?;
    options.keep_built_in();
    Ok(options.into_list())
}

/// Reads the controls from what a program said up to `uciok`.
#[must_use]
pub fn read_options<'line>(output: impl IntoIterator<Item = &'line str>) -> Vec<EngineOption> {
    let mut options = Options::default();
    for line in output {
        options.observe(line);
    }
    options.into_list()
}

fn handshake(path: &Path, mut observe: impl FnMut(&str)) -> io::Result<(Program, Identity)> {
    let program = Program::launch(path).map_err(|error| {
        io::Error::new(
            error.kind(),
            format!(
                "Could not start the engine. Check that the build works on this computer. {error}"
            ),
        )
    })?;
    let deadline = Instant::now() + Duration::from_secs(5);
    let timeout = || {
        io::Error::new(
            io::ErrorKind::TimedOut,
            "The program did not answer the UCI check in time.",
        )
    };
    let disconnected = || io::Error::other("The program closed before it completed the UCI check.");
    let send = |command: &str| {
        program
            .write
            .send(command.to_owned())
            .map_err(|_| disconnected())
    };
    let mut identity = Identity::default();
    let mut identified = false;
    send("uci")?;
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or_else(timeout)?;
        let Event::Output(line) = program
            .receive
            .recv_timeout(remaining)
            .map_err(|_| timeout())?
        else {
            return Err(disconnected());
        };
        match (identified, line.trim()) {
            (false, "uciok") => {
                identified = true;
                send("isready")?;
            }
            (true, "readyok") => return Ok((program, identity)),
            (false, _) => match identification(&line) {
                Some(("name", value)) => identity.name = Some(value),
                Some(("author", value)) => identity.author = Some(value),
                _ => observe(&line),
            },
            (true, _) => {}
        }
    }
}

fn identification(line: &str) -> Option<(&str, String)> {
    let mut words = line.split_ascii_whitespace();
    if words.next()? != "id" {
        return None;
    }
    let key = words.next()?;
    let text = words.collect::<Vec<_>>().join(" ");
    (!text.is_empty()).then_some((key, text))
}

/// One child process, from its UCI handshake until it is reaped.
pub struct Engine {
    analysis: Arc<Mutex<Analysis>>,
    events: SyncSender<Event>,
    worker: Option<JoinHandle<()>>,
}

impl Engine {
    /// Start an executable directly and begin the handshake in the background.
    /// `position` is a complete UCI position command from the editor.
    pub fn start(
        path: &Path,
        revision: usize,
        position: Position,
        line_count: LineCount,
    ) -> io::Result<Self> {
        Self::start_with_options(path, revision, position, line_count, BTreeMap::new(), None)
    }

    /// Start analysis with overrides that still match this program's current UCI options. The
    /// share stands in for threads and memory that have no override.
    pub fn start_with_options(
        path: &Path,
        revision: usize,
        position: Position,
        line_count: LineCount,
        values: BTreeMap<String, String>,
        share: Option<Share>,
    ) -> io::Result<Self> {
        let analysis = Analysis::new(path, revision, position, line_count);
        Self::launch(path, analysis, values, share)
    }

    /// Start an engine that thinks this long at most about each position and then waits for the
    /// next one.
    pub fn start_with_limit(
        path: &Path,
        revision: usize,
        position: Position,
        line_count: LineCount,
        values: BTreeMap<String, String>,
        share: Option<Share>,
        thinking_time: Duration,
    ) -> io::Result<Self> {
        let mut analysis = Analysis::new(path, revision, position, line_count);
        analysis.thinking_time = Some(thinking_time);
        Self::launch(path, analysis, values, share)
    }

    fn launch(
        path: &Path,
        analysis: Analysis,
        values: BTreeMap<String, String>,
        share: Option<Share>,
    ) -> io::Result<Self> {
        let mut program = Program::launch(path)?;
        let events = program.events.clone();
        let analysis = Arc::new(Mutex::new(analysis));
        let shared = Arc::clone(&analysis);
        let worker = thread::spawn(move || {
            match run(&shared, &program.receive, &program.write, values, share) {
                // A stopped engine can be briefly busy. A failed one keeps the short limit.
                Ok(()) => program.stop(Duration::from_secs(1)),
                Err(message) => lock(&shared).report = Err(message.to_owned()),
            }
        });
        Ok(Self {
            analysis,
            events,
            worker: Some(worker),
        })
    }

    /// Follow the newest position and immediately clear lines when its search changes.
    pub fn set_search(&mut self, revision: usize, position: Position, line_count: LineCount) {
        if lock(&self.analysis).set_search(revision, position, line_count) {
            drop(self.events.try_send(Event::SearchChanged));
        }
    }

    /// Read the latest scored lines, in rank order, and their position revision.
    pub fn snapshot(&self) -> Result<Snapshot, String> {
        lock(&self.analysis).snapshot()
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        lock(&self.analysis).desired = None;
        // A full queue already wakes the worker, which reads the newest request.
        drop(self.events.try_send(Event::SearchChanged));
        if let Some(worker) = self.worker.take() {
            drop(worker.join());
        }
    }
}

fn lock(analysis: &Mutex<Analysis>) -> MutexGuard<'_, Analysis> {
    analysis.lock().unwrap_or_else(PoisonError::into_inner)
}

fn run(
    analysis: &Mutex<Analysis>,
    receive: &Receiver<Event>,
    write: &Sender<String>,
    values: BTreeMap<String, String>,
    share: Option<Share>,
) -> Result<(), &'static str> {
    const DISCONNECTED: &str = "The engine disconnected.";
    const TIMED_OUT: &str = "The engine did not answer in time.";
    let send = |command: String| write.send(command).map_err(|_| DISCONNECTED);
    let deadline = || Instant::now() + Duration::from_secs(5);
    let mut exchange = Exchange::new(values, share);
    let mut until = Some(deadline());
    send("uci".to_owned())?;
    loop {
        let commands = {
            let analysis = lock(analysis);
            let Some(search) = &analysis.desired else {
                return Ok(());
            };
            exchange.follow(&analysis, search)?
        };
        if !commands.is_empty() {
            for command in commands {
                send(command)?;
            }
            until = exchange.awaits_answer().then(deadline);
        }
        let event = match until {
            Some(end) => {
                let time = end
                    .checked_duration_since(Instant::now())
                    .ok_or(TIMED_OUT)?;
                receive.recv_timeout(time).map_err(|_| TIMED_OUT)?
            }
            None => receive.recv().map_err(|_| DISCONNECTED)?,
        };
        match event {
            Event::Output(line) => {
                for command in exchange.receive(&line, &mut lock(analysis)) {
                    send(command)?;
                }
            }
            Event::SearchChanged => {}
            Event::Disconnected => return Err(DISCONNECTED),
        }
    }
}

#[derive(Clone, Default)]
struct Options(BTreeMap<String, EngineOption>);

impl Options {
    fn observe(&mut self, line: &str) {
        if let Some(option) = EngineOption::parse(line) {
            self.0
                .entry(option.name.to_ascii_lowercase())
                .and_modify(|previous| {
                    previous.managed = Some("The engine declared this name more than once.".into());
                })
                .or_insert(option);
        }
    }

    fn keep_built_in(&self) {
        if cfg!(any(target_os = "android", target_os = "ios")) {
            BUILT_IN_OPTIONS.get_or_init(|| self.clone().into_list());
        }
    }

    fn into_list(self) -> Vec<EngineOption> {
        let mut options = self.0.into_values().collect::<Vec<_>>();
        options.sort_by_key(|option| match option.name.to_ascii_lowercase().as_str() {
            "threads" => 0,
            "hash" => 1,
            _ => 2,
        });
        options
    }

    fn board_controls(&self) -> (LineCount, bool) {
        let maximum = self
            .0
            .get("multipv")
            .filter(|option| option.min.is_some_and(|minimum| minimum <= 1))
            .and_then(|option| option.max)
            .unwrap_or(1)
            .clamp(1, i32::from(u8::MAX));
        let supports_chess960 = self
            .0
            .get("uci_chess960")
            .is_some_and(|option| option.kind == "check");
        (
            LineCount(u8::try_from(maximum).unwrap_or(1)),
            supports_chess960,
        )
    }

    /// The overrides, and the share for threads and memory without one.
    fn with_share(
        &self,
        mut values: BTreeMap<String, String>,
        share: Option<Share>,
    ) -> BTreeMap<String, String> {
        let suggested = ["threads", "hash"]
            .into_iter()
            .filter_map(|name| self.0.get(name))
            .filter_map(|option| Some((option, option.suggested(share?)?)));
        for (option, value) in suggested {
            if !values
                .keys()
                .any(|name| name.eq_ignore_ascii_case(&option.name))
            {
                values.insert(option.name.clone(), value);
            }
        }
        values
    }

    /// The number that a setting has once these values are sent.
    fn number(&self, name: &str, values: &BTreeMap<String, String>) -> Option<i32> {
        let option = self.0.get(name)?;
        values
            .iter()
            .find(|(key, value)| key.eq_ignore_ascii_case(name) && option.accepts(value))
            .map_or(&option.initial, |(_, value)| value)
            .parse()
            .ok()
    }

    fn commands(&self, values: &BTreeMap<String, String>) -> Vec<String> {
        // An upgrade can drop a setting or narrow its range. Keep independent valid overrides.
        let mut commands = Vec::new();
        for (name, value) in values {
            if let Some(option) = self.0.get(&name.to_ascii_lowercase())
                && option.accepts(value)
                && value != &option.initial
                && unique_name(values, name)
            {
                let value = if value.is_empty() { "<empty>" } else { value };
                commands.push(format!("setoption name {} value {value}", option.name));
            }
        }
        commands
    }
}

fn unique_name(values: &BTreeMap<String, String>, name: &str) -> bool {
    values
        .keys()
        .filter(|key| key.eq_ignore_ascii_case(name))
        .nth(1)
        .is_none()
}

/// Reject a settings edit if any name is ambiguous, unsupported, managed or out of range.
pub fn validate_options(
    options: &[EngineOption],
    values: &BTreeMap<String, String>,
) -> io::Result<()> {
    for (name, value) in values {
        let mut matching = options
            .iter()
            .filter(|option| option.name.eq_ignore_ascii_case(name));
        let Some(option) = matching.next() else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "The engine does not offer this setting.",
            ));
        };
        if !unique_name(values, name) || matching.next().is_some() || !option.accepts(value) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("Invalid setting for {}.", option.name),
            ));
        }
    }
    Ok(())
}

impl EngineOption {
    /// Whether this value can be sent in a single UCI command for this control.
    #[must_use]
    pub fn accepts(&self, value: &str) -> bool {
        if self.managed.is_some()
            || value.chars().any(char::is_control)
            || value.trim() != value
            || self.name.len() + value.len() + "setoption name  value \n".len() > 64 * 1024
        {
            return false;
        }
        match self.kind.as_str() {
            "spin" => matches!((self.min, self.max, value.parse::<i32>()),
                (Some(min), Some(max), Ok(number)) if (min..=max).contains(&number)),
            "check" => matches!(value, "true" | "false"),
            "combo" => self.choices.iter().any(|choice| choice == value),
            "string" => {
                !value.contains("://") && !value.starts_with("//") && !value.starts_with("\\\\")
            }
            _ => false,
        }
    }

    /// The value for threads or memory that suits this share. None for other settings, and where
    /// the program already takes as much or chooses for itself with a zero.
    #[must_use]
    pub fn suggested(&self, share: Share) -> Option<String> {
        let wanted = match self.name.to_ascii_lowercase().as_str() {
            "threads" => share.threads,
            "hash" => share.hash,
            _ => return None,
        };
        let initial: i32 = self.initial.parse().ok()?;
        let value = wanted.min(self.max?).to_string();
        (initial > 0 && initial < wanted && self.accepts(&value)).then_some(value)
    }

    fn parse(line: &str) -> Option<Self> {
        let line = line.trim_end_matches(['\r', '\n']);
        if line
            .chars()
            .any(|character| character.is_control() && character != '\t')
        {
            return None;
        }
        let words = line.split_ascii_whitespace().collect::<Vec<_>>();
        let [option, name, rest @ ..] = words.as_slice() else {
            return None;
        };
        if !option.eq_ignore_ascii_case("option") || !name.eq_ignore_ascii_case("name") {
            return None;
        }
        let marker = rest.windows(2).position(|pair| {
            pair[0].eq_ignore_ascii_case("type")
                && ["spin", "check", "string", "combo", "button"]
                    .iter()
                    .any(|kind| pair[1].eq_ignore_ascii_case(kind))
        })?;
        let (name, fields) = rest.split_at(marker);
        if name.is_empty() || name.iter().any(|word| word.eq_ignore_ascii_case("value")) {
            return None;
        }
        let [_, kind, fields @ ..] = fields else {
            return None;
        };
        let mut option = Self {
            name: name.join(" "),
            kind: kind.to_ascii_lowercase(),
            initial: String::new(),
            min: None,
            max: None,
            choices: Vec::new(),
            managed: None,
        };
        match option.kind.as_str() {
            "spin" => {
                let mut initial = None;
                for pair in fields.chunks(2) {
                    let [key, number] = pair else { return None };
                    let field = match key.to_ascii_lowercase().as_str() {
                        "default" => &mut initial,
                        "min" => &mut option.min,
                        "max" => &mut option.max,
                        _ => return None,
                    };
                    if field.replace(number.parse::<i32>().ok()?).is_some() {
                        return None;
                    }
                }
                let initial = initial?;
                if !(option.min?..=option.max?).contains(&initial) {
                    return None;
                }
                option.initial = initial.to_string();
            }
            "check" | "string" | "combo" => {
                let [default, rest @ ..] = fields else {
                    return None;
                };
                if !default.eq_ignore_ascii_case("default") {
                    return None;
                }
                let mut groups =
                    rest.split(|word| option.kind == "combo" && word.eq_ignore_ascii_case("var"));
                option.initial = groups.next()?.join(" ");
                if option.kind == "check" {
                    option.initial.make_ascii_lowercase();
                }
                if option.kind == "combo" {
                    option.choices = groups.map(|group| group.join(" ")).collect();
                    if option.choices.iter().any(String::is_empty) {
                        return None;
                    }
                }
                if option.kind == "string" && option.initial == "<empty>" {
                    option.initial.clear();
                }
                if option.kind != "string" && !option.accepts(&option.initial) {
                    return None;
                }
            }
            "button" if fields.is_empty() => {}
            _ => return None,
        }
        option.managed = option.managed_reason().map(str::to_owned);
        Some(option)
    }

    fn managed_reason(&self) -> Option<&'static str> {
        let normalize = |text: &str| text.to_ascii_lowercase().replace([' ', '_', '-'], "");
        let name = normalize(&self.name);
        let mentions = |terms: &[&str]| {
            let matches = |label: &str| terms.iter().any(|term| label.contains(term));
            matches(&name)
                || self
                    .choices
                    .iter()
                    .any(|choice| matches(&normalize(choice)))
        };
        if self.kind == "button" {
            return Some("One-time actions cannot be saved.");
        }
        if name == "multipv" {
            return Some("Choose the number of lines in the analysis pane.");
        }
        if name == "ucishowwdl" {
            return Some("Choose Show win probability in the menu of the engine tile.");
        }
        if name == "ponder" {
            return Some("Pondering is disabled during board analysis.");
        }
        if self.kind == "string" && name == "numapolicy" {
            return Some("Uses the engine's default NUMA policy.");
        }
        if mentions(&["variant", "chess960", "fischerandom", "fischerrandom"]) {
            return Some("The board determines the game rules.");
        }
        if name.starts_with("uci") && !matches!(name.as_str(), "ucilimitstrength" | "ucielo") {
            return Some("The app manages this UCI setting.");
        }
        if mentions(&[
            "online",
            "remote",
            "cloud",
            "server",
            "network",
            "http",
            "internet",
            "proxy",
            "url",
            "download",
            "endpoint",
            "webservice",
        ]) {
            return Some("Network services are unavailable during local analysis.");
        }
        None
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use std::process::{Command, Stdio};

    use super::*;

    // On Unix, another test forking as we write its sibling's script can inherit the
    // writable descriptor until exec and make the script temporarily unexecutable.
    // Hold this from writing a script until it has started, and to start any other program.
    #[cfg(unix)]
    static SCRIPT_START: Mutex<()> = Mutex::new(());

    #[test]
    fn searches_for_three_lines_and_collects_them_in_rank_order() {
        let analysis = Mutex::new(Analysis::new(
            Path::new("five-lines"),
            1,
            Position {
                command: "position startpos".into(),
                chess960: false,
            },
            LineCount(3),
        ));
        let (events, receive) = mpsc::channel();
        let (write, commands) = mpsc::channel();
        for answer in [
            "id name Engine A",
            "option name MultiPV type spin default 1 min 1 max 12",
            "uciok",
            "readyok",
            "info depth 30 seldepth 49 multipv 3 score cp 10 pv g1f3",
            "info multipv 1 score cp 30 nodes 100000000 nps 7555000 time 13236 pv e2e4",
            "info multipv 2 score cp 20 pv d2d4",
            "info string ignore depth 1 nps 1",
            "info depth -1 nps NaN",
        ] {
            events.send(Event::Output(answer.into())).unwrap();
        }
        events.send(Event::Disconnected).unwrap();
        assert_eq!(
            run(&analysis, &receive, &write, BTreeMap::new(), None),
            Err("The engine disconnected.")
        );
        assert_eq!(
            commands.try_iter().collect::<Vec<_>>(),
            [
                "uci",
                "setoption name MultiPV value 3",
                "isready",
                "position startpos",
                "go infinite"
            ]
        );
        let analysis = lock(&analysis);
        assert_eq!(analysis.name, "Engine A");
        let report = analysis.report.as_ref().unwrap();
        assert_eq!(report.depth, Some(30));
        assert_eq!(report.nodes_per_second, Some(7_555_000));
        let moves: Vec<_> = report.lines.values().flat_map(|line| &line.moves).collect();
        assert_eq!(moves, ["e2e4", "d2d4", "g1f3"]);
    }

    #[test]
    fn returning_to_the_previous_line_count_restarts_the_search_after_its_rows_clear() {
        let position = Position {
            command: "position startpos".into(),
            chess960: false,
        };
        let analysis = Arc::new(Mutex::new(Analysis::new(
            Path::new("local"),
            1,
            position.clone(),
            LineCount(2),
        )));
        let (events, receive) = mpsc::sync_channel(16);
        let (write, commands) = mpsc::channel();
        let shared = Arc::clone(&analysis);
        let worker =
            thread::spawn(move || run(&shared, &receive, &write, BTreeMap::new(), None).unwrap());
        let mut engine = Engine {
            analysis,
            events: events.clone(),
            worker: Some(worker),
        };
        let next = || commands.recv_timeout(Duration::from_secs(5)).unwrap();
        for answer in [
            "option name MultiPV type spin default 1 min 1 max 5",
            "uciok",
            "readyok",
        ] {
            events.send(Event::Output(answer.into())).unwrap();
        }
        while next() != "go infinite" {}

        let snapshot = engine.snapshot().unwrap();
        assert_eq!(snapshot.name, "local");
        assert_eq!(snapshot.depth, None);
        assert_eq!(snapshot.nodes_per_second, None);
        events
            .send(Event::Output("info depth 30 nps 7555000".into()))
            .unwrap();
        events
            .send(Event::Output("info score cp 17 pv e2e4".into()))
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while engine.snapshot().unwrap().lines.is_empty() {
            assert!(Instant::now() < deadline);
            thread::yield_now();
        }
        let snapshot = engine.snapshot().unwrap();
        assert_eq!(snapshot.depth, Some(30));
        assert_eq!(snapshot.nodes_per_second, Some(7_555_000));

        engine.set_search(1, position.clone(), LineCount(3));
        engine.set_search(1, position, LineCount(2));
        assert_eq!(next(), "stop");
        events
            .send(Event::Output(
                "info depth 31 nps 9000000 score cp 50 pv d2d4".into(),
            ))
            .unwrap();
        events.send(Event::Output("bestmove e2e4".into())).unwrap();
        assert_eq!(next(), "position startpos");
        assert_eq!(next(), "go infinite");
        let snapshot = engine.snapshot().unwrap();
        assert_eq!(snapshot.lines, []);
        assert_eq!(snapshot.depth, None);
        assert_eq!(snapshot.nodes_per_second, None);
    }

    #[test]
    fn reads_nodes_and_chances_and_tells_them_for_white() {
        let mut report = Report::default();
        let info = "depth 20 multipv 1 score cp 20 wdl 47 945 8 nodes 25310000 nps 1000 pv e2e4";
        report.update(info.split_ascii_whitespace().peekable(), 1);
        assert_eq!(report.nodes, Some(25_310_000));
        let chances = report.lines[&1].chances.unwrap();
        assert_eq!(chances.for_white(Color::White), "52% (+5 =94 −1)");
        assert_eq!(chances.for_white(Color::Black), "48% (+1 =94 −5)");
        let info = "score cp 20 wdl 47 pv e2e4";
        report.update(info.split_ascii_whitespace().peekable(), 1);
        assert_eq!(report.lines[&1].chances, None);
        assert_eq!(report.lines[&1].moves, ["e2e4"]);
    }

    #[test]
    fn asks_for_the_chances_and_leaves_an_earlier_setting_out() {
        let position = Position {
            command: "position startpos".into(),
            chess960: false,
        };
        let mut analysis = Analysis::new(Path::new("local"), 1, position, LineCount(1));
        let values = BTreeMap::from([("UCI_ShowWDL".to_owned(), "false".to_owned())]);
        let mut exchange = Exchange::new(values, None);
        let option = "option name UCI_ShowWDL type check default false";
        assert_eq!(
            exchange.receive(option, &mut analysis),
            Vec::<String>::new()
        );
        assert_eq!(
            exchange.receive("uciok", &mut analysis),
            ["setoption name UCI_ShowWDL value true"]
        );
        let mut exchange = Exchange::new(BTreeMap::new(), None);
        assert_eq!(
            exchange.receive("uciok", &mut analysis),
            Vec::<String>::new()
        );
    }

    #[test]
    fn reads_scored_lines_and_discards_bounds_and_unrequested_ranks() {
        let principal_variation = |info: &str, count| {
            let mut report = Report::default();
            report.update(info.split_ascii_whitespace().skip(1).peekable(), count);
            report.lines.pop_first()
        };
        assert_eq!(
            principal_variation("info score cp 34 pv e2e4 e7e5", 1),
            Some((
                1,
                Line {
                    score: Score::Centipawns(34),
                    chances: None,
                    moves: vec!["e2e4".into(), "e7e5".into()]
                }
            ))
        );
        assert_eq!(
            principal_variation("info depth 8 multipv 2 score mate -3 pv g3g2", 2),
            Some((
                2,
                Line {
                    score: Score::Mate(-3),
                    chances: None,
                    moves: vec!["g3g2".into()]
                }
            ))
        );
        assert_eq!(
            principal_variation("info score cp 27 upperbound pv e2e4", 2),
            None
        );
        assert_eq!(
            principal_variation("info string score cp 27 pv e2e4", 2),
            None
        );
        assert_eq!(
            principal_variation("info multipv 2 score cp 27 pv e2e4", 1),
            None
        );
    }

    #[test]
    fn enables_nonstandard_castling_before_sending_an_imported_position() {
        let fen = "position fen rbbqnknr/pppppppp/8/8/8/8/PPPPPPPP/RBBQNKNR w KQkq - 0 1";
        let analysis = Mutex::new(Analysis::new(
            Path::new("chess960"),
            1,
            Position {
                command: fen.into(),
                chess960: true,
            },
            LineCount(2),
        ));
        let (events, receive) = mpsc::channel();
        let (write, commands) = mpsc::channel();
        for answer in [
            "option name UCI_Chess960 type check default false",
            "uciok",
            "readyok",
            "readyok",
        ] {
            events.send(Event::Output(answer.into())).unwrap();
        }
        events.send(Event::Disconnected).unwrap();
        assert_eq!(
            run(&analysis, &receive, &write, BTreeMap::new(), None),
            Err("The engine disconnected.")
        );
        assert_eq!(
            commands.try_iter().collect::<Vec<_>>(),
            [
                "uci",
                "isready",
                "setoption name UCI_Chess960 value true",
                "isready",
                fen,
                "go infinite",
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn reports_a_stalled_handshake_and_reaps_the_unresponsive_program() -> io::Result<()> {
        use std::{env, fs, os::unix::fs::PermissionsExt as _, process};

        let starting = SCRIPT_START.lock().unwrap_or_else(PoisonError::into_inner);
        let directory = env::temp_dir().join(format!("zobrist-uci-timeout-{}", process::id()));
        fs::create_dir_all(&directory)?;
        let program = directory.join("unresponsive");
        fs::write(
            &program,
            "#!/bin/sh\necho \"$$\" > \"$0.pid\"\nwhile read -r command; do :; done\n",
        )?;
        fs::set_permissions(&program, fs::Permissions::from_mode(0o700))?;
        let start = Position {
            command: "position startpos".into(),
            chess960: false,
        };
        let mut engine = Engine::start(&program, 1, start.clone(), LineCount(2))?;
        drop(starting);
        engine.set_search(
            2,
            Position {
                command: "position startpos moves e2e4".into(),
                chess960: false,
            },
            LineCount(2),
        );
        engine.set_search(1, start, LineCount(2));
        assert_eq!(
            engine.snapshot(),
            Ok(Snapshot {
                revision: 2,
                name: "unresponsive".into(),
                depth: None,
                nodes: None,
                nodes_per_second: None,
                threads: None,
                hash: None,
                line_count: LineCount(2),
                maximum_lines: LineCount(5),
                finished: false,
                lines: vec![]
            })
        );
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Err(message) = engine.snapshot() {
                assert_eq!(message, "The engine did not answer in time.");
                break;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
        let pid = fs::read_to_string(program.with_extension("pid"))?;
        drop(engine);
        let _starting = SCRIPT_START.lock().unwrap_or_else(PoisonError::into_inner);
        let alive = Command::new("kill")
            .args(["-0", pid.trim()])
            .stderr(Stdio::null())
            .status()?;
        assert!(!alive.success());
        fs::remove_dir_all(directory)
    }

    #[cfg(unix)]
    #[test]
    fn an_engine_may_write_names_in_latin_1() -> io::Result<()> {
        use std::{env, fs, os::unix::fs::PermissionsExt as _, process};

        let _starting = SCRIPT_START.lock().unwrap_or_else(PoisonError::into_inner);
        let directory = env::temp_dir().join(format!("zobrist-uci-latin-1-{}", process::id()));
        fs::create_dir_all(&directory)?;
        let program = directory.join("engine");
        fs::write(
            &program,
            b"#!/bin/sh
echo 'id name Vog\xc3\xa9l'
echo 'id author J\xf6rg'
echo uciok
while read -r command; do echo readyok; done
",
        )?;
        fs::set_permissions(&program, fs::Permissions::from_mode(0o700))?;
        let identity = test_engine(&program)?;
        fs::remove_dir_all(directory)?;
        assert_eq!(identity.name.as_deref(), Some("Vogél"));
        assert_eq!(identity.author.as_deref(), Some("Jörg"));
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn launches_the_engine_without_a_console_window() -> io::Result<()> {
        use std::{env, fs, process};

        let directory = env::temp_dir().join(format!("zobrist-console-{}", process::id()));
        fs::create_dir_all(&directory)?;
        // The engine has five seconds to answer, and on a busy machine this compiler alone can
        // take that long.
        let compiled = process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                r#"
$ErrorActionPreference = 'Stop';
Add-Type -OutputAssembly console.dll -Name ConsoleProbe -MemberDefinition '
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("kernel32.dll")] public static extern uint GetConsoleProcessList(uint[] ids, uint count);';
"#,
            ])
            .current_dir(&directory)
            .status()?;
        assert!(compiled.success());
        let program = directory.join("engine.cmd");
        // Even a headless test runner can pass its console to the engine. Only the
        // batch file and its PowerShell child should share the windowless console.
        let probe = r"
$ErrorActionPreference = 'Stop';
$console = Add-Type -PassThru -Path '%~dp0console.dll';
$count = $console::GetConsoleProcessList([uint32[]]::new(1), 1);
if ($console::GetConsoleWindow() -ne [IntPtr]::Zero) { 'id name window' }
elseif ($count -gt 2) { 'id name inherited' } else { 'id name windowless' }
"
        .replace('\n', " ");
        fs::write(
            &program,
            format!(
                r#"@echo off
set /p command=
powershell.exe -NoProfile -NonInteractive -Command "{probe}"
echo uciok
set /p command=
echo readyok
set /p command=
"#
            ),
        )?;
        let identity = test_engine(&program)?;
        fs::remove_dir_all(directory)?;
        assert_eq!(identity.name.as_deref(), Some("windowless"));
        Ok(())
    }

    #[test]
    fn testing_a_program_that_never_answers_ends_with_a_uci_timeout() -> io::Result<()> {
        use std::{env, fs, process};

        #[cfg(unix)]
        let _starting = SCRIPT_START.lock().unwrap_or_else(PoisonError::into_inner);
        let directory = env::temp_dir().join(format!("zobrist-test-timeout-{}", process::id()));
        fs::create_dir_all(&directory)?;
        #[cfg(unix)]
        let program = {
            use std::os::unix::fs::PermissionsExt as _;
            let path = directory.join("silent");
            fs::write(&path, "#!/bin/sh\nwhile read -r command; do :; done\n")?;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
            path
        };
        #[cfg(windows)]
        let program = {
            let path = directory.join("silent.cmd");
            fs::write(
                &path,
                "@echo off\r\n:read\r\nset /p command=\r\ngoto read\r\n",
            )?;
            path
        };
        let failure = test_engine(&program).unwrap_err();
        assert_eq!(failure.kind(), io::ErrorKind::TimedOut);
        assert_eq!(
            failure.to_string(),
            "The program did not answer the UCI check in time."
        );
        fs::remove_dir_all(directory)
    }
}
