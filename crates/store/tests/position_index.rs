//! The position indexes in a collection, as the callers that search it see them.

use std::collections::HashMap;
use std::error::Error;
use std::io::{Seek, SeekFrom, Write};
use std::num::{NonZeroU64, NonZeroUsize};
use std::ops::{Range, RangeInclusive};
use std::path::{Path, PathBuf};
use std::{array, env, fs, io, process, slice, thread};

use shakmaty::fen::Fen;
use shakmaty::san::San;
use shakmaty::uci::UciMove;
use shakmaty::{Board, CastlingMode, Chess, Color, KnownOutcome, Outcome, Position};
use zobrist_core::game::{AnnotationSymbol, Game, GameBuilder, Tag};
use zobrist_store::{
    AnnotationKind, AnnotationQuery, ComparisonGame, ComparisonMove, Database, DatabaseMove,
    DatabaseWriter, GameColumn, GameQuery, HeaderRanges, MaterialQuery, NameColumn, NameKind,
    NameQuery, OpenError, PgnGameRow, PlacementQuery, PositionComparison, RatedPlayers,
    SideMaterial, append_database_game, pgn_year, replace_database_game,
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

struct Directory(PathBuf);

impl Directory {
    fn new(test: &str) -> Result<Self> {
        let path = env::temp_dir().join(format!("zobrist-index-{test}-{}", process::id()));
        fs::create_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).ok();
    }
}

fn store(path: &Path, games: &[Game]) -> Result<()> {
    let mut writer = DatabaseWriter::create(path)?;
    for game in games {
        writer.push(game)?;
    }
    writer.finish()?;
    Ok(())
}

/// Stores the first games at once and adds the others one by one.
fn grow(path: &Path, games: &[Game], first: usize) -> Result<()> {
    store(path, &games[..first])?;
    for game in &games[first..] {
        append_database_game(path, game)?;
    }
    Ok(())
}

/// Where the newest state of a collection says that its indexes lie.
fn indexes(bytes: &[u8]) -> Vec<Range<usize>> {
    let number = |start| usize::from_le_bytes(array::from_fn(|index| bytes[start + index]));
    let state = number(12);
    let counts = number(state + 36).to_le_bytes();
    let [segments, indexes] = [0, 4].map(|start| {
        let count = array::from_fn(|index| counts[start + index]);
        u32::from_le_bytes(count) as usize
    });
    let entries = state + 44 + 60 * segments;
    let entries = (0..indexes).map(|index| entries + 16 * index);
    let places = entries.map(|entry| (number(entry), number(entry + 8)));
    places
        .map(|(start, length)| start..start + length)
        .collect()
}

fn write_at(mut file: &fs::File, bytes: &[u8], place: usize) -> io::Result<()> {
    file.seek(SeekFrom::Start(place as u64))?;
    file.write_all(bytes)
}

/// Opens a copy of a collection whose indexes are damaged, so that every search reads its games.
fn without_index(path: &Path) -> Result<Database> {
    let mut bytes = fs::read(path)?;
    let indexes = indexes(&bytes);
    assert_ne!(indexes, []);
    for index in indexes {
        bytes[index.end - 1] ^= 1;
    }
    let copy = path.with_extension("without-index");
    fs::write(&copy, bytes)?;
    Ok(Database::open(&copy)?)
}

fn tag(name: &str, value: &str) -> Tag {
    Tag {
        name: name.to_owned(),
        value: value.to_owned(),
    }
}

fn after(moves: &str) -> Result<Chess> {
    Ok(played(Vec::new(), moves)?.position().clone())
}

fn play(tags: &[(&str, &str)], moves: &str, result: Outcome) -> Result<Game> {
    let tags = tags.iter().map(|(name, value)| tag(name, value)).collect();
    Ok(played(tags, moves)?.finish(result))
}

fn played(tags: Vec<Tag>, moves: &str) -> Result<GameBuilder> {
    let mut game = GameBuilder::new(tags, Chess::new());
    for san in moves.split_whitespace() {
        game.play(san.parse()?)
            .map_err(|error| format!("{san}: {error:?}"))?;
    }
    Ok(game)
}

fn position(fen: &str, mode: CastlingMode) -> Result<Chess> {
    Ok(fen.parse::<Fen>()?.into_position(mode)?)
}

fn search(
    database: &Database,
    target: &Chess,
    san: Option<&str>,
    page: usize,
    years: Option<&RangeInclusive<u16>>,
) -> Result<PositionComparison> {
    let page = NonZeroUsize::new(page).ok_or("Pages start at one")?;
    let sources = slice::from_ref(database);
    Ok(Database::compare_position_filtered(
        sources, target, None, san, page, years,
    )?)
}

fn numbers(found: &PositionComparison) -> Vec<u64> {
    found.rows.iter().map(|game| game.row.number).collect()
}

const WHITE: KnownOutcome = KnownOutcome::Decisive {
    winner: Color::White,
};
const BLACK: KnownOutcome = KnownOutcome::Decisive {
    winner: Color::Black,
};

/// The splitmix64 generator, so that every run searches the same games.
struct Random(u64);

