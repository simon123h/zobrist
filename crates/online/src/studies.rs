//! Read-only access to the linked player's Lichess studies.

use std::io;

use super::{
    Endpoint, FetchError, REQUEST_TIMEOUT, player::valid_username, read_bounded, read_response,
    request, valid_id,
};

/// Instructions for accounts connected without study access.
pub const RECONNECT_STUDIES: &str =
    "Open User, disconnect Lichess and reconnect to read your studies.";

/// A study from the player's list, without its private chapter contents.
#[derive(Debug, PartialEq, Eq)]
pub struct Study {
    /// Identifier used by Lichess to export the chapters together.
    pub id: String,
    /// Study title as shown on Lichess.
    pub name: String,
}

/// List studies owned by the connected player, including private studies.
pub fn list_studies(username: &str, token: &str) -> io::Result<Vec<Study>> {
    if !valid_username(username) {
        return Err(io::Error::other("Invalid Lichess username."));
    }
    let bytes = request(
        Endpoint::Studies(&format!("by/{username}"), token),
        "application/x-ndjson",
        Some(REQUEST_TIMEOUT),
        read_response,
    )
    .map_err(study_error)?;
    parse_studies(&bytes)
}

fn parse_studies(bytes: &[u8]) -> io::Result<Vec<Study>> {
    let invalid = || io::Error::other("Could not read the Lichess study list.");
    bytes
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.trim_ascii().is_empty())
        .map(|line| {
            let record: serde_json::Value = serde_json::from_slice(line).map_err(|_| invalid())?;
            let id = record["id"]
                .as_str()
                .filter(|id| valid_id(id))
                .ok_or_else(invalid)?;
            let name = record["name"]
                .as_str()
                .filter(|name| !name.trim().is_empty())
                .ok_or_else(invalid)?;
            Ok(Study {
                id: id.to_owned(),
                name: name.to_owned(),
            })
        })
        .collect()
}

/// Fetch every chapter as one annotated PGN, preserving board orientation.
pub fn download_study(id: &str, token: &str) -> io::Result<Vec<u8>> {
    if !valid_id(id) {
        return Err(io::Error::other("Invalid Lichess study ID."));
    }
    request(
        Endpoint::Studies(&format!("{id}.pgn?orientation=true"), token),
        "application/x-chess-pgn",
        Some(REQUEST_TIMEOUT),
        |response| read_bounded(response, 32 << 20),
    )
    .map_err(study_error)
}

/// The study that a chapter comes from, read from the address in its `ChapterURL` tag.
#[must_use]
pub fn chapter_study(url: &str) -> Option<&str> {
    let (id, _chapter) = url
        .strip_prefix("https://lichess.org/study/")?
        .split_once('/')?;
    valid_id(id).then_some(id)
}

fn study_error(error: FetchError) -> io::Error {
    io::Error::other(match error {
        FetchError::Unauthorized => RECONNECT_STUDIES,
        FetchError::RateLimited => return io::Error::other(error),
        FetchError::NotFound => "Lichess could not find this study or player.",
        FetchError::TooLarge => "The Lichess study response is too large.",
        FetchError::Unavailable
        | FetchError::InvalidLink
        | FetchError::InvalidGame
        | FetchError::UnsupportedVariant
        | FetchError::Unfinished => "Could not load studies from Lichess.",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chapter_address_names_its_study() {
        assert_eq!(
            chapter_study("https://lichess.org/study/a12Cd3E4/9zYxWvU8"),
            Some("a12Cd3E4")
        );
        for other in [
            "https://lichess.org/a12Cd3E4",
            "https://lichess.org/study/a12Cd3E4",
            "https://lichess.org/study/by/9zYxWvU8",
            "https://example.org/study/a12Cd3E4/9zYxWvU8",
        ] {
            assert_eq!(chapter_study(other), None);
        }
    }

    #[test]
    fn reads_complete_study_lists_and_rejects_malformed_records() -> io::Result<()> {
        assert_eq!(parse_studies(b"\n")?, []);
        let studies = parse_studies(
            br#"{"id":"a12Cd3E4","name":"Endgames","updatedAt":10}

{"id":"1234abcd","name":"Repertoire"}"#,
        )?;
        assert_eq!(studies[0].name, "Endgames");
        assert_eq!(studies[1].id, "1234abcd");
        for invalid in [
            r#"{"id":"../study","name":"Games"}"#,
            r#"{"id":"a12Cd3E4","name":" "}"#,
            "truncated",
        ] {
            assert!(parse_studies(invalid.as_bytes()).is_err());
        }
        assert_eq!(
            download_study("../study", "fixture")
                .unwrap_err()
                .to_string(),
            "Invalid Lichess study ID."
        );
        assert_eq!(
            list_studies("a/../b", "fixture").unwrap_err().to_string(),
            "Invalid Lichess username."
        );
        assert_eq!(read_bounded(&b"abcd"[..], 3), Err(FetchError::TooLarge));
        Ok(())
    }
}
