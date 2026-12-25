//! The `zobrist` command line.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Seek, Write};
use std::num::{NonZeroU64, NonZeroUsize};
use std::ops::RangeInclusive;
use std::path::{Path, PathBuf};
use std::process::{self, ExitCode};
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use clap::{Parser, Subcommand};
use zobrist_core::game::Game;
use zobrist_core::pgn::{self, Entry};
use zobrist_engine::GameAnalyser;
use zobrist_store::{
    Database, DatabaseWriter, GameColumn, GameQuery, ImportError, Novelty, OpenError, PendingWrite,
    PgnGameRow, PgnReport, add_pgn_games, build_reference, import_pgn, pgn_year, problem_line,
    read_pgn_entries, replace_pgn_game, upgrade_database,
};

/// A personal chess database.
#[derive(Parser)]
#[command(name = "zobrist")]
struct Arguments {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Work with PGN files.
    Pgn {
        #[command(subcommand)]
        command: PgnCommand,
    },
    /// Work with game databases.
    Database {
        #[command(subcommand)]
        command: DatabaseCommand,
    },
}

#[derive(Subcommand)]
enum PgnCommand {
    /// Fetch one finished game from a public Lichess link and write it as PGN.
    Fetch {
        /// The public game link.
        link: String,
    },
    /// Append a player's public Lichess games from an inclusive UTC date range to a PGN.
    DownloadPlayer {
        /// The public Lichess username.
        username: String,
        /// First UTC calendar date to include.
        #[arg(long, value_name = "YYYY-MM-DD")]
        from: String,
        /// Last UTC calendar date to include.
        #[arg(long, value_name = "YYYY-MM-DD")]
        to: String,
        /// The PGN file to extend or create.
        destination: PathBuf,
    },
    /// Read every game of a PGN file and report what was read and what could not be.
    Check {
        /// The PGN file to read.
        file: PathBuf,
    },
    /// Write the games as PGN and report problems on standard error.
    Write {
        /// The PGN file to read.
        file: PathBuf,
    },
    /// List the games in file order.
    List {
        /// The PGN file to read.
        file: PathBuf,
    },
    /// Add the games from a source PGN file to the end of a target PGN file.
    Add {
        /// The PGN file to extend or create.
        target: PathBuf,
        /// The PGN file to read.
        source: PathBuf,
    },
    /// Replace one game of a target PGN file with the one game of a source PGN file.
    Replace {
        /// The PGN file to change.
        target: PathBuf,
        /// The number of the game to replace, as `list` prints it.
        number: NonZeroU64,
        /// The PGN file that holds the new game.
        source: PathBuf,
    },
}

