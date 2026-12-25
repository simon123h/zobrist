//! Public monthly game archives from Chess.com, read without an account.

use std::borrow::Cow;
use std::io::{self, Read};
use std::num::NonZeroU64;
use std::sync::Arc;

use zobrist_core::pgn::{self, Entry};
use zobrist_store::{GameKey, PendingWrite, PgnBatch};

use crate::{Endpoint, FetchError, read_bounded, request};

const MAX_ARCHIVE_BYTES: u64 = 64 << 20;

/// The lowercase form of a public Chess.com username, which is safe in an archive address.
pub fn chess_com_username(name: &str) -> io::Result<String> {
    let valid = (3..=25).contains(&name.len())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    if !valid {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Enter a public Chess.com username.",
        ));
    }
    Ok(name.to_ascii_lowercase())
}

/// Fetch the player's public games of one YYYY-MM month before the caller chooses their
/// collection. Returns `None` for a month without games. An abandoned write returns an
/// `Interrupted` error, and any error leaves nothing to publish.
pub fn chess_com_games_for_import(
    username: &str,
    month: &str,
    write: &Arc<PendingWrite>,
) -> io::Result<Option<PgnBatch>> {
    let path = archive_path(username, month)?;
    let archive = request(
        Endpoint::ChessCom(&path),
        "application/x-chess-pgn",
        None,
        |response| {
            let source = WhilePending {
                source: response,
                write,
            };
            read_bounded(source, MAX_ARCHIVE_BYTES)
        },
    );
    // Report a cancelled download as cancelled, whatever else became of it.
    write.check()?;
    stage_archive(&archive.map_err(archive_error)?, write)
}

/// The ID that Chess.com gives a game, such as `live/123`, from the `Link` tag of its export.
/// Older exports number live and daily games separately. Newer ones hold a UUID instead.
pub const CHESS_COM_GAME: GameKey = GameKey(&[("Link", chess_com_id)]);

fn chess_com_id(link: &str) -> Option<Cow<'_, str>> {
    let path = link.strip_prefix("https://www.chess.com/")?;
    let (kind, id) = path
        .strip_prefix("game/")
        .and_then(|rest| rest.split_once('/'))
        .or_else(|| path.split_once("/game/"))?;
    let numbered = id
        .parse::<NonZeroU64>()
        .is_ok_and(|number| number.to_string() == id);
    (matches!(kind, "live" | "daily") && (numbered || is_uuid(id)))
        .then(|| format!("{kind}/{id}").into())
}

fn is_uuid(id: &str) -> bool {
    id.split('-').map(str::len).eq([8, 4, 4, 4, 12])
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f' | b'-'))
}

fn archive_path(username: &str, month: &str) -> io::Result<String> {
    let username = chess_com_username(username)?;
    let valid = matches!(
        month.as_bytes(),
        [year @ .., b'-', tens, units]
            if year.len() == 4
                && year.iter().all(u8::is_ascii_digit)
                && matches!((tens, units), (b'0', b'1'..=b'9') | (b'1', b'0'..=b'2'))
    );
    if !valid {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Enter a valid month in YYYY-MM format.",
        ));
    }
    let month = month.replace('-', "/");
    Ok(format!("/pub/player/{username}/games/{month}/pgn"))
}

/// Ends a download at its next read once the player has cancelled the import.
struct WhilePending<'a, R> {
    source: R,
    write: &'a PendingWrite,
}

impl<R: Read> Read for WhilePending<'_, R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        // Readers retry an `Interrupted` error forever, so it must not keep its kind here.
        self.write.check().map_err(io::Error::other)?;
        self.source.read(buffer)
    }
}

fn archive_error(error: FetchError) -> io::Error {
    io::Error::other(match error {
        FetchError::NotFound => "Chess.com could not find this player or month.",
        FetchError::RateLimited => "Chess.com received too many requests. Try again later.",
        FetchError::TooLarge => "The Chess.com archive for this month is too large.",
        FetchError::Unavailable
        | FetchError::Unauthorized
        | FetchError::InvalidLink
        | FetchError::InvalidGame
        | FetchError::UnsupportedVariant
        | FetchError::Unfinished => "Could not download games from Chess.com.",
    })
}

