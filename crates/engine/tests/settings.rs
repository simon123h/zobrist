//! Settings discovery and startup through the public UCI protocol.

use std::{
    collections::BTreeMap,
    env, fs, io,
    path::PathBuf,
    process, thread,
    time::{Duration, Instant},
};

use zobrist_engine::{
    Engine, EngineOption, LineCount, Position, Share, engine_options, validate_options,
};

// On Unix, another test forking as we write its sibling's script can inherit the
// writable descriptor until exec and make the script temporarily unexecutable.
#[cfg(unix)]
static SCRIPT_START: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn fixture(label: &str) -> io::Result<(PathBuf, PathBuf)> {
    let directory = env::temp_dir().join(format!("zobrist-uci-{label}-{}", process::id()));
    fs::create_dir_all(&directory)?;
    let options = [
        "option name Hash type spin default 16 min 1 max 33554432",
        "option name Threads type spin default 1 min 1 max 32",
        "option name Show Analysis type check default false",
        "option name Style type combo default Normal var Normal var Very Aggressive",
        "option name Book Type type combo default Small var Small var Large",
        "option name Book Mode type combo default Small var Small var Large",
        "option name Book Type Label type string default Book type combo",
        "option name Debug Log File type string default <empty>",
        "option name Eval File type string default Network Files/default.nnue",
        "option name Skill Level type spin default 0 min -5 max 20",
        "option name MultiPV type spin default 1 min 1 max 4",
        "option name Ponder type check default false",
        "option name UCI_Chess960 type check default false",
        "option name UCI_Variant type combo default chess var chess var atomic",
        "option name Fischer Random type check default false",
        "option name Fischerandom type check default false",
        "option name Mode type combo default Classic var Classic var Chess960",
        "option name Rules type combo default Standard var Standard var FISCHER-RANDOM",
        "option name NumaPolicy type string default auto",
        "option name Clear Hash type button",
        "option name Online Book type check default false",
        "option name Book Source type combo default Local var Local var Remote",
        "option name UCI_Opponent type string default <empty>",
        "option name Ambiguous type check default true",
        "option name AMBIGUOUS type check default false",
        "option name Bad range type spin default 30 min 1 max 4",
        "option name Wrong value here type string default <empty>",
        "option name Broken type combo default Normal var Fast",
    ];
    #[cfg(unix)]
    let program = {
        use std::os::unix::fs::PermissionsExt as _;
        let path = directory.join("engine");
        let advertised = options.join("\n");
        fs::write(
            &path,
            format!(
                r#"#!/bin/sh
while read -r command; do
    echo "$command" >> "$0.commands"
    case "$command" in
      uci) echo '{advertised}'
           echo uciok ;;
      isready) echo readyok ;;
      'go infinite') echo 'info depth 1 score cp 10 pv e2e4' ;;
      quit) exit ;;
    esac
done
"#
            ),
        )?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
        path
    };
    #[cfg(windows)]
    let program = {
        let path = directory.join("engine.cmd");
        let advertised = options.join("'; '");
        fs::write(
            &path,
            format!(
                r#"@powershell.exe -NoProfile -NonInteractive -Command "while ($line = [Console]::ReadLine()) {{ [IO.File]::AppendAllText('%~dp0engine.commands', $line + [Environment]::NewLine); switch ($line) {{ 'uci' {{ '{advertised}'; 'uciok' }} 'isready' {{ 'readyok' }} 'go infinite' {{ 'info depth 1 score cp 10 pv e2e4' }} 'quit' {{ exit }} }} }}"
"#
            ),
        )?;
        path
    };
    Ok((directory, program))
}

fn discover(label: &str) -> io::Result<(PathBuf, Vec<EngineOption>)> {
    #[cfg(unix)]
    let _starting = SCRIPT_START
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (directory, program) = fixture(label)?;
    Ok((directory, engine_options(&program)?))
}

#[test]
fn discovery_preserves_type_in_option_names_and_defaults() -> io::Result<()> {
    let (directory, options) = discover("type")?;
    let option = |name| options.iter().find(|item| item.name == name);
    for name in ["Book Mode", "Book Type"] {
        assert_eq!(
            option(name),
            Some(&EngineOption {
                name: name.into(),
                kind: "combo".into(),
                initial: "Small".into(),
                min: None,
                max: None,
                choices: vec!["Small".into(), "Large".into()],
                managed: None,
            })
        );
    }
    assert_eq!(
        option("Book Type Label").unwrap().initial,
        "Book type combo"
    );
    let edit = |value: &str| {
        validate_options(
            &options,
            &BTreeMap::from([("Book Type".into(), value.into())]),
        )
    };
    edit("Large")?;
    assert_eq!(
        edit("Medium").unwrap_err().kind(),
        io::ErrorKind::InvalidInput
    );
    fs::remove_dir_all(directory)
}

