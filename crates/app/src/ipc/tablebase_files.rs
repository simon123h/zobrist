//! Syzygy tablebase files in a folder that the player chose.

use std::ffi::OsString;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use shakmaty::{Chess, Position};
use shakmaty_syzygy::{AmbiguousWdl, Dtz, MaybeRounded, SyzygyError, Tablebase};
use tauri::Window;
use ts_rs::TS;
use zobrist_core::game::Move;
use zobrist_online::{TablebaseDistance, TablebaseOutcome};

use super::Response;
use super::assistant::without_path;
use super::database_games::Continuation;
use super::file_collection::{
    file_dialog, lock_collection, pick_folder, picker_path, publish_collection, read_list,
};
use super::tablebase::{TablebaseAnswer, TablebaseMove, TablebaseSource};
use super::{RunningWrite, tablebase_download};

const FOLDER: &str = "tablebase-folder.json";

/// What the player does with the tablebase files in Settings.
#[derive(Clone, Copy, Deserialize, TS)]
pub enum TablebaseFilesAction {
    /// Look at the chosen folder.
    Inspect,
    /// Show the system folder picker.
    Choose,
    /// Download the tables for up to 5 pieces and use them.
    Download,
    /// Stop using the files. They stay where they are.
    Forget,
}

/// The chosen folder and what it holds now.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TablebaseFiles {
    folder: Option<PathBuf>,
    /// How many table files can be read.
    files: usize,
    /// The most pieces that a table covers.
    max_pieces: usize,
    /// Why some or all of the files are of no use.
    warning: Option<String>,
    /// The size of the tables that `Download` fetches.
    download_bytes: u32,
}

impl TablebaseFilesAction {
    pub(super) fn answer(
        self,
        window: &Window,
        directory: &Path,
        write: Option<&RunningWrite>,
    ) -> io::Result<Response> {
        match self {
            Self::Inspect => {}
            Self::Choose => {
                let mut dialog = file_dialog(window);
                if let Ok(Some(folder)) = chosen(directory)
                    && folder.is_dir()
                {
                    dialog = dialog.set_directory(folder);
                }
                if let Some(folder) = picker_path(pick_folder(dialog))? {
                    choose(directory, &folder)?;
                }
            }
            Self::Download => {
                let write = write.ok_or(ErrorKind::InvalidInput)?;
                let folder = directory.join("tablebases");
                if tablebase_download::download(
                    &folder,
                    tablebase_download::offered(),
                    write.permission(),
                    |name, consume| zobrist_online::fetch_table(name, |input| consume(input)),
                )? {
                    choose(directory, &folder)?;
                }
            }
            Self::Forget => save(directory, None)?,
        }
        Ok(Response::TablebaseFiles {
            files: inspect(directory),
        })
    }
}

/// What the Assistant learns about the tablebase files.
#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) struct TablebaseSetup {
    folder_chosen: bool,
    files: usize,
    most_pieces: usize,
    warning: Option<String>,
}

pub(super) fn setup(directory: &Path) -> TablebaseSetup {
    let files = inspect(directory);
    TablebaseSetup {
        folder_chosen: files.folder.is_some(),
        files: files.files,
        most_pieces: files.max_pieces,
        warning: files.warning.as_deref().map(without_path),
    }
}

fn chosen(directory: &Path) -> io::Result<Option<PathBuf>> {
    read_list(
        &directory.join(FOLDER),
        "the tablebase folder",
        "Choose the folder again in Settings.",
        |bytes| Ok(serde_json::from_slice(bytes)?),
    )
}

fn save(directory: &Path, folder: Option<&Path>) -> io::Result<()> {
    let _lock = lock_collection(directory, "tablebase-folder.lock")?;
    publish_collection(&directory.join(FOLDER), &folder)
}

fn choose(directory: &Path, folder: &Path) -> io::Result<()> {
    if Tables::read(folder)?.files == 0 {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "No Syzygy tablebase files (.rtbw, .rtbz) in {}.",
                folder.display()
            ),
        ));
    }
    save(directory, Some(folder))
}

