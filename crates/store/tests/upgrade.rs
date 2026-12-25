//! Collections that Zobrist wrote up to version 0.5.0, as the callers that upgrade them see them.

use std::error::Error;
use std::fs::{self, File};
use std::io::{self, Read as _, Seek as _};
use std::num::{NonZeroU64, NonZeroUsize};
use std::path::{Path, PathBuf};
use std::{env, process, thread};

use shakmaty::fen::Fen;
use shakmaty::uci::UciMove;
use shakmaty::{CastlingMode, Chess, EnPassantMode, Outcome, Position as _};
use zobrist_core::game::{AnnotationSymbol, Game, GameBuilder, Line, MainLine, Move, Tag};
use zobrist_store::{
    Database, GameColumn, GameQuery, HeaderRanges, OpenError, PendingWrite, RatedPlayers,
    append_database_game, compose_collection, replace_database_game, upgrade_database,
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const FIXTURE: &[u8] = include_bytes!("fixtures/version-1.zobrist");
/// 130 games with an index.
const VERSION_2: &[u8] = include_bytes!("fixtures/version-2.zobrist");

struct Directory(PathBuf);

impl Directory {
    fn new(test: &str) -> io::Result<Self> {
        let path = env::temp_dir().join(format!("zobrist-upgrade-{test}-{}", process::id()));
        fs::create_dir(&path)?;
        Ok(Self(path))
    }

    fn files(&self) -> io::Result<usize> {
        Ok(fs::read_dir(&self.0)?.count())
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).ok();
    }
}

fn upgrade(path: &Path) -> io::Result<()> {
    let task = PendingWrite::default();
    let result = upgrade_database(path, &task);
    task.finish();
    result
}

fn put_string(output: &mut Vec<u8>, text: &str) {
    output.extend((text.len() as u64).to_le_bytes());
    output.extend(text.as_bytes());
}

fn word(played: Move) -> [u8; 2] {
    let word = match played {
        Move::Null => u16::MAX,
        Move::Legal(played) => {
            let UciMove::Normal {
                from,
                to,
                promotion,
            } = UciMove::from_chess960(played)
            else {
                return [0; 2];
            };
            u16::from(from) | u16::from(to) << 6 | promotion.map_or(0, u16::from) << 12
        }
    };
    word.to_le_bytes()
}

fn put_line(output: &mut Vec<u8>, line: &Line, main: bool) {
    let comments = |output: &mut Vec<u8>, comments: &[String]| {
        for comment in comments {
            output.push(5);
            put_string(output, comment);
        }
    };
    for node in line.nodes() {
        comments(output, node.comments_before());
        output.push(if main { 1 } else { 2 });
        if !main {
            output.extend(word(node.played()));
        }
        for symbol in node.annotation_symbols() {
            output.extend([6, symbol.0]);
        }
        comments(output, node.comments_after());
        for variation in node.variations() {
            output.push(3);
            put_line(output, variation, false);
            output.push(4);
        }
    }
}

/// Writes games as version 0.3.0 did.
fn version_1(games: &[Game]) -> Vec<u8> {
    let mut parts: [Vec<u8>; 7] = Default::default();
    let mut names: Vec<String> = Vec::new();
    let mut values: Vec<String> = Vec::new();
    let index = |known: &mut Vec<String>, part: &mut Vec<u8>, text: &str| {
        let found = known.iter().position(|known| known == text);
        let index = found.unwrap_or_else(|| {
            put_string(part, text);
            known.push(text.to_owned());
            known.len() - 1
        });
        (index as u64).to_le_bytes()
    };
    for game in games {
        let [
            records,
            moves,
            starts,
            name_part,
            value_part,
            tags,
            annotations,
        ] = &mut parts;
        tags.extend((game.tags().len() as u64).to_le_bytes());
        for tag in game.tags() {
            tags.extend(index(&mut names, name_part, &tag.name));
            tags.extend(index(&mut values, value_part, &tag.value));
        }
        let start = game.start_position();
        let chess_960 = start.castles().mode() == CastlingMode::Chess960;
        let set_up = chess_960 || *start != Chess::new();
        if set_up {
            starts.push(u8::from(chess_960));
            let fen = Fen::from_position(start, EnPassantMode::Always);
            put_string(starts, &fen.to_string());
        }
        records.extend((moves.len() as u64 / 2).to_le_bytes());
        let mut count = 0_u64;
        let before = annotations.len();
        if let MainLine::Moves(line) = game.main_line() {
            for node in line.nodes() {
                moves.extend(word(node.played()));
                count += 1;
            }
            if game.counts().comments + game.counts().variations > 0 {
                put_line(annotations, line, true);
                annotations.push(0);
            }
        }
        records.extend(count.to_le_bytes());
        let result = game.result().to_string();
        let results = (0..).zip(["*", "1-0", "0-1", "1/2-1/2"]);
        let annotated = annotations.len() > before;
        records.extend(results.filter_map(|(number, text)| (text == result).then_some(number)));
        records.push(u8::from(set_up) | u8::from(annotated) << 1);
    }
    assemble(&parts)
}

