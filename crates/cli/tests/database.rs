//! The report from database creation and the PGN from database export.

use std::env;
use std::path::{Path, PathBuf};
use std::process::{self, Command, Output};
use std::{array, fs, io};

struct Directory(PathBuf);

impl Directory {
    fn new(name: &str) -> io::Result<Self> {
        let path = env::temp_dir().join(format!("zobrist-database-{name}-{}", process::id()));
        fs::create_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).ok();
    }
}

fn command() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_zobrist"));
    command.current_dir(env!("CARGO_MANIFEST_DIR"));
    command
}

fn create(input: &Path, database: &Path) -> io::Result<Output> {
    command()
        .args(["database", "create"])
        .arg(input)
        .arg(database)
        .output()
}

fn export(database: &Path) -> io::Result<Output> {
    command()
        .args(["database", "export"])
        .arg(database)
        .output()
}

/// The bytes of a new database without the time it was saved and the checksums that cover it.
fn without_time(database: &Path) -> io::Result<Vec<u8>> {
    let mut bytes = fs::read(database)?;
    let state = usize::from_le_bytes(array::from_fn(|index| bytes[12 + index]));
    for covered in [24..28, state + 8..state + 16, state + 24..state + 28] {
        bytes[covered].fill(0);
    }
    Ok(bytes)
}

#[test]
fn upgrade_replaces_an_earlier_format_once_and_keeps_every_game() {
    let directory = Directory::new("upgrade").unwrap();
    let database = directory.0.join("clean.zobrist");
    fs::copy("../store/tests/fixtures/version-1.zobrist", &database).unwrap();
    let earlier = export(&database).unwrap();
    assert_eq!(earlier.status.code(), Some(2));
    assert_eq!(
        String::from_utf8(earlier.stderr).unwrap(),
        format!(
            "zobrist: cannot read {}: database version 1, which `zobrist database upgrade` converts to 3\n",
            database.display()
        )
    );
    let run = |database: &Path| {
        let mut command = command();
        command.args(["database", "upgrade"]).arg(database);
        command.output().unwrap()
    };
    let mut upgraded = Vec::new();
    for _ in 0..2 {
        let output = run(&database);
        assert_eq!(output.status.code(), Some(0));
        assert_eq!(output.stdout, b"games: 2\n");
        assert_eq!(output.stderr, b"");
        upgraded.push(fs::read(&database).unwrap());
    }
    assert_eq!(upgraded[0], upgraded[1]);
    assert_eq!(fs::read_dir(&directory.0).unwrap().count(), 1);

    let refused = run(Path::new("tests/fixtures/clean.pgn"));
    assert_eq!(refused.status.code(), Some(2));
    assert_eq!(refused.stdout, b"");
    assert_eq!(
        refused.stderr,
        b"zobrist: cannot upgrade tests/fixtures/clean.pgn: not a zobrist database\n"
    );
}

#[test]
fn info_prints_the_verified_game_count() {
    let directory = Directory::new("info").unwrap();
    let empty = directory.0.join("empty.pgn");
    fs::write(&empty, "").unwrap();
    for (input, count) in [
        (Path::new("tests/fixtures/clean.pgn"), "games: 2\n"),
        (&empty, "games: 0\n"),
    ] {
        let database = directory
            .0
            .join(input.file_name().unwrap())
            .with_extension("zobrist");
        assert!(create(input, &database).unwrap().status.success());
        let output = command()
            .args(["database", "info"])
            .arg(database)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(0));
        assert_eq!(output.stdout, count.as_bytes());
        assert_eq!(output.stderr, b"");
    }
    let refused = command()
        .args(["database", "info", "tests/fixtures/clean.pgn"])
        .output()
        .unwrap();
    assert_eq!(refused.status.code(), Some(2));
    assert_eq!(refused.stdout, b"");
    assert_eq!(
        refused.stderr,
        b"zobrist: cannot read tests/fixtures/clean.pgn: not a zobrist database\n"
    );
}

