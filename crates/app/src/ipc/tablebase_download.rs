//! Downloads the tables for up to 5 pieces from the public mirror of Lichess.

use std::fs::{self, File};
use std::io::{self, ErrorKind, Read};
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};

use zobrist_online::FetchError;
use zobrist_store::PendingWrite;

use super::engine_catalog::verified_copy;

/// The name, size and SHA-256 of each table, as the mirror lists them.
const TABLES: &str = include_str!("tablebase_download.txt");

static RECEIVED: AtomicU32 = AtomicU32::new(0);

pub(super) fn received() -> u32 {
    RECEIVED.load(Ordering::Relaxed)
}

pub(super) struct Table {
    name: &'static str,
    bytes: u32,
    digest: &'static str,
}

fn listed() -> impl Iterator<Item = Table> {
    TABLES.lines().filter_map(|line| {
        let mut fields = line.split(' ');
        Some(Table {
            name: fields.next()?,
            bytes: fields.next()?.parse().ok()?,
            digest: fields.next()?,
        })
    })
}

fn has_three_pieces(table: &Table) -> bool {
    table.name.len() == "KQvK.rtbw".len()
}

/// The window tests serve only the 3-piece tables.
pub(super) fn offered() -> impl Iterator<Item = Table> {
    listed().filter(|table| !cfg!(feature = "webdriver") || has_three_pieces(table))
}

/// The size of the whole download.
pub(super) fn bytes() -> u32 {
    offered().map(|table| table.bytes).sum()
}

type Consume<'a> = &'a mut dyn FnMut(&mut dyn Read) -> io::Result<()>;

impl Table {
    /// Copies the table only if it has the listed size and content.
    fn copy(
        &self,
        input: impl Read,
        output: impl io::Write,
        task: &PendingWrite,
    ) -> io::Result<()> {
        verified_copy(
            input,
            output,
            self.bytes,
            self.digest,
            Some((task, &RECEIVED)),
        )
    }

