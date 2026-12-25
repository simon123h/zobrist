//! Personal library labels, saved game filters and nondestructive collection operations.
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io;
use std::num::NonZeroU64;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use shakmaty::Color;
use ts_rs::TS;
use zobrist_core::game::Game;
use zobrist_store::{
    AddedGames, Database, GameKey, ImportError, PendingWrite, PgnBatch, append_database_game,
    compose_collection, import_pgn_export_for_task, read_pgn_game,
};

use crate::ipc::DatabaseGame;
use crate::ipc::file_collection::new_database_name;
use crate::ipc::local_library::{self, LibraryFolder, plain};

use super::selection::save_new;
use super::{
    CatalogEdit, DatabaseGameQuery, Response, RunningWrite, database_error, file_name,
    lock_collection, open_database, open_source, paths, publish_collection, read_list,
};

/// One thing that the player uses a collection for. Earlier versions know one use of each
/// collection and get the first in this order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize, TS)]
enum CollectionUse {
    WhiteRepertoire,
    BlackRepertoire,
    MyGames,
    Reference,
    Correspondence,
    Training,
}

#[derive(Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
struct SavedSearch {
    name: String,
    query: DatabaseGameQuery,
}

/// The user's personal view of a collection. The database file stays unchanged.
#[derive(Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
pub struct CollectionCard {
    title: String,
    uses: BTreeSet<CollectionUse>,
    favorite: bool,
    searches: Vec<SavedSearch>,
}

impl CollectionCard {
    /// Without a title Files shows the file name.
    fn untitled(uses: impl Into<BTreeSet<CollectionUse>>) -> Self {
        Self {
            title: String::new(),
            uses: uses.into(),
            favorite: false,
            searches: Vec::new(),
        }
    }

    pub(super) fn training() -> Self {
        Self::untitled([CollectionUse::Training])
    }

    pub(in crate::ipc) fn reference(title: String) -> Self {
        Self {
            title,
            ..Self::untitled([CollectionUse::Reference])
        }
    }

    /// The sides whose moves the player prepares in this collection.
    pub(in crate::ipc) fn repertoire_sides(&self) -> &'static [Color] {
        let prepares = |side| self.uses.contains(&side);
        match (
            prepares(CollectionUse::WhiteRepertoire),
            prepares(CollectionUse::BlackRepertoire),
        ) {
            (true, true) => &[Color::White, Color::Black],
            (true, false) => &[Color::White],
            (false, true) => &[Color::Black],
            (false, false) => &[],
        }
    }
}

type Cards = BTreeMap<PathBuf, CollectionCard>;

/// The use of a collection for the versions that know only one.
#[derive(Clone, Copy, Deserialize, Serialize)]
enum SavedRole {
    General,
    #[serde(untagged)]
    Use(CollectionUse),
}

/// How `library.json` holds the uses of a card. Earlier versions refuse the whole list over a
/// role they do not know. They skip an unknown field, so further uses stand beside the role.
#[derive(Deserialize, Serialize)]
struct SavedUses {
    role: SavedRole,
    /// A repertoire for both colors, saved as one for White.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    both_colors: bool,
    /// Every use, where the two fields above cannot name them all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    uses: Option<BTreeSet<CollectionUse>>,
}

impl From<&BTreeSet<CollectionUse>> for SavedUses {
    fn from(uses: &BTreeSet<CollectionUse>) -> Self {
        let mut saved = Self {
            role: uses
                .first()
                .map_or(SavedRole::General, |&first| SavedRole::Use(first)),
            both_colors: uses.contains(&CollectionUse::WhiteRepertoire)
                && uses.contains(&CollectionUse::BlackRepertoire),
            uses: None,
        };
        if saved.read() != *uses {
            saved.uses = Some(uses.clone());
        }
        saved
    }
}

impl SavedUses {
    fn read(&self) -> BTreeSet<CollectionUse> {
        if let Some(uses) = &self.uses {
            return uses.clone();
        }
        match self.role {
            SavedRole::General => BTreeSet::new(),
            SavedRole::Use(CollectionUse::WhiteRepertoire) if self.both_colors => [
                CollectionUse::WhiteRepertoire,
                CollectionUse::BlackRepertoire,
            ]
            .into(),
            SavedRole::Use(only) => [only].into(),
        }
    }
}

/// A card as `library.json` holds it.
#[derive(Serialize)]
struct SavedCard<'card> {
    title: &'card str,
    #[serde(flatten)]
    uses: SavedUses,
    favorite: bool,
    searches: &'card [SavedSearch],
}

#[derive(Deserialize)]
struct ReadCard {
    title: String,
    #[serde(flatten)]
    uses: SavedUses,
    favorite: bool,
    searches: Vec<SavedSearch>,
}

/// Populate the dedicated demo profile while its startup lock is held.
pub fn prepare_demo(directory: &Path, samples: &Path) -> io::Result<()> {
    if directory.file_name() != Some("io.github.echo8134.zobrist-demo".as_ref())
        || plain(&directory.join(local_library::FOLDER), false)?
    {
        return Ok(());
    }
    let root = directory.join("Library");
    let databases = root.join("Databases");
    for folder in [&root, &databases] {
        if !plain(folder, true)? {
            fs::create_dir(folder)?;
        }
    }

    let _lock = lock_collection(directory, "databases.lock")?;
    let catalog = directory.join("databases.json");
    let mut registered = paths(&catalog)?;
    let mut cards = read(directory)?;
    for (stem, title, usage) in [
        ("my-games", "My games", CollectionUse::MyGames),
        (
            "repertoire-white",
            "Caro-Kann Advance",
            CollectionUse::WhiteRepertoire,
        ),
        ("repertoire-black", "Alapin", CollectionUse::BlackRepertoire),
        ("reference", "Reference", CollectionUse::Reference),
        (
            "correspondence",
            "Correspondence",
            CollectionUse::Correspondence,
        ),
        ("training", "Training", CollectionUse::Training),
    ] {
        let path = databases.join(format!("{stem}.zobrist"));
        if plain(&path, false)? {
            open_database(&path)?;
        } else {
            let source = samples.join(format!("{stem}.pgn"));
            let bytes = fs::read(&source).map_err(|error| {
                io::Error::new(
                    error.kind(),
                    format!("Could not read {}: {error}", source.display()),
                )
            })?;
            let complete = |left_out: Option<String>| match left_out {
                Some(reason) => Err(io::Error::other(reason)),
                None => Ok(()),
            };
            import_pgn_export_for_task(&bytes, &path, &PendingWrite::default(), complete, || ())
                .map_err(|error| {
                    let (ImportError::Read(error) | ImportError::Create(error)) = error;
                    io::Error::new(
                        error.kind(),
                        format!("Could not import {}: {error}", source.display()),
                    )
                })?;
        }
        registered.insert(path.clone());
        cards.entry(path).or_insert(CollectionCard {
            title: title.to_owned(),
            ..CollectionCard::untitled([usage])
        });
    }
    publish_collection(&catalog, &registered)?;
    publish(directory, &cards)?;
    local_library::choose(directory, Some(&root))
}