fn inspect(directory: &Path) -> TablebaseFiles {
    let empty = |folder, warning| TablebaseFiles {
        folder,
        files: 0,
        max_pieces: 0,
        warning,
        download_bytes: tablebase_download::bytes(),
    };
    let folder = match chosen(directory) {
        Ok(Some(folder)) => folder,
        Ok(None) => return empty(None, None),
        Err(error) => return empty(None, Some(error.to_string())),
    };
    match Tables::read(&folder) {
        Ok(tables) => TablebaseFiles {
            files: tables.files,
            max_pieces: tables.tablebase.max_pieces(),
            warning: tables.warning(),
            download_bytes: tablebase_download::bytes(),
            folder: Some(folder),
        },
        Err(_) => empty(
            Some(folder),
            Some("The folder is unavailable. Reconnect it or choose another one.".to_owned()),
        ),
    }
}

/// The value of an engine's `SyzygyPath`, if the player chose a folder that is there.
pub(super) fn engine_path(directory: &Path) -> Option<String> {
    let tables = Tables::read(&chosen(directory).ok()??).ok()?;
    let path: OsString = std::env::join_paths(tables.folders).ok()?;
    path.into_string().ok().filter(|path| !path.is_empty())
}

struct Tables {
    tablebase: Tablebase<Chess>,
    /// The folders that hold a table.
    folders: Vec<PathBuf>,
    files: usize,
    has_distances: bool,
    damaged: Vec<String>,
}

impl Tables {
    /// Finds the tables in a folder and in the folders right inside it, because downloads keep
    /// results and distances, or small and large tables, in folders of their own.
    fn read(folder: &Path) -> io::Result<Self> {
        let mut tables = Self {
            tablebase: Tablebase::new(),
            folders: Vec::new(),
            files: 0,
            has_distances: false,
            damaged: Vec::new(),
        };
        let mut inside = tables.add(folder)?;
        inside.sort();
        for folder in inside {
            // A folder that cannot be listed must not hide the tables beside it.
            drop(tables.add(&folder));
        }
        Ok(tables)
    }

    /// Adds the tables right in this folder and answers the folders in it.
    fn add(&mut self, folder: &Path) -> io::Result<Vec<PathBuf>> {
        let mut inside = Vec::new();
        let before = self.files;
        for entry in fs::read_dir(folder)? {
            let path = entry?.path();
            match self.tablebase.add_file(&path) {
                Ok(()) => {
                    self.files += 1;
                    self.has_distances |= path.extension().is_some_and(|name| name == "rtbz");
                }
                Err(error) if error.kind() == ErrorKind::InvalidInput => {
                    if path.is_dir() {
                        inside.push(path);
                    }
                }
                Err(_) => self.damaged.push(
                    path.file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                ),
            }
        }
        if self.files > before {
            self.folders.push(folder.to_owned());
        }
        Ok(inside)
    }

    fn warning(&self) -> Option<String> {
        if let Some(first) = self.damaged.iter().min() {
            let others = self.damaged.len() - 1;
            return Some(if others == 0 {
                format!("{first} is incomplete. Download it again.")
            } else {
                format!("{first} and {others} more files are incomplete. Download them again.")
            });
        }
        if self.files == 0 {
            return Some("The folder holds no tablebase files any more.".to_owned());
        }
        (!self.has_distances).then(|| {
            "Engines can use these files. The tablebase tile also needs the .rtbz files.".to_owned()
        })
    }

