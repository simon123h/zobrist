//! The engine programs registered on this computer.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
#[cfg(not(test))]
use std::thread;

use serde::{Deserialize, Serialize};
#[cfg(not(test))]
use sysinfo::{MemoryRefreshKind, RefreshKind, System};
use ts_rs::TS;
use zobrist_board::{Comfortable, EngineOption};
use zobrist_engine::{Identity, Share};

use super::assistant::without_path;
use super::file_collection::{list_recovery, lock_collection, publish_collection, read_list};
use super::{CatalogEngine, EngineVariant, engine_catalog, tablebase_files};

/// A change to the ordered inventory, or a request to read it.
#[derive(Deserialize, TS)]
#[serde(tag = "type")]
pub enum EngineAction {
    /// List all registrations.
    List,
    /// Install a pinned release for this computer.
    Download {
        /// The project chosen by the player.
        engine: CatalogEngine,
        /// The build chosen from the offer.
        variant: EngineVariant,
    },
    /// Register an installed program selected by the player.
    Register {
        /// The absolute path from the file picker.
        path: PathBuf,
    },
    /// Copy a standalone executable into the app's local collection.
    Install {
        /// The absolute path from the file picker.
        path: PathBuf,
    },
    /// Check a registered program's UCI handshake without analysing a game.
    Test {
        /// The registered path the player chose to run.
        path: PathBuf,
    },
    /// Ask one registered program for its current UCI options.
    Settings {
        /// The registered path.
        path: PathBuf,
    },
    /// Replace the overrides to apply on this program's next analysis start.
    SaveSettings {
        /// The registered path.
        path: PathBuf,
        /// Option names and values. An empty map restores the defaults.
        #[ts(type = "Record<string, string>")]
        values: BTreeMap<String, String>,
    },
    /// Choose a registered program as the default.
    SetDefault {
        /// The registered path.
        path: PathBuf,
    },
    /// Forget a registration, leaving its executable on disk.
    Remove {
        /// The registered path.
        path: PathBuf,
    },
}

/// The file name and resolved path shown in the inventory.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct EngineEntry {
    name: String,
    pub(super) path: PathBuf,
    installed: bool,
    is_default: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    test: Option<EngineTest>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    settings: Option<Vec<EngineOption>>,
}

#[derive(Debug, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type")]
enum EngineTest {
    Ready {
        name: Option<String>,
        author: Option<String>,
    },
    Failed {
        message: String,
    },
}

impl From<io::Result<Identity>> for EngineTest {
    fn from(result: io::Result<Identity>) -> Self {
        match result {
            Ok(Identity { name, author }) => Self::Ready { name, author },
            Err(error) => Self::Failed {
                message: error.to_string(),
            },
        }
    }
}

/// What engines can use here, in processors and megabytes.
pub(super) struct Computer {
    processors: i32,
    memory: i32,
    pub(super) share: Share,
}

/// Measured once, because neither number changes while the app runs.
pub(super) fn this_computer() -> &'static Computer {
    static COMPUTER: OnceLock<Computer> = OnceLock::new();
    COMPUTER.get_or_init(|| {
        // The tests expect the same numbers on every computer.
        #[cfg(test)]
        return Computer {
            processors: 4,
            memory: 12 * 1024,
            share: Share::of(4, 2, 16 * 1024),
        };
        #[cfg(not(test))]
        measure()
    })
}

#[cfg(not(test))]
fn measure() -> Computer {
    let memory = RefreshKind::nothing().with_memory(MemoryRefreshKind::nothing().with_ram());
    // Four gigabytes stand in where the system does not say.
    let memory = System::new_with_specifics(memory)
        .map_or(4 * 1024, |system| system.total_memory() / (1024 * 1024));
    let processors = thread::available_parallelism().map_or(1, usize::from);
    let cores = System::physical_core_count().unwrap_or(processors);
    Computer {
        processors: processors.try_into().unwrap_or(i32::MAX),
        // A quarter stays for the system and the other programs.
        memory: (memory / 4 * 3).try_into().unwrap_or(i32::MAX),
        share: Share::of(processors, cores, memory),
    }
}

/// What the Assistant learns about the computer.
#[derive(Serialize)]
pub(super) struct ComputerSetup {
    system: &'static str,
    processors: i32,
    memory_in_gigabytes: i32,
}