/// A label of the player's own. One definition decides for all of its collections
/// whether they appear in My games.
#[derive(Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CollectionTag {
    name: String,
    show_in_my_games: bool,
    collections: BTreeSet<PathBuf>,
}

/// One change to the player's tags.
#[derive(Deserialize, TS)]
pub enum TagEdit {
    /// Define a tag together with its first collections.
    Create(CollectionTag),
    /// Give an existing tag to a collection, or take it away.
    Assign {
        /// The exact name of the tag.
        name: String,
        /// A registered collection.
        path: PathBuf,
        /// Whether the collection has the tag afterwards.
        assigned: bool,
    },
    /// Choose whether the collections of a tag appear in My games.
    Show {
        /// The exact name of the tag.
        name: String,
        /// Whether My games lists the collections of the tag.
        shown: bool,
    },
}

fn tags(directory: &Path) -> io::Result<Vec<CollectionTag>> {
    read_list(
        &directory.join("tags.json"),
        "database tags",
        "Keep the original file and restore your database settings from a backup.",
        |bytes| Ok(serde_json::from_slice(bytes)?),
    )
}

pub(super) fn edit_tags(directory: &Path, edit: TagEdit) -> io::Result<Response> {
    let _lock = lock_collection(directory, "databases.lock")?;
    let registered = paths(&directory.join("databases.json"))?;
    let listed = |path: &PathBuf| {
        if registered.contains(path) {
            Ok(())
        } else {
            Err(io::Error::other(
                "This database is no longer listed in Files.",
            ))
        }
    };
    let mut tags = tags(directory)?;
    let missing = || io::Error::other("This tag no longer exists.");
    match edit {
        TagEdit::Create(mut tag) => {
            let name = std::mem::take(&mut tag.name);
            name.trim().clone_into(&mut tag.name);
            if tag.name.is_empty()
                || tag.name.chars().count() > 64
                || tag.name.chars().any(char::is_control)
            {
                return Err(io::Error::other("Give the tag a short single-line name."));
            }
            let folded = tag.name.to_lowercase();
            if let Some(existing) = tags.iter().find(|tag| tag.name.to_lowercase() == folded) {
                return Err(io::Error::other(format!(
                    "A tag named “{}” already exists. Assign that tag instead.",
                    existing.name
                )));
            }
            if tag.collections.is_empty() {
                return Err(io::Error::other("Choose a database for the tag."));
            }
            tag.collections.iter().try_for_each(listed)?;
            tags.push(tag);
            tags.sort_by_cached_key(|tag| tag.name.to_lowercase());
        }
        TagEdit::Assign {
            name,
            path,
            assigned,
        } => {
            let tag = tags
                .iter_mut()
                .find(|tag| tag.name == name)
                .ok_or_else(missing)?;
            if assigned {
                listed(&path)?;
                tag.collections.insert(path);
            } else {
                tag.collections.remove(&path);
            }
            // A tag lives as long as a collection has it, so no list of unused tags builds up.
            tags.retain(|tag| !tag.collections.is_empty());
        }
        TagEdit::Show { name, shown } => {
            tags.iter_mut()
                .find(|tag| tag.name == name)
                .ok_or_else(missing)?
                .show_in_my_games = shown;
        }
    }
    publish_collection(&directory.join("tags.json"), &tags)?;
    Ok(Response::EditCollectionTags { tags })
}

/// What sets the collections of one chess site apart from those of another.
struct OnlineSource {
    provider: &'static str,
    list: &'static str,
    game: GameKey,
}

const LICHESS: OnlineSource = OnlineSource {
    provider: "Lichess",
    list: "lichess-collections.json",
    game: zobrist_online::LICHESS_GAME,
};

const CHESS_COM: OnlineSource = OnlineSource {
    provider: "Chess.com",
    list: "chess-com-collections.json",
    game: zobrist_online::CHESS_COM_GAME,
};

#[derive(Deserialize, Serialize)]
struct OnlineCollection {
    path: PathBuf,
    identity: [u64; 2],
    games: u64,
    digest: [u8; 32],
    registering: bool,
}

// An ordinary board save replaces the file but preserves every existing game in order.
// Copying another database over this file can preserve its number but change its games.
fn game_prefix(database: &mut Database, games: u64) -> io::Result<[u8; 32]> {
    let mut digest = Sha256::new();
    let mut bytes = Vec::new();
    let mut records = database.games().map_err(database_error)?;
    for _ in 0..games {
        let game = records
            .next()
            .ok_or(io::ErrorKind::UnexpectedEof)?
            .map_err(database_error)?;
        bytes.clear();
        zobrist_core::pgn::write_game(&game, &mut bytes)?;
        digest.update(bytes.len().to_le_bytes());
        digest.update(&bytes);
    }
    Ok(digest.finalize().into())
}

impl OnlineCollection {
    fn prepared(path: &Path, database: &mut Database, registering: bool) -> io::Result<Self> {
        let games = database.game_count();
        Ok(Self {
            path: path.to_owned(),
            identity: database.file_identity()?,
            games,
            digest: game_prefix(database, games)?,
            registering,
        })
    }