#[derive(Subcommand)]
enum DatabaseCommand {
    /// Print how many games a database holds, and check the games and the index.
    Info {
        /// The database file to inspect.
        database: PathBuf,
    },
    /// List matching games as tab-separated number, White, Black, result, date and event.
    List {
        /// The database file to search.
        database: PathBuf,
        /// Part of either player's name. Capitals, accents, commas and the order of the words make
        /// no difference.
        #[arg(long)]
        player: Option<String>,
        /// Part of the event name. Capitals and accents make no difference.
        #[arg(long)]
        event: Option<String>,
        /// Exact four-digit year.
        #[arg(long)]
        year: Option<String>,
        /// Exact result marker.
        #[arg(long, value_parser = ["1-0", "0-1", "1/2-1/2", "*"])]
        result: Option<String>,
        /// Order by number, white, black, result, date or event.
        #[arg(long, default_value = "number")]
        sort: GameColumn,
        /// Reverse the chosen column. Ties keep their original order.
        #[arg(long)]
        descending: bool,
        /// Show a single page of 100 matches, counting from 1.
        #[arg(long)]
        page: Option<NonZeroUsize>,
    },
    /// Store every game of a PGN file and print the import report.
    Create {
        /// The PGN file to read.
        pgn: PathBuf,
        /// The database file to create.
        database: PathBuf,
    },
    /// Build a reference from finished games. Skip identical copies and refuse conflicting records for a game URL.
    Reference {
        /// New database to create.
        database: PathBuf,
        /// Curated plain PGNs with `GameURL`, `Source`, `SourceURL`, `License` and `LicenseURL` per game.
        #[arg(required = true)]
        sources: Vec<PathBuf>,
    },
    /// Write a database of an earlier Zobrist version again in the current file format.
    ///
    /// The new file takes the place of the old one once every game has been read back from it. A
    /// database that already has the current format stays as it is.
    Upgrade {
        /// The database file to upgrade.
        database: PathBuf,
    },
    /// Evaluate every position of the games with a local engine and write them to a new database.
    ///
    /// Prints one tab-separated line per finished game with its number, White, Black, the number
    /// of moves, and how many centipawns White and Black lost per move on average. The games of
    /// the source database do not change.
    Analyse {
        /// The database file to read.
        database: PathBuf,
        /// The database file to create.
        destination: PathBuf,
        /// The UCI engine program.
        #[arg(long)]
        engine: PathBuf,
        /// Thinking time for each position in seconds.
        #[arg(long, default_value = "1", value_parser = thinking_time)]
        seconds: Duration,
        /// The number of a game to analyse, as `list` prints it. Repeat it for several games.
        /// Without it all games are analysed.
        #[arg(long = "game")]
        games: Vec<NonZeroU64>,
    },
    /// Find the first move of each game that no earlier game had played.
    ///
    /// Prints tab-separated number, White, Black, the new move, how many earlier games had the
    /// position before it, and White, Black and date of the latest of them. A game without a new
    /// move has the reason instead: `undated`, `known` or `no earlier game`.
    Novelties {
        /// The database with the games to check.
        database: PathBuf,
        /// The database with the earlier games. Without it, the games are compared with the
        /// others of their own database.
        #[arg(long)]
        reference: Option<PathBuf>,
        /// The number of a game to check, as `list` prints it. Repeat it for more games.
        /// Without it, every game is checked.
        #[arg(long = "game", value_name = "NUMBER")]
        numbers: Vec<NonZeroU64>,
    },
    /// Write the games in a database as PGN.
    Export {
        /// The database file to read.
        database: PathBuf,
    },
}

const MAX_KEPT_PROBLEM_LINES: usize = 10_000;

fn thinking_time(text: &str) -> Result<Duration, String> {
    text.parse()
        .ok()
        .and_then(|seconds| Duration::try_from_secs_f64(seconds).ok())
        .filter(|time| time.as_millis() > 0)
        .ok_or_else(|| "give a number of seconds, such as 0.5".to_owned())
}

enum Failure {
    Analyse(PathBuf, io::Error),
    Read(io::Error),
    Create(PathBuf, io::Error),
    Add(PathBuf, io::Error),
    Replace(PathBuf, io::Error),
    Upgrade(io::Error),
    Reference(PathBuf, OpenError),
    Source(String),
    Diagnostic(io::Error),
    Write(io::Error),
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Self::Write(error)
    }
}

fn main() -> ExitCode {
    // clap exits with status 2 on a usage error, which matches "the command could not run".
    match Arguments::parse().command {
        Command::Pgn { command } => match command {
            PgnCommand::Fetch { link } => fetch_game(&link),
            PgnCommand::DownloadPlayer {
                username,
                from,
                to,
                destination,
            } => match zobrist_online::download_player_games(&username, &from, &to, &destination) {
                Ok(count) => report_added(count)
                    .map_or_else(|error| cannot_write_output(&error), |()| ExitCode::SUCCESS),
                Err(refusal) => online_refusal(refusal),
            },
            PgnCommand::Check { file } => exit_code(&file, report(&file)),
            PgnCommand::Write { file } => exit_code(&file, write_games(&file)),
            PgnCommand::List { file } => exit_code(&file, list_games(&file)),
            PgnCommand::Add { target, source } => exit_code(&source, add_games(&target, &source)),
            PgnCommand::Replace {
                target,
                number,
                source,
            } => exit_code(&source, replace_game(&target, number, &source)),
        },
        Command::Database { command } => match command {
            DatabaseCommand::Info { database } => exit_code(&database, info(&database)),
            DatabaseCommand::List {
                database,
                player,
                event,
                year,
                result,
                sort,
                descending,
                page,
            } => {
                let query = GameQuery {
                    players: player.into_iter().collect(),
                    events: event.into_iter().collect(),
                    // Other texts than a year match no game.
                    years: year.map(|year| {
                        pgn_year(&year).map_or(RangeInclusive::new(1, 0), |year| year..=year)
                    }),
                    results: result.into_iter().collect(),
                    sort,
                    descending,
                    ..GameQuery::default()
                };
                exit_code(&database, list_database(&database, &query, page))
            }
            DatabaseCommand::Create { pgn, database } => exit_code(&pgn, create(&pgn, &database)),
            DatabaseCommand::Reference { database, sources } => {
                let result = build_reference(&sources, &database)
                    .map_err(|error| Failure::Create(database.clone(), error))
                    .and_then(|(games, duplicates)| {
                        writeln!(
                            io::stdout().lock(),
                            "games: {games}\nduplicates: {duplicates}"
                        )?;
                        Ok(0)
                    });
                exit_code(&database, result)
            }
            DatabaseCommand::Analyse {
                database,
                destination,
                engine,
                seconds,
                games,
            } => exit_code(
                &database,
                analyse(&database, &destination, &engine, seconds, games),
            ),
            DatabaseCommand::Upgrade { database } => exit_code(&database, upgrade(&database)),
            DatabaseCommand::Novelties {
                database,
                reference,
                numbers,
            } => {
                let reference = reference.as_deref().unwrap_or(&database);
                exit_code(&database, novelties(&database, reference, &numbers))
            }
            DatabaseCommand::Export { database } => exit_code(&database, export(&database)),
        },
    }
}

