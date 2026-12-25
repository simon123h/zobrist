//! The program as a zobrist server uses it, with a script in place of the engine.
#![cfg(unix)]

use std::error::Error;
use std::fs;
use std::io::Read as _;
use std::os::unix::fs::PermissionsExt as _;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::TempDir;
use tungstenite::{HandshakeError, Message, WebSocket};

/// Reports three depths at once for each search and writes down every command.
const ENGINE: &str = r#"#!/bin/sh
while read -r command; do
    echo "$command" >> "$0.commands"
    case "$command" in
      uci) echo 'id name Stand-in 1'
           echo 'option name Threads type spin default 1 min 1 max 8'
           echo 'option name Hash type spin default 16 min 1 max 1024'
           echo 'option name MultiPV type spin default 1 min 1 max 500'
           echo 'option name UCI_Chess960 type check default false'
           echo uciok ;;
      isready) echo readyok ;;
      'go infinite')
           for depth in 1 2 3; do
             echo "info depth $depth multipv 1 score cp 31 nodes 900 nps 4500 pv e7e5 g1f3"
           done ;;
      stop) echo 'bestmove e7e5' ;;
      quit) exit ;;
    esac
done
"#;

type Outcome<T> = Result<T, Box<dyn Error>>;

struct Computer {
    program: Child,
    socket: PathBuf,
    commands: PathBuf,
    _directory: TempDir,
}

fn engine() -> Outcome<(TempDir, PathBuf)> {
    let directory = tempfile::tempdir()?;
    let engine = directory.path().join("engine");
    fs::write(&engine, ENGINE)?;
    fs::set_permissions(&engine, fs::Permissions::from_mode(0o700))?;
    Ok((directory, engine))
}

fn program(engine: &Path, threads: &str) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_zobrist-engine-server"));
    command
        .arg("--engine")
        .arg(engine)
        .arg("--socket")
        .arg(engine.with_extension("socket"))
        .args(["--threads", threads, "--hash", "64"])
        .stderr(Stdio::piped());
    command
}

impl Computer {
    fn start() -> Outcome<Self> {
        let (directory, engine) = engine()?;
        let computer = Self {
            program: program(&engine, "2").spawn()?,
            socket: engine.with_extension("socket"),
            commands: engine.with_extension("commands"),
            _directory: directory,
        };
        // The first start only asks for the name and the settings.
        computer.wait_for("quit")?;
        computer.wait_until_it_listens()?;
        Ok(computer)
    }

    fn wait_until_it_listens(&self) -> Outcome<()> {
        let end = Instant::now() + Duration::from_secs(5);
        while UnixStream::connect(&self.socket).is_err() {
            if Instant::now() > end {
                return Err("the program does not listen".into());
            }
            thread::sleep(Duration::from_millis(10));
        }
        Ok(())
    }

    fn connect(&self) -> Outcome<Server> {
        let stream = UnixStream::connect(&self.socket)?;
        stream.set_read_timeout(Some(Duration::from_secs(10)))?;
        let (socket, _) =
            tungstenite::client("ws://engine/", stream).map_err(|error| match error {
                HandshakeError::Failure(error) => error.to_string(),
                HandshakeError::Interrupted(_) => "no answer in time".to_owned(),
            })?;
        Ok(Server(socket))
    }

    /// Waits until the engine has been told this, and forgets what it was told so far.
    fn wait_for(&self, command: &str) -> Outcome<()> {
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end {
            let told = fs::read_to_string(&self.commands).unwrap_or_default();
            if told.lines().any(|line| line == command) {
                return Ok(fs::write(&self.commands, "")?);
            }
            thread::sleep(Duration::from_millis(10));
        }
        Err(format!("the engine was never told {command}").into())
    }
}

impl Drop for Computer {
    fn drop(&mut self) {
        drop(self.program.kill());
        drop(self.program.wait());
    }
}

/// The zobrist server at the other end of a connection.
struct Server(WebSocket<UnixStream>);

impl Server {
    fn send(&mut self, message: &Value) -> Outcome<()> {
        Ok(self.0.send(Message::text(message.to_string()))?)
    }

    fn next(&mut self) -> Outcome<Value> {
        Ok(serde_json::from_str(self.0.read()?.to_text()?)?)
    }

    /// Skips the pictures before the last depth of the engine.
    fn last_picture(&mut self, search: u64) -> Outcome<Value> {
        loop {
            let message = self.next()?;
            if message["type"] != "snapshot" {
                return Err(format!("expected a snapshot and got {message}").into());
            }
            if message["search"] == search && message["depth"] == 3 {
                return Ok(message);
            }
        }
    }
}

#[test]
fn starts_only_with_settings_that_the_engine_takes() {
    let (_directory, engine) = engine().unwrap();
    let mut program = program(&engine, "9").spawn().unwrap();
    assert!(!program.wait().unwrap().success());
    let mut error = String::new();
    let mut output = program.stderr.take().unwrap();
    output.read_to_string(&mut error).unwrap();
    assert!(error.contains("Invalid setting for Threads."), "{error}");
}

