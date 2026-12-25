//! The UCI exchange with one program, without its process, its threads or a clock.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use super::{Chances, Line, LineCount, Options, Position, Score, Share, Snapshot, identification};

pub(super) struct Search {
    revision: usize,
    position: Position,
    line_count: LineCount,
}

pub(super) struct Analysis {
    // Two changes can return to the same position and count before the worker wakes.
    pub(super) search_number: usize,
    pub(super) name: String,
    pub(super) desired: Option<Search>,
    pub(super) maximum_lines: LineCount,
    pub(super) threads: Option<i32>,
    pub(super) hash: Option<i32>,
    pub(super) report: Result<Report, String>,
    /// How long each search may take. Without a limit it goes on until the next one.
    pub(super) thinking_time: Option<Duration>,
}

#[derive(Default)]
pub(super) struct Report {
    pub(super) depth: Option<u32>,
    pub(super) nodes: Option<u64>,
    pub(super) nodes_per_second: Option<u64>,
    pub(super) lines: BTreeMap<usize, Line>,
    /// The program ended the search by itself.
    pub(super) finished: bool,
}

impl Analysis {
    fn target(&self) -> Option<(usize, LineCount)> {
        self.desired
            .as_ref()
            .map(|search| (search.revision, search.line_count.min(self.maximum_lines)))
    }

    pub(super) fn new(
        path: &Path,
        revision: usize,
        position: Position,
        line_count: LineCount,
    ) -> Self {
        Self {
            search_number: 0,
            name: path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            desired: Some(Search {
                revision,
                position,
                line_count,
            }),
            maximum_lines: LineCount(u8::MAX),
            threads: None,
            hash: None,
            report: Ok(Report::default()),
            thinking_time: None,
        }
    }

    /// Follows the newest wish and clears the lines of the search before it. Answers whether
    /// anything changed.
    pub(super) fn set_search(
        &mut self,
        revision: usize,
        position: Position,
        line_count: LineCount,
    ) -> bool {
        let line_count = line_count.min(self.maximum_lines);
        if self.target().is_some_and(|(current, count)| {
            current > revision || (current, count) == (revision, line_count)
        }) {
            return false;
        }
        self.search_number = self.search_number.strict_add(1);
        self.desired = Some(Search {
            revision,
            position,
            line_count,
        });
        if let Ok(report) = &mut self.report {
            *report = Report::default();
        }
        true
    }

    pub(super) fn snapshot(&self) -> Result<Snapshot, String> {
        let (revision, line_count) = self.target().ok_or("Engine stopped.")?;
        let report = self.report.as_ref().map_err(Clone::clone)?;
        Ok(Snapshot {
            revision,
            name: self.name.clone(),
            depth: report.depth,
            nodes: report.nodes,
            nodes_per_second: report.nodes_per_second,
            threads: self.threads,
            hash: self.hash,
            line_count,
            maximum_lines: self.maximum_lines.min(LineCount::MOST_SHOWN),
            finished: report.finished,
            lines: report.lines.values().cloned().collect(),
        })
    }
}