fn exit_code(path: &Path, result: Result<usize, Failure>) -> ExitCode {
    match result {
        Ok(0) => ExitCode::SUCCESS,
        Ok(_) => ExitCode::from(1),
        Err(Failure::Read(error)) => {
            writeln!(
                io::stderr(),
                "zobrist: cannot read {}: {error}",
                path.display()
            )
            .ok();
            ExitCode::from(2)
        }
        Err(Failure::Create(database, error)) => {
            writeln!(
                io::stderr(),
                "zobrist: cannot create {}: {error}",
                database.display()
            )
            .ok();
            ExitCode::from(2)
        }
        Err(Failure::Analyse(engine, error)) => {
            writeln!(
                io::stderr(),
                "zobrist: cannot analyse with {}: {error}",
                engine.display()
            )
            .ok();
            ExitCode::from(2)
        }
        Err(Failure::Write(error) | Failure::Diagnostic(error)) => cannot_write_output(&error),
        Err(Failure::Add(target, error)) => {
            writeln!(
                io::stderr(),
                "zobrist: cannot add games to {}: {error}",
                target.display()
            )
            .ok();
            ExitCode::from(2)
        }
        Err(Failure::Replace(target, error)) => {
            writeln!(
                io::stderr(),
                "zobrist: cannot replace a game of {}: {error}",
                target.display()
            )
            .ok();
            ExitCode::from(2)
        }
        Err(Failure::Upgrade(error)) => {
            writeln!(
                io::stderr(),
                "zobrist: cannot upgrade {}: {error}",
                path.display()
            )
            .ok();
            ExitCode::from(2)
        }
        Err(Failure::Reference(reference, error)) => {
            writeln!(
                io::stderr(),
                "zobrist: cannot read {}: {error}",
                reference.display()
            )
            .ok();
            ExitCode::from(2)
        }
        Err(Failure::Source(reason)) => {
            writeln!(
                io::stderr(),
                "zobrist: cannot replace a game with {}: {reason}",
                path.display()
            )
            .ok();
            ExitCode::from(2)
        }
    }
}

fn cannot_write_output(error: &io::Error) -> ExitCode {
    writeln!(io::stderr(), "zobrist: cannot write output: {error}").ok();
    ExitCode::from(2)
}

fn online_refusal(refusal: impl std::fmt::Display) -> ExitCode {
    writeln!(io::stderr(), "zobrist: {refusal}").ok();
    ExitCode::from(2)
}

fn fetch_game(link: &str) -> ExitCode {
    let game = match zobrist_online::fetch_game(link) {
        Ok(game) => game,
        Err(refusal) => return online_refusal(refusal),
    };
    let mut output = PgnOutput::new(io::stdout().lock());
    match output.write(&game).and_then(|()| output.output.flush()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => cannot_write_output(&error),
    }
}

