//! Replacing the live files with restored ones, all or nothing.
//!
//! Every live file is renamed to a name of its own and the new one is renamed
//! into its place; nothing is copied and no old copy is overwritten or
//! deleted on the way. `restore-stage.json` says how far a restore got. It is
//! on the disk before the first file moves, so the next start can always tell
//! which files are the old ones:
//!
//! - `checking`: nothing has moved yet;
//! - `swapping`: some files may have moved, put the old ones back;
//! - `committed`: every new file is in place, only the tidying is left.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::company_db::with_suffix;
use crate::snapshot::write_durable;

pub(crate) const STAGE_FILENAME: &str = "restore-stage.json";

/// Files that hold part of a database's content next to it.
const CONTENT_SUFFIXES: [&str; 2] = ["-wal", "-journal"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Phase {
    Checking,
    Swapping,
    Committed,
}

/// One live file: what replaces it, if anything. Paths are relative to the
/// data folder.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Swap {
    pub live: String,
    pub new: Option<String>,
    /// Whether a live file existed before the swap.
    pub had_live: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Stage {
    pub format: u32,
    /// Ends the names of the files set aside: `<file>.bak-pre-restore-<id>`.
    pub id: String,
    pub phase: Phase,
    /// What the restored database is told about this restore.
    pub audit: Value,
    /// Whom to sign in as, for a backup of another PC.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_in_as: Option<String>,
    pub files: Vec<Swap>,
}

/// Waits between tries when another program holds a file for a moment.
const TRIES: u32 = if cfg!(test) { 2 } else { 15 };
const WAIT: Duration = Duration::from_millis(if cfg!(test) { 1 } else { 200 });

/// Windows: access denied, sharing violation, lock violation.
pub(super) fn is_held(error: &io::Error) -> bool {
    cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32 | 33))
}

/// Run one step that changes the folder.
fn step(mut action: impl FnMut() -> io::Result<()>) -> io::Result<()> {
    #[cfg(test)]
    super::fault::before_step()?;
    let mut tries = 1;
    loop {
        match action() {
            Err(error) if is_held(&error) && tries < TRIES => {
                tries += 1;
                std::thread::sleep(WAIT);
            }
            other => return other,
        }
    }
}

pub(super) fn rename(from: &Path, to: &Path) -> io::Result<()> {
    step(|| fs::rename(from, to))
}

/// Remove a file; one that is already gone is fine.
pub(super) fn remove(path: &Path) -> io::Result<()> {
    if !path.exists() {
        return Ok(());
    }
    step(|| match fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    })
}

pub(super) fn write(path: &Path, content: &[u8]) -> io::Result<()> {
    step(|| write_durable(path, content))
}

impl Stage {
    fn live(&self, root: &Path, file: &Swap) -> PathBuf {
        root.join(&file.live)
    }

    fn kept(&self, root: &Path, file: &Swap) -> PathBuf {
        with_suffix(
            &root.join(&file.live),
            &format!("{}-{}", super::RESTORE_BACKUP_SUFFIX, self.id),
        )
    }

    pub fn save(&self, root: &Path) -> io::Result<()> {
        let text = serde_json::to_vec_pretty(self)?;
        write(&root.join(STAGE_FILENAME), &text)
    }

    /// The stage left by an earlier start. An unreadable one is an error: it
    /// is written in one piece, so guessing would be wrong.
    pub fn load(root: &Path) -> io::Result<Option<Stage>> {
        match fs::read(root.join(STAGE_FILENAME)) {
            Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub fn clear(root: &Path) -> io::Result<()> {
        remove(&root.join(STAGE_FILENAME))
    }

    /// Move the live files aside and the new ones in. The write-ahead log goes
    /// first: as long as the database itself has its own name, the log found
    /// under either name belongs to it.
    pub fn swap(&self, root: &Path) -> io::Result<()> {
        for file in &self.files {
            let (live, kept) = (self.live(root, file), self.kept(root, file));
            for suffix in CONTENT_SUFFIXES {
                let side = with_suffix(&live, suffix);
                if side.exists() {
                    rename(&side, &with_suffix(&kept, suffix))?;
                }
            }
            // Only an index of the log; SQLite builds it again.
            let _ = remove(&with_suffix(&live, "-shm"));
            if file.had_live {
                rename(&live, &kept)?;
            }
            if let Some(new) = &file.new {
                if live.exists() {
                    return Err(io::Error::from(io::ErrorKind::AlreadyExists));
                }
                rename(&root.join(new), &live)?;
            }
        }
        Ok(())
    }

    /// Put every old file back, from any point of [`Self::swap`]. Can itself
    /// be cut off and run again.
    pub fn roll_back(&self, root: &Path) -> io::Result<()> {
        for file in self.files.iter().rev() {
            let (live, kept) = (self.live(root, file), self.kept(root, file));
            // The old database has moved exactly when its kept copy exists.
            let holds_new = if file.had_live {
                kept.exists()
            } else {
                live.exists()
            };
            if holds_new {
                for suffix in ["-wal", "-journal", "-shm"] {
                    remove(&with_suffix(&live, suffix))?;
                }
                if file.had_live {
                    rename(&kept, &live)?;
                } else {
                    // Came from the backup, which is still there.
                    remove(&live)?;
                }
            }
            for suffix in CONTENT_SUFFIXES {
                let side = with_suffix(&kept, suffix);
                if side.exists() {
                    rename(&side, &with_suffix(&live, suffix))?;
                }
            }
        }
        Ok(())
    }
}