fn assemble(parts: &[Vec<u8>; 7]) -> Vec<u8> {
    let mut bytes = b"ZOBRIST\0\x01\0\0\0".to_vec();
    let length: usize = parts.iter().map(Vec::len).sum();
    bytes.extend((8 + length as u64 + 172).to_le_bytes());
    let mut table = Vec::new();
    for (kind, part) in (1_u32..).zip(parts) {
        table.extend(kind.to_le_bytes());
        table.extend((bytes.len() as u64).to_le_bytes());
        table.extend((part.len() as u64).to_le_bytes());
        table.extend(crc32fast::hash(part).to_le_bytes());
        bytes.extend(part);
    }
    bytes.extend(&table);
    bytes.extend(crc32fast::hash(&table).to_le_bytes());
    bytes
}

fn games() -> Result<Vec<Game>> {
    let castling = "1rk1r3/pppppppp/8/8/8/8/PPPPPPPP/1RK1R3 w EBeb - 0 1".parse::<Fen>()?;
    let passant = "4k3/8/8/3pP3/8/8/8/4K2R w K d6 0 2".parse::<Fen>()?;
    let mut games = Vec::new();
    for number in 0..200 {
        let (start, first) = match number % 5 {
            0 => (
                passant.clone().into_position(CastlingMode::Standard)?,
                "exd6",
            ),
            1 => (
                castling.clone().into_position(CastlingMode::Chess960)?,
                "O-O",
            ),
            _ => (Chess::new(), "e4"),
        };
        let mut tags = vec![Tag {
            name: "White".to_owned(),
            // The longer ones have a length of more than one byte.
            value: format!("Åsa {}", "x".repeat(number)),
        }];
        if number % 3 == 0 {
            tags.push(Tag {
                name: format!("Note{number}"),
                value: "\"\\\r\n".to_owned(),
            });
        }
        let mut game = GameBuilder::new(tags, start);
        game.play(first.parse()?).map_err(|_| "Illegal move")?;
        if number % 4 == 1 {
            game.annotate(AnnotationSymbol(6)).map_err(|_| "No move")?;
            game.comment(format!("Comment {}", "y".repeat(number)));
            game.begin_variation().map_err(|_| "No variation")?;
            game.play_uci(UciMove::Null).map_err(|_| "Illegal move")?;
            game.comment("In the variation".to_owned());
            game.end_variation();
        }
        if number % 7 == 3 {
            game.play_uci(UciMove::Null).map_err(|_| "Illegal move")?;
        }
        let result = ["*", "1-0", "0-1", "1/2-1/2"][number % 4];
        games.push(game.finish(result.parse::<Outcome>()?));
    }
    Ok(games)
}

#[test]
fn an_upgraded_collection_holds_the_same_games_and_can_be_searched() -> Result<()> {
    let directory = Directory::new("same-games")?;
    let path = directory.0.join("games.zobrist");
    let mut games = games()?;
    fs::write(&path, version_1(&games))?;
    assert!(matches!(
        Database::open(&path),
        Err(OpenError::Version {
            found: 1,
            expected: 3
        })
    ));
    upgrade(&path)?;
    let mut database = Database::open(&path)?;
    let read: Vec<_> = database.games()?.collect::<std::result::Result<_, _>>()?;
    assert_eq!(read, games);
    let found = database.search_position(&Chess::new(), None, NonZeroUsize::MIN)?;
    assert_eq!(found.games.total, 120);
    assert_eq!(found.games.rows[0].number, 3);
    assert_eq!(directory.files()?, 1);

    let upgraded = fs::read(&path)?;
    upgrade(&path)?;
    assert!(fs::read(&path)? == upgraded);

    let added = games[3].clone();
    assert_eq!(append_database_game(&path, &added)?.number, 201);
    games.push(added);
    let mut database = Database::open(&path)?;
    let read: Vec<_> = database.games()?.collect::<std::result::Result<_, _>>()?;
    assert_eq!(read, games);
    Ok(())
}

