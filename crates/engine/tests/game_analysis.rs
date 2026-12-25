//! Whole games analysed through the public UCI protocol.

use std::{
    collections::BTreeMap,
    env, fs, io,
    path::{Path, PathBuf},
    process,
    sync::atomic::{AtomicBool, Ordering},
    sync::{Mutex, PoisonError},
    time::{Duration, Instant},
};

use shakmaty::{Color, uci::UciMove};
use zobrist_core::comment::Evaluation;
use zobrist_core::editor::{GameEditor, MoveSymbol, Place};
use zobrist_core::game::Game;
use zobrist_core::pgn::{Entry, read_games, write_game};
use zobrist_engine::{AnalysedGame, Comparison, GameAnalyser, GameConversation, Standing};

// On Unix, another test forking as we write its sibling's script can inherit the
// writable descriptor until exec and make the script temporarily unexecutable.
static SCRIPT_START: Mutex<()> = Mutex::new(());

struct Fixture {
    directory: PathBuf,
    analyser: GameAnalyser,
}

impl Fixture {
    /// An engine that answers `go` with the score at the index of the moves played so far.
    fn start(label: &str, option: &str, scores: &[&str]) -> io::Result<Self> {
        let _starting = SCRIPT_START.lock().unwrap_or_else(PoisonError::into_inner);
        let directory = env::temp_dir().join(format!("zobrist-games-{label}-{}", process::id()));
        fs::create_dir_all(&directory)?;
        fs::write(directory.join("scores"), scores.join("\n") + "\n")?;
        let program = write_engine(&directory, option)?;
        let analyser = GameAnalyser::start(
            &program,
            BTreeMap::from([("Hash".to_owned(), "64".to_owned())]),
            None,
            Duration::from_millis(50),
        )?;
        Ok(Self {
            directory,
            analyser,
        })
    }

    fn analyse(&mut self, pgn: &str) -> io::Result<AnalysedGame> {
        self.analyse_until(pgn, &AtomicBool::new(false), || ())?
            .ok_or_else(|| io::Error::other("the analysis stopped"))
    }

    fn analyse_until(
        &mut self,
        pgn: &str,
        stop: &AtomicBool,
        on_position: impl FnMut(),
    ) -> io::Result<Option<AnalysedGame>> {
        self.analyser.analyse(read_game(pgn)?, stop, on_position)
    }

    /// Compares two moves after the first `ply` moves of a game.
    fn compare(
        &mut self,
        pgn: &str,
        ply: usize,
        candidate: &str,
        other: &str,
    ) -> io::Result<Comparison> {
        let mut editor = GameEditor::new(read_game(pgn)?);
        editor
            .go_to(Place(vec![0; ply]))
            .map_err(|_| io::Error::other("the game is shorter"))?;
        let legal = |text: &str| {
            let coordinates: UciMove = text.parse().map_err(io::Error::other)?;
            coordinates
                .to_move(editor.position())
                .map_err(io::Error::other)
        };
        let (candidate, other) = (legal(candidate)?, legal(other)?);
        self.analyser
            .compare(&editor, candidate, other, &AtomicBool::new(false))?
            .ok_or_else(|| io::Error::other("the comparison stopped"))
    }

    fn commands(&self) -> io::Result<Vec<String>> {
        let text = fs::read_to_string(self.directory.join("commands"))?;
        Ok(text.lines().map(str::to_owned).collect())
    }
}

fn read_game(pgn: &str) -> io::Result<Game> {
    let mut games = Vec::new();
    read_games(pgn.as_bytes(), |entry| {
        if let Entry::Game { game, .. } = entry {
            games.push(*game);
        }
    })?;
    Ok(games.remove(0))
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.directory).ok();
    }
}