#[test]
fn discovery_describes_the_advertised_controls_and_rejects_bad_edits() -> io::Result<()> {
    let (directory, options) = discover("discover")?;
    assert_eq!(
        options[0],
        EngineOption {
            name: "Threads".into(),
            kind: "spin".into(),
            initial: "1".into(),
            min: Some(1),
            max: Some(32),
            choices: vec![],
            managed: None,
        }
    );
    assert_eq!(options[1].name, "Hash");
    assert_eq!(options[1].max, Some(33_554_432));
    let option = |name| options.iter().find(|item| item.name == name).unwrap();
    assert_eq!(option("Style").choices, ["Normal", "Very Aggressive"]);
    assert_eq!(option("Eval File").initial, "Network Files/default.nnue");
    assert_eq!(option("Debug Log File").initial, "");
    assert_eq!(option("NumaPolicy").initial, "auto");
    assert_eq!(
        [
            "Fischer Random",
            "Fischerandom",
            "Mode",
            "Rules",
            "NumaPolicy"
        ]
        .map(|name| option(name).managed.is_some()),
        [true; 5]
    );
    assert_eq!(
        option("MultiPV").managed.as_deref(),
        Some("Choose the number of lines in the analysis pane.")
    );
    for name in ["Bad range", "Wrong value here", "Broken"] {
        assert!(!options.iter().any(|option| option.name == name));
    }
    for (name, value) in [
        ("threads", "0"),
        ("Threads", "33"),
        ("Hash", "2.5"),
        ("Hash", "2147483648"),
        ("Show Analysis", "1"),
        ("Style", "Very"),
        ("Debug Log File", "a\nquit"),
        ("Debug Log File", "a\rgo"),
        ("Debug Log File", "file\0name"),
        ("Debug Log File", "https://example.test/"),
        ("Missing", "true"),
        ("MultiPV", "3"),
        ("Ponder", "true"),
        ("UCI_Chess960", "true"),
        ("UCI_Variant", "atomic"),
        ("Fischer Random", "true"),
        ("Mode", "Chess960"),
        ("NumaPolicy", "nonsense"),
        ("Clear Hash", ""),
        ("Online Book", "true"),
        ("Book Source", "Remote"),
        ("UCI_Opponent", "none"),
        ("Ambiguous", "true"),
    ] {
        let values = BTreeMap::from([(name.into(), value.into())]);
        assert_eq!(
            validate_options(&options, &values).unwrap_err().kind(),
            io::ErrorKind::InvalidInput,
            "{name}"
        );
    }
    assert!(
        validate_options(
            &options,
            &BTreeMap::from([
                ("Threads".into(), "2".into()),
                ("THREADS".into(), "3".into()),
            ])
        )
        .is_err()
    );
    validate_options(
        &options,
        &BTreeMap::from([
            ("threads".into(), "32".into()),
            ("Skill Level".into(), "-5".into()),
            ("Hash".into(), "1".into()),
            ("Debug Log File".into(), "my folder/log.txt".into()),
            ("Style".into(), "Very Aggressive".into()),
            ("Show Analysis".into(), "true".into()),
        ]),
    )?;
    validate_options(&options, &BTreeMap::new())?;
    assert_eq!(
        fs::read_to_string(directory.join("engine.commands"))?
            .lines()
            .collect::<Vec<_>>(),
        ["uci", "isready", "quit"]
    );
    fs::remove_dir_all(directory)
}