fn report(path: &Path) -> Result<usize, Failure> {
    let mut file = File::open(path).map_err(Failure::Read)?;
    // A pipe cannot be rewound, so keep its problem lines until the totals are known.
    let max_kept_lines = if file.metadata().map_err(Failure::Read)?.is_file() {
        MAX_KEPT_PROBLEM_LINES
    } else {
        usize::MAX
    };
    let mut report = PgnReport::default();
    let mut lines = Vec::new();
    pgn::read_games(&file, |entry| {
        if let Some(line) = report.count(&entry)
            && lines.len() < max_kept_lines
        {
            lines.push(line);
        }
    })
    .map_err(Failure::Read)?;
    let mut out = io::stdout().lock();
    print_totals(&report, &mut out).map_err(Failure::Write)?;
    if lines.len() == report.problems {
        for line in lines {
            writeln!(out, "{line}").map_err(Failure::Write)?;
        }
    } else {
        file.rewind().map_err(Failure::Read)?;
        let mut written = Ok(());
        pgn::read_games(&file, |entry| {
            if written.is_ok()
                && let Some(line) = problem_line(&entry)
            {
                written = writeln!(out, "{line}");
            }
        })
        .map_err(Failure::Read)?;
        written.map_err(Failure::Write)?;
    }
    Ok(report.problems)
}

struct PgnOutput<W> {
    output: W,
    encoded: Vec<u8>,
    first_game: bool,
}

impl<W: Write> PgnOutput<W> {
    fn new(output: W) -> Self {
        Self {
            output,
            encoded: Vec::new(),
            first_game: true,
        }
    }

    fn write(&mut self, game: &Game) -> io::Result<()> {
        self.encoded.clear();
        if !self.first_game {
            self.encoded.push(b'\n');
        }
        pgn::write_game(game, &mut self.encoded)?;
        self.output.write_all(&self.encoded)?;
        self.first_game = false;
        Ok(())
    }
}

fn for_each_game(
    file: File,
    mut each: impl FnMut(&Game) -> io::Result<()>,
) -> Result<usize, Failure> {
    let mut problems = 0;
    read_pgn_entries(file, Failure::Read, |entry| {
        if let Some(line) = problem_line(&entry) {
            writeln!(io::stderr().lock(), "{line}").map_err(Failure::Diagnostic)?;
            problems += 1;
        }
        if let Entry::Game { game, .. } = entry {
            each(&game)?;
        }
        Ok(())
    })?;
    Ok(problems)
}

fn write_games(path: &Path) -> Result<usize, Failure> {
    let file = File::open(path).map_err(Failure::Read)?;
    let mut output = PgnOutput::new(io::stdout().lock());
    let read = for_each_game(file, |game| output.write(game));
    output.output.flush().map_err(Failure::Write)?;
    read
}

fn list_games(path: &Path) -> Result<usize, Failure> {
    let file = File::open(path).map_err(Failure::Read)?;
    let mut output = io::stdout().lock();
    let mut number = 0_u64;
    let read = for_each_game(file, |game| {
        number += 1;
        write_row(&mut output, &PgnGameRow::new(number, game))
    });
    output.flush().map_err(Failure::Write)?;
    read
}

fn write_row(output: &mut impl Write, row: &PgnGameRow) -> io::Result<()> {
    writeln!(
        output,
        "{}\t{}\t{}\t{}\t{}\t{}",
        row.number, row.white, row.black, row.result, row.date, row.event
    )
}

fn list_database(
    path: &Path,
    query: &GameQuery,
    page: Option<NonZeroUsize>,
) -> Result<usize, Failure> {
    let mut database = Database::open(path).map_err(cannot_read)?;
    let list = database.query(query, page).map_err(cannot_read)?;
    let mut output = io::stdout().lock();
    for row in &list.rows {
        write_row(&mut output, row)?;
    }
    output.flush()?;
    Ok(0)
}

fn add_games(target: &Path, source: &Path) -> Result<usize, Failure> {
    let file = File::open(source).map_err(Failure::Read)?;
    let mut problems = 0;
    let (added, _) = add_pgn_games(target, None, |append| {
        problems = for_each_game(file, append)?;
        Ok(())
    })
    .map_err(|failure| {
        if let Failure::Write(error) = failure {
            Failure::Add(target.to_owned(), error)
        } else {
            failure
        }
    })?;
    report_added(added).map_err(Failure::Write)?;
    Ok(problems)
}

fn report_added(added: u64) -> io::Result<()> {
    writeln!(io::stdout().lock(), "games added: {added}")
}