#[test]
fn a_collection_of_version_2_keeps_its_games_and_gets_a_new_index() -> Result<()> {
    let directory = Directory::new("version-2")?;
    let path = directory.0.join("games.zobrist");
    fs::write(&path, VERSION_2)?;
    assert!(matches!(
        Database::open(&path),
        Err(OpenError::Version {
            found: 2,
            expected: 3
        })
    ));
    upgrade(&path)?;
    let mut database = Database::open(&path)?;
    database.verify()?;
    // The file remembers when its games were saved before.
    let saves = database
        .saves()
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let games: Vec<_> = saves.iter().map(|(_, games)| *games).collect();
    assert_eq!(games, [130, 130]);
    let games: Vec<_> = database.games()?.collect::<std::result::Result<_, _>>()?;
    assert_eq!(games.len(), 130);
    assert_eq!(games[3].tag("White"), Some("Gamma, C"));
    assert_eq!(games[3].tag("BlackElo"), Some("2497"));
    let found = database.search_position(&Chess::new(), None, NonZeroUsize::MIN)?;
    assert_eq!(found.games.total, 130);
    let query = GameQuery {
        players: vec!["asa".to_owned()],
        ranges: HeaderRanges {
            ratings: Some((RatedPlayers::Both, 2380..=2420)),
            codes: None,
        },
        sort: GameColumn::White,
        ..GameQuery::default()
    };
    let list = database.query(&query, Some(NonZeroUsize::MIN))?;
    let numbers: Vec<_> = list.rows.iter().map(|row| row.number).collect();
    assert_eq!((list.total, numbers), (6, vec![86, 102, 118, 88, 104, 120]));
    assert_eq!(directory.files()?, 1);
    Ok(())
}

#[test]
fn a_damaged_file_of_version_2_stays_as_it_is() -> Result<()> {
    let directory = Directory::new("damaged-2")?;
    let path = directory.0.join("games.zobrist");
    // Behind the header lie the games, up to the index.
    for offset in (8..2000).step_by(7) {
        let mut bytes = VERSION_2.to_vec();
        bytes[offset] ^= 0x40;
        fs::write(&path, &bytes)?;
        assert!(upgrade(&path).is_err(), "changed byte {offset}");
        assert!(fs::read(&path)? == bytes, "changed byte {offset}");
    }
    assert_eq!(directory.files()?, 1);
    Ok(())
}

#[test]
fn a_collection_that_takes_several_segments_can_be_upgraded() -> Result<()> {
    let directory = Directory::new("segments")?;
    let path = directory.0.join("games.zobrist");
    // The comments fill the first segment, and the tag values that follow go into the next.
    let mut games = games()?;
    for number in 0..2 {
        let tags = vec![Tag {
            name: "White".to_owned(),
            value: format!("Commentator {number}"),
        }];
        let mut long = GameBuilder::new(tags, Chess::new());
        long.play_uci("e2e4".parse()?).unwrap();
        long.comment("0123456789abcdef".repeat(2 << 20));
        games.push(long.finish(Outcome::Unknown));
    }
    fs::write(&path, version_1(&games))?;
    upgrade(&path)?;
    let mut database = Database::open(&path)?;
    let read: Vec<_> = database.games()?.collect::<std::result::Result<_, _>>()?;
    assert_eq!(read.len(), games.len());
    assert!(read.iter().eq(&games));

    // The moves, comments and tag values of a game lie in other segments than the game.
    for place in [1, 201, 200, 0] {
        let mut other = GameBuilder::new(games[place].tags().to_vec(), Chess::new());
        other.play_uci("d2d4".parse()?).unwrap();
        other.comment(format!("Comment on game {place}"));
        let other = other.finish(Outcome::Unknown);
        let number = NonZeroU64::new(place as u64 + 1).ok_or("No number")?;
        replace_database_game(&path, number, &other, &games[place])?;
        games[place] = other;
        let mut database = Database::open(&path)?;
        let read: Vec<_> = database.games()?.collect::<std::result::Result<_, _>>()?;
        assert!(read == games, "game {number}");
        let found = database.search_position(&Chess::new(), None, NonZeroUsize::MIN)?;
        assert!(found.games.total >= 122);
    }
    Ok(())
}