pub(super) fn computer_setup() -> ComputerSetup {
    let computer = this_computer();
    ComputerSetup {
        system: std::env::consts::OS,
        processors: computer.processors,
        // A quarter was taken off for the other programs.
        memory_in_gigabytes: (computer.memory / 3 * 4 + 512) / 1024,
    }
}

/// The settings whose values the Assistant learns. An engine can name any other setting as it
/// likes, and its value can be a password, a PIN or a folder.
const SHOWN_SETTINGS: [&str; 10] = [
    "Threads",
    "Hash",
    "Ponder",
    "Contempt",
    "Move Overhead",
    "Skill Level",
    "UCI_LimitStrength",
    "UCI_Elo",
    "UCI_ShowWDL",
    "SyzygyProbeDepth",
];

/// What the Assistant learns about a registered engine.
#[derive(Serialize)]
pub(super) struct EngineSetup {
    name: String,
    is_default: bool,
    /// Why the program cannot start. Absent when its files are in order.
    problem: Option<String>,
    changed_settings: BTreeMap<String, String>,
}

pub(super) fn setup(directory: &Path) -> io::Result<Vec<EngineSetup>> {
    let mut settings = read_settings(directory)?;
    Ok(read(directory)?
        .into_iter()
        .map(|entry| EngineSetup {
            problem: executable(&entry.path)
                .and_then(|_| engine_catalog::check_launch(directory, &entry.path))
                .err()
                .map(|error| without_path(&error.to_string())),
            changed_settings: settings
                .remove(&entry.path)
                .unwrap_or_default()
                .into_iter()
                .map(|(name, value)| {
                    let shown = SHOWN_SETTINGS
                        .iter()
                        .any(|known| known.eq_ignore_ascii_case(&name))
                        && (value.parse::<i64>().is_ok() || value.parse::<bool>().is_ok());
                    let value = if shown { value } else { "changed".to_owned() };
                    (name, value)
                })
                .collect(),
            name: entry.name,
            is_default: entry.is_default,
        })
        .collect())
}

type Overrides = BTreeMap<String, String>;

/// Whether an engine is there to start without a choice of the player.
pub(super) fn has_default(directory: &Path) -> io::Result<bool> {
    Ok(read(directory)?.iter().any(|entry| entry.is_default))
}

/// Read the chosen or default program and its overrides together only when starting an analysis.
pub(super) fn program_to_start(
    directory: &Path,
    chosen: Option<&Path>,
) -> io::Result<(PathBuf, Overrides)> {
    let mut entries = read(directory)?;
    let index = match chosen {
        Some(path) => registered(&entries, path)?,
        None => entries
            .iter()
            .position(|entry| entry.is_default)
            .ok_or_else(|| {
                io::Error::other("Open Engines to add or install a local UCI engine.")
            })?,
    };
    let path = entries.swap_remove(index).path;
    engine_catalog::check_launch(directory, &path)?;
    let mut values = read_settings(directory)?.remove(&path).unwrap_or_default();
    if let Some(network) = engine_catalog::network(&path)
        && !values
            .keys()
            .any(|key| key.eq_ignore_ascii_case("WeightsFile"))
    {
        values.insert("WeightsFile".to_owned(), network);
    }
    // An engine without this option never hears of it.
    if !values
        .keys()
        .any(|key| key.eq_ignore_ascii_case("SyzygyPath"))
        && let Some(folders) = tablebase_files::engine_path(directory)
    {
        values.insert("SyzygyPath".to_owned(), folders);
    }
    Ok((path, values))
}

impl EngineAction {
    pub(super) fn answer(
        self,
        directory: &Path,
        write: Option<&super::RunningWrite>,
    ) -> io::Result<super::Response> {
        let entries = if let Some(write) = write {
            self.apply_with(directory, write.permission())?
        } else {
            self.apply(directory)?
        };
        let offers = engine_catalog::offers(directory, &entries);
        Ok(super::Response::EngineInventory { entries, offers })
    }

    pub(super) fn apply(self, directory: &Path) -> io::Result<Vec<EngineEntry>> {
        self.apply_with(directory, &zobrist_store::PendingWrite::default())
    }