fn replace_game(target: &Path, number: NonZeroU64, source: &Path) -> Result<usize, Failure> {
    let file = File::open(source).map_err(Failure::Read)?;
    let mut games = 0_u64;
    let mut first = None;
    let problems = for_each_game(file, |game| {
        games += 1;
        first.get_or_insert_with(|| game.clone());
        Ok(())
    })?;
    let game = match (first, games, problems) {
        (Some(game), 1, 0) => game,
        (None, ..) => return Err(Failure::Source("it holds no game".to_owned())),
        (Some(_), 1, _) => return Err(Failure::Source("it has a problem".to_owned())),
        (Some(_), ..) => {
            return Err(Failure::Source(format!(
                "it holds {games} games, and a replacement is one game"
            )));
        }
    };
    replace_pgn_game(target, number, &game, None, None)
        .map_err(|error| Failure::Replace(target.to_owned(), error))?;
    writeln!(io::stdout().lock(), "game replaced: {number}").map_err(Failure::Write)?;
    Ok(0)
}

fn create(source: &Path, database: &Path) -> Result<usize, Failure> {
    let mut problems = None;
    let report = import_pgn(source, database, |line| {
        if let Some(line) = line {
            let log = match &mut problems {
                Some(log) => log,
                None => problems.insert(ProblemLog::create(database)?),
            };
            writeln!(log.file, "{line}")?;
        } else if let Some(log) = &mut problems {
            log.file.rewind()?;
        }
        Ok(())
    })
    .map_err(|error| match error {
        ImportError::Read(error) => Failure::Read(error),
        ImportError::Create(error) => Failure::Create(database.to_owned(), error),
    })?;
    let mut output = io::stdout().lock();
    print_totals(&report, &mut output).map_err(Failure::Write)?;
    if let Some(log) = &mut problems {
        io::copy(log.file.get_mut(), &mut output).map_err(Failure::Write)?;
    }
    output.flush().map_err(Failure::Write)?;
    Ok(report.problems)
}

// The report starts with totals, so even a non-seekable source needs somewhere to keep
// every problem line until the last game has been read.
struct ProblemLog {
    file: BufWriter<File>,
    path: PathBuf,
}