    fn current(&self) -> io::Result<Option<[u64; 2]>> {
        let mut database = match open_database(&self.path) {
            Ok(database) => database,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::InvalidData
                ) =>
            {
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        let identity = database.file_identity()?;
        if self.games == 0
            || database.game_count() < self.games
            || (identity != self.identity && self.registering)
            || game_prefix(&mut database, self.games)? != self.digest
        {
            return Ok(None);
        }
        Ok(Some(identity))
    }

    fn register(&self, directory: &Path, registered: &mut BTreeSet<PathBuf>) -> io::Result<()> {
        let mut cards = read(directory)?;
        cards
            .entry(self.path.clone())
            .or_insert_with(|| CollectionCard::untitled([]))
            .uses
            .insert(CollectionUse::MyGames);
        publish(directory, &cards)?;
        if registered.insert(self.path.clone()) {
            publish_collection(&directory.join("databases.json"), registered)?;
        }
        Ok(())
    }
}

/// Adds the new public games of one Lichess account to the collection that belongs to it.
pub(in crate::ipc) fn import_lichess_games(
    directory: &Path,
    account: &str,
    username: &str,
    (from, to): (&str, &str),
    write: &Arc<PendingWrite>,
) -> io::Result<Response> {
    let batch = zobrist_online::player_games_for_import(username, from, to, write)
        .map_err(io::Error::other)?;
    let (path, report) = add_online_games(directory, &LICHESS, account, username, batch)?;
    Ok(Response::ImportLichessGames {
        added: report.added,
        skipped: report.skipped,
        left_out: report.left_out,
        path,
    })
}

/// Adds the public games of one Chess.com month to the collection of that username.
/// No account is linked, so the canonical lowercase username identifies the collection.
pub(in crate::ipc) fn import_chess_com_games(
    directory: &Path,
    username: &str,
    month: &str,
    write: &Arc<PendingWrite>,
) -> io::Result<Response> {
    let batch = zobrist_online::chess_com_games_for_import(username, month, write)?;
    let (path, report) = add_online_games(directory, &CHESS_COM, username, username, batch)?;
    Ok(Response::ImportChessComGames {
        added: report.added,
        skipped: report.skipped,
        left_out: report.left_out,
        path,
    })
}

/// Where a database goes when the player is not asked for a place.
fn own_folder(directory: &Path) -> io::Result<PathBuf> {
    if let Some(folder) = LibraryFolder::Databases.destination(directory) {
        return Ok(folder);
    }
    let folder = directory.join("Databases");
    fs::create_dir_all(&folder)?;
    Ok(folder)
}

pub(super) fn place(directory: &Path, name: &str) -> io::Result<Response> {
    let folder = own_folder(directory)?;
    Ok(Response::PlaceNewDatabase {
        path: folder.join(new_database_name(Some(&folder), name)),
    })
}

/// The first game creates the collection and lists it in Files as My games. A later import
/// requires the same games in the same order. Only an interrupted first registration
/// can be completed without a matching entry in Files.
fn add_online_games(
    directory: &Path,
    source: &OnlineSource,
    account: &str,
    username: &str,
    batch: Option<PgnBatch>,
) -> io::Result<(PathBuf, AddedGames)> {
    let provider = source.provider;
    // Files can remove a registration while the export is in flight.
    let _lock = lock_collection(directory, "databases.lock")?;
    let catalog = directory.join("databases.json");
    let owned_file = directory.join(source.list);
    let mut owned: BTreeMap<String, OnlineCollection> = read_list(
        &owned_file,
        &format!("the list of {provider} databases"),
        "Keep the original file and restore it from a backup.",
        |bytes| Ok(serde_json::from_slice(bytes)?),
    )?;
    let known = owned.remove(account);
    let mut registered = paths(&catalog)?;
    let expected = known
        .as_ref()
        .filter(|entry| registered.contains(&entry.path) || entry.registering)
        .map(OnlineCollection::current)
        .transpose()?
        .flatten();
    let (collection, registering) = if let Some(entry) =
        known.as_ref().filter(|_| expected.is_some())
    {
        (entry.path.clone(), entry.registering)
    } else {
        let folder = own_folder(directory)?;
        let free = (1..100)
            .map(|number| match number {
                1 => folder.join(format!("{provider} {username}.zobrist")),
                _ => folder.join(format!("{provider} {username} {number}.zobrist")),
            })
            .find(|path| {
                let own = known.as_ref().is_some_and(|entry| entry.path == *path);
                (!registered.contains(path) || own)
                    && !owned.values().any(|entry| entry.path == *path)
                    && matches!(fs::symlink_metadata(path), Err(error) if error.kind() == io::ErrorKind::NotFound)
            })
            .ok_or_else(|| {
                io::Error::other(format!(
                    "No free file name for the {provider} database in {}. Move old files named “{provider} {username}” away.",
                    folder.display()
                ))
            })?;
        (free, true)
    };
    let report = match batch {
        Some(batch) => {
            batch.add_new_to_database(&collection, expected, source.game, |prepared| {
                owned.insert(
                    account.to_owned(),
                    OnlineCollection::prepared(&collection, prepared, registering)?,
                );
                // A failed append must leave the previous proof usable.
                if expected.is_none() {
                    publish_collection(&owned_file, &owned)?;
                }
                Ok(())
            })?
        }
        None => AddedGames::default(),
    };
    if report.added == 0
        && let Some(entry) = known
        && expected.is_some()
        && entry.registering
    {
        owned.insert(account.to_owned(), entry);
    }
    if let Some(entry) = owned.get_mut(account) {
        if entry.registering {
            entry.register(directory, &mut registered).map_err(|error| {
                let path = collection.display();
                io::Error::new(error.kind(), format!(
                    "The games were saved at {path}. Import them again to show the file in Files. {error}"
                ))
            })?;
            entry.registering = false;
        }
        publish_collection(&owned_file, &owned)?;
    }
    Ok((collection, report))
}

const REFERENCE_GAMES: &str = "Reference Games.zobrist";

fn reference_games(catalog: &Path) -> io::Result<Option<PathBuf>> {
    Ok(paths(catalog)?
        .into_iter()
        .find(|path| path.file_name() == Some(REFERENCE_GAMES.as_ref()) && path.is_file()))
}

/// How a comment names one of the games in Reference Games.
#[derive(Debug, PartialEq, Eq, Serialize, TS)]
pub struct CitedGame {
    citation: String,
    #[ts(type = "number")]
    number: NonZeroU64,
}

/// The Lichess study whose chapters fill this database. Its first and last game tell, so a
/// collection that merely begins with a chapter is none.
fn study(path: &Path) -> Option<String> {
    // Unlike `open_database` this never converts the file of an earlier version.
    let database = Database::open(path).ok()?;
    let study = |number| {
        let game = database.games_starting_at(number).ok()?.next()?.ok()?;
        zobrist_online::chapter_study(game.tag("ChapterURL")?).map(str::to_owned)
    };
    let last = NonZeroU64::new(database.game_count())?;
    study(NonZeroU64::MIN).filter(|first| study(last).as_ref() == Some(first))
}

pub(super) fn studies(directory: &Path) -> io::Result<Response> {
    let mut found: Vec<_> = paths(&directory.join("databases.json"))?
        .into_iter()
        .filter_map(|path| {
            let study = study(&path)?;
            let saved = fs::metadata(&path).and_then(|file| file.modified()).ok()?;
            Some((saved, study, path))
        })
        .collect();
    // Of several databases with the same study, the one saved last stays.
    found.sort();
    Ok(Response::ListLibraryStudies {
        studies: found
            .into_iter()
            .map(|(_, study, path)| (study, path))
            .collect(),
    })
}

pub(super) fn citations(directory: &Path) -> io::Result<Response> {
    let path = reference_games(&directory.join("databases.json"))?;
    let mut games = Vec::new();
    if let Some(path) = &path {
        let mut database = open_database(path)?;
        let numbers = (1..).filter_map(NonZeroU64::new);
        for (number, game) in numbers.zip(database.games().map_err(database_error)?) {
            let citation = game.map_err(database_error)?.citation();
            if !citation.is_empty() {
                games.push(CitedGame { citation, number });
            }
        }
    }
    Ok(Response::ListCitations { path, games })
}

/// Copies a cited game into the player's collection Reference Games, unless it has the game.
/// The first game creates the collection. Returns its path.
pub(in crate::ipc) fn keep_reference(directory: &Path, game: Game) -> io::Result<PathBuf> {
    let catalog = directory.join("databases.json");
    let path = match reference_games(&catalog)? {
        Some(path) => path,
        None => own_folder(directory)?.join(REFERENCE_GAMES),
    };
    if !path.try_exists()? {
        let card = Some(CollectionCard::reference(String::new()));
        save_new(directory, &[game], &path, card, &PendingWrite::default())?;
        return Ok(path);
    }
    // The player may have removed the collection from Files.
    CatalogEdit::open(directory, &catalog)?.update(|paths| paths.insert(path.clone()))?;
    let mut database = open_database(&path)?;
    for stored in database.games().map_err(database_error)? {
        if stored.map_err(database_error)? == game {
            return Ok(path);
        }
    }
    drop(database);
    match append_database_game(&path, &game)?.sync_error {
        Some(error) => Err(error),
        None => Ok(path),
    }
}

pub(in crate::ipc) fn read(directory: &Path) -> io::Result<Cards> {
    read_list(
        &directory.join("library.json"),
        "database labels and filters",
        "Keep the original file and restore your database settings from a backup.",
        |bytes| {
            let cards: BTreeMap<PathBuf, ReadCard> = serde_json::from_slice(bytes)?;
            Ok(cards
                .into_iter()
                .map(|(path, saved)| {
                    let card = CollectionCard {
                        uses: saved.uses.read(),
                        title: saved.title,
                        favorite: saved.favorite,
                        searches: saved.searches,
                    };
                    (path, card)
                })
                .collect())
        },
    )
}

pub(in crate::ipc) fn publish(directory: &Path, cards: &Cards) -> io::Result<()> {
    let saved: BTreeMap<&PathBuf, SavedCard<'_>> = cards
        .iter()
        .map(|(path, card)| {
            let saved = SavedCard {
                title: &card.title,
                uses: (&card.uses).into(),
                favorite: card.favorite,
                searches: &card.searches,
            };
            (path, saved)
        })
        .collect();
    publish_collection(&directory.join("library.json"), &saved)
}

/// What the Assistant learns about a database in Files.
#[derive(Serialize)]
pub(in crate::ipc) struct DatabaseSetup {
    file: String,
    /// The name that the player gave it in Files. Empty without one.
    title: String,
    used_as: BTreeSet<CollectionUse>,
    favourite: bool,
    /// Absent when the file cannot be opened.
    games: Option<u64>,
}

pub(in crate::ipc) fn setup(directory: &Path) -> io::Result<Vec<DatabaseSetup>> {
    let mut cards = read(directory)?;
    paths(&directory.join("databases.json"))?
        .into_iter()
        .map(|path| {
            let (title, used_as, favourite) = match cards.remove(&path) {
                Some(card) => (card.title, card.uses, card.favorite),
                None => (String::new(), BTreeSet::new(), false),
            };
            Ok(DatabaseSetup {
                file: file_name(&path)?.to_owned(),
                title,
                used_as,
                favourite,
                games: super::listed_games(&path),
            })
        })
        .collect()
}

pub(super) fn list(directory: &Path) -> io::Result<Response> {
    Ok(Response::LibraryCards {
        cards: read(directory)?,
        tags: tags(directory)?,
    })
}

pub(super) fn save(
    directory: &Path,
    path: PathBuf,
    mut card: CollectionCard,
) -> io::Result<Response> {
    file_name(&path)?;
    let title = std::mem::take(&mut card.title);
    title.trim().clone_into(&mut card.title);
    if card.title.len() > 512 || card.title.chars().any(char::is_control) {
        return Err(io::Error::other("Choose a shorter single-line title."));
    }
    let mut names = std::collections::BTreeSet::new();
    for search in &mut card.searches {
        let name = std::mem::take(&mut search.name);
        name.trim().clone_into(&mut search.name);
        if search.name.is_empty()
            || search.name.len() > 256
            || !names.insert(search.name.to_lowercase())
        {
            return Err(io::Error::other("Give each saved search its own name."));
        }
    }
    let _lock = lock_collection(directory, "databases.lock")?;
    if !paths(&directory.join("databases.json"))?.contains(&path) {
        return Err(io::Error::other(
            "This database is no longer listed in Files.",
        ));
    }
    tags(directory)?;
    let mut cards = read(directory)?;
    cards.insert(path, card);
    publish(directory, &cards)?;
    Ok(Response::SaveCollectionCard { cards })
}

pub(super) fn preview(path: &Path, number: NonZeroU64) -> io::Result<Response> {
    let game = open_database(path)?
        .game(number)
        .map_err(database_error)?
        .ok_or_else(|| io::Error::other("This game is no longer available."))?;
    let (game, positions) = DatabaseGame::with_positions(number, game);
    Ok(Response::PreviewDatabaseGame { game, positions })
}

pub(super) fn preview_pgn(path: &Path, number: NonZeroU64) -> io::Result<Response> {
    let game = read_pgn_game(path, number)?
        .ok_or_else(|| io::Error::other("This game is no longer available."))?;
    let (game, positions) = DatabaseGame::with_positions(number, game);
    Ok(Response::PreviewPgnGame { game, positions })
}

pub(super) fn compose(
    directory: &Path,
    sources: &[PathBuf],
    destination: PathBuf,
    backup: bool,
    write: Option<&RunningWrite>,
) -> io::Result<Response> {
    file_name(&destination)?;
    if !destination
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zobrist"))
    {
        return Err(io::Error::other("Choose a new file ending in .zobrist."));
    }
    if backup && sources.len() != 1 {
        return Err(io::Error::other("Choose one database to back up."));
    }
    let catalog = directory.join("databases.json");
    let registered = paths(&catalog)?;
    for source in sources {
        if !registered.contains(source) {
            return Err(io::Error::other(
                "A selected source is no longer listed in Files.",
            ));
        }
    }
    let standalone = PendingWrite::default();
    let task = write.map_or(&standalone, |write| write.permission().as_ref());
    for source in sources {
        // The store reads only the current format.
        open_source(source, usize::MAX).map_err(|error| {
            let path = source.display();
            io::Error::new(error.kind(), format!("Could not read {path}: {error}"))
        })?;
    }
    let games = compose_collection(sources, &destination, task).map_err(|error| {
        if error.kind() == io::ErrorKind::AlreadyExists {
            io::Error::new(error.kind(), "That file already exists. Choose a new name.")
        } else {
            error
        }
    })?;
    let entries = if backup {
        None
    } else {
        Some(
            CatalogEdit::open(directory, &catalog)
                .and_then(|edit| edit.update(|paths| paths.insert(destination.clone())))
                .map_err(|error| {
                    io::Error::new(
                        error.kind(),
                        format!(
                            "Saved {}. Use “Open file…” to register the saved file. {error}",
                            destination.display()
                        ),
                    )
                })?,
        )
    };
    Ok(Response::ComposeDatabase {
        path: destination,
        games,
        entries,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::DatabaseRequest;
    use serde_json::json;
    use std::{env, fs, process};

    #[test]
    fn demo_collections_have_their_uses_and_keep_edits_after_restart() -> io::Result<()> {
        let parent = tempfile::tempdir()?;
        let directory = parent.path().join("io.github.echo8134.zobrist-demo");
        let _lock = crate::ipc::lock_profile(&directory)?;
        let samples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../demo");
        prepare_demo(&directory, &samples)?;
        let databases = directory.join("Library").join("Databases");
        assert_eq!(
            LibraryFolder::Databases.destination(&directory).as_ref(),
            Some(&databases)
        );
        let files = json!(DatabaseRequest::ListDatabases.apply(&directory, None)?);
        let cards = json!(DatabaseRequest::LibraryCards.apply(&directory, None)?);
        assert_eq!(files["entries"].as_array().map(Vec::len), Some(6));
        for (index, (stem, usage, games)) in [
            ("correspondence", "Correspondence", 41),
            ("my-games", "MyGames", 1),
            ("reference", "Reference", 41),
            ("repertoire-black", "BlackRepertoire", 1),
            ("repertoire-white", "WhiteRepertoire", 1),
            ("training", "Training", 101),
        ]
        .into_iter()
        .enumerate()
        {
            let path = databases.join(format!("{stem}.zobrist"));
            assert_eq!(files["entries"][index]["path"], json!(path));
            assert_eq!(
                cards["cards"][path.to_string_lossy().as_ref()]["uses"],
                json!([usage])
            );
            assert_eq!(
                Database::open(&path).map_err(database_error)?.game_count(),
                games
            );
        }

        let path = databases.join("my-games.zobrist");
        let edit: DatabaseRequest = serde_json::from_value(json!({
            "type":"SaveCollectionCard", "path":path,
            "card":{"title":"Club nights","uses":["MyGames"],"favorite":true,"searches":[]}
        }))?;
        edit.apply(&directory, None)?;
        prepare_demo(&directory, &parent.path().join("missing"))?;
        assert_eq!(
            json!(DatabaseRequest::ListDatabases.apply(&directory, None)?),
            files
        );
        let reopened = json!(DatabaseRequest::LibraryCards.apply(&directory, None)?);
        assert_eq!(
            reopened["cards"][path.to_string_lossy().as_ref()]["title"],
            "Club nights"
        );
        Ok(())
    }

    #[test]
    fn citations_name_the_games_of_reference_games() -> io::Result<()> {
        let profile = tempfile::tempdir()?;
        let directory = profile.path();
        let list = || -> io::Result<_> {
            Ok(json!(
                DatabaseRequest::ListCitations.apply(directory, None)?
            ))
        };
        assert_eq!(
            list()?,
            json!({"type": "ListCitations", "path": null, "games": []})
        );
        let source = directory.join("Model.pgn");
        fs::write(
            &source,
            "[White \"Ada\"]\n\n1. e4 *\n\n1. d4 *\n\n[Black \"Ben\"]\n\n*\n",
        )?;
        let mut path = PathBuf::new();
        for number in 1..=3 {
            let game = read_pgn_game(&source, NonZeroU64::new(number).unwrap())?.unwrap();
            path = keep_reference(directory, game)?;
        }
        assert_eq!(
            list()?,
            json!({"type": "ListCitations", "path": path, "games": [
                {"citation": "Ada – ?", "number": 1},
                {"citation": "? – Ben", "number": 3}
            ]})
        );
        Ok(())
    }

    #[test]
    fn earlier_versions_can_read_the_list_with_several_uses() -> io::Result<()> {
        let profile = tempfile::tempdir()?;
        let directory = profile.path();
        let path = directory.join("Lines.zobrist");
        let key = path.to_string_lossy();
        fs::write(directory.join("databases.json"), json!([path]).to_string())?;
        // These versions know the roles below and `both_colors`, and skip `uses`.
        for (uses, saved) in [
            (json!([]), json!({"role":"General"})),
            (json!(["Training"]), json!({"role":"Training"})),
            (
                json!(["WhiteRepertoire", "BlackRepertoire"]),
                json!({"role":"WhiteRepertoire","both_colors":true}),
            ),
            (
                json!(["BlackRepertoire", "MyGames"]),
                json!({"role":"BlackRepertoire","uses":["BlackRepertoire","MyGames"]}),
            ),
            (
                json!(["WhiteRepertoire", "BlackRepertoire", "Reference"]),
                json!({
                    "role":"WhiteRepertoire","both_colors":true,
                    "uses":["WhiteRepertoire","BlackRepertoire","Reference"]
                }),
            ),
        ] {
            let card = json!({"title":"Club","uses":uses,"favorite":true,"searches":[]});
            let save: DatabaseRequest = serde_json::from_value(json!({
                "type":"SaveCollectionCard", "path":path, "card":card
            }))?;
            save.apply(directory, None)?;
            let mut expected = saved;
            for field in ["title", "favorite", "searches"] {
                expected[field] = card[field].clone();
            }
            let list: serde_json::Value =
                serde_json::from_slice(&fs::read(directory.join("library.json"))?)?;
            assert_eq!(list[key.as_ref()], expected);
            let reopened = json!(DatabaseRequest::LibraryCards.apply(directory, None)?);
            assert_eq!(reopened["cards"][key.as_ref()], card);
        }
        Ok(())
    }

    #[test]
    fn an_import_keeps_the_other_uses_of_its_collection() -> io::Result<()> {
        let profile = tempfile::tempdir()?;
        let directory = profile.path();
        let path = directory
            .join("Databases")
            .join("Chess.com rookexample.zobrist");
        let card = json!({"title":"","role":"BlackRepertoire","favorite":true,"searches":[]});
        fs::write(
            directory.join("library.json"),
            json!({ (path.to_string_lossy()): card }).to_string(),
        )?;
        let batch = chess_com_batch(&Arc::default(), &[101])?;
        let (imported, _) = add_online_games(
            directory,
            &CHESS_COM,
            "rookexample",
            "rookexample",
            Some(batch),
        )?;
        assert_eq!(imported, path);
        assert_eq!(
            read(directory)?[&path].uses,
            [CollectionUse::BlackRepertoire, CollectionUse::MyGames].into()
        );
        Ok(())
    }

    #[test]
    fn demo_setup_never_seeds_personal_or_named_test_profiles() -> io::Result<()> {
        let parent = tempfile::tempdir()?;
        for identifier in [
            "io.github.echo8134.zobrist.nightly",
            "io.github.echo8134.zobrist-test.demo.nightly",
        ] {
            let directory = parent.path().join(identifier);
            fs::create_dir(&directory)?;
            prepare_demo(&directory, parent.path())?;
            assert_eq!(fs::read_dir(&directory)?.count(), 0);
        }
        Ok(())
    }

    #[test]
    fn demo_setup_can_resume_after_a_rejected_pgn() -> io::Result<()> {
        let parent = tempfile::tempdir()?;
        let directory = parent.path().join("io.github.echo8134.zobrist-demo");
        let _lock = crate::ipc::lock_profile(&directory)?;
        let samples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../demo");
        fs::copy(
            samples.join("my-games.pgn"),
            parent.path().join("my-games.pgn"),
        )?;
        fs::write(parent.path().join("repertoire-white.pgn"), b"broken")?;
        assert!(prepare_demo(&directory, parent.path()).is_err());
        let databases = directory.join("Library").join("Databases");
        assert!(databases.join("my-games.zobrist").is_file());
        assert!(!databases.join("repertoire-white.zobrist").try_exists()?);
        prepare_demo(&directory, &samples)?;
        assert_eq!(paths(&directory.join("databases.json"))?.len(), 6);
        Ok(())
    }

    fn chess_com_batch(write: &Arc<PendingWrite>, ids: &[u32]) -> io::Result<PgnBatch> {
        let mut batch = PgnBatch::for_task(write)?;
        for id in ids {
            batch.push(&format!(
                "[Site \"Chess.com\"]\n[White \"rookexample\"]\n[Black \"Cedar\"]\n[Result \"1-0\"]\n[Link \"https://www.chess.com/game/live/{id}\"]\n\n1. e4 e5 1-0\n"
            ))?;
        }
        Ok(batch)
    }

    #[test]
    fn a_chess_com_collection_gains_only_new_games_and_never_a_replaced_file() -> io::Result<()> {
        let parent = tempfile::tempdir()?;
        let directory = parent.path();
        let import = |username: &str, ids: &[u32]| {
            let batch = chess_com_batch(&Arc::default(), ids)?;
            add_online_games(directory, &CHESS_COM, username, username, Some(batch))
        };
        let report = |added, skipped| AddedGames {
            added,
            skipped,
            left_out: 0,
        };
        let databases = directory.join("Databases");
        let path = databases.join("Chess.com rookexample.zobrist");

        assert_eq!(
            import("rookexample", &[101, 102])?,
            (path.clone(), report(2, 0))
        );
        assert_eq!(
            import("rookexample", &[101, 102])?,
            (path.clone(), report(0, 2))
        );
        assert_eq!(
            import("rookexample", &[102, 103])?,
            (path.clone(), report(1, 1))
        );
        assert_eq!(
            Database::open(&path).map_err(database_error)?.game_count(),
            3
        );
        assert_eq!(
            paths(&directory.join("databases.json"))?,
            BTreeSet::from([path.clone()])
        );
        assert_eq!(
            read(directory)?[&path].uses,
            [CollectionUse::MyGames].into()
        );
        assert!(directory.join("chess-com-collections.json").try_exists()?);
        assert!(!directory.join("lichess-collections.json").try_exists()?);

        let (other, _) = import("cedar", &[201, 202, 203])?;
        fs::copy(&other, &path)?;
        assert_eq!(
            import("rookexample", &[101])?,
            (
                databases.join("Chess.com rookexample 2.zobrist"),
                report(1, 0)
            )
        );
        assert_eq!(fs::read(&path)?, fs::read(&other)?);
        Ok(())
    }

    #[test]
    fn the_same_name_on_two_sites_has_two_collections() -> io::Result<()> {
        let parent = tempfile::tempdir()?;
        let directory = parent.path();
        let mut lichess = PgnBatch::new()?;
        lichess.push("[GameId \"AbCd1234\"]\n[Result \"1-0\"]\n\n1. e4 e5 1-0\n")?;
        let (lichess, _) = add_online_games(
            directory,
            &LICHESS,
            "rookexample",
            "RookExample",
            Some(lichess),
        )?;
        let saved = fs::read(&lichess)?;
        let (chess_com, _) = add_online_games(
            directory,
            &CHESS_COM,
            "rookexample",
            "rookexample",
            Some(chess_com_batch(&Arc::default(), &[101])?),
        )?;
        let databases = directory.join("Databases");
        assert_eq!(lichess, databases.join("Lichess RookExample.zobrist"));
        assert_eq!(chess_com, databases.join("Chess.com rookexample.zobrist"));
        assert_eq!(fs::read(&lichess)?, saved);
        assert_eq!(
            paths(&directory.join("databases.json"))?,
            BTreeSet::from([chess_com, lichess])
        );
        Ok(())
    }

    #[test]
    fn a_cancelled_chess_com_import_publishes_and_registers_nothing() -> io::Result<()> {
        let parent = tempfile::tempdir()?;
        let directory = parent.path();
        let write = Arc::default();
        let batch = chess_com_batch(&write, &[101])?;
        write.abandon();
        assert_eq!(
            add_online_games(
                directory,
                &CHESS_COM,
                "rookexample",
                "rookexample",
                Some(batch)
            )
            .unwrap_err()
            .kind(),
            io::ErrorKind::Interrupted
        );
        assert_eq!(fs::read_dir(directory.join("Databases"))?.count(), 0);
        for list in [
            "chess-com-collections.json",
            "databases.json",
            "library.json",
        ] {
            assert!(!directory.join(list).try_exists()?);
        }
        Ok(())
    }

    #[test]
    fn library_actions_leave_originals_and_preview_separate_from_boards() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-library-{}", process::id()));
        fs::create_dir(&directory)?;
        let pgn = directory.join("sample.pgn");
        let path = directory.join("Example.zobrist");
        fs::write(
            &pgn,
            "[Event \"A\"]\n[White \"Lasker\"]\n[Black \"Capablanca\"]\n[Date \"1921.01.01\"]\n\n{[%csl Gd5]} 1. e4 (1. d4 d5 {[%cal Yc2c4]}) 1... e5 {Solid. [%csl Re5][%cal Gg1f3]} *\n\n[Event \"B\"]\n[White \"Capablanca\"]\n[Black \"Lasker\"]\n[Date \"1921.01.01\"]\n\n1. d4 *\n",
        )?;
        let ask = |request| -> io::Result<serde_json::Value> {
            let request: DatabaseRequest = serde_json::from_value(request)?;
            Ok(serde_json::to_value(request.apply(&directory, None)?)?)
        };
        ask(json!({"type":"ImportDatabase","source":pgn,"destination":path}))?;
        let bytes = fs::read(&path)?;
        let query = json!({"page":1,"sort":"Number","descending":false,"extra":{"white":"lasker","black":"CapAB","since":1921,"until":1921}});
        let card = json!({"title":"Havana","uses":["Reference"],"favorite":true,"searches":[{"name":"Match","query":query}]});
        ask(json!({"type":"SaveCollectionCard","path":path,"card":card}))?;
        let cards = ask(json!({"type":"LibraryCards"}))?;
        let key = path.to_string_lossy();
        assert_eq!(cards["cards"][key.as_ref()]["title"], "Havana");
        let page = ask(
            json!({"type":"ListDatabaseGames","path":path,"query":cards["cards"][key.as_ref()]["searches"][0]["query"]}),
        )?;
        assert_eq!(page["total"], 1);
        assert_eq!(page["rows"][0]["white"], "Lasker");
        let preview = ask(json!({"type":"PreviewDatabaseGame","path":path,"number":1}))?;
        let notation = &preview["game"]["notation"];
        assert_eq!(notation[1]["commentsAfter"], json!(["Solid."]));
        assert_eq!(notation[0]["variations"][0][1]["text"], "d5");
        assert_eq!(
            preview["positions"],
            json!([
                {"place": [], "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "lastMove": null,
                 "squares": [{"color": "green", "square": "d5"}], "arrows": []},
                {"place": [0], "fen": "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
                 "lastMove": {"from": "e2", "to": "e4"}, "squares": [], "arrows": []},
                {"place": [1], "fen": "rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1",
                 "lastMove": {"from": "d2", "to": "d4"}, "squares": [], "arrows": []},
                {"place": [1, 0], "fen": "rnbqkbnr/ppp1pppp/8/3p4/3P4/8/PPP1PPPP/RNBQKBNR w KQkq - 0 2",
                 "lastMove": {"from": "d7", "to": "d5"}, "squares": [],
                 "arrows": [{"color": "yellow", "from": "c2", "to": "c4"}]},
                {"place": [0, 0], "fen": "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
                 "lastMove": {"from": "e7", "to": "e5"},
                 "squares": [{"color": "red", "square": "e5"}],
                 "arrows": [{"color": "green", "from": "g1", "to": "f3"}]},
            ])
        );
        assert!(ask(json!({"type":"PreviewDatabaseGame","path":path,"number":3})).is_err());
        let from_pgn = ask(json!({"type":"PreviewPgnGame","path":pgn,"number":1}))?;
        assert_eq!(from_pgn["type"], "PreviewPgnGame");
        assert_eq!(from_pgn["game"], preview["game"]);
        assert_eq!(from_pgn["positions"], preview["positions"]);
        assert!(ask(json!({"type":"PreviewPgnGame","path":pgn,"number":3})).is_err());
        let target = directory.join("copy.zobrist");
        let request =
            json!({"type":"ComposeDatabase","sources":[path],"destination":target,"backup":true});
        assert!(ask(request.clone())?["entries"].is_null());
        assert!(ask(request).is_err());
        assert_eq!(fs::read(&target)?, bytes);
        assert_eq!(fs::read(&path)?, bytes);
        assert_eq!(paths(&directory.join("databases.json"))?.len(), 1);
        super::super::open_files::forget(&path);
        fs::remove_dir_all(directory)
    }

    #[test]
    fn one_tag_definition_serves_every_collection_and_leaves_the_cards_alone() -> io::Result<()> {
        let directory = env::temp_dir().join(format!("zobrist-tags-{}", process::id()));
        fs::create_dir(&directory)?;
        let club = directory.join("Club.zobrist");
        let online = directory.join("Online.zobrist");
        let removed = directory.join("Removed.zobrist");
        publish_collection(&directory.join("databases.json"), &json!([club, online]))?;
        let old = json!({ (club.to_string_lossy()): {"title":"Club nights","role":"MyGames","favorite":true,"searches":[]} });
        let listed = json!({ (club.to_string_lossy()): {"title":"Club nights","uses":["MyGames"],"favorite":true,"searches":[]} });
        publish_collection(&directory.join("library.json"), &old)?;
        let cards = fs::read(directory.join("library.json"))?;
        fs::write(directory.join("tags.json"), b"{")?;
        let refuse: DatabaseRequest = serde_json::from_value(json!({
            "type":"SaveCollectionCard","path":club,
            "card":{"title":"","uses":[],"favorite":true,"searches":[]}
        }))?;
        assert!(refuse.apply(&directory, None).is_err());
        assert_eq!(fs::read(directory.join("library.json"))?, cards);
        fs::remove_file(directory.join("tags.json"))?;
        let ask = |request| -> io::Result<serde_json::Value> {
            let request: DatabaseRequest = serde_json::from_value(request)?;
            Ok(serde_json::to_value(request.apply(&directory, None)?)?)
        };
        let edit = |edit| ask(json!({"type":"EditCollectionTags","edit":edit}));
        let refusal = |edit| edit_text(ask(json!({"type":"EditCollectionTags","edit":edit})));
        let create = |name: &str, shown: bool, path: &Path| json!({"Create":{"name":name,"showInMyGames":shown,"collections":[path]}});

        let before = ask(json!({"type":"LibraryCards"}))?;
        assert_eq!(before["tags"], json!([]));
        assert_eq!(before["cards"], listed);

        assert_eq!(
            edit(create(" My Blitz Games ", false, &club))?["tags"],
            json!([{"name":"My Blitz Games","showInMyGames":false,"collections":[club]}])
        );
        assert_eq!(
            refusal(create("my blitz games", true, &online)),
            "A tag named “My Blitz Games” already exists. Assign that tag instead."
        );
        for name in ["", "  ", "two\nlines", &"x".repeat(65)] {
            assert_eq!(
                refusal(create(name, false, &club)),
                "Give the tag a short single-line name."
            );
        }
        assert_eq!(
            refusal(create("Elsewhere", false, &removed)),
            "This database is no longer listed in Files."
        );
        assert_eq!(
            refusal(json!({"Assign":{"name":"My Blitz Games","path":removed,"assigned":true}})),
            "This database is no longer listed in Files."
        );
        edit(json!({"Assign":{"name":"My Blitz Games","path":online,"assigned":true}}))?;
        edit(create("My Rapid Games", true, &online))?;
        assert_eq!(
            edit(json!({"Show":{"name":"My Blitz Games","shown":true}}))?["tags"],
            json!([
                {"name":"My Blitz Games","showInMyGames":true,"collections":[club, online]},
                {"name":"My Rapid Games","showInMyGames":true,"collections":[online]}
            ])
        );
        assert_eq!(
            edit(json!({"Show":{"name":"My Blitz Games","shown":false}}))?["tags"][0]["showInMyGames"],
            false
        );

        let reopened = ask(json!({"type":"LibraryCards"}))?;
        assert_eq!(
            reopened["tags"],
            json!([
                {"name":"My Blitz Games","showInMyGames":false,"collections":[club, online]},
                {"name":"My Rapid Games","showInMyGames":true,"collections":[online]}
            ])
        );
        assert_eq!(reopened["cards"], listed);

        edit(json!({"Assign":{"name":"My Blitz Games","path":club,"assigned":false}}))?;
        assert_eq!(
            edit(json!({"Assign":{"name":"My Blitz Games","path":online,"assigned":false}}))?["tags"],
            json!([{"name":"My Rapid Games","showInMyGames":true,"collections":[online]}])
        );
        assert_eq!(
            refusal(json!({"Show":{"name":"My Blitz Games","shown":true}})),
            "This tag no longer exists."
        );
        assert_eq!(fs::read(directory.join("library.json"))?, cards);
        fs::remove_dir_all(directory)
    }

    fn edit_text(answer: io::Result<serde_json::Value>) -> String {
        answer.map_or_else(|error| error.to_string(), |answer| answer.to_string())
    }
}