    fn apply_with(
        self,
        directory: &Path,
        task: &zobrist_store::PendingWrite,
    ) -> io::Result<Vec<EngineEntry>> {
        let _lock = match self {
            Self::List
            | Self::Download { .. }
            | Self::Test { .. }
            | Self::Settings { .. }
            | Self::SaveSettings { .. } => None,
            Self::Register { .. }
            | Self::Install { .. }
            | Self::SetDefault { .. }
            | Self::Remove { .. } => Some(lock_collection(directory, "engines.lock")?),
        };
        let mut entries = read(directory)?;
        let mut installed = None;
        match self {
            Self::List => return Ok(entries),
            Self::Download { engine, variant } => return engine.install(variant, directory, task),
            Self::Settings { path } => return settings(directory, entries, &path, None),
            Self::SaveSettings { path, values } => {
                return settings(directory, entries, &path, Some(values));
            }
            Self::Test { path } => {
                let index = registered(&entries, &path)?;
                let result = engine_catalog::check_launch(directory, &path)
                    .and_then(|()| executable(&path))
                    .and_then(|program| zobrist_engine::test_engine(&program));
                entries[index].test = Some(result.into());
                return Ok(entries);
            }
            Self::Register { path } => {
                let path = executable(&path)?;
                if entries.iter().any(|entry| entry.path == path) {
                    return Ok(entries);
                }
                if let Some(project) = engine_catalog::managed(directory, &path)
                    && registered_project(directory, &entries, project).is_some()
                {
                    return Err(io::Error::other(
                        "This engine is already installed. Use its entry on Engines to update it.",
                    ));
                }
                entries.push(entry(path, directory)?);
            }
            Self::Install { path } => {
                let copy = copy_program(directory, &path)?;
                let destination = &copy.path;
                if entries.iter().any(|entry| entry.path == *destination) {
                    return Ok(entries);
                }
                installed = Some(destination.clone());
                entries.push(copy);
            }
            Self::SetDefault { path } => {
                let index = registered(&entries, &path)?;
                if entries[index].is_default {
                    return Ok(entries);
                }
                for entry in &mut entries {
                    entry.is_default = entry.path == path;
                }
            }
            Self::Remove { path } => {
                let index = registered(&entries, &path)?;
                entries.remove(index);
            }
        }
        publish_inventory(directory, &mut entries).inspect_err(|_| {
            if let Some(copy) = installed {
                drop(fs::remove_file(copy));
            }
        })?;
        Ok(entries)
    }
}

fn copy_program(directory: &Path, path: &Path) -> io::Result<EngineEntry> {
    let source = entry(executable(path)?, directory)?;
    let folder = directory.canonicalize()?.join("engines");
    fs::create_dir_all(&folder)?;
    if folder.canonicalize()? != folder {
        return Err(io::Error::other(
            "The folder for installed engines is a link to another place. Replace it with a normal folder.",
        ));
    }
    let copy = entry(folder.join(&source.name), directory)?;
    let destination = &copy.path;
    let mut input = File::open(source.path)?;
    let mut output = File::create_new(destination).map_err(|error| {
                    if error.kind() == ErrorKind::AlreadyExists {
                        io::Error::new(
                            ErrorKind::AlreadyExists,
                            format!(
                                "An engine already exists at {}. Use Add engine… to link it or rename the new file.",
                                destination.display()
                            ),
                        )
                    } else {
                        error
                    }
                })?;
    let copied = (|| {
        io::copy(&mut input, &mut output)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = input.metadata()?.permissions().mode() & 0o777;
            output.set_permissions(fs::Permissions::from_mode(mode))?;
        }
        output.sync_all()
    })();
    drop(output);
    copied.inspect_err(|_| drop(fs::remove_file(destination)))?;
    Ok(copy)
}

fn registered_project(
    directory: &Path,
    entries: &[EngineEntry],
    project: CatalogEngine,
) -> Option<usize> {
    entries
        .iter()
        .position(|old| engine_catalog::managed(directory, &old.path) == Some(project))
}

pub(super) fn register_release(
    directory: &Path,
    path: &Path,
    engine: CatalogEngine,
    identity: Identity,
) -> io::Result<Vec<EngineEntry>> {
    let _lock = lock_collection(directory, "engines.lock")?;
    let mut entries = read(directory)?;
    let mut release = entry(path.to_owned(), directory)?;
    release.test = Some(Ok(identity).into());
    if let Some(index) = registered_project(directory, &entries, engine) {
        let old = &entries[index].path;
        if old != path {
            let mut settings = read_settings(directory)?;
            if let Some(values) = settings.get(old).cloned()
                && !settings.contains_key(path)
            {
                settings.insert(path.to_owned(), values);
                publish_collection(&directory.join("engine-settings.json"), &settings)?;
            }
        }
        let count = entries.len();
        let same = old == path;
        entries.retain(|entry| {
            let replaced = engine_catalog::managed(directory, &entry.path) == Some(engine);
            if replaced && entry.is_default {
                release.is_default = true;
            }
            !replaced
        });
        entries.insert(index, release);
        if same && entries.len() == count {
            return Ok(entries);
        }
    } else {
        entries.push(release);
    }
    publish_inventory(directory, &mut entries)?;
    Ok(entries)
}