#[test]
fn analysis_applies_only_valid_overrides_before_ready_and_keeps_multipv_on_the_board()
-> io::Result<()> {
    #[cfg(unix)]
    let starting = SCRIPT_START
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (directory, program) = fixture("options")?;
    let engine = Engine::start_with_options(
        &program,
        1,
        Position {
            command: "position startpos".into(),
            chess960: false,
        },
        LineCount::try_from(3).unwrap(),
        BTreeMap::from([
            ("threads".into(), "4".into()),
            ("Hash".into(), "128".into()),
            ("Debug Log File".into(), "my folder/log.txt".into()),
            ("Show Analysis".into(), "true".into()),
            ("Style".into(), "Very Aggressive".into()),
            ("Book Type".into(), "Large".into()),
            ("Skill Level".into(), "0".into()),
            ("Eval File".into(), "log\nquit".into()),
            ("Old Setting".into(), "1".into()),
            ("UCI_Chess960".into(), "true".into()),
            ("Fischer Random".into(), "true".into()),
            ("Mode".into(), "Chess960".into()),
            ("NumaPolicy".into(), "nonsense".into()),
            ("MultiPV".into(), "4".into()),
            ("Ponder".into(), "true".into()),
        ]),
        None,
    )?;
    #[cfg(unix)]
    drop(starting);
    let deadline = Instant::now() + Duration::from_secs(8);
    while engine.snapshot().unwrap().lines.is_empty() {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    drop(engine);
    assert_eq!(
        fs::read_to_string(directory.join("engine.commands"))?
            .lines()
            .collect::<Vec<_>>(),
        [
            "uci",
            "setoption name Book Type value Large",
            "setoption name Debug Log File value my folder/log.txt",
            "setoption name Hash value 128",
            "setoption name Show Analysis value true",
            "setoption name Style value Very Aggressive",
            "setoption name Threads value 4",
            "setoption name MultiPV value 3",
            "isready",
            "position startpos",
            "go infinite",
            "quit",
        ]
    );
    fs::remove_dir_all(directory)
}

#[test]
fn a_share_sets_threads_and_memory_that_have_no_override() -> io::Result<()> {
    #[cfg(unix)]
    let starting = SCRIPT_START
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (directory, program) = fixture("share")?;
    let engine = Engine::start_with_options(
        &program,
        1,
        Position {
            command: "position startpos".into(),
            chess960: false,
        },
        LineCount::try_from(1).unwrap(),
        BTreeMap::from([("hash".into(), "64".into())]),
        Some(Share {
            threads: 40,
            hash: 512,
        }),
    )?;
    #[cfg(unix)]
    drop(starting);
    let deadline = Instant::now() + Duration::from_secs(8);
    while engine.snapshot().unwrap().lines.is_empty() {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    let snapshot = engine.snapshot().unwrap();
    // The program takes at most 32 threads, and the player chose the memory.
    assert_eq!((snapshot.threads, snapshot.hash), (Some(32), Some(64)));
    drop(engine);
    let commands = fs::read_to_string(directory.join("engine.commands"))?;
    let commands: Vec<_> = commands.lines().collect();
    assert!(commands.contains(&"setoption name Threads value 32"));
    assert!(commands.contains(&"setoption name Hash value 64"));
    fs::remove_dir_all(directory)
}

#[test]
fn a_share_leaves_the_computer_responsive() {
    let share = |processors, cores, memory| {
        let Share { threads, hash } = Share::of(processors, cores, memory);
        (threads, hash)
    };
    assert_eq!(share(16, 8, 32_000), (8, 1024));
    assert_eq!(share(8, 8, 15_900), (7, 512));
    assert_eq!(share(8, 4, 7_900), (4, 256));
    assert_eq!(share(1, 1, 1_000), (1, 32));
    // A system that cannot name its cores.
    assert_eq!(share(4, 0, 3_900), (3, 128));
}

#[test]
fn a_program_that_takes_enough_or_chooses_for_itself_keeps_its_settings() {
    let suggested = |name: &str, initial: &str, max| {
        EngineOption {
            name: name.into(),
            kind: "spin".into(),
            initial: initial.into(),
            min: Some(0),
            max: Some(max),
            choices: Vec::new(),
            managed: None,
        }
        .suggested(Share {
            threads: 7,
            hash: 512,
        })
    };
    assert_eq!(suggested("Threads", "1", 1024), Some("7".into()));
    assert_eq!(suggested("threads", "1", 4), Some("4".into()));
    assert_eq!(suggested("Threads", "8", 1024), None);
    assert_eq!(suggested("Threads", "0", 128), None);
    assert_eq!(suggested("Hash", "16", 33_554_432), Some("512".into()));
    assert_eq!(suggested("Skill Level", "1", 20), None);
}

#[cfg(unix)]
#[test]
fn dropping_the_engine_lets_a_briefly_busy_program_read_quit() -> io::Result<()> {
    let starting = SCRIPT_START
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (directory, program) = fixture("busy")?;
    let script = fs::read_to_string(&program)?;
    let first_line = "echo 'info depth 1 score cp 10 pv e2e4'";
    assert_eq!(script.matches(first_line).count(), 1);
    let busy = script.replace(first_line, &format!("{first_line}; sleep 0.25"));
    fs::write(&program, busy)?;
    let engine = Engine::start(
        &program,
        1,
        Position {
            command: "position startpos".into(),
            chess960: false,
        },
        LineCount::try_from(1).unwrap(),
    )?;
    drop(starting);
    let deadline = Instant::now() + Duration::from_secs(8);
    while engine.snapshot().unwrap().lines.is_empty() {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    drop(engine);
    let commands = fs::read_to_string(directory.join("engine.commands"))?;
    fs::remove_dir_all(directory)?;
    assert_eq!(
        commands.lines().collect::<Vec<_>>(),
        [
            "uci",
            "setoption name MultiPV value 1",
            "isready",
            "position startpos",
            "go infinite",
            "quit",
        ]
    );
    Ok(())
}