#[cfg(unix)]
fn write_engine(directory: &Path, option: &str) -> io::Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt as _;
    let program = directory.join("engine");
    fs::write(
        &program,
        format!(
            r#"#!/bin/sh
folder=${{0%/*}}
while read -r command; do
    echo "$command" >> "$folder/commands"
    case "$command" in
      uci) echo '{option}'; echo uciok ;;
      isready) echo readyok ;;
      position*moves*) set -- ${{command#*moves}}; index=$(($# + 1)) ;;
      position*) index=1 ;;
      go*) while [ -e "$folder/hold" ]; do sleep 0.02; done
           score=$(sed -n "${{index}}p" "$folder/scores")
           if [ -n "$score" ]; then echo "info depth 9 score $score pv a1a1"; fi
           echo 'info depth 10 score cp 900 lowerbound pv a1a1'
           if [ -e "$folder/move" ]; then echo "bestmove $(cat "$folder/move") ponder a1a1"
           else echo 'bestmove a1a1'; fi ;;
      quit) exit ;;
    esac
done
"#
        ),
    )?;
    fs::set_permissions(&program, fs::Permissions::from_mode(0o700))?;
    Ok(program)
}

#[cfg(windows)]
fn write_engine(directory: &Path, option: &str) -> io::Result<PathBuf> {
    let program = directory.join("engine.cmd");
    fs::write(
        &program,
        format!(
            r#"@powershell.exe -NoProfile -NonInteractive -Command "while ($line = [Console]::ReadLine()) {{ [IO.File]::AppendAllText('%~dp0commands', $line + [Environment]::NewLine); switch -wildcard ($line) {{ 'uci' {{ '{option}'; 'uciok' }} 'isready' {{ 'readyok' }} 'position*' {{ $index = 0 }} 'position*moves*' {{ $index = ($line -replace '.*moves ', '').Split(' ').Count }} 'go*' {{ while (Test-Path '%~dp0hold') {{ Start-Sleep -Milliseconds 20 }}; $scores = @(Get-Content '%~dp0scores'); if ($scores[$index]) {{ 'info depth 9 score ' + $scores[$index] + ' pv a1a1' }}; 'info depth 10 score cp 900 lowerbound pv a1a1'; if (Test-Path '%~dp0move') {{ 'bestmove ' + (Get-Content '%~dp0move') + ' ponder a1a1' }} else {{ 'bestmove a1a1' }} }} 'quit' {{ exit }} }} }}"
"#
        ),
    )?;
    Ok(program)
}

fn pgn(analysed: &AnalysedGame) -> io::Result<String> {
    let mut text = Vec::new();
    write_game(&analysed.game, &mut text)?;
    String::from_utf8(text).map_err(io::Error::other)
}

#[test]
fn evaluates_each_move_for_white_and_averages_the_loss_of_each_side() -> io::Result<()> {
    // Engines score a position for the side to move.
    let scores = [
        "cp 30", "cp -30", "cp 30", "cp -10", "cp 10", "cp 40", "mate 1",
    ];
    let mut fixture = Fixture::start("mate", "id name Engine", &scores)?;
    let analysed = fixture.analyse(
        "[White \"Ada\"]\n\n1. e4 {[%eval 5.00,3] Centre. [%clk 0:01:00]} e5 (1... c5 {Sharp.}) \
         2. Bc4 Nc6 3. Qh5 Nf6?? 4. Qxf7# 1-0\n",
    )?;
    assert_eq!(
        pgn(&analysed)?,
        "[White \"Ada\"]\n\n\
         1. e4 {[%eval 0.30] Centre. [%clk 0:01:00]} 1... e5 {[%eval 0.30]} (1... c5 {Sharp.}) \
         2. Bc4 {[%eval 0.10]} 2... Nc6 {[%eval 0.10]} 3. Qh5 {[%eval -0.40]} \
         3... Nf6 $4 {[%eval #1]} 4. Qxf7# 1-0\n"
    );
    // White lost 0, 20, 50 and 0. Black lost 0, 0 and 1040, because a mate counts ten pawns.
    assert_eq!(analysed.white_loss, Some(18));
    assert_eq!(analysed.black_loss, Some(347));
    let commands = fixture.commands()?;
    assert_eq!(
        commands[..8],
        [
            "uci",
            "isready",
            "ucinewgame",
            "isready",
            "position startpos",
            "go movetime 50",
            "isready",
            "position startpos moves e2e4",
        ]
    );
    // The mate on the board needs no search.
    assert_eq!(commands.last().map(String::as_str), Some("go movetime 50"));
    assert_eq!(
        commands[commands.len() - 2],
        "position startpos moves e2e4 e7e5 f1c4 b8c6 d1h5 g8f6"
    );
    Ok(())
}

#[test]
fn a_blunder_costs_twenty_pawns_at_most_and_a_side_without_a_move_has_no_loss() -> io::Result<()> {
    let mut fixture = Fixture::start("limit", "id name Engine", &["cp 9000", "cp 9000"])?;
    let analysed = fixture.analyse("1. g4 *")?;
    assert_eq!(pgn(&analysed)?, "1. g4 {[%eval -90.00]} *\n");
    assert_eq!(
        (analysed.white_loss, analysed.black_loss),
        (Some(2000), None)
    );
    let empty = fixture.analyse("[White \"Ada\"]\n\n*")?;
    assert_eq!((empty.white_loss, empty.black_loss), (None, None));
    Ok(())
}

#[test]
fn a_stalemate_is_level_without_asking_the_engine() -> io::Result<()> {
    let mut fixture = Fixture::start("stalemate", "id name Engine", &["cp 700"])?;
    let analysed = fixture
        .analyse("[SetUp \"1\"]\n[FEN \"7k/8/6K1/8/8/8/8/5Q2 w - - 0 1\"]\n\n1. Qf7 1/2-1/2")?;
    assert!(pgn(&analysed)?.ends_with("1. Qf7 {[%eval 0.00]} 1/2-1/2\n"));
    assert_eq!(analysed.white_loss, Some(700));
    Ok(())
}

#[test]
fn a_chess960_game_needs_an_engine_that_plays_it() -> io::Result<()> {
    let chess960 = "[Variant \"Chess960\"]\n[SetUp \"1\"]\n\
        [FEN \"bqnrkrnb/pppppppp/8/8/8/8/PPPPPPPP/BQNRKRNB w FDfd - 0 1\"]\n\n1. e4 *";
    let mut plain = Fixture::start("standard", "id name Engine", &["cp 10", "cp -10"])?;
    assert_eq!(
        plain.analyse(chess960).unwrap_err().to_string(),
        "This engine does not support Chess960 castling."
    );
    let option = "option name UCI_Chess960 type check default false";
    let mut able = Fixture::start("chess960", option, &["cp 10", "cp -10"])?;
    able.analyse(chess960)?;
    able.analyse("1. e4 *")?;
    let switches: Vec<_> = able
        .commands()?
        .into_iter()
        .filter(|command| command.starts_with("setoption"))
        .collect();
    assert_eq!(
        switches,
        [
            "setoption name UCI_Chess960 value true",
            "setoption name UCI_Chess960 value false"
        ]
    );
    Ok(())
}

#[test]
fn an_engine_without_a_score_ends_the_analysis_with_the_position() -> io::Result<()> {
    let mut fixture = Fixture::start("silent", "id name Engine", &["cp 10", ""])?;
    assert_eq!(
        fixture.analyse("1. e4 *").unwrap_err().to_string(),
        "The engine gave no evaluation for “position startpos moves e2e4”."
    );
    Ok(())
}

#[test]
fn tells_each_position_and_stops_during_a_search() -> io::Result<()> {
    let option = "option name Hash type spin default 16 min 1 max 1024";
    let mut fixture = Fixture::start("stop", option, &["cp 10", "cp -10", "cp 10"])?;
    let mut positions = 0;
    let going = AtomicBool::new(false);
    let analysed = fixture.analyse_until("1. e4 e5 *", &going, || positions += 1)?;
    assert!(analysed.is_some());
    assert_eq!(positions, 3);
    assert_eq!(fixture.commands()?[2], "setoption name Hash value 64");

    // The engine never answers this search.
    fs::write(fixture.directory.join("hold"), "")?;
    let stop = AtomicBool::new(false);
    let started = Instant::now();
    let analysed = std::thread::scope(|scope| {
        scope.spawn(|| {
            std::thread::sleep(Duration::from_millis(100));
            stop.store(true, Ordering::Release);
        });
        fixture.analyse_until("1. e4 *", &stop, || ())
    })?;
    assert_eq!(analysed, None);
    // Without the stop the engine has more than five seconds to answer.
    assert!(started.elapsed() < Duration::from_secs(4));
    fs::remove_file(fixture.directory.join("hold"))
}

#[test]
fn judges_moves_by_the_chances_they_cost_and_tells_the_better_line() -> io::Result<()> {
    // The fixture ends every line with a move that nobody can play.
    let scores = [
        "cp 30 pv e2e4",
        "cp 30 pv e7e5",
        "cp 30 pv f1c4",
        "cp -30 pv g8f6 d2d3",
        "cp 150 pv d2d3 g8f6 g1f3 f8c5 e1g1 d7d6 c2c3 a7a6 b1d2 c5a7",
        "cp -60 pv g7g6 h5f3",
        "mate 1 pv h5f7",
    ];
    let mut fixture = Fixture::start("mistakes", "id name Engine", &scores)?;
    let analysed = fixture.analyse("1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0")?;
    let mistakes: Vec<_> = analysed
        .mistakes
        .iter()
        .map(|mistake| {
            let better: Vec<_> = mistake.better.iter().map(ToString::to_string).collect();
            let evaluation = mistake
                .evaluation
                .map_or("-".to_owned(), |value| value.to_string());
            (
                mistake.ply,
                mistake.side,
                mistake.symbol,
                better.join(" "),
                evaluation,
            )
        })
        .collect();
    // 1. e4 cost as much as 3. Qh5, but the engine knew nothing better.
    let expected = [
        (3, Color::Black, MoveSymbol::Mistake, "g8f6 d2d3", "0.30"),
        (
            4,
            Color::White,
            MoveSymbol::Dubious,
            "d2d3 g8f6 g1f3 f8c5 e1g1 d7d6 c2c3 a7a6",
            "1.50",
        ),
        (5, Color::Black, MoveSymbol::Blunder, "g7g6 h5f3", "0.60"),
    ]
    .map(|(ply, side, symbol, better, evaluation)| {
        (ply, side, symbol, better.to_owned(), evaluation.to_owned())
    });
    assert_eq!(mistakes, expected);
    assert!(!pgn(&analysed)?.contains('$'));
    Ok(())
}

#[test]
fn a_game_is_judged_the_same_without_a_process() -> io::Result<()> {
    const PGN: &str = "1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0";
    let scores = [
        "cp 30 pv e2e4",
        "cp 30 pv e7e5",
        "cp 30 pv f1c4",
        "cp -30 pv g8f6 d2d3",
        "cp 150 pv d2d3 g8f6",
        "cp -60 pv g7g6 h5f3",
        "mate 1 pv h5f7",
    ];
    let expected = Fixture::start("process", "id name Engine", &scores)?.analyse(PGN)?;
    let thinking_time = Duration::from_millis(50);
    let (mut conversation, mut commands) =
        GameConversation::start(read_game(PGN)?, thinking_time, BTreeMap::new())
            .map_err(io::Error::other)?;
    let mut sent = Vec::new();
    while !commands.is_empty() {
        let mut next = Vec::new();
        for command in commands {
            let answer = match command.as_str() {
                "uci" => vec!["uciok".to_owned()],
                "isready" => vec!["readyok".to_owned()],
                "go movetime 50" => {
                    let score = scores.get(conversation.done()).copied().unwrap_or_default();
                    vec![
                        format!("info depth 9 score {score}"),
                        "info depth 10 score cp 900 lowerbound pv a2a3".to_owned(),
                        "bestmove a2a3".to_owned(),
                    ]
                }
                _ => Vec::new(),
            };
            sent.push(command);
            for line in answer {
                next.extend(conversation.receive(&line).map_err(io::Error::other)?);
            }
        }
        commands = next;
    }
    // The mate on the board needs no engine.
    assert_eq!(
        sent.iter().filter(|sent| *sent == "go movetime 50").count(),
        7
    );
    assert_eq!(conversation.done(), 8);
    assert_eq!(conversation.analysed(), Some(expected));
    Ok(())
}

#[test]
fn a_missed_mate_counts_from_after_its_first_move() -> io::Result<()> {
    let scores = [
        "cp 0 pv e2e4",
        "cp 0 pv e7e5",
        "mate 2 pv d1h5 b8c6",
        "cp 0 pv b8c6",
        "cp 0 pv d1h5",
        "cp 0 pv g8f6",
        "mate 1 pv h5f7",
        "cp 0 pv f6h5",
    ];
    let mut fixture = Fixture::start("missed-mate", "id name Engine", &scores)?;
    let analysed = fixture.analyse("1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Nf3 *")?;
    let mates: Vec<_> = analysed
        .mistakes
        .iter()
        .map(|mistake| (mistake.ply, mistake.evaluation))
        .collect();
    // The second one ends the game, so its position has no evaluation.
    assert_eq!(mates, [(2, Some(Evaluation::Mate(1))), (6, None)]);
    Ok(())
}

#[test]
fn compares_two_moves_by_the_winning_chances_that_they_keep() -> io::Result<()> {
    // 1. Qf7 is stalemate and needs no search. After 1. Qe2 the engine has the score.
    let endgame = "[SetUp \"1\"]\n[FEN \"7k/8/6K1/8/8/8/8/5Q2 w - - 0 1\"]\n\n1. Qf7 *";
    let mut fixture = Fixture::start("compare", "id name Engine", &["cp 0"])?;
    let mut compare = |score: &str, candidate, other| {
        fs::write(fixture.directory.join("scores"), format!("\n{score}\n"))?;
        fixture.compare(endgame, 0, candidate, other)
    };
    let winning = compare("cp -700 pv h8g8 e2e8", "f1e2", "f1f7")?;
    assert_eq!(winning.standing, Standing::Better);
    assert_eq!(winning.evaluation, Some(Evaluation::Centipawns(700)));
    assert_eq!(winning.other, Some(Evaluation::Centipawns(0)));
    let reply: Vec<_> = winning.reply.iter().map(ToString::to_string).collect();
    assert_eq!(reply, ["h8g8", "e2e8"]);
    let stalemate = compare("cp -700", "f1f7", "f1e2")?;
    assert_eq!(stalemate.standing, Standing::Worse);
    assert_eq!(stalemate.reply, []);
    // Half a pawn is within the limit in a level position, and a little more is not.
    assert_eq!(compare("cp -50", "f1f7", "f1e2")?.standing, Standing::Equal);
    assert_eq!(compare("cp -50", "f1e2", "f1f7")?.standing, Standing::Equal);
    assert_eq!(compare("cp -60", "f1f7", "f1e2")?.standing, Standing::Worse);
    Ok(())
}

#[test]
fn a_checkmate_beats_another_move_for_either_side() -> io::Result<()> {
    let mut fixture = Fixture::start("compare-mate", "id name Engine", &["", "", "", "", "cp 40"])?;
    let mate = fixture.compare("1. f3 e5 2. g4 d6 *", 3, "d8h4", "d7d6")?;
    assert_eq!(mate.standing, Standing::Better);
    assert_eq!((mate.evaluation, mate.reply), (None, Vec::new()));
    assert_eq!(mate.other, Some(Evaluation::Centipawns(40)));
    assert_eq!(
        fixture
            .commands()?
            .iter()
            .rfind(|line| line.starts_with("position")),
        Some(&"position startpos moves f2f3 e7e5 g2g4 d7d6".to_owned())
    );
    Ok(())
}

#[test]
fn chooses_the_move_that_the_engine_announces_and_not_the_one_of_its_line() -> io::Result<()> {
    let mut fixture = Fixture::start("opponent", "id name Engine", &["", "", "cp 40 pv g1f3"])?;
    fs::write(fixture.directory.join("move"), "f1c4")?;
    let mut editor = GameEditor::new(read_game("1. e4 e5 2. Nf3 *")?);
    editor.go_to(Place(vec![0, 0])).unwrap();
    let going = AtomicBool::new(false);
    let chosen = fixture.analyser.choose_move(&editor, &going)?;
    assert_eq!(
        chosen.map(|played| played.to_string()),
        Some("Bf1-c4".to_owned())
    );
    let commands = fixture.commands()?;
    assert_eq!(
        commands[commands.len() - 2..],
        ["position startpos moves e2e4 e7e5", "go movetime 50"]
    );
    fs::write(fixture.directory.join("move"), "(none)")?;
    assert_eq!(
        fixture
            .analyser
            .choose_move(&editor, &going)
            .unwrap_err()
            .to_string(),
        "The engine gave no legal move."
    );
    assert_eq!(
        fixture
            .analyser
            .choose_move(&editor, &AtomicBool::new(true))?,
        None
    );
    Ok(())
}