fn read_settings(directory: &Path) -> io::Result<BTreeMap<PathBuf, Overrides>> {
    read_list(
        &directory.join("engine-settings.json"),
        "engine settings",
        "Restore the file from a backup or move it aside to use the engine defaults.",
        |bytes| Ok(serde_json::from_slice(bytes)?),
    )
}

fn settings(
    directory: &Path,
    mut entries: Vec<EngineEntry>,
    path: &Path,
    requested: Option<Overrides>,
) -> io::Result<Vec<EngineEntry>> {
    registered(&entries, path)?;
    engine_catalog::check_launch(directory, path)?;
    let mut options = zobrist_engine::engine_options(&executable(path)?)?;
    if let Some(network) = engine_catalog::network(path)
        && let Some(weights) = options
            .iter_mut()
            .find(|option| option.name.eq_ignore_ascii_case("WeightsFile"))
    {
        weights.initial = network;
    }
    // Keep a slow handshake outside the catalog lock. Removal may have won the race.
    let _lock = if let Some(values) = &requested {
        zobrist_engine::validate_options(&options, values)?;
        let lock = lock_collection(directory, "engines.lock")?;
        entries = read(directory)?;
        Some(lock)
    } else {
        None
    };
    let index = registered(&entries, path)?;
    let mut catalog = read_settings(directory)?;
    let saving = requested.is_some();
    let values = requested
        .or_else(|| catalog.remove(path))
        .unwrap_or_default();
    let computer = this_computer();
    let comfortable = Comfortable {
        threads: computer.processors,
        hash: computer.memory,
    };
    let (settings, overrides) =
        EngineOption::with_values(options, &values, Some(computer.share), comfortable);
    if saving {
        if overrides.is_empty() {
            catalog.remove(path);
        } else {
            catalog.insert(path.to_owned(), overrides);
        }
        publish_collection(&directory.join("engine-settings.json"), &catalog)?;
    }
    entries[index].settings = Some(settings);
    Ok(entries)
}

pub(super) fn registered(entries: &[EngineEntry], path: &Path) -> io::Result<usize> {
    entries
        .iter()
        .position(|entry| entry.path == path)
        .ok_or_else(|| io::Error::new(ErrorKind::NotFound, "This engine is no longer registered."))
}

fn executable(selected: &Path) -> io::Result<PathBuf> {
    if cfg!(mobile) {
        return Ok(selected.to_owned());
    }
    let unavailable = || io::Error::new(ErrorKind::InvalidInput, "Engine file is unavailable.");
    if !selected.is_absolute() {
        return Err(unavailable());
    }
    let path = selected.canonicalize().map_err(|_| unavailable())?;
    let metadata = path.metadata().map_err(|_| unavailable())?;
    if !metadata.is_file() {
        return Err(unavailable());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        if metadata.permissions().mode() & 0o111 == 0 {
            return Err(unavailable());
        }
    }
    #[cfg(windows)]
    if !path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            ["exe", "com", "cmd", "bat"]
                .iter()
                .any(|suffix| extension.eq_ignore_ascii_case(suffix))
        })
    {
        return Err(unavailable());
    }
    Ok(path)
}

fn entry(path: PathBuf, directory: &Path) -> io::Result<EngineEntry> {
    if path.is_absolute()
        && path.to_str().is_some()
        && let Some(name) = path.file_name().and_then(|name| name.to_str())
    {
        return Ok(EngineEntry {
            name: name.to_owned(),
            is_default: false,
            installed: engine_catalog::managed(directory, &path).is_some()
                || directory
                    .join("engines")
                    .canonicalize()
                    .is_ok_and(|folder| path.parent() == Some(&folder)),
            test: None,
            settings: None,
            path,
        });
    }
    Err(io::Error::new(
        ErrorKind::InvalidData,
        "Invalid path in the engine inventory.",
    ))
}