    fn evaluate(&self, position: &Chess) -> Result<TablebaseAnswer, SyzygyError> {
        let (outcome, distance) = if position.is_checkmate() {
            (TablebaseOutcome::Loss, None)
        } else if position.is_stalemate() {
            (TablebaseOutcome::Draw, None)
        } else {
            let (outcome, dtz) = self.probe(position)?;
            (
                outcome,
                zeroing_distance(outcome, dtz.0.unsigned_abs().into()),
            )
        };
        let mut moves = Vec::new();
        for legal in position.legal_moves() {
            let mut after = position.clone();
            after.play_unchecked(legal);
            let (outcome, distance) = if after.is_checkmate() {
                (TablebaseOutcome::Win, Some(TablebaseDistance::Mate(1)))
            } else if after.is_stalemate() {
                (TablebaseOutcome::Draw, None)
            } else {
                let (reply, dtz) = self.probe(&after)?;
                let outcome = reply.opposite();
                let plies = if legal.is_zeroing() {
                    1
                } else {
                    u64::from(dtz.0.unsigned_abs()) + 1
                };
                (outcome, zeroing_distance(outcome, plies))
            };
            let Some(play) = Continuation::from_move(Move::Legal(legal), position.turn()) else {
                continue;
            };
            let san = shakmaty::san::SanPlus::from_move(position.clone(), legal).to_string();
            moves.push((
                rank(outcome, distance),
                TablebaseMove::new(san, play, outcome, distance),
            ));
        }
        moves.sort_by_key(|(rank, _)| *rank);
        Ok(TablebaseAnswer::Evaluated {
            source: TablebaseSource::Files,
            outcome: outcome.to_string(),
            distance: distance.map(|distance| distance.to_string()),
            moves: moves.into_iter().map(|(_, row)| row).collect(),
        })
    }

    fn probe(&self, position: &Chess) -> Result<(TablebaseOutcome, Dtz), SyzygyError> {
        let dtz: MaybeRounded<Dtz> = self.tablebase.probe_dtz(position)?;
        let outcome = match AmbiguousWdl::from_dtz_and_halfmoves(dtz, position.halfmoves()) {
            AmbiguousWdl::Win => TablebaseOutcome::Win,
            AmbiguousWdl::MaybeWin => TablebaseOutcome::WinOrDraw,
            AmbiguousWdl::CursedWin => TablebaseOutcome::CursedWin,
            AmbiguousWdl::Draw => TablebaseOutcome::Draw,
            AmbiguousWdl::BlessedLoss => TablebaseOutcome::BlessedLoss,
            AmbiguousWdl::MaybeLoss => TablebaseOutcome::LossOrDraw,
            AmbiguousWdl::Loss => TablebaseOutcome::Loss,
        };
        Ok((outcome, dtz.ignore_rounding()))
    }
}

fn zeroing_distance(outcome: TablebaseOutcome, plies: u64) -> Option<TablebaseDistance> {
    outcome
        .is_decisive()
        .then_some(TablebaseDistance::Zeroing(plies))
}

/// Sorts the best move first: the fastest win, and the loss that lasts longest.
fn rank(outcome: TablebaseOutcome, distance: Option<TablebaseDistance>) -> (u8, bool, i128) {
    let plies = match distance {
        Some(TablebaseDistance::Mate(plies) | TablebaseDistance::Zeroing(plies)) => plies.into(),
        None => 0,
    };
    let mates = matches!(distance, Some(TablebaseDistance::Mate(_)));
    match outcome {
        TablebaseOutcome::Win => (0, !mates, plies),
        TablebaseOutcome::WinOrDraw => (1, false, plies),
        TablebaseOutcome::CursedWin => (2, false, 0),
        TablebaseOutcome::Draw => (3, false, 0),
        TablebaseOutcome::BlessedLoss => (4, false, 0),
        TablebaseOutcome::LossOrDraw => (5, false, -plies),
        TablebaseOutcome::Loss => (6, false, -plies),
        TablebaseOutcome::Unknown => (7, false, 0),
    }
}

/// Answers from the player's files, or `Missing` where they do not cover the position.
pub(super) fn look_up(directory: &Path, position: &Chess) -> TablebaseAnswer {
    let Ok(Some(folder)) = chosen(directory) else {
        return TablebaseAnswer::Missing;
    };
    let Ok(tables) = Tables::read(&folder) else {
        return TablebaseAnswer::Missing;
    };
    match tables.evaluate(position) {
        Ok(answer) => answer,
        Err(SyzygyError::ProbeFailed { material, .. }) => TablebaseAnswer::Refused {
            reason: format!("The tablebase file for {material} is damaged. Download it again."),
        },
        Err(
            SyzygyError::Castling | SyzygyError::TooManyPieces | SyzygyError::MissingTable { .. },
        ) => TablebaseAnswer::Missing,
    }
}