fn stage_archive(archive: &[u8], write: &Arc<PendingWrite>) -> io::Result<Option<PgnBatch>> {
    let text = std::str::from_utf8(archive).map_err(|_| invalid_archive())?;
    if text.trim().is_empty() {
        return Ok(None);
    }
    let mut batch = PgnBatch::for_task(write)?;
    let mut staged = Ok(());
    pgn::read_games(archive, |entry| {
        if staged.is_ok() {
            staged = stage_game(&mut batch, text, &entry);
        }
    })?;
    staged.map(|()| Some(batch))
}

fn stage_game(batch: &mut PgnBatch, archive: &str, entry: &Entry) -> io::Result<()> {
    let Entry::Game {
        game,
        range: Some(range),
        ..
    } = entry
    else {
        return Err(invalid_archive());
    };
    CHESS_COM_GAME.of(game).ok_or_else(invalid_archive)?;
    let start = usize::try_from(range.start).map_err(io::Error::other)?;
    let end = usize::try_from(range.end).map_err(io::Error::other)?;
    batch.push(archive.get(start..end).ok_or_else(invalid_archive)?)
}

fn invalid_archive() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "The Chess.com archive contains an incomplete or invalid game.",
    )
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use zobrist_store::{AddedGames, Database};

    use super::*;

    // Both games carry the same ID, because live and daily games are counted separately.
    const ARCHIVE: &str = r#"[Event "Live Chess"]
[Site "Chess.com"]
[Date "2024.02.03"]
[Round "-"]
[White "RookExample"]
[Black "CedarExample"]
[Result "1-0"]
[CurrentPosition "r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4"]
[Timezone "UTC"]
[ECO "C20"]
[ECOUrl "https://www.chess.com/openings/Kings-Pawn-Opening"]
[UTCDate "2024.02.03"]
[UTCTime "18:04:05"]
[WhiteElo "1510"]
[BlackElo "1498"]
[TimeControl "180+2"]
[Termination "RookExample won by checkmate"]
[StartTime "18:04:05"]
[EndDate "2024.02.03"]
[EndTime "18:05:06"]
[Link "https://www.chess.com/game/live/0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1b"]

1. e4 {[%clk 0:03:01.9]} 1... e5 {[%clk 0:03:01.1]} 2. Qh5 {[%clk 0:03:00.2]} 2... Nc6 {[%clk 0:02:58]} 3. Bc4 {[%clk 0:02:59.7]} 3... Nf6 {[%clk 0:02:57.4]} 4. Qxf7# {[%clk 0:02:58.8]} 1-0

[Event "Let's Play!"]
[Site "Chess.com"]
[Date "2024.01.29"]
[Round "-"]
[White "CedarExample"]
[Black "RookExample"]
[Result "1/2-1/2"]
[Timezone "UTC"]
[TimeControl "1/259200"]
[Termination "Game drawn by agreement"]
[EndDate "2024.02.10"]
[Link "https://www.chess.com/game/daily/0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1b"]