/// The one engine of a phone. It is a part of the app, so its name stands in for a path.
fn built_in() -> EngineEntry {
    const NAME: &str = "Stockfish 19";
    EngineEntry {
        name: NAME.to_owned(),
        path: NAME.into(),
        installed: true,
        is_default: true,
        test: None,
        settings: None,
    }
}

// Keep the legacy array whenever it can represent both order and selection.
#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum Inventory<P> {
    Paths(Vec<P>),
    Selected { paths: Vec<P>, default: P },
}

fn publish_inventory(directory: &Path, entries: &mut [EngineEntry]) -> io::Result<()> {
    if !entries.iter().any(|entry| entry.is_default)
        && let Some(first) = entries.first_mut()
    {
        first.is_default = true;
    }
    let paths = entries.iter().map(|entry| &entry.path).collect();
    let inventory = match entries.iter().skip(1).find(|entry| entry.is_default) {
        Some(entry) => Inventory::Selected {
            paths,
            default: &entry.path,
        },
        None => Inventory::Paths(paths),
    };
    publish_collection(&directory.join("engines.json"), &inventory)
}

fn read(directory: &Path) -> io::Result<Vec<EngineEntry>> {
    if cfg!(mobile) {
        return Ok(vec![built_in()]);
    }
    read_list(
        &directory.join("engines.json"),
        "the engine list",
        &list_recovery("engine programs", "Engines"),
        |bytes| {
            let (paths, selected) = match serde_json::from_slice::<Inventory<PathBuf>>(bytes)? {
                Inventory::Paths(paths) => (paths, None),
                Inventory::Selected { paths, default } => (paths, Some(default)),
            };
            let mut distinct = HashSet::new();
            if paths.iter().any(|path| !distinct.insert(path)) {
                return Err(io::Error::new(
                    ErrorKind::InvalidData,
                    "Duplicate path in the engine inventory.",
                ));
            }
            let mut entries = paths
                .into_iter()
                .map(|path| entry(path, directory))
                .collect::<io::Result<Vec<_>>>()?;
            if let Some(path) = selected {
                let index = registered(&entries, &path)?;
                entries[index].is_default = true;
            } else if let Some(first) = entries.first_mut() {
                first.is_default = true;
            }
            Ok(entries)
        },
    )
}

// Tests that start a program hold this. On Unix, a program that another test starts while an
// engine file is being written can inherit the writable descriptor until exec and make the
// engine temporarily unexecutable.
#[cfg(test)]
pub(super) static ENGINE_START: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
mod tests {
    use std::{env, fs, process, thread};

    use serde_json::json;

    use super::*;