#[test]
fn info_reports_a_damaged_index_after_the_games() {
    let directory = Directory::new("damaged-index").unwrap();
    let pgn = directory.0.join("games.pgn");
    fs::write(&pgn, "[White \"Ada\"]\n\n1. e4 e5 *\n\n".repeat(128)).unwrap();
    let database = directory.0.join("games.zobrist");
    assert!(create(&pgn, &database).unwrap().status.success());
    let info = || {
        let mut command = command();
        command.args(["database", "info"]).arg(&database);
        command.output().unwrap()
    };
    let sound = info();
    assert_eq!(sound.status.code(), Some(0));
    assert_eq!(sound.stdout, b"games: 128\n");
    assert_eq!(sound.stderr, b"");

    // The index lies right before the newest state.
    let mut bytes = fs::read(&database).unwrap();
    let state = usize::from_le_bytes(array::from_fn(|index| bytes[12 + index]));
    bytes[state - 1] ^= 1;
    fs::write(&database, bytes).unwrap();
    let damaged = info();
    assert_eq!(damaged.status.code(), Some(2));
    assert_eq!(damaged.stdout, b"games: 128\n");
    assert_eq!(
        String::from_utf8(damaged.stderr).unwrap(),
        format!(
            "zobrist: cannot read {}: the position index is damaged. The games are intact, but \
             lists and searches are slow\n",
            database.display()
        )
    );
}

#[test]
fn imports_every_game_and_exports_the_same_bytes_as_pgn_write() {
    let directory = Directory::new("round-trip").unwrap();
    for (name, status, report) in [
        (
            "clean",
            0,
            "games: 2\nmain line moves: 11\nvariations: 1\ncomments: 1\nproblems: 0\n",
        ),
        (
            "damaged",
            1,
            "games: 3\nmain line moves: 13\nvariations: 0\ncomments: 0\nproblems: 1\n\
             game 2 (Gamma - Delta): illegal move \"Ke3\" at White's move 2, 2 moves kept\n",
        ),
    ] {
        let input = PathBuf::from(format!("tests/fixtures/{name}.pgn"));
        let database = directory.0.join(format!("{name}.zobrist"));
        let created = create(&input, &database).unwrap();
        assert_eq!(created.status.code(), Some(status));
        assert_eq!(created.stdout, report.as_bytes());
        assert_eq!(created.stderr, b"");

        let written = command()
            .args(["pgn", "write"])
            .arg(input)
            .output()
            .unwrap();
        assert_eq!(written.status.code(), Some(status));
        let exported = export(&database).unwrap();
        assert_eq!(exported.status.code(), Some(0));
        assert_eq!(exported.stderr, b"");
        assert_eq!(exported.stdout, written.stdout);
    }
}

#[test]
fn creates_identical_bytes_and_leaves_an_existing_target_intact() {
    let directory = Directory::new("no-replace").unwrap();
    let input = Path::new("tests/fixtures/clean.pgn");
    let first = directory.0.join("first.zobrist");
    let second = directory.0.join("second.zobrist");
    assert_eq!(create(input, &first).unwrap().status.code(), Some(0));
    assert_eq!(create(input, &second).unwrap().status.code(), Some(0));
    let expected = fs::read(&second).unwrap();
    assert_eq!(
        without_time(&second).unwrap(),
        without_time(&first).unwrap()
    );

    let refused = create(Path::new("tests/fixtures/damaged.pgn"), &second).unwrap();
    assert_eq!(refused.status.code(), Some(2));
    assert_eq!(refused.stdout, b"");
    assert!(
        String::from_utf8(refused.stderr)
            .unwrap()
            .starts_with(&format!("zobrist: cannot create {}:", second.display()))
    );
    assert_eq!(fs::read(second).unwrap(), expected);
}

#[test]
fn a_truncated_or_changed_database_prints_no_games() {
    let directory = Directory::new("damage").unwrap();
    let database = directory.0.join("clean.zobrist");
    assert_eq!(
        create(Path::new("tests/fixtures/clean.pgn"), &database)
            .unwrap()
            .status
            .code(),
        Some(0)
    );
    let original = fs::read(database).unwrap();
    let cut = &original[..original.len() - 1];
    let changed: Vec<_> = original
        .iter()
        .map(|&byte| if byte == b'a' { b'b' } else { byte })
        .collect();
    for (name, bytes) in [("cut", cut), ("changed", &changed[..])] {
        let path = directory.0.join(name);
        fs::write(&path, bytes).unwrap();
        let refused = export(&path).unwrap();
        assert_eq!(refused.status.code(), Some(2));
        assert_eq!(refused.stdout, b"");
        assert!(
            String::from_utf8(refused.stderr)
                .unwrap()
                .starts_with(&format!("zobrist: cannot read {}:", path.display()))
        );
    }

    let refused = export(Path::new("tests/fixtures/clean.pgn")).unwrap();
    assert_eq!(refused.status.code(), Some(2));
    assert_eq!(refused.stdout, b"");
    assert_eq!(
        refused.stderr,
        b"zobrist: cannot read tests/fixtures/clean.pgn: not a zobrist database\n"
    );
}