impl Report {
    pub(super) fn update<'a>(
        &mut self,
        mut words: std::iter::Peekable<impl Iterator<Item = &'a str>>,
        line_count: usize,
    ) {
        let mut score = None;
        let mut chances = None;
        let mut rank = 1;
        let mut bound = false;
        while let Some(field) = words.next() {
            match field {
                "depth" => {
                    if let Some(depth) = words.peek().and_then(|value| value.parse().ok()) {
                        self.depth = Some(depth);
                    }
                }
                "nodes" => {
                    if let Some(nodes) = words.peek().and_then(|value| value.parse().ok()) {
                        self.nodes = Some(nodes);
                    }
                }
                "wdl" => {
                    let mut games = || {
                        let games = words.peek()?.parse().ok().filter(|games| *games <= 1000)?;
                        words.next();
                        Some(games)
                    };
                    chances = games().and_then(|wins| {
                        Some(Chances {
                            wins,
                            draws: games()?,
                            losses: games()?,
                        })
                    });
                }
                "nps" => {
                    if let Some(speed) = words.peek().and_then(|value| value.parse().ok()) {
                        self.nodes_per_second = Some(speed);
                    }
                }
                "score" => {
                    let kind = words.next();
                    let value = words.next().and_then(|value| value.parse().ok());
                    score = match kind {
                        Some("cp") => value.map(Score::Centipawns),
                        Some("mate") => value.map(Score::Mate),
                        _ => None,
                    };
                }
                "multipv" => {
                    rank = words
                        .next()
                        .and_then(|value| value.parse().ok())
                        .unwrap_or(0);
                }
                "lowerbound" | "upperbound" => bound = true,
                "string" => break,
                "pv" => {
                    if let Some(score) = score
                        && !bound
                        && (1..=line_count).contains(&rank)
                        && words.peek().is_some()
                    {
                        self.lines.insert(
                            rank,
                            Line {
                                score,
                                chances,
                                moves: words.map(str::to_owned).collect(),
                            },
                        );
                    }
                    break;
                }
                _ => {}
            }
        }
    }
}

#[derive(Clone, Copy)]
enum Phase {
    Configure,
    Start,
    Identify,
    Ready,
    Search(usize),
    Stop,
    Finished(usize),
}

/// What the program was told last and what it has to answer before it can hear more.
pub(super) struct Exchange {
    phase: Phase,
    maximum_lines: LineCount,
    line_count: LineCount,
    supports_chess960: bool,
    chess960: bool,
    options: Options,
    values: BTreeMap<String, String>,
    share: Option<Share>,
}

impl Exchange {
    /// The exchange after `uci` was sent. The values override the program's own settings, and the
    /// share stands in for threads and memory without one.
    pub(super) fn new(values: BTreeMap<String, String>, share: Option<Share>) -> Self {
        Self {
            phase: Phase::Identify,
            maximum_lines: LineCount(1),
            line_count: LineCount(1),
            supports_chess960: false,
            chess960: false,
            options: Options::default(),
            values,
            share,
        }
    }

    /// Whether the program owes an answer that takes no thinking.
    pub(super) fn awaits_answer(&self) -> bool {
        !matches!(self.phase, Phase::Search(_) | Phase::Finished(_))
    }