    fn fixture(directory: &Path, name: &str) -> io::Result<PathBuf> {
        fs::create_dir_all(directory)?;
        let file = directory
            .join(name)
            .with_extension(env::consts::EXE_EXTENSION);
        fs::write(&file, [])?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o700))?;
        }
        file.canonicalize()
    }

    #[test]
    fn existing_inventory_paths_resolve_saved_values_without_rewriting_the_list() -> io::Result<()>
    {
        let directory = env::temp_dir().join(format!("zobrist-engine-upgrade-{}", process::id()));
        fs::create_dir_all(&directory)?;
        let program = directory
            .join("engine")
            .with_extension(env::consts::EXE_EXTENSION);
        fs::write(&program, [])?;
        let inventory = directory.join("engines.json");
        let original = serde_json::to_vec_pretty(&[&program])?;
        fs::write(&inventory, &original)?;
        assert_eq!(
            program_to_start(&directory, None)?,
            (program.clone(), BTreeMap::new())
        );

        let catalog = directory.join("engine-settings.json");
        fs::write(
            &catalog,
            serde_json::to_vec(&json!({program.to_str().unwrap():{"Hash":"64"}}))?,
        )?;
        assert_eq!(
            program_to_start(&directory, None)?,
            (
                program.clone(),
                BTreeMap::from([("Hash".to_owned(), "64".to_owned())])
            )
        );
        fs::write(&catalog, b"{")?;
        assert!(
            program_to_start(&directory, None)
                .unwrap_err()
                .to_string()
                .contains("engine-settings.json")
        );
        assert_eq!(EngineAction::List.apply(&directory)?[0].path, program);
        assert_eq!(fs::read(&inventory)?, original);
        assert_eq!(fs::read(&catalog)?, b"{");
        fs::remove_dir_all(directory)
    }

    #[test]
    fn engines_get_the_tablebase_folder_unless_the_player_set_their_own() -> io::Result<()> {
        let work = env::temp_dir().join(format!("zobrist-engine-tables-{}", process::id()));
        let program = fixture(&work, "stockfish")?;
        fs::write(work.join("engines.json"), serde_json::to_vec(&[&program])?)?;
        let tables = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/syzygy");
        fs::write(
            work.join("tablebase-folder.json"),
            serde_json::to_vec(&tables)?,
        )?;
        assert_eq!(
            program_to_start(&work, None)?.1,
            BTreeMap::from([("SyzygyPath".to_owned(), tables.to_str().unwrap().to_owned())])
        );
        // An empty value is the player's choice to go without tables.
        for own in ["/other/tables", ""] {
            fs::write(
                work.join("engine-settings.json"),
                serde_json::to_vec(&json!({program.to_str().unwrap():{"syzygypath":own}}))?,
            )?;
            assert_eq!(
                program_to_start(&work, None)?.1,
                BTreeMap::from([("syzygypath".to_owned(), own.to_owned())])
            );
        }
        fs::remove_dir_all(work)
    }

    #[test]
    fn choosing_the_default_preserves_legacy_order_and_falls_back_on_removal() -> io::Result<()> {
        let work = env::temp_dir().join(format!("zobrist-engine-default-{}", process::id()));
        let first = fixture(&work, "stockfish")?;
        let second = fixture(&work, "lc0")?;
        let third = fixture(&work, "other")?;
        let inventory = work.join("engines.json");
        let original = serde_json::to_vec_pretty(&[&first, &second, &third])?;
        fs::write(&inventory, &original)?;
        assert_eq!(program_to_start(&work, None)?.0, first);
        assert_eq!(fs::read(&inventory)?, original);

        for selected in [&second, &third, &first, &second] {
            let entries = EngineAction::SetDefault {
                path: selected.clone(),
            }
            .apply(&work)?;
            assert_eq!(
                entries.iter().map(|entry| &entry.path).collect::<Vec<_>>(),
                [&first, &second, &third]
            );
            assert_eq!(EngineAction::List.apply(&work)?, entries);
            assert_eq!(&program_to_start(&work, None)?.0, selected);
        }
        let saved = fs::read(&inventory)?;
        fs::create_dir(work.join("engines.tmp"))?;
        assert!(
            EngineAction::SetDefault {
                path: first.clone()
            }
            .apply(&work)
            .is_err()
        );
        assert_eq!(fs::read(&inventory)?, saved);
        assert_eq!(program_to_start(&work, None)?.0, second);
        fs::remove_dir(work.join("engines.tmp"))?;
        EngineAction::Remove { path: first }.apply(&work)?;
        assert_eq!(program_to_start(&work, None)?.0, second);
        EngineAction::Remove {
            path: second.clone(),
        }
        .apply(&work)?;
        assert_eq!(program_to_start(&work, None)?.0, third);
        EngineAction::Register { path: second }.apply(&work)?;
        assert_eq!(program_to_start(&work, None)?.0, third);
        fs::remove_dir_all(work)
    }

    #[test]
    fn settings_cannot_run_an_unregistered_program_or_change_the_inventory() -> io::Result<()> {
        let work = env::temp_dir().join(format!("zobrist-engine-unregistered-{}", process::id()));
        let path = fixture(&work, "other")?;
        for request in [
            json!({"type":"Settings", "path":path}),
            json!({"type":"SaveSettings", "path":path, "values":{"Hash":"32"}}),
        ] {
            let action: EngineAction = serde_json::from_value(request)?;
            assert_eq!(action.apply(&work).unwrap_err().kind(), ErrorKind::NotFound);
        }
        assert!(!work.join("engines.json").exists());
        assert!(!work.join("engine-settings.json").exists());
        fs::remove_dir_all(work)
    }

    #[test]
    fn remembers_two_programs_with_the_same_name_across_concurrent_registrations() -> io::Result<()>
    {
        let work = env::temp_dir().join(format!("zobrist-engine-list-{}", process::id()));
        let data = work.join("data");
        let first = fixture(&work.join("one"), "sample")?;
        let second = fixture(&work.join("two"), "sample")?;
        thread::scope(|scope| -> io::Result<()> {
            let request = EngineAction::Register {
                path: first.clone(),
            };
            let registering = scope.spawn(|| request.apply(&data));
            EngineAction::Register {
                path: second.clone(),
            }
            .apply(&data)?;
            registering.join().unwrap()?;
            Ok(())
        })?;
        let original: Vec<PathBuf> = serde_json::from_slice(&fs::read(data.join("engines.json"))?)?;
        let mut paths = original.clone();
        paths.sort();
        assert_eq!(paths, [first.clone(), second.clone()]);
        EngineAction::SetDefault {
            path: second.clone(),
        }
        .apply(&data)?;
        #[cfg(unix)]
        {
            let alias = work.join("alias");
            std::os::unix::fs::symlink(&first, &alias)?;
            EngineAction::Register { path: alias }.apply(&data)?;
        }
        let name = first.file_name().unwrap().to_str().unwrap();
        let expected = json!([
            {"name":name, "path":original[0], "installed":false, "is_default":original[0] == second},
            {"name":name, "path":original[1], "installed":false, "is_default":original[1] == second}
        ]);
        assert_eq!(program_to_start(&data, None)?.0, second);
        assert_eq!(json!(EngineAction::List.apply(&data)?), expected);
        fs::remove_file(&second)?;
        assert_eq!(json!(EngineAction::List.apply(&data)?), expected);
        let remaining = EngineAction::Remove { path: second }.apply(&data)?;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].path, first);
        fs::remove_dir_all(work)
    }

    #[test]
    fn installation_never_replaces_a_copy_or_publishes_a_failed_write() -> io::Result<()> {
        let work = env::temp_dir().join(format!("zobrist-engine-collision-{}", process::id()));
        let data = work.join("data");
        let source = fixture(&work, "engine")?;
        fs::write(&source, b"first program")?;
        let install = || {
            EngineAction::Install {
                path: source.clone(),
            }
            .apply(&data)
        };
        let entries = install()?;
        fs::write(&source, b"second program")?;
        assert_eq!(install().unwrap_err().kind(), ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&entries[0].path)?, b"first program");
        assert_eq!(fs::read(&source)?, b"second program");
        assert_eq!(EngineAction::List.apply(&data)?, entries);
        let other = fixture(&work, "other")?;
        fs::create_dir(data.join("engines.tmp"))?;
        assert!(
            EngineAction::Install {
                path: other.clone()
            }
            .apply(&data)
            .is_err()
        );
        assert!(
            !data
                .join("engines")
                .join(other.file_name().unwrap())
                .exists()
        );
        assert_eq!(EngineAction::List.apply(&data)?, entries);
        assert_eq!(
            EngineAction::Test { path: other }
                .apply(&data)
                .unwrap_err()
                .kind(),
            ErrorKind::NotFound
        );
        fs::remove_dir_all(work)
    }

    #[test]
    fn a_non_uci_executable_reports_failure_without_changing_the_list() -> io::Result<()> {
        let _starting = ENGINE_START
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let work = env::temp_dir().join(format!("zobrist-engine-non-uci-{}", process::id()));
        let data = work.join("data");
        let path = fixture(&work, "invalid")?;
        let entries = EngineAction::Register { path: path.clone() }.apply(&data)?;
        let tested = EngineAction::Test { path }.apply(&data)?;
        assert!(
            matches!(&tested[0].test, Some(EngineTest::Failed { message }) if !message.is_empty())
        );
        assert_eq!(EngineAction::List.apply(&data)?, entries);
        fs::remove_dir_all(work)
    }

    #[test]
    fn an_unavailable_file_or_a_failed_save_preserves_the_default() -> io::Result<()> {
        let work = env::temp_dir().join(format!("zobrist-engine-write-{}", process::id()));
        let data = work.join("data");
        let first = fixture(&work, "sample-a")?;
        let second = fixture(&work, "sample-b")?;
        let expected = EngineAction::Register { path: first }.apply(&data)?;
        let missing = EngineAction::Register {
            path: work.join("missing"),
        };
        assert_eq!(
            missing.apply(&data).unwrap_err().to_string(),
            "Engine file is unavailable."
        );
        fs::create_dir(data.join("engines.tmp"))?;
        assert!(
            EngineAction::Register { path: second }
                .apply(&data)
                .is_err()
        );
        assert_eq!(EngineAction::List.apply(&data)?, expected);
        fs::remove_dir_all(work)
    }
}