#[test]
fn an_empty_file_creates_an_empty_database_and_an_unreadable_input_creates_none() {
    let directory = Directory::new("empty").unwrap();
    let input = directory.0.join("empty.pgn");
    let database = directory.0.join("empty.zobrist");
    let refused = create(&input, &database).unwrap();
    assert_eq!(refused.status.code(), Some(2));
    assert_eq!(refused.stdout, b"");
    assert!(
        String::from_utf8(refused.stderr)
            .unwrap()
            .starts_with(&format!("zobrist: cannot read {}:", input.display()))
    );
    assert!(!database.exists());

    fs::write(&input, "").unwrap();
    let created = create(&input, &database).unwrap();
    assert_eq!(created.status.code(), Some(0));
    assert_eq!(
        created.stdout,
        b"games: 0\nmain line moves: 0\nvariations: 0\ncomments: 0\nproblems: 0\n"
    );
    assert_eq!(created.stderr, b"");
    let exported = export(&database).unwrap();
    assert_eq!(exported.status.code(), Some(0));
    assert_eq!(exported.stdout, b"");
    assert_eq!(exported.stderr, b"");
}

#[cfg(unix)]
#[test]
fn reads_the_input_once_and_reports_stray_text_in_order() {
    use std::io::Write as _;
    use std::process::Stdio;

    let directory = Directory::new("pipe").unwrap();
    let database = directory.0.join("pipe.zobrist");
    let mut child = command()
        .args(["database", "create", "/dev/stdin"])
        .arg(&database)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"1. e4 Ke7 *\n\nstray words\n\n1. d4 *\n")
        .unwrap();

    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(output.stderr, b"");
    assert_eq!(
        output.stdout,
        b"games: 2\nmain line moves: 2\nvariations: 0\ncomments: 0\nproblems: 2\n\
        game 1 (? - ?): illegal move \"Ke7\" at Black's move 1, 1 move kept\n\
        after game 1: text that is not part of a game\n"
    );
    assert_eq!(export(&database).unwrap().stdout, b"1. e4 *\n\n1. d4 *\n");
    assert_eq!(fs::read_dir(&directory.0).unwrap().count(), 1);
}

#[test]
fn lists_all_columns_and_filters_across_both_colours() {
    let directory = Directory::new("browse").unwrap();
    let database = directory.0.join("Browse.zobrist");
    assert!(
        create(Path::new("tests/fixtures/browse.pgn"), &database)
            .unwrap()
            .status
            .success()
    );
    let list = |arguments: &[&str]| {
        let output = command()
            .args(["database", "list"])
            .arg(&database)
            .args(arguments)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(0));
        assert_eq!(output.stderr, b"");
        String::from_utf8(output.stdout).unwrap()
    };
    let first = "1\tAda\tBen\t1-0\t2024.03.01\tHarbor Open\n";
    let second = "2\tCora\tAda\t0-1\t2025.03.02\tHarbor Open\n";
    let third = "3\tBen\tCora\t1/2-1/2\t2025.04.03\tSpring Cup\n";
    let fourth = "4\tAda\tDan\t*\t?\tSpring Cup\n";
    assert_eq!(list(&[]), [first, second, third, fourth].concat());
    assert_eq!(list(&["--player", "ADa"]), [first, second, fourth].concat());
    assert_eq!(
        list(&["--player", "ADa", "--event", "arBOR"]),
        [first, second].concat()
    );
    assert_eq!(
        list(&[
            "--player", "ADa", "--event", "arbor", "--year", "2025", "--result", "0-1"
        ]),
        second
    );
    assert_eq!(
        list(&[
            "--player", "ADa", "--event", "arbor", "--year", "2025", "--result", "1-0"
        ]),
        ""
    );
    assert_eq!(list(&["--result", "*"]), fourth);
    assert_eq!(list(&["--year", "202"]), "");
    assert_eq!(list(&["--year", "?"]), "");

    for (column, ascending, descending) in [
        (
            "number",
            [first, second, third, fourth],
            [fourth, third, second, first],
        ),
        (
            "white",
            [first, fourth, third, second],
            [second, third, first, fourth],
        ),
        (
            "black",
            [second, first, third, fourth],
            [fourth, third, first, second],
        ),
        (
            "result",
            [fourth, second, first, third],
            [third, first, second, fourth],
        ),
        (
            "date",
            [first, second, third, fourth],
            [fourth, third, second, first],
        ),
        (
            "event",
            [first, second, third, fourth],
            [third, fourth, first, second],
        ),
    ] {
        assert_eq!(list(&["--sort", column]), ascending.concat());
        assert_eq!(
            list(&["--sort", column, "--descending"]),
            descending.concat()
        );
    }
}

