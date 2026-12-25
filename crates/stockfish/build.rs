//! Compiles Stockfish from the folder that `scripts/fetch-stockfish.sh` fills.
//!
//! A phone cannot do without it. Other systems start engines as programs, so there the crate stays
//! empty unless the folder is named, which its tests do.

use std::path::{Path, PathBuf};
use std::{env, fs, io};

const FOLDER: &str = "ZOBRIST_STOCKFISH";

fn main() -> io::Result<()> {
    println!("cargo::rerun-if-env-changed={FOLDER}");
    println!("cargo::rerun-if-changed=src/bridge.cpp");
    let system = env::var("CARGO_CFG_TARGET_OS").map_err(io::Error::other)?;
    let Some(folder) = env::var_os(FOLDER).map(PathBuf::from) else {
        if matches!(system.as_str(), "android" | "ios") {
            return Err(io::Error::other(format!(
                "Run scripts/fetch-stockfish.sh and set {FOLDER} to the folder that it prints."
            )));
        }
        return Ok(());
    };
    println!("cargo::rerun-if-changed={}", folder.display());
    println!("cargo::rustc-cfg=stockfish");
    let source = folder.join("src");

    let mut build = cc::Build::new();
    build
        .cpp(true)
        .std("c++17")
        .warnings(false)
        .opt_level(3)
        .include(&source)
        // The assembler looks for the network here.
        .include(&folder)
        .define("NDEBUG", None)
        .define("IS_64BIT", None)
        .define("USE_POPCNT", None)
        .flag("-fno-exceptions")
        .flag("-funroll-loops")
        .flag_if_supported("-fconstexpr-steps=500000000")
        .flag_if_supported("-fconstexpr-ops-limit=500000000");
    // The instructions that every processor of the type has, as in the Makefile of Stockfish.
    match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("x86_64") => {
            for name in ["USE_SSE2", "USE_SSSE3", "USE_SSE41"] {
                build.define(name, None);
            }
            build.flag("-msse4.1").flag("-mpopcnt");
        }
        Ok("aarch64") => {
            build.define("USE_NEON", "8");
        }
        other => {
            return Err(io::Error::other(format!(
                "Stockfish is not set up for the processor type {other:?}."
            )));
        }
    }
    if system == "android" {
        // One library in the app holds everything, so the APK needs no C++ library of its own.
        build.cpp_link_stdlib("c++_static");
    }
    for folder in ["", "nnue", "nnue/features", "syzygy"] {
        add_sources(&mut build, &source.join(folder))?;
    }
    build.file("src/bridge.cpp").compile("zobrist_stockfish");
    if system == "android" {
        println!("cargo::rustc-link-lib=c++abi");
    }
    Ok(())
}

/// Adds every source file of a folder but the one with the main function.
fn add_sources(build: &mut cc::Build, folder: &Path) -> io::Result<()> {
    let mut files = fs::read_dir(folder)?
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<io::Result<Vec<_>>>()?;
    files.sort();
    build.files(files.into_iter().filter(|path| {
        path.extension().is_some_and(|extension| extension == "cpp") && !path.ends_with("main.cpp")
    }));
    Ok(())
}