#[test]
fn follows_the_newest_position_and_writes_every_command_itself() {
    let computer = Computer::start().unwrap();
    let mut server = computer.connect().unwrap();
    assert_eq!(
        server.next().unwrap(),
        json!({
            "type":"started", "name":"Stand-in 1", "threads":2, "hash":64, "maximumLines":5,
        })
    );
    server
        .send(&json!({"type":"follow", "search":1, "moves":["e2e4"], "lines":2}))
        .unwrap();
    assert_eq!(
        server.last_picture(1).unwrap(),
        json!({
            "type":"snapshot", "search":1, "depth":3, "nodes":900, "nodesPerSecond":4500,
            "finished":false,
            "lines":[{"score":{"centipawns":31}, "chances":null, "moves":["e7e5", "g1f3"]}],
        })
    );

    server.send(&json!({"type":"continue"})).unwrap();
    server
        .send(&json!({"type":"follow", "search":2, "moves":["e2e5"], "lines":2}))
        .unwrap();
    assert_eq!(
        server.next().unwrap(),
        json!({"type":"refused", "search":2})
    );

    server
        .send(&json!({
            "type":"follow", "search":3, "start":"4k3/8/8/8/8/8/8/1R2K1R1 w GB - 0 1",
            "moves":["e1g1"], "lines":2, "chess960":true,
        }))
        .unwrap();
    server.last_picture(3).unwrap();
    assert_eq!(
        fs::read_to_string(&computer.commands).unwrap(),
        "uci
setoption name Hash value 64
setoption name Threads value 2
setoption name MultiPV value 2
isready
position startpos moves e2e4
go infinite
stop
setoption name UCI_Chess960 value true
isready
position fen 4k3/8/8/8/8/8/8/1R2K1R1 w KQ - 0 1 moves e1g1
go infinite
"
    );
}

#[test]
fn a_second_connection_waits_until_the_engine_of_the_first_has_ended() {
    let computer = Computer::start().unwrap();
    let mut first = computer.connect().unwrap();
    first.next().unwrap();
    first
        .send(&json!({"type":"follow", "search":1, "moves":[], "lines":1}))
        .unwrap();
    first.last_picture(1).unwrap();

    let mut second = computer.connect().unwrap();
    let patience = |server: &mut Server, time| {
        let stream = server.0.get_mut();
        stream
            .set_read_timeout(Some(Duration::from_millis(time)))
            .unwrap();
    };
    patience(&mut second, 300);
    assert!(second.next().is_err());
    patience(&mut second, 10_000);
    let told = fs::read_to_string(&computer.commands).unwrap();
    assert!(!told.contains("quit"), "{told}");

    first.0.close(None).unwrap();
    assert_eq!(second.next().unwrap()["type"], "started");
    let told = fs::read_to_string(&computer.commands).unwrap();
    assert!(told.ends_with("quit\n"), "{told}");
}

#[test]
fn starts_again_after_it_was_killed_but_never_beside_another_program() -> Outcome<()> {
    let mut computer = Computer::start()?;
    let engine = computer.socket.with_extension("");
    let second = program(&engine, "2").output()?;
    assert!(!second.status.success());
    assert!(String::from_utf8(second.stderr)?.contains("Address already in use"));
    assert_eq!(computer.connect()?.next()?["type"], "started");

    computer.program.kill()?;
    computer.program.wait()?;
    assert!(computer.socket.exists());
    computer.program = program(&engine, "2").spawn()?;
    computer.wait_until_it_listens()?;
    assert_eq!(computer.connect()?.next()?["type"], "started");

    computer.program.kill()?;
    computer.program.wait()?;
    fs::remove_file(&computer.socket)?;
    fs::write(&computer.socket, "not a socket")?;
    assert!(!program(&engine, "2").output()?.status.success());
    assert_eq!(fs::read_to_string(&computer.socket)?, "not a socket");
    Ok(())
}

#[test]
fn a_message_outside_the_format_ends_the_connection_and_the_engine() {
    let computer = Computer::start().unwrap();
    for message in [
        json!({"type":"follow", "search":2, "moves":[], "lines":6}).to_string(),
        "position startpos".to_owned(),
        json!({"type":"follow", "search":2, "moves":vec!["e2e4"; 10_000], "lines":1}).to_string(),
    ] {
        let mut server = computer.connect().unwrap();
        server.next().unwrap();
        server
            .send(&json!({"type":"follow", "search":1, "moves":[], "lines":1}))
            .unwrap();
        server.last_picture(1).unwrap();
        // The connection can already be gone while a long message is on its way.
        drop(server.0.send(Message::text(message)));
        while server.0.read().is_ok() {}
        computer.wait_for("quit").unwrap();
    }
}

#[test]
fn an_engine_that_fails_ends_only_its_own_connection() {
    let computer = Computer::start().unwrap();
    let mut server = computer.connect().unwrap();
    server.next().unwrap();
    fs::write(computer.commands.with_extension(""), "#!/bin/sh\n").unwrap();
    server
        .send(&json!({"type":"follow", "search":1, "moves":[], "lines":1}))
        .unwrap();
    while server.0.read().is_ok() {}
    let mut next = computer.connect().unwrap();
    assert_eq!(next.next().unwrap()["type"], "started");
}