1. d4 {[%clk 71:59:12]} 1... d5 {[%clk 70:01:33]} 1/2-1/2
"#;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> io::Result<Self> {
            let process = std::process::id();
            let path = std::env::temp_dir().join(format!("zobrist-chess-com-{name}-{process}"));
            fs::create_dir(&path)?;
            Ok(Self(path))
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _removed = fs::remove_dir_all(&self.0);
        }
    }

    fn staged(archive: &str) -> io::Result<PgnBatch> {
        stage_archive(archive.as_bytes(), &Arc::default())?
            .ok_or_else(|| io::Error::other("The archive has no games."))
    }

    #[test]
    fn an_archive_keeps_every_byte_of_its_games() -> io::Result<()> {
        let folder = Folder::new("bytes")?;
        let path = folder.0.join("games.pgn");
        assert_eq!(staged(ARCHIVE)?.append_to(&path, None)?, (2, None));
        assert_eq!(fs::read_to_string(&path)?, ARCHIVE);
        for empty in ["", "\r\n"] {
            assert!(stage_archive(empty.as_bytes(), &Arc::default())?.is_none());
        }
        Ok(())
    }

    #[test]
    fn a_repeated_month_adds_no_game_twice() -> io::Result<()> {
        let folder = Folder::new("repeat")?;
        let path = folder.0.join("Chess.com rookexample.zobrist");
        let open = || Database::open(&path).map_err(io::Error::other);
        let add = |expected| {
            staged(ARCHIVE)?.add_new_to_database(&path, expected, CHESS_COM_GAME, |_| Ok(()))
        };
        assert_eq!(
            add(None)?,
            AddedGames {
                added: 2,
                skipped: 0,
                left_out: 0
            }
        );
        let identity = open()?.file_identity()?;
        assert_eq!(
            add(Some(identity))?,
            AddedGames {
                added: 0,
                skipped: 2,
                left_out: 0
            }
        );
        let games = open()?
            .games()
            .map_err(io::Error::other)?
            .map(|game| {
                let game = game.map_err(io::Error::other)?;
                Ok((CHESS_COM_GAME.of(&game), game.counts().main_line_moves))
            })
            .collect::<io::Result<Vec<_>>>()?;
        assert_eq!(
            games,
            [
                (
                    Some("live/0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1b".to_owned()),
                    7
                ),
                (
                    Some("daily/0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1b".to_owned()),
                    2
                )
            ]
        );
        Ok(())
    }

    #[test]
    fn a_variant_the_board_cannot_play_is_left_out_of_the_collection() -> io::Result<()> {
        let folder = Folder::new("variant")?;
        let path = folder.0.join("Chess.com rookexample.zobrist");
        let archive = format!(
            "{ARCHIVE}\n[Variant \"Antichess\"]\n[Result \"1-0\"]\n[Link \"https://www.chess.com/game/live/7\"]\n\n1. Ke3 1-0\n"
        );
        assert_eq!(
            staged(&archive)?.add_new_to_database(&path, None, CHESS_COM_GAME, |_| Ok(()))?,
            AddedGames {
                added: 2,
                skipped: 0,
                left_out: 1
            }
        );
        Ok(())
    }

    #[test]
    fn one_bad_game_rejects_the_whole_archive() {
        let live = "https://www.chess.com/game/live/0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1b";
        for archive in [
            ARCHIVE.replace(&format!("[Link \"{live}\"]\n"), ""),
            ARCHIVE.replace(
                live,
                "https://example.invalid/game/live/0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1b",
            ),
            ARCHIVE.replace("5 {[%clk 70:01:33]} 1/2-1/2", "5"),
            ARCHIVE.replace("5 {[%clk 70:01:33]} 1/2-1/2", "5 {[%clk 70:"),
            ARCHIVE.replace("1... d5", "1... Ke4"),
            ARCHIVE.replace("1/2-1/2", "*"),
            "<html>Busy</html>".to_owned(),
        ] {
            let error = staged(&archive).err().map(|error| error.kind());
            assert_eq!(error, Some(io::ErrorKind::InvalidData), "{archive}");
        }
        assert!(stage_archive(b"[White \"\xff\"]\n\n1. e4 1-0\n", &Arc::default()).is_err());
    }

    #[test]
    fn a_game_is_known_by_its_chess_com_link() -> io::Result<()> {
        let id = |link: &str| -> io::Result<Option<String>> {
            let mut found = None;
            let record = format!("[Link \"{link}\"]\n\n1. e4 e5 1-0\n");
            pgn::read_games(record.as_bytes(), |entry| {
                if let Entry::Game { game, .. } = entry {
                    found = CHESS_COM_GAME.of(&game);
                }
            })?;
            Ok(found)
        };
        for (link, expected) in [
            ("https://www.chess.com/game/live/42", "live/42"),
            ("https://www.chess.com/live/game/42", "live/42"),
            ("https://www.chess.com/game/daily/42", "daily/42"),
            ("https://www.chess.com/daily/game/42", "daily/42"),
            (
                "https://www.chess.com/game/live/0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1b",
                "live/0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1b",
            ),
            (
                "https://www.chess.com/game/daily/0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1b",
                "daily/0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1b",
            ),
        ] {
            assert_eq!(id(link)?.as_deref(), Some(expected), "{link}");
        }
        for link in [
            "",
            "http://www.chess.com/game/live/42",
            "https://www.chess.com.example.invalid/game/live/42",
            "https://www.chess.com/game/live/",
            "https://www.chess.com/game/live/0",
            "https://www.chess.com/game/live/042",
            "https://www.chess.com/game/live/+42",
            "https://www.chess.com/game/live/42/analysis",
            "https://www.chess.com/game/live/0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1",
            "https://www.chess.com/game/live/0B1C2D3E-4F50-11EF-8A9B-6C7D8E9F0A1B",
            "https://www.chess.com/game/live/0b1c2d3e-4f5-011ef-8a9b-6c7d8e9f0a1b",
            "https://www.chess.com/game/live/0b1c2d3e-4f50-11ef-8a9b-6c7d8e9f0a1b?move=3",
            "https://www.chess.com/game/live/42?move=3",
            "https://www.chess.com/game/computer/42",
            "https://www.chess.com/analysis/game/42",
        ] {
            assert_eq!(id(link)?, None, "{link}");
        }
        Ok(())
    }

    #[test]
    fn an_address_needs_a_safe_name_and_a_calendar_month() {
        assert_eq!(chess_com_username("Rook_Ex-1").unwrap(), "rook_ex-1");
        assert_eq!(
            archive_path("RookExample", "2024-02").unwrap(),
            "/pub/player/rookexample/games/2024/02/pgn"
        );
        for month in ["2024-01", "2024-09", "2024-10", "2024-12"] {
            assert!(archive_path("RookExample", month).is_ok(), "{month}");
        }
        for name in [
            "",
            "ab",
            "abcdefghijklmnopqrstuvwxyz",
            " rook",
            "rook/games",
            "rook?x=1",
            "../rook",
            "rook%2f",
            "Müller",
        ] {
            assert_eq!(
                chess_com_username(name).unwrap_err().to_string(),
                "Enter a public Chess.com username."
            );
            assert!(archive_path(name, "2024-02").is_err(), "{name}");
        }
        for month in [
            "",
            "2024",
            "2024-00",
            "2024-13",
            "2024-2",
            "2024/02",
            "2024-02-01",
            "24-02",
            "+024-02",
            "2024-0２",
        ] {
            assert_eq!(
                archive_path("RookExample", month).unwrap_err().to_string(),
                "Enter a valid month in YYYY-MM format.",
                "{month}"
            );
        }
    }

    #[test]
    fn cancelling_ends_a_download_that_is_still_arriving() {
        struct CancelledAfterOneRead<'a>(&'a PendingWrite);
        impl Read for CancelledAfterOneRead<'_> {
            fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
                assert!(self.0.try_abandon(), "read again after the cancellation");
                buffer[0] = b'[';
                Ok(1)
            }
        }
        let write = PendingWrite::default();
        let source = WhilePending {
            source: CancelledAfterOneRead(&write),
            write: &write,
        };
        assert_eq!(
            read_bounded(source, MAX_ARCHIVE_BYTES),
            Err(FetchError::Unavailable)
        );
    }

    #[cfg(feature = "fixture")]
    mod site {
        use std::io::{BufRead as _, BufReader, Write as _};
        use std::net::{TcpListener, TcpStream};
        use std::process::Command;

        use super::*;

        const CHILD: &str = "ZOBRIST_CHESS_COM_TEST_CHILD";
        const FEBRUARY: &str = "GET /pub/player/rookexample/games/2024/02/pgn HTTP/1.1";

        type TestResult = Result<(), Box<dyn std::error::Error>>;

        /// A status, a body, and how many more bytes than the body the header announces.
        type Reply = (u16, &'static str, usize);

        fn february(write: &Arc<PendingWrite>) -> io::Result<Option<PgnBatch>> {
            chess_com_games_for_import("RookExample", "2024-02", write)
        }

        fn failure() -> String {
            february(&Arc::default())
                .err()
                .map_or_else(|| "no error".to_owned(), |error| error.to_string())
        }

        #[test]
        fn one_public_request_fetches_the_month() -> TestResult {
            with_site(&[(200, ARCHIVE, 0), (200, "", 0)], &[FEBRUARY; 2], || {
                let folder = Folder::new("site").unwrap();
                let path = folder.0.join("games.pgn");
                let batch = february(&Arc::default()).unwrap().unwrap();
                assert_eq!(batch.append_to(&path, None).unwrap(), (2, None));
                assert_eq!(fs::read_to_string(&path).unwrap(), ARCHIVE);
                assert!(february(&Arc::default()).unwrap().is_none());
            })
        }

        #[test]
        fn a_failed_answer_yields_no_games_and_a_pause_stops_requests() -> TestResult {
            with_site(
                &[
                    (404, "", 0),
                    (302, "", 0),
                    (503, "", 0),
                    (200, ARCHIVE, 1),
                    (429, "", 0),
                ],
                &[FEBRUARY; 5],
                || {
                    for (name, month) in [("../rook", "2024-02"), ("RookExample", "2024-13")] {
                        assert!(chess_com_games_for_import(name, month, &Arc::default()).is_err());
                    }
                    assert_eq!(failure(), "Chess.com could not find this player or month.");
                    for _ in 0..3 {
                        assert_eq!(failure(), "Could not download games from Chess.com.");
                    }
                    for _ in 0..2 {
                        assert_eq!(
                            failure(),
                            "Chess.com received too many requests. Try again later."
                        );
                    }
                },
            )
        }

        #[test]
        fn a_cancelled_import_returns_an_interruption_instead_of_games() -> TestResult {
            with_site(&[(200, ARCHIVE, 0)], &[FEBRUARY], || {
                let write = Arc::new(PendingWrite::default());
                write.abandon();
                assert_eq!(
                    february(&write).err().map(|error| error.kind()),
                    Some(io::ErrorKind::Interrupted)
                );
            })
        }

        fn with_site(replies: &'static [Reply], expected: &[&str], exercise: fn()) -> TestResult {
            if std::env::var_os(CHILD).is_some() {
                exercise();
                return Ok(());
            }
            // Only the child uses the fixture port, so concurrent tests keep their own origin.
            let site = TcpListener::bind(("127.0.0.1", 0))?;
            let port = site.local_addr()?.port();
            let fixture = std::thread::spawn(move || serve(&site, replies));
            let thread = std::thread::current();
            let test_name = thread
                .name()
                .ok_or_else(|| io::Error::other("Missing test name"))?;
            let child = Command::new(std::env::current_exe()?)
                .args(["--exact", test_name])
                .env(CHILD, "1")
                .env("ZOBRIST_TEST_EXPORT_PORT", port.to_string())
                .status()?;
            drop(TcpStream::connect(("127.0.0.1", port))?);
            let requests = fixture
                .join()
                .map_err(|_| io::Error::other("Fixture failed"))??;
            assert!(child.success());
            assert_eq!(requests, expected);
            Ok(())
        }

        fn serve(site: &TcpListener, replies: &[Reply]) -> io::Result<Vec<String>> {
            let mut requests = Vec::new();
            for stream in site.incoming() {
                let mut stream = stream?;
                let headers = BufReader::new(&stream)
                    .lines()
                    .take_while(|line| !matches!(line, Ok(value) if value.is_empty()))
                    .collect::<io::Result<Vec<_>>>()?;
                let Some(first) = headers.first() else {
                    break;
                };
                let private = headers.iter().any(|line| {
                    let name = line.split(':').next().unwrap_or_default();
                    name.eq_ignore_ascii_case("Authorization")
                        || name.eq_ignore_ascii_case("Cookie")
                });
                let reply = replies.get(requests.len()).copied();
                let (status, body, missing) = reply.unwrap_or((500, "", 0));
                requests.push(if private {
                    format!("private {first}")
                } else {
                    first.clone()
                });
                write!(
                    stream,
                    "HTTP/1.1 {status} Fixture\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len() + missing
                )?;
            }
            Ok(requests)
        }
    }
}