impl Random {
    fn below(&mut self, limit: u16) -> usize {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut value = self.0;
        value = (value ^ (value >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        value = (value ^ (value >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        let [first, second, ..] = (value ^ (value >> 31)).to_le_bytes();
        usize::from(u16::from_le_bytes([first, second]) % limit)
    }
}

/// Games with shared openings, repetitions, null moves, comments, variations, set-up positions
/// from both castling modes, unusual dates and texts, and every result.
fn varied_games(count: usize) -> Result<Vec<Game>> {
    let mut random = Random(385);
    (0..count)
        .map(|index| varied_game(index, &mut random))
        .collect()
}

fn varied_game(index: usize, random: &mut Random) -> Result<Game> {
    const CASTLING: &str = "1rk1r3/pppppppp/8/8/8/8/PPPPPPPP/1RK1R3 w";
    let start = match index % 23 {
        4 => position("4k3/8/8/3pP3/8/8/8/4K2R w K d6 0 2", CastlingMode::Standard)?,
        9 | 17 => position(&format!("{CASTLING} EBeb - 0 1"), CastlingMode::Chess960)?,
        // The same squares, but other rights to castle.
        13 => position(&format!("{CASTLING} Eeb - 0 1"), CastlingMode::Chess960)?,
        _ => Chess::new(),
    };
    let mut game = GameBuilder::new(varied_tags(random), start);
    let annotated = index % 11 == 3;
    if annotated {
        game.comment("Before the first move".to_owned());
    }
    if index % 23 == 2 {
        for san in ["Nf3", "Nf6", "Ng1", "Ng8"] {
            game.play(san.parse()?).map_err(|_| "Illegal move")?;
        }
    }
    for ply in 0..random.below(40) {
        if random.below(60) == 0 && game.play_uci(UciMove::Null).is_ok() {
            continue;
        }
        let moves = game.position().legal_moves();
        if moves.is_empty() {
            break;
        }
        // Prefer the same few moves early on, so that games share positions.
        let count = u16::try_from(moves.len())?;
        let mut choice = random.below(count);
        if ply < 8 {
            choice = choice.min(random.below(count)).min(random.below(4));
        }
        let play = |game: &mut GameBuilder, played| {
            game.play_uci(UciMove::from_chess960(played))
                .map_err(|_| "Illegal move")
        };
        play(&mut game, moves[choice])?;
        if annotated && ply % 5 == 1 {
            game.annotate(AnnotationSymbol(1)).map_err(|_| "No move")?;
            game.comment(format!("Comment {ply}"));
            game.begin_variation().map_err(|_| "No variation")?;
            let other = moves[random.below(count)];
            play(&mut game, other)?;
            game.end_variation();
        }
    }
    Ok(game.finish(match random.below(4) {
        0 => WHITE.into(),
        1 => BLACK.into(),
        2 => KnownOutcome::Draw.into(),
        _ => Outcome::Unknown,
    }))
}

fn varied_tags(random: &mut Random) -> Vec<Tag> {
    const DATES: [Option<&str>; 7] = [
        None,
        Some("????.??.??"),
        Some("1998.05.17"),
        Some("2003.??.??"),
        Some("2003.11.02"),
        Some("20\n03"),
        Some("0000.01.01"),
    ];
    const TEXTS: [&str; 6] = ["Åsa Ødegård", "?", "", "Line\r\nbreak\tand tab", "Bo", "Bo"];
    let mut tags = vec![
        tag("Event", TEXTS[random.below(6)]),
        tag("White", TEXTS[random.below(6)]),
        tag("Black", &format!("Player {}", random.below(9))),
    ];
    tags.extend(DATES[random.below(7)].map(|date| tag("Date", date)));
    if random.below(3) == 0 {
        tags.push(tag("ECO", "C42"));
        tags.push(tag("BlackElo", &(2000 + random.below(700)).to_string()));
    }
    if random.below(4) == 0 {
        tags.push(tag("WhiteElo", "2718"));
    }
    tags
}

struct Occurrence {
    row: PgnGameRow,
    year: Option<u16>,
    result: Outcome,
    ply: usize,
    next: Option<(zobrist_core::game::Move, String)>,
}

/// Every first occurrence of every position, found by stepping through the games themselves.
fn occurrences(games: &[Game]) -> HashMap<Chess, Vec<Occurrence>> {
    let mut found: HashMap<Chess, Vec<Occurrence>> = HashMap::new();
    for (number, game) in (1..).zip(games) {
        let mut add = |position: Chess, ply, next| {
            let games = found.entry(position).or_default();
            if games.last().is_none_or(|last| last.row.number != number) {
                games.push(Occurrence {
                    row: PgnGameRow::new(number, game),
                    year: game.tag("Date").and_then(pgn_year),
                    result: game.result(),
                    ply,
                    next,
                });
            }
        };
        let mut end = game.start_position().clone();
        let mut plies = 0;
        for step in game.steps() {
            let next = (step.node().played(), step.notation().to_string());
            add(step.position_before().clone(), plies, Some(next));
            end = step.position_after();
            plies += 1;
        }
        add(end, plies, None);
    }
    found
}

/// What the games themselves say about the next moves, in the order of the answers.
fn count_moves(games: &[&Occurrence]) -> Vec<ComparisonMove> {
    let mut moves: Vec<(ComparisonMove, DatabaseMove)> = Vec::new();
    for game in games {
        let Some((played, san)) = &game.next else {
            continue;
        };
        let known = moves.iter().position(|(row, _)| row.played == *played);
        let index = known.unwrap_or(moves.len());
        if known.is_none() {
            let row = ComparisonMove {
                played: *played,
                san: san.clone(),
                cells: Vec::new(),
            };
            let counts = DatabaseMove {
                san: san.clone(),
                ..DatabaseMove::default()
            };
            moves.push((row, counts));
        }
        let counts = &mut moves[index].1;
        counts.games += 1;
        match game.result {
            Outcome::Known(result) if result == WHITE => counts.white_wins += 1,
            Outcome::Known(result) if result == BLACK => counts.black_wins += 1,
            Outcome::Known(_) => counts.draws += 1,
            Outcome::Unknown => {}
        }
    }
    moves.sort_by(|(_, a), (_, b)| b.games.cmp(&a.games).then_with(|| a.san.cmp(&b.san)));
    let complete = |(mut row, counts): (ComparisonMove, _)| {
        row.cells.push(Some(counts));
        row
    };
    moves.into_iter().map(complete).collect()
}

fn assert_answer(
    database: &Database,
    target: &Chess,
    occurrences: &[Occurrence],
    san: Option<&str>,
    page: usize,
    years: Option<&RangeInclusive<u16>>,
) {
    let within: Vec<_> = occurrences
        .iter()
        .filter(|game| {
            years.is_none_or(|years| game.year.is_some_and(|year| years.contains(&year)))
        })
        .collect();
    let matching: Vec<_> = within
        .iter()
        .filter(|game| san.is_none() || san == game.next.as_ref().map(|(_, san)| san.as_str()))
        .collect();
    let case = format!("{target:?} {san:?} {page} {years:?}");
    let found = search(database, target, san, page, years);
    assert!(found.is_ok(), "{case}");
    let Ok(found) = found else {
        return;
    };
    assert_eq!(found.total, matching.len(), "{case}");
    assert_eq!(found.moves, count_moves(&within), "{case}");
    let expected = matching.iter().skip((page - 1) * 100).take(100);
    assert_eq!(found.rows.len(), expected.len(), "{case}");
    for (row, game) in found.rows.iter().zip(expected) {
        assert_eq!(row.row, game.row, "{case}");
        assert_eq!(row.origins, [(0, game.row.number)], "{case}");
        assert_eq!(row.ply, game.ply, "{case}");
        let next = game.next.as_ref().map(|(_, san)| san);
        assert_eq!(row.san.as_ref(), next, "{case}");
    }
}

#[test]
fn every_position_of_every_game_gets_the_answer_of_a_replay() {
    let directory = Directory::new("replay").unwrap();
    let path = directory.0.join("games");
    let games = varied_games(450).unwrap();
    store(&path, &games).unwrap();
    assert_eq!(indexes(&fs::read(&path).unwrap()).len(), 1);
    let mut database = Database::open(&path).unwrap();
    let occurrences = occurrences(&games);
    assert!(occurrences.values().any(|games| games.len() > 100));
    for (target, games) in &occurrences {
        assert_answer(&database, target, games, None, 1, None);
        if games.len() > 1 {
            let san = games[0].next.as_ref().map(|(_, san)| san.as_str());
            let pages = games.len().div_ceil(100);
            assert_answer(&database, target, games, None, pages, None);
            assert_answer(&database, target, games, None, pages + 1, None);
            assert_answer(&database, target, games, san, 1, None);
            assert_answer(&database, target, games, san, 1, Some(&(1990..=2003)));
            assert_answer(&database, target, games, None, 1, Some(&(2003..=u16::MAX)));
            assert_answer(&database, target, games, None, 2, Some(&(0..=1998)));
        }
    }
    for absent in ["e4 e5 Nf3 Nf6 Nc3 Bb4 a3 a5 h4", "h4 h5 Rh3"] {
        assert_answer(&database, &after(absent).unwrap(), &[], None, 1, None);
    }
    for (number, game) in (1..).zip(&games) {
        let number = NonZeroU64::new(number).unwrap();
        assert_eq!(database.game(number).unwrap().as_ref(), Some(game));
    }
    assert!(database.game(NonZeroU64::MAX).unwrap().is_none());
}

#[test]
fn common_positions_page_across_many_groups_and_runs_of_games() {
    // An index is written in runs of 16384 games and lists games in groups of 512.
    const GAMES: u64 = 16384 + 700;
    let directory = Directory::new("common").unwrap();
    let path = directory.0.join("games");
    let old = [("White", "Ada"), ("Date", "1990.01.01")];
    let new = [("White", "Bob"), ("Date", "2020.01.01")];
    let usual = play(&old, "e4 e5", WHITE.into()).unwrap();
    let other = play(&new, "e4 c5", KnownOutcome::Draw.into()).unwrap();
    // It reaches the position after 1. e4 only after 256 knight moves.
    let late = "Nf3 Nf6 Ng1 Ng8 ".repeat(64) + "e4 a6";
    let late = play(&new, &late, BLACK.into()).unwrap();
    let mut writer = DatabaseWriter::create(&path).unwrap();
    for number in 1..=GAMES {
        writer
            .push(match number {
                513 | 16384 | 16385 => &other,
                GAMES => &late,
                _ => &usual,
            })
            .unwrap();
    }
    writer.finish().unwrap();
    let database = Database::open(&path).unwrap();

    let e4 = after("e4").unwrap();
    let found = search(&database, &e4, None, 6, None).unwrap();
    assert_eq!(found.total, 17084);
    assert_eq!(numbers(&found), (501..=600).collect::<Vec<_>>());
    let counts: Vec<_> = found
        .moves
        .iter()
        .filter_map(|row| row.cells[0].clone())
        .collect();
    let row = |san: &str, games, white_wins, draws, black_wins| DatabaseMove {
        san: san.to_owned(),
        games,
        white_wins,
        draws,
        black_wins,
    };
    assert_eq!(
        counts,
        [
            row("e5", 17080, 17080, 0, 0),
            row("c5", 3, 0, 3, 0),
            row("a6", 1, 0, 0, 1),
        ]
    );
    let last = search(&database, &e4, None, 171, None).unwrap();
    assert_eq!(numbers(&last), (17001..=17084).collect::<Vec<_>>());
    assert_eq!(last.rows[82].ply, 1);
    assert_eq!(last.rows[83].ply, 257);
    assert_eq!(last.rows[83].san.as_deref(), Some("a6"));
    assert_eq!(
        numbers(&search(&database, &e4, None, 172, None).unwrap()),
        []
    );

    let rare = search(&database, &e4, Some("c5"), 1, None).unwrap();
    assert_eq!((rare.total, rare.moves.len()), (3, 3));
    assert_eq!(numbers(&rare), [513, 16384, 16385]);
    let usual = search(&database, &e4, Some("e5"), 6, None).unwrap();
    assert_eq!(
        numbers(&usual)[..13],
        (501..=513)
            .map(|number| number + u64::from(number == 513))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        search(&database, &e4, Some("d5"), 1, None).unwrap().total,
        0
    );

    let recent = search(&database, &e4, None, 1, Some(&(2020..=2020))).unwrap();
    assert_eq!(numbers(&recent), [513, 16384, 16385, 17084]);
    assert_eq!((recent.total, recent.moves.len()), (4, 2));
    let early = search(&database, &e4, Some("e5"), 171, Some(&(1980..=2000))).unwrap();
    assert_eq!(early.total, 17080);
    assert_eq!(numbers(&early), (17004..=17083).collect::<Vec<_>>());
}

#[test]
fn searches_across_collections_agree_with_and_without_an_index() {
    let directory = Directory::new("sources").unwrap();
    let paths = ["first", "second"].map(|name| directory.0.join(name));
    let games = varied_games(300).unwrap();
    store(&paths[0], &games[..200]).unwrap();
    store(&paths[1], &games[120..]).unwrap();
    let plain = paths.each_ref().map(|path| without_index(path).unwrap());
    let with_index = paths.each_ref().map(|path| Database::open(path).unwrap());
    let mixed = [with_index[0].clone(), plain[1].clone()];
    for (target, found) in occurrences(&games) {
        if found.len() < 2 {
            continue;
        }
        for source in [None, Some(1)] {
            let answer = |sources: &[Database]| {
                let page = NonZeroUsize::MIN;
                let found = Database::compare_position(sources, &target, source, None, page);
                format!("{:?}", found.unwrap())
            };
            let expected = answer(&plain);
            assert!(answer(&with_index) == expected, "{target:?} {source:?}");
            assert!(answer(&mixed) == expected, "{target:?} {source:?}");
        }
    }
}

#[test]
fn a_line_gets_the_same_evidence_with_and_without_an_index() {
    let directory = Directory::new("line").unwrap();
    let path = directory.0.join("games");
    let mut games = varied_games(400).unwrap();
    // The move after a repetition, which the first occurrence does not show.
    let repeated = "Nf3 Nf6 Ng1 Ng8 a4 a5 Nf3 Nf6 Ng1 Ng8 h4";
    games.push(play(&[], repeated, WHITE.into()).unwrap());
    games.extend(varied_games(140).unwrap());
    // No index lists the last games.
    games.push(play(&[], "a4 a5 h4 h5", BLACK.into()).unwrap());
    grow(&path, &games, 401).unwrap();
    assert_eq!(indexes(&fs::read(&path).unwrap()).len(), 2);
    let plain = without_index(&path).unwrap();
    let database = Database::open(&path).unwrap();
    for game in games.iter().rev().step_by(9) {
        let mut line = Vec::new();
        for step in game.steps() {
            if let zobrist_core::game::Move::Legal(played) = step.node().played() {
                line.push((step.position_before().clone(), played));
            }
        }
        let expected = plain.reference_counts(&line).unwrap();
        assert_eq!(database.reference_counts(&line).unwrap(), expected);
    }

    let start = Chess::new();
    let played = |san: &str| san.parse::<San>().unwrap().to_move(&start).unwrap();
    let line = ["a4", "Nf3", "Na3"].map(|san| (start.clone(), played(san)));
    let counts = database.reference_counts(&line).unwrap();
    let first = |san: &str| {
        let games = games.iter().filter(|game| game.start_position() == &start);
        let chosen = |game: &&Game| {
            let step = game.steps().next();
            step.is_some_and(|step| step.notation().to_string() == san)
        };
        games.filter(chosen).count()
    };
    assert_eq!(counts[1].played, first("Nf3"));
    // One game plays 1. a4 only after its repetition.
    assert_eq!(counts[0].played, first("a4") + 1);
}

/// Copies have the same number. Games without both players are never copies.
fn identities(collections: &[Vec<Game>]) -> Vec<Vec<Option<usize>>> {
    let mut known: Vec<Vec<String>> = Vec::new();
    let mut identity = |game: &Game| {
        let unnamed = |tag: Option<&str>| tag.is_none_or(|name| ["", "?", "-"].contains(&name));
        if unnamed(game.tag("White")) || unnamed(game.tag("Black")) {
            return None;
        }
        let tags = ["White", "Black", "Event", "Site", "Date", "Round", "Result"];
        let mut game_text = vec![
            format!("{:?}", tags.map(|name| game.tag(name))),
            format!("{:?} {:?}", game.result(), game.start_position()),
        ];
        game_text.extend(
            game.steps()
                .map(|step| format!("{:?}", step.node().played())),
        );
        let found = known.iter().position(|other| *other == game_text);
        Some(found.unwrap_or_else(|| {
            known.push(game_text);
            known.len() - 1
        }))
    };
    let collections = collections.iter();
    collections
        .map(|games| games.iter().map(&mut identity).collect())
        .collect()
}

/// The answer as the games themselves give it, one collection after the other.
fn compare(
    found: &[Vec<&Occurrence>],
    identities: &[Vec<Option<usize>>],
    source: Option<usize>,
    san: Option<&str>,
    page: usize,
) -> PositionComparison {
    let identity = |source: usize, game: &Occurrence| {
        let index = usize::try_from(game.row.number - 1).unwrap_or(usize::MAX);
        identities[source][index]
    };
    let ranked = |source: usize| {
        let games = found[source].iter().filter(move |game| {
            san.is_none() || san == game.next.as_ref().map(|(_, san)| san.as_str())
        });
        games.map(move |game| (identity(source, game), *game))
    };
    let mut rows: Vec<(Option<usize>, ComparisonGame)> = Vec::new();
    let first = source.map_or(0..found.len(), |source| source..source + 1);
    for index in first.chain((0..found.len()).filter(|index| source.is_some_and(|s| s != *index))) {
        let mut joined: Vec<bool> = vec![false; rows.len()];
        for (identity, game) in ranked(index) {
            let copy = (0..joined.len())
                .find(|&row| !joined[row] && identity.is_some() && rows[row].0 == identity);
            if let Some(row) = copy {
                joined[row] = true;
                rows[row].1.origins.push((index, game.row.number));
            } else if source.is_none_or(|source| source == index) {
                let row = ComparisonGame {
                    row: game.row.clone(),
                    origins: vec![(index, game.row.number)],
                    ply: game.ply,
                    san: game.next.as_ref().map(|(_, san)| san.clone()),
                };
                rows.push((identity, row));
            }
        }
    }
    let total = rows.len();
    let rows = rows.into_iter().map(|(_, row)| row);
    let rows = rows.skip((page - 1) * 100).take(100).collect();

    let mut moves: Vec<ComparisonMove> = Vec::new();
    for (index, games) in found.iter().enumerate() {
        for mut counted in count_moves(games) {
            let known = moves.iter().position(|row| row.played == counted.played);
            let row = known.unwrap_or(moves.len());
            if known.is_none() {
                moves.push(ComparisonMove {
                    cells: vec![None; found.len()],
                    ..counted.clone()
                });
            }
            moves[row].cells[index] = counted.cells.remove(0);
        }
    }
    let games =
        |row: &ComparisonMove| -> usize { row.cells.iter().flatten().map(|cell| cell.games).sum() };
    moves.sort_by(|a, b| games(b).cmp(&games(a)).then_with(|| a.san.cmp(&b.san)));
    PositionComparison { moves, rows, total }
}

#[test]
fn collections_that_share_games_are_answered_as_the_games_themselves_say() {
    let directory = Directory::new("shared").unwrap();
    let games = varied_games(330).unwrap();
    let mut second: Vec<_> = games[..210].iter().step_by(3).cloned().collect();
    second.extend_from_slice(&games[210..260]);
    // Some games are in a collection twice.
    second.extend_from_slice(&games[..40]);
    let mut third: Vec<_> = games[90..].iter().rev().cloned().collect();
    third.extend_from_slice(&games[..20]);
    third.extend_from_slice(&games[..20]);
    let collections = [games[..230].to_vec(), second, third];
    let paths = ["first", "second", "third"].map(|name| directory.0.join(name));
    for (path, games) in paths.iter().zip(&collections) {
        // No index lists the last game.
        grow(path, games, games.len() - 1).unwrap();
    }
    let plain = || paths.each_ref().map(|path| without_index(path).unwrap());
    let with_index = || paths.each_ref().map(|path| Database::open(path).unwrap());
    let mut mixed = plain();
    mixed[1] = with_index()[1].clone();
    let configurations = [plain(), with_index(), mixed];

    let identities = identities(&collections);
    let found = collections.each_ref().map(|games| occurrences(games));
    let mut targets: Vec<_> = occurrences(&games).into_iter().collect();
    targets.sort_by_key(|(_, games)| std::cmp::Reverse(games.len()));
    assert!(targets.len() > 1000);
    let years = [Some(1990..=2003), Some(2003..=2010), None];
    let mut random = Random(9);
    for (rank, (target, games)) in targets.iter().enumerate() {
        // Every common position and a sample of those in a game or two.
        if rank > 60 && rank % 50 != 0 {
            continue;
        }
        let next = &games[random.below(u16::try_from(games.len()).unwrap())].next;
        let next = next.as_ref().map(|(_, san)| san.as_str());
        for (source, san, by_year) in [
            (None, None, false),
            (None, next, false),
            (None, None, true),
            (Some(random.below(3)), None, false),
            (Some(random.below(3)), next, true),
        ] {
            let years = |source: usize| years[source].as_ref().filter(|_| by_year);
            let within: Vec<Vec<_>> = (0..3)
                .map(|source| {
                    let games = found[source].get(target).into_iter().flatten();
                    games
                        .filter(|game| {
                            years(source).is_none_or(|years| {
                                game.year.is_some_and(|year| years.contains(&year))
                            })
                        })
                        .collect()
                })
                .collect();
            for page in 1..=games.len() / 100 + 1 {
                let expected = compare(&within, &identities, source, san, page);
                let page = NonZeroUsize::new(page).unwrap();
                for sources in &configurations {
                    let found = Database::compare_position_by_source(
                        sources, target, source, san, page, years,
                    );
                    assert_eq!(
                        format!("{:?}", found.unwrap()),
                        format!("{expected:?}"),
                        "{target:?} {source:?} {san:?} {page} {by_year}"
                    );
                }
            }
        }
    }
}

#[test]
fn game_lists_agree_with_and_without_an_index() {
    let directory = Directory::new("lists").unwrap();
    let (path, more) = (directory.0.join("games"), directory.0.join("more"));
    let games = varied_games(450).unwrap();
    store(&path, &games[..317]).unwrap();
    // Two indexes, and some games behind them.
    grow(&more, &games, 317).unwrap();
    for (path, count) in [(&path, 317), (&more, 450)] {
        let mut plain = without_index(path).unwrap();
        let mut database = Database::open(path).unwrap();
        let sorts = [
            GameColumn::Number,
            GameColumn::White,
            GameColumn::Black,
            GameColumn::Result,
            GameColumn::Date,
            GameColumn::Event,
        ];
        let filters: [[Option<&str>; 4]; 6] = [
            [None; 4],
            [Some("ødeg"), None, None, None],
            [Some("player 3"), Some("BO"), None, None],
            [None, None, Some("2003"), None],
            [None, None, None, Some("1/2-1/2")],
            [Some("nobody"), None, None, None],
        ];
        for ((sort, descending), [player, event, year, result]) in sorts
            .into_iter()
            .flat_map(|sort| [(sort, false), (sort, true)])
            .flat_map(|order| filters.map(|filter| (order, filter)))
        {
            let query = GameQuery {
                players: player.map(str::to_owned).into_iter().collect(),
                events: event.map(str::to_owned).into_iter().collect(),
                years: year.and_then(pgn_year).map(|year| year..=year),
                results: result.map(str::to_owned).into_iter().collect(),
                sort,
                descending,
                ..GameQuery::default()
            };
            for page in [None, Some(1), Some(2), Some(4), Some(6)] {
                let page = page.and_then(NonZeroUsize::new);
                let expected = plain.query(&query, page).unwrap();
                let found = database.query(&query, page).unwrap();
                assert_eq!(found.total, expected.total, "{query:?} {page:?}");
                assert_eq!(found.rows, expected.rows, "{query:?} {page:?}");
            }
        }
        let all = database.query(&GameQuery::default(), None).unwrap();
        assert_eq!(all.total, count);
        let rows = (1..).zip(&games[..count]);
        let expected: Vec<_> = rows.map(|(n, game)| PgnGameRow::new(n, game)).collect();
        assert_eq!(all.rows, expected);
        for (number, game) in (1..).zip(&games[..count]) {
            let found = database.game(NonZeroU64::new(number).unwrap()).unwrap();
            assert!(found.as_ref() == Some(game), "game {number}");
        }
        let odd = |row: &PgnGameRow| row.number % 2 == 1;
        let page = NonZeroUsize::new(2);
        let odd = database.query_filtered(&GameQuery::default(), page, odd);
        let odd = odd.unwrap();
        assert_eq!(odd.total, count.div_ceil(2));
        assert_eq!(odd.rows[0].number, 201);
        for kind in [NameKind::Player, NameKind::Event] {
            let query = NameQuery {
                kind,
                find: String::new(),
                sort: NameColumn::Games,
                descending: true,
            };
            let odd = |row: &PgnGameRow| row.number % 2 == 1;
            let expected = plain.names(&query, NonZeroUsize::MIN, odd).unwrap();
            assert_eq!(
                database.names(&query, NonZeroUsize::MIN, odd).unwrap(),
                expected
            );
            for row in &expected.rows {
                let has_name = |game: &PgnGameRow| match kind {
                    NameKind::Player => game.white == row.name || game.black == row.name,
                    NameKind::Event => game.event == row.name,
                };
                let games = database
                    .query_filtered(&GameQuery::default(), None, |game| {
                        odd(game) && has_name(game)
                    })
                    .unwrap();
                assert_eq!(row.games, games.total, "{row:?}");
            }
        }
    }
}

#[test]
fn every_page_agrees_with_and_without_an_index() {
    const TEXTS: [&str; 12] = [
        "",
        "?",
        "A",
        "Aa, B",
        "Aab",
        "Åsa",
        "Open 1",
        "Open 12",
        "Open 2",
        "Zoë",
        "a",
        "\u{10ffff}",
    ];
    const DATES: [&str; 12] = [
        "",
        "1",
        "18??.??.??",
        "199?.??.??",
        "1999",
        "1999.12.31",
        "2000-01-01",
        "2000.01.01",
        "2000.??.??",
        "2001.02.03",
        "????.??.??",
        "x",
    ];
    let directory = Directory::new("pages").unwrap();
    let path = directory.0.join("games");
    let mut random = Random(77);
    let mut games = Vec::new();
    for _ in 0..2050 {
        let mut text = |texts: [&'static str; 12]| texts[random.below(12)];
        let tags = vec![
            tag("White", text(TEXTS)),
            tag("Black", text(TEXTS)),
            tag("Event", text(TEXTS)),
            tag("Date", text(DATES)),
        ];
        games.push(GameBuilder::new(tags, Chess::new()).finish(Outcome::Unknown));
    }
    grow(&path, &games, 2000).unwrap();
    let mut plain = without_index(&path).unwrap();
    let mut database = Database::open(&path).unwrap();
    for sort in [
        GameColumn::White,
        GameColumn::Black,
        GameColumn::Date,
        GameColumn::Event,
    ] {
        for (descending, years) in [
            (false, None),
            (true, None),
            (false, Some(1999..=2000)),
            (true, Some(1999..=2000)),
        ] {
            let query = GameQuery {
                years,
                sort,
                descending,
                ..GameQuery::default()
            };
            let every_row = plain.query(&query, None).unwrap().rows;
            assert!(every_row.len() > 600, "{}", every_row.len());
            for page in 1..=22 {
                let list = database.query(&query, NonZeroUsize::new(page)).unwrap();
                let start = every_row.len().min((page - 1) * 100);
                let end = every_row.len().min(page * 100);
                assert_eq!(list.total, every_row.len(), "{query:?} {page}");
                assert_eq!(list.rows, every_row[start..end], "{query:?} {page}");
            }
        }
    }
}

#[test]
fn ratings_and_codes_agree_with_and_without_an_index() {
    let directory = Directory::new("ratings").unwrap();
    let path = directory.0.join("games");
    let mut games = varied_games(700).unwrap();
    for (index, game) in games.iter_mut().enumerate() {
        let tags = vec![
            tag("White", ["Åsa", "Bo", "Cy"][index % 3]),
            tag("Date", ["1999.01.01", "2003.??.??"][index / 2 % 2]),
            tag("ECO", ["A04", "b90/05", "E99", "C4", "?"][index % 5]),
            tag("WhiteElo", ["2500", " 2600 ", "0", "x"][index / 2 % 4]),
            tag("BlackElo", ["2700", "2400", "2600"][index % 3]),
        ];
        *game = GameBuilder::new(tags, Chess::new()).finish(game.result());
    }
    grow(&path, &games, 650).unwrap();
    let mut plain = without_index(&path).unwrap();
    let mut database = Database::open(&path).unwrap();
    for (ratings, codes, expected) in [
        (Some((RatedPlayers::Both, 2500..=2700)), None, 235),
        (Some((RatedPlayers::One, 2700..=3000)), None, 234),
        (Some((RatedPlayers::Average, 2550..=2600)), None, 176),
        (None, Some(100..=199), 140),
        (Some((RatedPlayers::Both, 2500..=2600)), Some(0..=199), 48),
    ] {
        let ranges = HeaderRanges { ratings, codes };
        for years in [None, Some(2000..=2003)] {
            for player in [None, Some("o".to_owned())] {
                for sort in [GameColumn::Number, GameColumn::White] {
                    let mut query = GameQuery {
                        players: player.clone().into_iter().collect(),
                        years: years.clone(),
                        ranges: ranges.clone(),
                        sort,
                        descending: true,
                        ..GameQuery::default()
                    };
                    let page = NonZeroUsize::new(1);
                    let found = database.query(&query, page).unwrap();
                    let without = plain.query(&query, page).unwrap();
                    assert_eq!((found.total, &found.rows), (without.total, &without.rows));
                    if years.is_none() && player.is_none() {
                        assert_eq!(found.total, expected, "{ranges:?}");
                    }
                    query.ranges = HeaderRanges::default();
                    let admit = |row: &PgnGameRow| {
                        ranges.admit(
                            row.eco.as_deref(),
                            row.white_elo.as_deref(),
                            row.black_elo.as_deref(),
                        )
                    };
                    let checked = database.query_filtered(&query, page, admit).unwrap();
                    assert_eq!((found.total, found.rows), (checked.total, checked.rows));
                }
            }
        }
    }
}

#[test]
fn combined_filters_agree_with_and_without_an_index() {
    let directory = Directory::new("filters").unwrap();
    let path = directory.0.join("games");
    let mut games = varied_games(700).unwrap();
    // Known years, and unknown ones that sort before, between and behind them.
    let dates = [
        "1997",
        "2004.01.09",
        "2003.02.??",
        "1",
        "2000-01-01",
        "x",
        "199?.??.??",
        "9999",
    ];
    for (index, game) in games
        .iter_mut()
        .enumerate()
        .filter(|(index, _)| index % 2 == 0)
    {
        let tags = vec![
            tag(
                "White",
                ["\u{212a}arpov", "KARPOV", "\u{130}var", "Karp"][index / 2 % 4],
            ),
            tag("Black", "Åsa"),
            tag("Date", dates[index / 8 % 8]),
        ];
        *game = GameBuilder::new(tags, Chess::new()).finish(game.result());
    }
    grow(&path, &games, 650).unwrap();
    let mut plain = without_index(&path).unwrap();
    let mut database = Database::open(&path).unwrap();
    let texts = |texts: &[&str]| {
        texts
            .iter()
            .map(|text| (*text).to_owned())
            .collect::<Vec<_>>()
    };
    let mut matches = 0;
    for players in [
        &[][..],
        &["karpov"],
        &["KARP", "åsa"],
        &["asa", "i"],
        &["player 3", "bo"],
    ] {
        for events in [&[][..], &["and", "BREAK"]] {
            for years in [None, Some(1998..=2003), Some(2003..=9999)] {
                for results in [&[][..], &["1-0", "*"], &["won"]] {
                    for sort in [
                        GameColumn::Number,
                        GameColumn::White,
                        GameColumn::Result,
                        GameColumn::Date,
                    ] {
                        for descending in [false, true] {
                            let query = GameQuery {
                                players: texts(players),
                                events: texts(events),
                                years: years.clone(),
                                results: texts(results),
                                sort,
                                descending,
                                ..GameQuery::default()
                            };
                            let rated = |row: &PgnGameRow| row.white_elo.is_none();
                            for page in [None, Some(1), Some(3)] {
                                let page = page.and_then(NonZeroUsize::new);
                                let expected = plain.query(&query, page).unwrap();
                                let found = database.query(&query, page).unwrap();
                                assert_eq!(found.total, expected.total, "{query:?} {page:?}");
                                assert_eq!(found.rows, expected.rows, "{query:?} {page:?}");
                                matches += found.rows.len();
                                let expected = plain.query_filtered(&query, page, rated).unwrap();
                                let found = database.query_filtered(&query, page, rated).unwrap();
                                assert_eq!(found.total, expected.total, "{query:?} {page:?}");
                                assert_eq!(found.rows, expected.rows, "{query:?} {page:?}");
                            }
                        }
                    }
                }
            }
        }
    }
    assert!(matches > 10_000, "{matches}");
    // The Kelvin sign is a K for a search that ignores case.
    let karpov = GameQuery {
        players: texts(&["karpov"]),
        ..GameQuery::default()
    };
    assert_eq!(database.query(&karpov, None).unwrap().total, 176);
}

/// Checks that a collection holds exactly these games and finds them by their positions.
fn assert_holds(path: &Path, games: &[Game]) -> Result<()> {
    let mut database = Database::open(path)?;
    assert_eq!(database.game_count(), games.len() as u64);
    for (target, games) in &occurrences(games) {
        // Every shared position and a sample of those in one game.
        if games.len() == 1 && games[0].row.number % 7 != 1 {
            continue;
        }
        let san = games[0].next.as_ref().map(|(_, san)| san.as_str());
        assert_answer(&database, target, games, None, 1, None);
        assert_answer(&database, target, games, san, 1, Some(&(1990..=2003)));
        assert_answer(&database, target, games, None, 2, None);
    }
    let read: Vec<_> = database.games()?.collect::<std::result::Result<_, _>>()?;
    assert_eq!(read, games);
    Ok(())
}

#[test]
fn games_added_one_by_one_are_found_like_games_stored_at_once() {
    let directory = Directory::new("added").unwrap();
    let path = directory.0.join("games");
    let games = varied_games(420).unwrap();
    store(&path, &games[..0]).unwrap();
    for (count, game) in (1..).zip(&games) {
        let number = u64::try_from(count).unwrap();
        assert_eq!(append_database_game(&path, game).unwrap().number, number);
        if ![127, 128, 420].contains(&count) {
            continue;
        }
        assert_holds(&path, &games[..count]).unwrap();
    }
}

#[test]
fn a_replaced_game_is_found_like_one_that_was_stored_there_at_once() {
    let directory = Directory::new("replaced").unwrap();
    let path = directory.0.join("games");
    let mut games = varied_games(604).unwrap();
    let others = games.split_off(600);
    // Two indexes and a few games without one.
    grow(&path, &games, 400).unwrap();
    assert_eq!(indexes(&fs::read(&path).unwrap()).len(), 2);
    let mut snapshot = Database::open(&path).unwrap();
    let before = games.clone();
    for (place, other) in [599, 400, 399, 1].into_iter().zip(others) {
        let number = NonZeroU64::new(place as u64 + 1).unwrap();
        let replaced = replace_database_game(&path, number, &other, &games[place]).unwrap();
        assert_eq!(replaced.number, number.get());
        assert!(replaced.sync_error.is_none());
        games[place] = other;
        assert_holds(&path, &games).unwrap();
        assert_ne!(indexes(&fs::read(&path).unwrap()), []);
        let database = Database::open(&path).unwrap();
        database.verify().unwrap();
        let from: Vec<_> = database
            .games_starting_at(number)
            .unwrap()
            .map(|game| game.unwrap())
            .collect();
        assert_eq!(from, games[place..]);
    }
    let kept: Vec<_> = snapshot
        .games()
        .unwrap()
        .map(|game| game.unwrap())
        .collect();
    assert_eq!(kept, before);
}

#[test]
fn an_append_leaves_the_bytes_of_the_other_games_alone() {
    let directory = Directory::new("in-place").unwrap();
    let path = directory.0.join("games");
    let games = varied_games(700).unwrap();
    store(&path, &games[..600]).unwrap();
    let before = fs::read(&path).unwrap();
    let mut snapshot = Database::open(&path).unwrap();
    let opened = snapshot.clone();
    for game in &games[600..] {
        append_database_game(&path, game).unwrap();
    }
    let after = fs::read(&path).unwrap();
    // Only the place of the newest state changes in the bytes that were there.
    assert!(after[..12] == before[..12]);
    assert!(after[28..before.len()] == before[28..]);
    assert!(after.len() < 3 * before.len());

    // What was open before still shows the collection as it was.
    let occurrences = occurrences(&games[..600]);
    for (target, games) in occurrences.iter().take(2000) {
        assert_answer(&opened, target, games, None, 1, None);
    }
    let kept: Vec<_> = snapshot
        .games()
        .unwrap()
        .map(|game| game.unwrap())
        .collect();
    assert_eq!(kept, games[..600]);
    for number in [1, 2, 128, 130, 599, 600, 601, 900] {
        let first = NonZeroU64::new(number).unwrap();
        let read: Vec<_> = snapshot
            .games_starting_at(first)
            .unwrap()
            .map(|game| game.unwrap())
            .collect();
        let start = usize::try_from(number - 1).unwrap().min(600);
        assert_eq!(read, games[start..600]);
    }
    let current = Database::open(&path).unwrap();
    assert_eq!(current.game_count(), 700);
    assert_eq!(
        snapshot.file_identity().unwrap(),
        current.file_identity().unwrap()
    );
}

#[test]
fn damage_never_changes_an_answer() {
    let directory = Directory::new("damaged").unwrap();
    let path = directory.0.join("games");
    let games: Vec<_> = (0..140)
        .map(|number| {
            let moves = if number < 136 { "e4 e5" } else { "d4 d5" };
            let white = format!("Player {}", number / 21);
            play(
                &[("White", white.as_str()), ("Date", "2001.01.01")],
                moves,
                WHITE.into(),
            )
            .unwrap()
        })
        .collect();
    store(&path, &games).unwrap();
    let targets = ["e4", "d4", "d4 d5", "e4 e5 Nf3"].map(|moves| after(moves).unwrap());
    let years = 2000..=2002;
    let by_name = GameQuery {
        players: vec!["er 5".to_owned()],
        ..GameQuery::default()
    };
    let answers = |database: &Database| {
        let mut list = database.clone();
        let named = list.query(&by_name, None).unwrap();
        let page = list.query(&GameQuery::default(), Some(NonZeroUsize::MIN));
        let positions = targets.each_ref().map(|target| {
            let all = search(database, target, None, 1, None).unwrap();
            format!(
                "{all:?} {:?}",
                search(database, target, None, 1, Some(&years)).unwrap()
            )
        });
        format!("{named:?} {:?} {positions:?}", page.unwrap())
    };
    let expected = answers(&without_index(&path).unwrap());
    let bytes = fs::read(&path).unwrap();
    let index = indexes(&bytes)[0].clone();
    let mut changed = bytes.clone();
    // Every byte would take a minute. Seven meets each byte of the numbers in turn.
    for offset in index.step_by(7) {
        changed[offset] ^= 1;
        fs::write(&path, &changed).unwrap();
        let mut database = Database::open(&path).unwrap();
        assert!(answers(&database) == expected, "changed byte {offset}");
        let game = database.game(NonZeroU64::new(137).unwrap()).unwrap();
        assert_eq!(game.as_ref(), Some(&games[136]), "changed byte {offset}");
        changed[offset] ^= 1;
    }
}

#[test]
fn damage_never_joins_other_games_of_two_collections() {
    let directory = Directory::new("damaged-shared").unwrap();
    let paths = ["first", "second"].map(|name| directory.0.join(name));
    let games: Vec<_> = (0..180)
        .map(|number| {
            let moves = if number % 9 == 0 { "d4 d5" } else { "e4 e5" };
            let white = format!("Player {}", number % 11);
            let tags = [("White", white.as_str()), ("Black", "Bea")];
            play(&tags, moves, WHITE.into()).unwrap()
        })
        .collect();
    store(&paths[0], &games[..135]).unwrap();
    store(&paths[1], &games[24..]).unwrap();
    let targets = ["e4", "d4 d5"].map(|moves| after(moves).unwrap());
    let answers = |sources: &[Database]| {
        targets.each_ref().map(|target| {
            let page = NonZeroUsize::MIN;
            let found = Database::compare_position(sources, target, None, None, page);
            format!("{:?}", found.unwrap())
        })
    };
    let expected = answers(&paths.each_ref().map(|path| without_index(path).unwrap()));
    for path in &paths {
        let bytes = fs::read(path).unwrap();
        let index = indexes(&bytes)[0].clone();
        let mut changed = bytes.clone();
        for offset in index.step_by(29) {
            changed[offset] ^= 1;
            fs::write(path, &changed).unwrap();
            let sources = paths.each_ref().map(|path| Database::open(path).unwrap());
            assert!(answers(&sources) == expected, "changed byte {offset}");
            changed[offset] ^= 1;
        }
        fs::write(path, &bytes).unwrap();
    }
}

#[test]
fn many_callers_share_one_index() {
    let directory = Directory::new("callers").unwrap();
    let path = directory.0.join("games");
    let games = varied_games(400).unwrap();
    store(&path, &games).unwrap();
    let database = Database::open(&path).unwrap();
    let occurrences = occurrences(&games);
    thread::scope(|scope| {
        for caller in 0..8 {
            let (database, occurrences) = (database.clone(), &occurrences);
            scope.spawn(move || {
                for (target, games) in occurrences.iter().skip(caller).step_by(8) {
                    assert_answer(&database, target, games, None, 1, None);
                    let years = Some(&(1998..=1998));
                    assert_answer(&database, target, games, None, 1, years);
                }
            });
        }
    });
}

/// No system grants a stack of 2^47 bytes, so in this process no thread can be started.
#[cfg(unix)]
#[test]
fn answers_stay_the_same_when_no_more_threads_can_be_started() -> Result<()> {
    let output = process::Command::new(env::current_exe()?)
        .args([
            "--exact",
            "every_position_of_every_game_gets_the_answer_of_a_replay",
            "searches_across_collections_agree_with_and_without_an_index",
        ])
        .env("RUST_MIN_STACK", (1_u64 << 47).to_string())
        .output()?;
    let report = String::from_utf8(output.stdout)?;
    assert!(output.status.success(), "{report}");
    assert!(report.contains("2 passed"), "{report}");
    Ok(())
}

#[test]
fn an_illegal_move_gets_no_index() {
    let directory = Directory::new("illegal").unwrap();
    let path = directory.0.join("games");
    let games = vec![play(&[], "e4", Outcome::Unknown).unwrap(); 127];
    store(&path, &games).unwrap();
    let mut bytes = fs::read(&path).unwrap();
    // The moves follow the games, which take three bytes each. The only block ends before its
    // checksum, which is also that of the segment.
    let (start, moves, end) = (28, 28 + 127 * 3, 28 + 127 * 5);
    assert_eq!(bytes[moves..moves + 2], 0x070c_u16.to_le_bytes());
    // e2 to e5, with all checksums updated.
    bytes[moves..moves + 2].copy_from_slice(&0x090c_u16.to_le_bytes());
    let block = crc32fast::hash(&bytes[start..end]).to_le_bytes();
    bytes[end..end + 4].copy_from_slice(&block);
    let state = end + 4;
    let segment = crc32fast::hash(&block).to_le_bytes();
    bytes[state + 100..state + 104].copy_from_slice(&segment);
    let newest = crc32fast::hash(&bytes[state..]).to_le_bytes();
    bytes[24..28].copy_from_slice(&newest);
    fs::write(&path, &bytes).unwrap();
    assert!(Database::open(&path).unwrap().verify().is_ok());
    // The next game is the first that needs an index.
    let error = append_database_game(&path, &games[0]).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    assert!(fs::read(&path).unwrap() == bytes);
    assert_eq!(fs::read_dir(&directory.0).unwrap().count(), 1);
}

#[test]
fn a_collection_has_the_documented_layout() {
    let directory = Directory::new("layout").unwrap();
    let path = directory.0.join("games");
    store(&path, &varied_games(128).unwrap()).unwrap();
    let mut bytes = fs::read(&path).unwrap();
    assert_eq!(bytes[..12], *b"ZOBRIST\0\x03\0\0\0");
    let state = u64::from_le_bytes(bytes[12..20].try_into().unwrap());
    let state = usize::try_from(state).unwrap();
    assert_eq!(bytes.len(), state + 44 + 60 + 16);
    // Leave out the time of the save, its checksum and that of the state.
    bytes[24..28].fill(0);
    bytes[state + 8..state + 16].fill(0);
    bytes[state + 24..state + 28].fill(0);
    // Raise the format version whenever this changes.
    assert_eq!(
        (bytes.len(), crc32fast::hash(&bytes)),
        (32132, 2_130_862_087)
    );
}

#[test]
fn annotated_games_are_found_with_and_without_an_index() {
    let directory = Directory::new("annotated").unwrap();
    let path = directory.0.join("games");
    let mut games = varied_games(700).unwrap();
    for (index, game) in games.iter_mut().enumerate() {
        if index % 7 == 3 {
            let mut annotated = GameBuilder::new(vec![tag("White", "Bo")], Chess::new());
            annotated.play("e4".parse().unwrap()).unwrap();
            annotated.annotate(AnnotationSymbol(4)).unwrap();
            annotated.comment("[%cal Ge2e4] A rare\nblunder".to_owned());
            annotated.play("e5".parse().unwrap()).unwrap();
            annotated.begin_variation().unwrap();
            annotated.play("c5".parse().unwrap()).unwrap();
            annotated.annotate(AnnotationSymbol::NOVELTY).unwrap();
            annotated.end_variation();
            // The file marks this comment, because it stands before its move.
            annotated.comment("[%zobrist literal] quoted".to_owned());
            *game = annotated.finish(WHITE.into());
        }
    }
    grow(&path, &games, 650).unwrap();
    let every = |number: u64| number % 7 == 4;
    let none = |_| false;
    for (query, expected) in [
        (
            AnnotationQuery {
                text: "a RARE blunder".to_owned(),
                ..AnnotationQuery::default()
            },
            &every as &dyn Fn(u64) -> bool,
        ),
        (
            AnnotationQuery {
                text: "cal".to_owned(),
                ..AnnotationQuery::default()
            },
            &none,
        ),
        (
            AnnotationQuery {
                text: "zobrist literal".to_owned(),
                ..AnnotationQuery::default()
            },
            &every,
        ),
        (
            AnnotationQuery {
                kinds: vec![
                    AnnotationKind::Comment,
                    AnnotationKind::Variation,
                    AnnotationKind::Shape,
                    AnnotationKind::Novelty,
                ],
                symbols: vec![AnnotationSymbol(2), AnnotationSymbol(4)],
                ..AnnotationQuery::default()
            },
            &every,
        ),
        (
            AnnotationQuery {
                symbols: vec![AnnotationSymbol(2)],
                ..AnnotationQuery::default()
            },
            &none,
        ),
    ] {
        for database in [
            Database::open(&path).unwrap(),
            without_index(&path).unwrap(),
        ] {
            // The second and third question add games to what the first one read.
            for rows in [&[1, 5][..], &[0, 1, 2, 3], &[0, 1, 2, 3, 4, 5, 6]] {
                let among = |row: &PgnGameRow| rows.contains(&(row.number % 7));
                let found = database.annotated_games(&query, among).unwrap();
                for number in 1..=700 {
                    if rows.contains(&(number % 7)) {
                        let found = found.contains(number);
                        assert_eq!(found, expected(number), "{query:?} {number}");
                    }
                }
                assert!(!found.contains(701));
            }
        }
    }
}

#[test]
fn games_with_a_material_are_found_with_and_without_an_index() {
    let directory = Directory::new("material").unwrap();
    let path = directory.0.join("games");
    let games = varied_games(700).unwrap();
    grow(&path, &games, 650).unwrap();
    let any = || SideMaterial {
        queens: 0..=9,
        rooks: 0..=9,
        bishops: 0..=9,
        knights: 0..=9,
        pawns: 0..=9,
    };
    let query = |positions| MaterialQuery {
        white: SideMaterial {
            pawns: 7..=7,
            ..any()
        },
        black: SideMaterial {
            knights: 0..=1,
            ..any()
        },
        bishops: None,
        reversed: true,
        positions: NonZeroUsize::new(positions).unwrap(),
    };
    let mut matches = 0;
    for positions in [1, 4] {
        let expected = games.iter().map(|game| {
            let start = game.start_position().clone();
            let after = game.steps().map(|step| step.position_after());
            let mut in_a_row = 0;
            std::iter::once(start).chain(after).any(|position| {
                let count = |side: Color| {
                    let own = position.board().by_color(side);
                    let pawns = (position.board().pawns() & own).count();
                    (pawns, (position.board().knights() & own).count())
                };
                let [white, black] = [count(Color::White), count(Color::Black)];
                let fits = white.0 == 7 && black.1 < 2 || black.0 == 7 && white.1 < 2;
                in_a_row = if fits { in_a_row + 1 } else { 0 };
                in_a_row == positions
            })
        });
        let expected: Vec<bool> = expected.collect();
        matches += expected.iter().filter(|matches| **matches).count();
        for database in [
            Database::open(&path).unwrap(),
            without_index(&path).unwrap(),
        ] {
            for first in [500, 1] {
                let among = |row: &PgnGameRow| row.number >= first;
                let found = database
                    .games_with_material(&query(positions), among)
                    .unwrap();
                for (number, expected) in (1..).zip(&expected) {
                    if number >= first {
                        assert_eq!(found.contains(number), *expected, "game {number}");
                    }
                }
            }
        }
    }
    assert!((50..1350).contains(&matches), "{matches}");
}

#[test]
fn games_with_pieces_on_their_squares_are_found_with_and_without_an_index() {
    let directory = Directory::new("placement").unwrap();
    let path = directory.0.join("games");
    let games = varied_games(700).unwrap();
    grow(&path, &games, 650).unwrap();
    let boards: Vec<Vec<Board>> = games
        .iter()
        .map(|game| {
            let after = game.steps().map(|step| step.position_after());
            std::iter::once(game.start_position().clone())
                .chain(after)
                .map(|position| position.board().clone())
                .collect()
        })
        .collect();
    let late = boards[99].last().unwrap().clone();
    let few = {
        let mut pieces = Board::empty();
        for (square, piece) in late.iter().step_by(5) {
            pieces.set_piece_at(square, piece);
        }
        pieces
    };
    for (pieces, exact) in [(few, false), (late, true)] {
        for reversed in [false, true] {
            let mut wanted = vec![pieces.clone()];
            if reversed {
                wanted.push(pieces.clone().into_mirrored());
            }
            let expected: Vec<bool> = boards
                .iter()
                .map(|boards| {
                    boards.iter().any(|board| {
                        wanted.iter().any(|wanted| {
                            let stands = |(square, piece)| board.piece_at(square) == Some(piece);
                            wanted.iter().all(stands) && (!exact || wanted == board)
                        })
                    })
                })
                .collect();
            assert!(expected[99]);
            assert!(expected.contains(&false));
            let query = PlacementQuery {
                pieces: pieces.clone(),
                exact,
                reversed,
            };
            for database in [
                Database::open(&path).unwrap(),
                without_index(&path).unwrap(),
            ] {
                for first in [500, 1] {
                    let among = |row: &PgnGameRow| row.number >= first;
                    let found = database.games_with_placement(&query, among).unwrap();
                    for (number, expected) in (1..).zip(&expected) {
                        if number >= first {
                            assert_eq!(found.contains(number), *expected, "game {number}");
                        }
                    }
                }
            }
        }
    }
}

#[test]
fn a_changed_byte_of_an_index_is_reported_wherever_it_lies() {
    let directory = Directory::new("verified").unwrap();
    let path = directory.0.join("games");
    let games = varied_games(604).unwrap();
    grow(&path, &games, 400).unwrap();
    let bytes = fs::read(&path).unwrap();
    let ranges = indexes(&bytes);
    assert_eq!(ranges.len(), 2);
    assert!(Database::open(&path).unwrap().verify_index().is_ok());
    let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
    // Every byte would take minutes. The step is a prime, so that it meets all kinds of regions.
    for place in ranges.into_iter().flat_map(|range| range.step_by(97)) {
        write_at(&file, &[bytes[place] ^ 1], place).unwrap();
        let database = Database::open(&path).unwrap();
        let checked = database.verify_index();
        assert!(matches!(checked, Err(OpenError::Damaged)), "byte {place}");
        write_at(&file, &[bytes[place]], place).unwrap();
    }
    let database = Database::open(&path).unwrap();
    assert!(database.verify_index().is_ok());
    assert!(database.verify().is_ok());
}

#[test]
fn a_missing_index_is_reported_only_for_many_games() {
    let directory = Directory::new("missing").unwrap();
    for (count, is_sound) in [(127, true), (128, false)] {
        let path = directory.0.join(count.to_string());
        store(&path, &varied_games(count).unwrap()).unwrap();
        assert!(Database::open(&path).unwrap().verify_index().is_ok());
        let mut bytes = fs::read(&path).unwrap();
        let state = usize::from_le_bytes(array::from_fn(|index| bytes[12 + index]));
        let stored = indexes(&bytes).len();
        // The newest state names no index any more.
        bytes[state + 40..state + 44].fill(0);
        bytes.truncate(bytes.len() - 16 * stored);
        let length = u32::try_from(bytes.len() - state).unwrap();
        bytes[20..24].copy_from_slice(&length.to_le_bytes());
        let checksum = crc32fast::hash(&bytes[state..]);
        bytes[24..28].copy_from_slice(&checksum.to_le_bytes());
        fs::write(&path, bytes).unwrap();
        let database = Database::open(&path).unwrap();
        assert!(database.verify().is_ok());
        assert_eq!(database.verify_index().is_ok(), is_sound);
    }
}