impl ProblemLog {
    fn create(database: &Path) -> io::Result<Self> {
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        for sequence in 0_u64.. {
            let name = format!(".zobrist-problems-{}-{sequence}", process::id());
            if database
                .file_name()
                .is_some_and(|target| target.eq_ignore_ascii_case(name.as_str()))
            {
                continue;
            }
            let path = database.with_file_name(name);
            match options.open(&path) {
                Ok(file) => {
                    return Ok(Self {
                        file: BufWriter::new(file),
                        path,
                    });
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                Err(error) => return Err(error),
            }
        }
        Err(io::Error::other("no temporary file name available"))
    }
}

impl Drop for ProblemLog {
    fn drop(&mut self) {
        fs::remove_file(&self.path).ok();
    }
}

fn cannot_read(error: zobrist_store::OpenError) -> Failure {
    Failure::Read(io::Error::other(error))
}

fn info(path: &Path) -> Result<usize, Failure> {
    let database = Database::open(path).map_err(cannot_read)?;
    database.verify().map_err(cannot_read)?;
    writeln!(io::stdout().lock(), "games: {}", database.game_count())?;
    match database.verify_index() {
        Err(OpenError::Damaged) => Err(Failure::Read(io::Error::other(
            "the position index is damaged. The games are intact, but lists and searches are slow",
        ))),
        checked => checked.map(|()| 0).map_err(cannot_read),
    }
}

fn upgrade(path: &Path) -> Result<usize, Failure> {
    let task = PendingWrite::default();
    let upgraded = upgrade_database(path, &task);
    task.finish();
    upgraded.map_err(Failure::Upgrade)?;
    let database = Database::open(path).map_err(cannot_read)?;
    writeln!(io::stdout().lock(), "games: {}", database.game_count())?;
    Ok(0)
}

fn novelties(path: &Path, reference: &Path, numbers: &[NonZeroU64]) -> Result<usize, Failure> {
    let mut database = Database::open(path).map_err(cannot_read)?;
    let games: Vec<(u64, Game)> = if numbers.is_empty() {
        let games = database.games().map_err(cannot_read)?;
        (1..)
            .zip(games)
            .map(|(number, game)| Ok((number, game.map_err(cannot_read)?)))
            .collect::<Result<_, Failure>>()?
    } else {
        let mut selected = Vec::with_capacity(numbers.len());
        for &number in numbers {
            let game = database.game(number).map_err(cannot_read)?;
            let game = game.ok_or_else(|| {
                let reason = format!("there is no game {number}");
                Failure::Read(io::Error::new(io::ErrorKind::NotFound, reason))
            })?;
            selected.push((number.get(), game));
        }
        selected
    };
    let (numbers, games): (Vec<_>, Vec<_>) = games.into_iter().unzip();
    let unreadable = |error| Failure::Reference(reference.to_owned(), error);
    let never = AtomicBool::new(false);
    let found = Database::open(reference)
        .and_then(|mut reference| reference.novelties(&games, &never))
        .map_err(unreadable)?;
    let mut output = io::stdout().lock();
    for ((number, game), novelty) in numbers
        .into_iter()
        .zip(&games)
        .zip(found.into_iter().flatten())
    {
        let PgnGameRow { white, black, .. } = PgnGameRow::new(number, game);
        write!(output, "{number}\t{white}\t{black}\t")?;
        match novelty {
            Novelty::Move {
                notation,
                earlier,
                latest,
                ..
            } => {
                let PgnGameRow {
                    white, black, date, ..
                } = *latest;
                writeln!(output, "{notation}\t{earlier}\t{white}\t{black}\t{date}")?;
            }
            Novelty::Known => writeln!(output, "known")?,
            Novelty::NoEarlierGame => writeln!(output, "no earlier game")?,
            Novelty::Undated => writeln!(output, "undated")?,
        }
    }
    output.flush()?;
    Ok(0)
}

fn export(path: &Path) -> Result<usize, Failure> {
    let mut database = Database::open(path).map_err(cannot_read)?;
    // A damaged database prints no games rather than some of them.
    database.verify().map_err(cannot_read)?;
    let mut output = PgnOutput::new(io::stdout().lock());
    for game in database.games().map_err(cannot_read)? {
        let game = game.map_err(cannot_read)?;
        output.write(&game).map_err(Failure::Write)?;
    }
    output.output.flush().map_err(Failure::Write)?;
    Ok(0)
}

fn analyse(
    source: &Path,
    destination: &Path,
    program: &Path,
    thinking_time: Duration,
    mut numbers: Vec<NonZeroU64>,
) -> Result<usize, Failure> {
    let mut database = Database::open(source).map_err(cannot_read)?;
    let last = database.game_count();
    if numbers.is_empty() {
        numbers = (1..=last).filter_map(NonZeroU64::new).collect();
    }
    let no_game = |number| Failure::Read(io::Error::other(format!("it has no game {number}")));
    if let Some(number) = numbers.iter().find(|number| number.get() > last) {
        return Err(no_game(*number));
    }
    let cannot_create = |error| Failure::Create(destination.to_owned(), error);
    // Refuses an existing target now and not after hours of analysis.
    let mut writer = DatabaseWriter::create(destination).map_err(cannot_create)?;
    let cannot_analyse = |error| Failure::Analyse(program.to_owned(), error);
    let mut engine = GameAnalyser::start(program, BTreeMap::new(), None, thinking_time)
        .map_err(cannot_analyse)?;
    let never = AtomicBool::new(false);
    for number in numbers {
        let game = database
            .game(number)
            .map_err(cannot_read)?
            .ok_or_else(|| no_game(number))?;
        let Some(analysed) = engine
            .analyse(game, &never, || ())
            .map_err(cannot_analyse)?
        else {
            break;
        };
        writer.push(&analysed.game).map_err(cannot_create)?;
        let row = PgnGameRow::new(number.get(), &analysed.game);
        let loss = |loss: Option<u32>| loss.map_or("-".to_owned(), |loss| loss.to_string());
        writeln!(
            io::stdout().lock(),
            "{number}\t{}\t{}\t{}\t{}\t{}",
            row.white,
            row.black,
            analysed.game.counts().main_line_moves,
            loss(analysed.white_loss),
            loss(analysed.black_loss),
        )?;
    }
    writer.finish().map_err(cannot_create)?;
    Ok(0)
}

fn print_totals(report: &PgnReport, mut out: impl Write) -> io::Result<()> {
    writeln!(out, "games: {}", report.games)?;
    writeln!(out, "main line moves: {}", report.main_line_moves)?;
    writeln!(out, "variations: {}", report.variations)?;
    writeln!(out, "comments: {}", report.comments)?;
    writeln!(out, "problems: {}", report.problems)
}