#[cfg(test)]
mod tests {
    use std::{env, process};

    use serde_json::{Value, json};
    use shakmaty::{CastlingMode, fen::Fen};

    use super::*;

    /// The tables of the 3-piece endgames, as shakmaty-syzygy 0.1.1 publishes them.
    fn fixtures() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/syzygy")
    }

    fn work(name: &str) -> io::Result<PathBuf> {
        let work = env::temp_dir().join(format!("zobrist-tablebase-{name}-{}", process::id()));
        fs::create_dir_all(&work)?;
        Ok(work)
    }

    fn ask(directory: &Path, fen: &str) -> Value {
        let position = fen
            .parse::<Fen>()
            .unwrap()
            .into_position(CastlingMode::Standard)
            .unwrap();
        serde_json::to_value(look_up(directory, &position)).unwrap()
    }

    fn rows(answer: &Value) -> Vec<String> {
        answer["moves"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                format!(
                    "{} {} {}",
                    row["san"].as_str().unwrap(),
                    row["outcome"].as_str().unwrap(),
                    row["distance"].as_str().unwrap_or("-")
                )
            })
            .collect()
    }

    #[test]
    fn the_files_answer_with_the_best_moves_first() -> io::Result<()> {
        let work = work("answers")?;
        choose(&work, &fixtures())?;

        // Black takes the queen or loses.
        let answer = ask(&work, "4k3/3Q4/8/8/8/8/8/K7 b - - 0 1");
        assert_eq!(answer["source"], "Files");
        assert_eq!(answer["outcome"], "Draw");
        assert_eq!(answer["distance"], Value::Null);
        assert_eq!(rows(&answer)[0], "Kxd7 Draw -");
        assert!(rows(&answer)[1].starts_with("Kf8 Loss DTZ "));
        assert_eq!(rows(&answer).len(), 2);

        let answer = ask(&work, "7k/8/6K1/8/8/8/Q7/8 w - - 0 1");
        assert_eq!(answer["outcome"], "Win");
        assert_eq!(answer["distance"], "DTZ 1");
        assert_eq!(rows(&answer)[0], "Qa8# Win Mate in 1");
        assert_eq!(
            answer["moves"][0]["play"],
            json!({"from": "a2", "to": "a8", "promotion": null})
        );

        // Where the kings stand decides a pawn ending.
        let answer = ask(&work, "4k3/8/4K3/4P3/8/8/8/8 w - - 0 1");
        assert_eq!(answer["outcome"], "Win");
        let answer = ask(&work, "8/8/8/8/4k3/8/4P3/4K3 w - - 0 1");
        assert_eq!(answer["outcome"], "Draw");

        // A finished game has a result and no moves.
        let answer = ask(&work, "Q6k/8/6K1/8/8/8/8/8 b - - 0 1");
        assert_eq!(
            answer,
            json!({"type":"Evaluated","source":"Files","outcome":"Loss","distance":null,"moves":[]})
        );
        let answer = ask(&work, "7k/5Q2/8/8/8/8/8/K7 b - - 0 1");
        assert_eq!(answer["outcome"], "Draw");
        assert_eq!(answer["moves"], json!([]));
        fs::remove_dir_all(work)
    }

    #[test]
    fn the_fifty_move_counter_turns_a_win_into_a_draw() -> io::Result<()> {
        let work = work("counter")?;
        choose(&work, &fixtures())?;
        let answer = ask(&work, "8/8/8/4k3/8/8/8/K6R w - - 0 1");
        assert_eq!(answer["outcome"], "Win");
        let answer = ask(&work, "8/8/8/4k3/8/8/8/K6R w - - 90 100");
        assert_eq!(answer["outcome"], "Draw (win without the 50-move rule)");
        assert_eq!(answer["distance"], Value::Null);
        fs::remove_dir_all(work)
    }

    #[test]
    fn a_position_without_a_table_is_missing_and_a_damaged_table_names_itself() -> io::Result<()> {
        let work = work("missing")?;
        let queen = "4k3/3Q4/8/8/8/8/8/K7 b - - 0 1";
        assert_eq!(ask(&work, queen), json!({"type": "Missing"}));

        let tables = work.join("tables");
        fs::create_dir_all(&tables)?;
        fs::copy(fixtures().join("KQvK.rtbw"), tables.join("KQvK.rtbw"))?;
        choose(&work, &tables)?;
        assert_eq!(ask(&work, queen), json!({"type": "Missing"}));
        assert_eq!(
            inspect(&work).warning.unwrap(),
            "Engines can use these files. The tablebase tile also needs the .rtbz files."
        );

        fs::write(tables.join("KQvK.rtbz"), [0; 80])?;
        assert_eq!(
            ask(&work, queen),
            json!({"type":"Refused","reason":"The tablebase file for KQvK is damaged. Download it again."})
        );
        // A download that stopped midway has a size that no table has.
        fs::write(tables.join("KQvK.rtbz"), [0; 100])?;
        assert_eq!(ask(&work, queen), json!({"type": "Missing"}));
        assert_eq!(
            inspect(&work).warning.unwrap(),
            "KQvK.rtbz is incomplete. Download it again."
        );
        assert_eq!(
            ask(&work, "r3k3/8/8/8/8/8/8/1K6 b q - 0 1"),
            json!({"type": "Missing"})
        );
        fs::remove_dir_all(work)
    }

    #[test]
    fn a_folder_counts_the_tables_in_its_subfolders_and_engines_get_each_folder() -> io::Result<()>
    {
        let work = work("folders")?;
        let tables = work.join("tables");
        for (folder, extension) in [("3-4-5-dtz", "rtbz"), ("3-4-5-wdl", "rtbw")] {
            fs::create_dir_all(tables.join(folder))?;
            for material in ["KQvK", "KRvK"] {
                let name = format!("{material}.{extension}");
                fs::copy(fixtures().join(&name), tables.join(folder).join(&name))?;
            }
        }
        assert_eq!(engine_path(&work), None);
        assert_eq!(
            inspect(&work),
            TablebaseFiles {
                folder: None,
                files: 0,
                max_pieces: 0,
                warning: None,
                download_bytes: tablebase_download::bytes(),
            }
        );
        choose(&work, &tables)?;
        assert_eq!(
            inspect(&work),
            TablebaseFiles {
                folder: Some(tables.clone()),
                files: 4,
                max_pieces: 3,
                warning: None,
                download_bytes: tablebase_download::bytes(),
            }
        );
        assert_eq!(
            env::split_paths(&engine_path(&work).unwrap()).collect::<Vec<_>>(),
            [tables.join("3-4-5-dtz"), tables.join("3-4-5-wdl")]
        );
        assert_eq!(
            ask(&work, "4k3/3Q4/8/8/8/8/8/K7 b - - 0 1")["outcome"],
            "Draw"
        );

        // A folder without tables keeps the earlier choice.
        let empty = work.join("empty");
        fs::create_dir(&empty)?;
        assert!(
            choose(&work, &empty)
                .unwrap_err()
                .to_string()
                .starts_with("No Syzygy tablebase files (.rtbw, .rtbz) in ")
        );
        assert_eq!(inspect(&work).files, 4);

        fs::remove_dir_all(&tables)?;
        assert_eq!(
            inspect(&work).warning.unwrap(),
            "The folder is unavailable. Reconnect it or choose another one."
        );
        assert_eq!(engine_path(&work), None);
        save(&work, None)?;
        assert_eq!(inspect(&work).folder, None);
        fs::remove_dir_all(work)
    }
}
