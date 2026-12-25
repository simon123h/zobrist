//! Runs a program that answers with any bytes as a chess engine, once for its settings and once
//! for an analysis.
#![no_main]

use std::cell::LazyCell;
use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use libfuzzer_sys::fuzz_target;
use zobrist_engine::{Engine, LineCount, Position, engine_options, validate_options};
use zobrist_fuzz::{scratch, within_memory, write};

thread_local! {
    static PROGRAM: LazyCell<PathBuf> = LazyCell::new(|| scratch().join("engine"));
}

/// The program is a script that `cat` runs, so it prints itself and ends.
fn install(path: &Path, answer: &[u8]) {
    let mut script = b"#!/bin/cat\n".to_vec();
    script.extend_from_slice(answer);
    write(path, &script);
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).expect("an executable script");
}

fn check(answer: &[u8], path: &Path) {
    install(path, answer);
    let mut values = BTreeMap::new();
    if let Ok(options) = engine_options(path) {
        for option in &options {
            let value = option
                .max
                .map_or(option.initial.clone(), |max| max.to_string());
            if option.accepts(&value) {
                values.insert(option.name.clone(), value);
            }
        }
        validate_options(&options, &values).expect("every accepted value is valid");
    }
    let position = Position {
        command: "position startpos".to_owned(),
        chess960: answer.len().is_multiple_of(2),
    };
    let lines = LineCount::try_from(5).expect("five lines");
    let started = Instant::now();
    let mut engine = Engine::start_with_options(path, 0, position.clone(), lines, values, None)
        .expect("the script starts");
    engine.set_search(1, position, lines);
    while let Ok(snapshot) = engine.snapshot() {
        assert!(snapshot.lines.len() <= 5);
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "the engine never ends"
        );
        thread::yield_now();
    }
}

unsafe extern "C" {
    fn signal(number: i32, handler: usize) -> usize;
}

/// The runtime of a Rust program ignores the signal of a closed pipe, but the fuzzer has its own
/// `main`. Without this, the first command to a program that has ended would end the fuzzer.
fn ignore_closed_pipes() {
    const SIGPIPE: i32 = 13;
    const SIG_IGN: usize = 1;
    // SAFETY: Ignoring a signal installs no handler.
    unsafe { signal(SIGPIPE, SIG_IGN) };
}

fuzz_target!(init: ignore_closed_pipes(), |answer: &[u8]| {
    PROGRAM.with(|path| {
        within_memory(answer.len(), 16 << 20, 1024, || check(answer, path));
    });
});