#[test]
fn lists_every_match_by_default_and_accepts_a_one_based_page() {
    let directory = Directory::new("list-pages").unwrap();
    let database = directory.0.join("games.zobrist");
    let source = directory.0.join("games.pgn");
    fs::write(
        &source,
        format!("{}[White \"Vega\"]\n\n1. c4 *\n", "1. e4 *\n\n".repeat(100)),
    )
    .unwrap();
    assert!(create(&source, &database).unwrap().status.success());
    for (args, count, last) in [
        (vec![], 101, "101\tVega\t?\t*\t?\t?"),
        (vec!["--page", "1"], 100, "100\t?\t?\t*\t?\t?"),
        (vec!["--page", "2"], 1, "101\tVega\t?\t*\t?\t?"),
        (
            vec!["--page", "1", "--player", "ega"],
            1,
            "101\tVega\t?\t*\t?\t?",
        ),
    ] {
        let output = command()
            .args(["database", "list"])
            .arg(&database)
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success());
        let text = String::from_utf8(output.stdout).unwrap();
        assert_eq!(text.lines().count(), count);
        assert_eq!(text.lines().last(), Some(last));
    }
}

const RECORD: &str = r#"[Event "Cup"]
[Site "Hall"]
[Date "2025.01.01"]
[Round "1"]
[White "Alpha"]
[Black "Beta"]
[Result "1-0"]
[GameURL "https://example.org/1"]
[Source "Tournament"]
[SourceURL "https://example.org/games"]
[License "CC BY-SA 4.0"]
[LicenseURL "https://creativecommons.org/licenses/by-sa/4.0/"]

1. e4 e5 1-0
"#;

#[test]
fn reference_keeps_distinct_games_and_skips_replays_in_source_order() {
    let directory = Directory::new("reference").unwrap();
    let first = directory.0.join("first.pgn");
    let second = directory.0.join("second.pgn");
    let other = RECORD.replace("org/1", "org/2").replace("Alpha", "Gamma");
    fs::write(&first, RECORD).unwrap();
    fs::write(&second, &other).unwrap();
    let database = directory.0.join("cup.zobrist");
    let build = |target: &str, sources: &[&Path]| {
        command()
            .args(["database", "reference"])
            .arg(directory.0.join(target))
            .args(sources)
            .output()
            .unwrap()
    };
    let output = build("cup.zobrist", &[&first, &second, &first]);
    assert_eq!(output.status.code(), Some(0));
    assert_eq!(output.stdout, b"games: 2\nduplicates: 1\n");
    assert_eq!(output.stderr, b"");
    assert_eq!(
        export(&database).unwrap().stdout,
        format!("{RECORD}\n{other}").as_bytes()
    );
    assert!(build("again.zobrist", &[&first, &second]).status.success());
    assert_eq!(build("cup.zobrist", &[&second]).status.code(), Some(2));
    assert_eq!(
        without_time(&database).unwrap(),
        without_time(&directory.0.join("again.zobrist")).unwrap()
    );
}