#[test]
fn an_empty_collection_can_be_upgraded() -> Result<()> {
    let directory = Directory::new("empty")?;
    let path = directory.0.join("games.zobrist");
    fs::write(&path, version_1(&[]))?;
    upgrade(&path)?;
    assert_eq!(Database::open(&path)?.game_count(), 0);
    Ok(())
}

#[test]
fn a_damaged_or_unknown_file_stays_as_it_is() -> Result<()> {
    let directory = Directory::new("damaged")?;
    let path = directory.0.join("games.zobrist");
    let refuse = |bytes: &[u8]| -> io::Result<bool> {
        fs::write(&path, bytes)?;
        Ok(upgrade(&path).is_err() && fs::read(&path)? == bytes)
    };
    let mut bytes = FIXTURE.to_vec();
    for offset in 0..bytes.len() {
        bytes[offset] ^= 1;
        assert!(refuse(&bytes)?, "changed byte {offset}");
        bytes[offset] ^= 1;
        assert!(refuse(&bytes[..offset])?, "cut at byte {offset}");
    }

    // e2 to e5, with checksums that fit.
    let table = bytes.len() - 172;
    let number = |start: usize| u64::from_le_bytes(FIXTURE[start..start + 8].try_into().unwrap());
    let moves = usize::try_from(number(table + 28))?;
    let end = moves + usize::try_from(number(table + 36))?;
    bytes[moves..moves + 2].copy_from_slice(&0x090c_u16.to_le_bytes());
    let checksum = crc32fast::hash(&bytes[moves..end]).to_le_bytes();
    bytes[table + 44..table + 48].copy_from_slice(&checksum);
    let checksum = crc32fast::hash(&bytes[table..table + 168]).to_le_bytes();
    bytes[table + 168..].copy_from_slice(&checksum);
    assert!(refuse(&bytes)?);
    assert_eq!(directory.files()?, 1);
    Ok(())
}

#[test]
fn an_abandoned_upgrade_leaves_the_old_file() -> Result<()> {
    let directory = Directory::new("abandoned")?;
    let path = directory.0.join("games.zobrist");
    fs::write(&path, FIXTURE)?;
    let task = PendingWrite::default();
    task.abandon();
    let error = upgrade_database(&path, &task).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::Interrupted);
    assert_eq!(fs::read(&path)?, FIXTURE);
    assert_eq!(directory.files()?, 1);
    Ok(())
}

#[test]
fn an_old_collection_is_neither_copied_nor_extended_before_its_upgrade() -> Result<()> {
    let directory = Directory::new("refused")?;
    let path = directory.0.join("games.zobrist");
    let copy = directory.0.join("copy.zobrist");
    fs::write(&path, FIXTURE)?;
    let game = GameBuilder::new(Vec::new(), Chess::new()).finish(Outcome::Unknown);
    assert!(append_database_game(&path, &game).is_err());
    let sources = [path.clone()];
    assert!(compose_collection(&sources, &copy, &PendingWrite::default()).is_err());
    assert_eq!(fs::read(&path)?, FIXTURE);
    assert_eq!(directory.files()?, 1);
    Ok(())
}

#[test]
fn a_collection_stays_readable_while_its_upgrade_replaces_it() -> Result<()> {
    let directory = Directory::new("readable")?;
    let path = directory.0.join("games.zobrist");
    for _ in 0..20 {
        fs::write(&path, FIXTURE)?;
        let mut opened_before = File::open(&path)?;
        thread::scope(|scope| -> io::Result<()> {
            let upgrading = scope.spawn(|| upgrade(&path));
            while !upgrading.is_finished() {
                let mut start = [0; 8];
                opened_before.rewind()?;
                opened_before.read_exact(&mut start)?;
                assert_eq!(start, *b"ZOBRIST\0");
                File::open(&path)?.read_exact(&mut start)?;
                assert_eq!(start, *b"ZOBRIST\0");
            }
            upgrading.join().unwrap()
        })?;
        assert_eq!(Database::open(&path)?.game_count(), 2);
    }
    assert_eq!(directory.files()?, 1);
    Ok(())
}