    /// Keeps a complete file of an earlier attempt and fetches any other.
    fn provide(
        &self,
        folder: &Path,
        task: &PendingWrite,
        fetch: impl Fn(&str, Consume<'_>) -> io::Result<()>,
    ) -> io::Result<()> {
        let path = folder.join(self.name);
        let before = received();
        if let Ok(file) = File::open(&path) {
            if self.copy(file, io::sink(), task).is_ok() {
                return Ok(());
            }
            RECEIVED.store(before, Ordering::Relaxed);
        }
        task.check()?;
        let part = folder.join(format!("{}.part", self.name));
        fetch(self.name, &mut |input| {
            let mut file = File::create(&part)?;
            self.copy(input, &mut file, task)?;
            file.sync_all()
        })?;
        fs::rename(part, path)
    }
}

/// Deletes the downloaded tables and leaves any other file in the folder alone.
fn remove(folder: &Path) {
    for table in listed() {
        drop(fs::remove_file(folder.join(table.name)));
        drop(fs::remove_file(folder.join(format!("{}.part", table.name))));
    }
    drop(fs::remove_dir(folder));
}

fn explain(table: &Table, error: &io::Error) -> io::Error {
    let refusal = error.get_ref().and_then(|error| error.downcast_ref());
    io::Error::other(if error.kind() == ErrorKind::StorageFull {
        "The disk is full. Free some space and retry.".to_owned()
    } else if refusal == Some(&FetchError::RateLimited) {
        "Lichess asks for a pause. Try again in a few minutes.".to_owned()
    } else {
        format!(
            "Could not download {}. Check your connection and retry. Finished files are kept.",
            table.name
        )
    })
}

/// Fills the folder with the tables. Answers false after a cancellation, which leaves
/// no table behind. Any other failure keeps the finished tables for the next attempt.
pub(super) fn download(
    folder: &Path,
    mut tables: impl Iterator<Item = Table>,
    task: &PendingWrite,
    fetch: impl Fn(&str, Consume<'_>) -> io::Result<()>,
) -> io::Result<bool> {
    RECEIVED.store(0, Ordering::Relaxed);
    fs::create_dir_all(folder)?;
    let result = tables
        .try_for_each(|table| {
            table
                .provide(folder, task, &fetch)
                .map_err(|error| explain(&table, &error))
        })
        .and_then(|()| task.begin_publication());
    // A network failure can also be an interruption, so ask the task itself.
    if result.is_err() && task.check().is_err() {
        remove(folder);
        return Ok(false);
    }
    result.map(|()| true)
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::path::PathBuf;

    use super::*;

    fn fixture(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/syzygy")
            .join(name)
    }

    fn serve(name: &str, consume: Consume<'_>) -> io::Result<()> {
        consume(&mut File::open(fixture(name))?)
    }

    fn names(folder: &Path) -> io::Result<Vec<String>> {
        let mut names = fs::read_dir(folder)?
            .map(|entry| Ok(entry?.file_name().to_string_lossy().into_owned()))
            .collect::<io::Result<Vec<_>>>()?;
        names.sort();
        Ok(names)
    }

    #[test]
    fn the_list_holds_both_files_of_every_ending_with_up_to_five_pieces() {
        let tables: Vec<_> = listed().collect();
        assert_eq!(tables.len(), 290);
        assert_eq!(
            tables.iter().map(|table| table.bytes).sum::<u32>(),
            983_957_920
        );
        assert!(tables.iter().all(|table| table.digest.len() == 64));
        assert_eq!(TABLES.lines().count(), 290);
    }

    #[test]
    fn a_retry_keeps_finished_tables_and_replaces_damaged_ones() -> io::Result<()> {
        let work = tempfile::tempdir()?;
        let folder = work.path().join("tablebases");
        let asked = RefCell::new(Vec::new());
        let failing = |name: &str, consume: Consume<'_>| {
            asked.borrow_mut().push(name.to_owned());
            if asked.borrow().len() == 4 {
                return Err(ErrorKind::ConnectionReset.into());
            }
            serve(name, consume)
        };
        assert_eq!(
            download(
                &folder,
                listed().filter(has_three_pieces),
                &PendingWrite::default(),
                failing
            )
            .unwrap_err()
            .to_string(),
            "Could not download KNvK.rtbz. Check your connection and retry. Finished files are kept."
        );
        assert_eq!(names(&folder)?, ["KNvK.rtbw", "KPvK.rtbw", "KPvK.rtbz"]);

        fs::write(folder.join("KPvK.rtbz"), [0; 4176])?;
        asked.borrow_mut().clear();
        let recording = |name: &str, consume: Consume<'_>| {
            asked.borrow_mut().push(name.to_owned());
            serve(name, consume)
        };
        assert!(download(
            &folder,
            listed().filter(has_three_pieces),
            &PendingWrite::default(),
            recording
        )?);
        assert_eq!(asked.borrow().len(), 8);
        assert_eq!(asked.borrow()[..2], ["KPvK.rtbz", "KNvK.rtbz"]);
        assert_eq!(names(&folder)?.len(), 10);
        assert_eq!(received(), 25_824);
        assert_eq!(
            fs::read(folder.join("KPvK.rtbz"))?,
            fs::read(fixture("KPvK.rtbz"))?
        );
        Ok(())
    }

    #[test]
    fn a_cancelled_download_leaves_no_table_and_no_foreign_file_is_touched() -> io::Result<()> {
        let work = tempfile::tempdir()?;
        let folder = work.path().join("tablebases");
        fs::create_dir(&folder)?;
        fs::write(folder.join("notes.txt"), "mine")?;
        let task = PendingWrite::default();
        let cancelled_at_the_third = |name: &str, consume: Consume<'_>| {
            if name == "KNvK.rtbw" {
                assert!(task.try_abandon());
            }
            serve(name, consume)
        };
        assert!(!download(
            &folder,
            listed().filter(has_three_pieces),
            &task,
            cancelled_at_the_third
        )?);
        assert_eq!(names(&folder)?, ["notes.txt"]);
        Ok(())
    }

    #[test]
    fn a_table_with_other_content_is_refused() -> io::Result<()> {
        let folder = tempfile::tempdir()?;
        let foreign = |_: &str, consume: Consume<'_>| consume(&mut [0u8; 7824].as_slice());
        assert!(download(folder.path(), listed(), &PendingWrite::default(), foreign).is_err());
        assert!(!folder.path().join("KPvK.rtbw").exists());
        Ok(())
    }
}