#[test]
fn reference_refuses_conflicts_or_incomplete_sources_before_publication() {
    let directory = Directory::new("refused").unwrap();
    let first = directory.0.join("first.pgn");
    let second = directory.0.join("second.pgn");
    let database = directory.0.join("cup.zobrist");
    fs::write(&first, RECORD).unwrap();
    for (record, reason) in [
        (RECORD.replace("e4 e5", "d4 d5"), "conflict"),
        (RECORD.replace("e4 e5", "e4"), "conflict"),
        (RECORD.replace("1-0", "0-1"), "conflict"),
        (RECORD.replace("e5 1-0", "e5 0-1"), "Result"),
        (RECORD.replace("1-0", "*"), "Result"),
        (RECORD.replace("1. e4 e5 ", ""), "moves"),
        (RECORD.replace("e5", "Ke7"), "illegal move"),
        (RECORD.replace("e5", "--"), "null move"),
        (RECORD.replace("e5 1-0", "1-0 e5"), "final result"),
        (RECORD.replace("GameURL", "Missing"), "GameURL"),
        (RECORD.replace("org/1", "org/1 "), "conflict"),
        (
            format!("{RECORD}\n{RECORD}")
                .trim_end_matches("1-0\n")
                .to_owned(),
            "final result",
        ),
        (RECORD.replace("SourceURL", "Missing"), "SourceURL"),
        (RECORD.replace("LicenseURL", "License"), "License"),
        (RECORD.replace("CC BY-SA 4.0", " "), "License"),
        (String::new(), "empty"),
    ] {
        fs::write(&second, record).unwrap();
        let output = command()
            .args(["database", "reference"])
            .args([&database, &first, &second])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        let message = String::from_utf8(output.stderr).unwrap();
        assert!(
            message.contains("second.pgn") && message.contains(reason),
            "{message}"
        );
        assert!(!database.exists());
    }
}

#[cfg(unix)]
mod analyse {
    use std::os::unix::fs::PermissionsExt as _;

    use zobrist_store::Database;

    use super::*;

    /// White stands half a pawn better in every position, except after 1. e4.
    const ENGINE: &str = r#"#!/bin/sh
while read -r command; do
    case "$command" in
      uci) echo uciok ;;
      isready) echo readyok ;;
      'position startpos') score=50 ;;
      'position startpos moves e2e4') score=30 ;;
      position*) set -- ${command#*moves}; score=$((50 - $# % 2 * 100)) ;;
      'go movetime 20') echo "info depth 5 score cp $score pv e2e4"; echo 'bestmove e2e4' ;;
      quit) exit ;;
    esac
done
"#;

    fn start(name: &str) -> io::Result<(Directory, PathBuf, PathBuf)> {
        let directory = Directory::new(name)?;
        let pgn = directory.0.join("games.pgn");
        fs::write(
            &pgn,
            "[White \"Ada\"]\n[Black \"Ben\"]\n\n1. e4 {Centre.} e5 *\n\n\
             [White \"Cora\"]\n[Black \"Dan\"]\n\n1. d4 *\n",
        )?;
        let database = directory.0.join("games.zobrist");
        assert!(create(&pgn, &database)?.status.success());
        let engine = directory.0.join("engine");
        fs::write(&engine, ENGINE)?;
        fs::set_permissions(&engine, fs::Permissions::from_mode(0o700))?;
        Ok((directory, database, engine))
    }

    fn analyse(database: &Path, engine: &Path, target: &Path, more: &[&str]) -> io::Result<Output> {
        command()
            .args(["database", "analyse", "--engine"])
            .args([engine, database, target])
            .args(if more.contains(&"--seconds") {
                &[][..]
            } else {
                &["--seconds", "0.02"]
            })
            .args(more)
            .output()
    }

    #[test]
    fn writes_the_evaluated_games_to_a_new_database() {
        let (directory, database, engine) = start("analyse").unwrap();
        let source = fs::read(&database).unwrap();
        let target = directory.0.join("analysed.zobrist");
        let output = analyse(&database, &engine, &target, &[]).unwrap();
        assert_eq!(String::from_utf8_lossy(&output.stderr), "");
        assert_eq!(
            String::from_utf8_lossy(&output.stdout),
            "1\tAda\tBen\t2\t80\t80\n2\tCora\tDan\t1\t0\t-\n"
        );
        assert_eq!(output.status.code(), Some(0));
        let text = String::from_utf8(export(&target).unwrap().stdout).unwrap();
        assert!(text.contains("1. e4 {Centre.} {[%eval -0.30]} 1... e5 {[%eval 0.50]} *"));
        assert!(text.contains("1. d4 {[%eval 0.50]} *"));
        assert_eq!(fs::read(&database).unwrap(), source);

        let chosen = directory.0.join("chosen.zobrist");
        let output = analyse(&database, &engine, &chosen, &["--game", "2"]).unwrap();
        assert_eq!(
            String::from_utf8_lossy(&output.stdout),
            "2\tCora\tDan\t1\t0\t-\n"
        );
        assert_eq!(Database::open(&chosen).unwrap().game_count(), 1);
    }

    #[test]
    fn refuses_before_it_creates_or_replaces_a_file() {
        let (directory, database, engine) = start("analyse-refusals").unwrap();
        let refused = |output: io::Result<Output>, reason: &str| {
            let output = output.unwrap();
            assert_eq!(output.status.code(), Some(2));
            assert_eq!(String::from_utf8_lossy(&output.stdout), "");
            let message = String::from_utf8(output.stderr).unwrap();
            assert!(message.contains(reason), "{message}");
        };
        let target = directory.0.join("analysed.zobrist");
        refused(
            analyse(&database, &engine, &target, &["--game", "3"]),
            "games.zobrist: it has no game 3",
        );
        refused(
            analyse(&database, Path::new("/bin/true"), &target, &[]),
            "zobrist: cannot analyse with /bin/true: ",
        );
        refused(
            analyse(&database, &engine, &target, &["--seconds", "0"]),
            "give a number of seconds, such as 0.5",
        );
        assert!(!target.exists());
        fs::write(&target, "mine").unwrap();
        refused(
            analyse(&database, &engine, &target, &[]),
            "zobrist: cannot create ",
        );
        assert_eq!(fs::read_to_string(&target).unwrap(), "mine");
    }
}