    /// The commands that bring the program closer to this search. None while it has to answer
    /// first or already searches.
    pub(super) fn follow(
        &mut self,
        analysis: &Analysis,
        search: &Search,
    ) -> Result<Vec<String>, &'static str> {
        match self.phase {
            Phase::Search(number) if number != analysis.search_number => {
                self.phase = Phase::Stop;
                return Ok(vec!["stop".to_owned()]);
            }
            Phase::Finished(number) if number != analysis.search_number => {
                self.phase = Phase::Start;
            }
            Phase::Configure | Phase::Start => {}
            Phase::Identify
            | Phase::Ready
            | Phase::Search(_)
            | Phase::Stop
            | Phase::Finished(_) => return Ok(Vec::new()),
        }
        let requested = search.line_count.min(analysis.maximum_lines);
        let mut commands = Vec::new();
        if matches!(self.phase, Phase::Configure) || self.line_count != requested {
            self.line_count = requested;
            if self.maximum_lines.0 > 1 {
                commands.push(format!("setoption name MultiPV value {}", requested.0));
            }
        } else if self.chess960 != search.position.chess960 {
            if !self.supports_chess960 {
                return Err("This engine does not support Chess960 castling.");
            }
            self.chess960 = search.position.chess960;
            commands.push(format!(
                "setoption name UCI_Chess960 value {}",
                self.chess960
            ));
        } else {
            self.phase = Phase::Search(analysis.search_number);
            return Ok(vec![
                search.position.command.clone(),
                analysis.thinking_time.map_or_else(
                    || "go infinite".to_owned(),
                    |limit| format!("go movetime {}", limit.as_millis()),
                ),
            ]);
        }
        commands.push("isready".to_owned());
        self.phase = Phase::Ready;
        Ok(commands)
    }

    /// Reads one line of output. The commands apply the settings once the program has named them.
    pub(super) fn receive(&mut self, line: &str, analysis: &mut Analysis) -> Vec<String> {
        let mut words = line.split_ascii_whitespace().peekable();
        match (self.phase, words.next()) {
            (Phase::Identify, Some("id")) => {
                if let Some(("name", name)) = identification(line) {
                    analysis.name = name;
                }
            }
            (Phase::Identify, Some("uciok")) => {
                self.options.keep_built_in();
                (self.maximum_lines, self.supports_chess960) = self.options.board_controls();
                analysis.maximum_lines = self.maximum_lines;
                self.phase = Phase::Configure;
                let values = std::mem::take(&mut self.values);
                let values = self.options.with_share(values, self.share);
                analysis.threads = self.options.number("threads", &values);
                analysis.hash = self.options.number("hash", &values);
                let mut commands = self.options.commands(&values);
                // Engines keep the chances to themselves unless asked.
                if let Some(option) = self.options.0.get("uci_showwdl") {
                    commands.push(format!("setoption name {} value true", option.name));
                }
                return commands;
            }
            (Phase::Identify, _) => self.options.observe(line),
            (Phase::Ready, Some("readyok")) | (Phase::Stop, Some("bestmove")) => {
                self.phase = Phase::Start;
            }
            (Phase::Search(number), Some("bestmove")) => {
                self.phase = Phase::Finished(number);
                if analysis.search_number == number
                    && let Ok(report) = &mut analysis.report
                {
                    report.finished = true;
                }
            }
            (Phase::Search(number), Some("info")) => {
                if analysis.search_number == number
                    && let Ok(report) = &mut analysis.report
                {
                    report.update(words, usize::from(self.line_count.0));
                }
            }
            _ => {}
        }
        Vec::new()
    }
}

/// Board analysis by a program that someone else runs, such as an engine in a web worker. It
/// takes the program's output line by line and answers with the commands to send.
pub struct Conversation {
    analysis: Analysis,
    exchange: Exchange,
}

impl Conversation {
    /// Begins the exchange with a program that goes by this name until it tells its own. The
    /// values override the program's own settings.
    #[must_use]
    pub fn start(
        name: &str,
        revision: usize,
        position: Position,
        line_count: LineCount,
        values: BTreeMap<String, String>,
    ) -> (Self, Vec<String>) {
        let conversation = Self {
            analysis: Analysis::new(Path::new(name), revision, position, line_count),
            exchange: Exchange::new(values, None),
        };
        (conversation, vec!["uci".to_owned()])
    }

    /// Ends each search by itself after this time.
    pub(super) fn with_thinking_time(mut self, thinking_time: Duration) -> Self {
        self.analysis.thinking_time = Some(thinking_time);
        self
    }

    /// Follows the newest position and immediately clears lines when its search changes.
    pub fn set_search(
        &mut self,
        revision: usize,
        position: Position,
        line_count: LineCount,
    ) -> Result<Vec<String>, &'static str> {
        self.analysis.set_search(revision, position, line_count);
        self.follow()
    }

    /// Reads one line of the program's output.
    pub fn receive(&mut self, line: &str) -> Result<Vec<String>, &'static str> {
        let mut commands = self.exchange.receive(line, &mut self.analysis);
        commands.extend(self.follow()?);
        Ok(commands)
    }

    /// Whether the program has introduced itself, so that it surely runs.
    #[must_use]
    pub fn identified(&self) -> bool {
        !matches!(self.exchange.phase, Phase::Identify)
    }

    /// The latest scored lines, in rank order, and their position revision.
    pub fn snapshot(&self) -> Result<Snapshot, String> {
        self.analysis.snapshot()
    }

    fn follow(&mut self) -> Result<Vec<String>, &'static str> {
        match &self.analysis.desired {
            Some(search) => self.exchange.follow(&self.analysis, search),
            None => Ok(Vec::new()),
        }
    }
}