#[test]
fn novelties_name_the_new_move_and_the_latest_earlier_game() {
    let directory = Directory::new("novelties").unwrap();
    let file = |name: &str| directory.0.join(name);
    fs::write(
        file("games.pgn"),
        "[White \"Ada\"]\n[Black \"Ben\"]\n[Date \"1990.01.01\"]\n\n1. e4 e5 *\n\n\
         [White \"Cora\"]\n[Black \"Dan\"]\n[Date \"1995.01.01\"]\n\n1. e4 c5 2. Nf3 *\n\n\
         [White \"Eve\"]\n[Black \"Finn\"]\n\n1. d4 *\n",
    )
    .unwrap();
    fs::write(
        file("reference.pgn"),
        "[White \"Gus\"]\n[Black \"Hal\"]\n[Date \"1980.??.??\"]\n\n1. e4 c5 2. Nf3 d6 *\n",
    )
    .unwrap();
    for name in ["games", "reference"] {
        let (pgn, database) = (format!("{name}.pgn"), format!("{name}.zobrist"));
        create(&file(&pgn), &file(&database)).unwrap();
    }
    let novelties = |options: &[&str]| {
        let mut command = command();
        command.current_dir(&directory.0);
        command.args(["database", "novelties", "games.zobrist"]);
        let output = command.args(options).output().unwrap();
        let text = |bytes| String::from_utf8(bytes).unwrap();
        (
            output.status.code(),
            text(output.stdout),
            text(output.stderr),
        )
    };
    assert_eq!(
        novelties(&[]),
        (
            Some(0),
            "1\tAda\tBen\tno earlier game\n\
             2\tCora\tDan\t1... c5\t1\tAda\tBen\t1990.01.01\n\
             3\tEve\tFinn\tundated\n"
                .to_owned(),
            String::new()
        )
    );
    let reference = ["--reference", "reference.zobrist"];
    assert_eq!(
        novelties(&[&reference[..], &["--game", "2", "--game", "1"]].concat()),
        (
            Some(0),
            "2\tCora\tDan\tknown\n1\tAda\tBen\t1... e5\t1\tGus\tHal\t1980.??.??\n".to_owned(),
            String::new()
        )
    );
    let refused = |options: &[&str], reason: &str| {
        assert_eq!(
            novelties(options),
            (Some(2), String::new(), format!("zobrist: {reason}\n"))
        );
    };
    refused(
        &["--game", "4"],
        "cannot read games.zobrist: there is no game 4",
    );
    refused(
        &["--reference", "games.pgn"],
        "cannot read games.pgn: not a zobrist database",
    );
}
