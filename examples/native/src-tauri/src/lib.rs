use std::{path::Path, time::Duration};

use rusqlite::{Connection, Row, params};
use serde::Serialize;

const MAX_NOTE_CHARS: usize = 2_000;

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Note {
    id: String,
    body: String,
}

pub struct Notes {
    database: Connection,
}

impl Notes {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let database = Connection::open(path)?;
        database.busy_timeout(Duration::from_secs(5))?;
        database.execute("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)", [])?;
        Ok(Self { database })
    }

    pub fn list(&self) -> Result<Vec<Note>, String> {
        let mut stmt = self.database.prepare("SELECT id, body FROM notes ORDER BY id DESC").map_err(database_error)?;
        let notes = stmt.query_map([], read_note).map_err(database_error)?;
        notes.collect::<rusqlite::Result<_>>().map_err(database_error)
    }

    pub fn add(&self, body: &str) -> Result<Note, String> {
        let body = body.trim();
        if body.is_empty() {
            return Err("Enter a note.".into());
        }
        if body.chars().take(MAX_NOTE_CHARS + 1).count() > MAX_NOTE_CHARS || body.contains('\0') {
            return Err(format!("Use up to {MAX_NOTE_CHARS} characters and no NUL characters."));
        }
        self.database.execute("INSERT INTO notes (body) VALUES (?1)", params![body]).map_err(database_error)?;
        Ok(Note { id: self.database.last_insert_rowid().to_string(), body: body.to_string() })
    }
}

fn read_note(row: &Row<'_>) -> rusqlite::Result<Note> {
    Ok(Note { id: row.get::<_, i64>(0)?.to_string(), body: row.get(1)? })
}

fn database_error(error: rusqlite::Error) -> String {
    eprintln!("notes database: {error}");
    "Notes storage is unavailable.".into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persists_newest_first_and_preserves_text() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("notes.sqlite3");
        let notes = Notes::open(&path).unwrap();
        assert!(notes.list().unwrap().is_empty());
        let first = notes.add("  First\nline <strong>literal</strong>  ").unwrap();
        let second = notes.add("It's Tuesday — bring coffee.").unwrap();
        assert_eq!(first.id, "1");
        assert_eq!(first.body, "First\nline <strong>literal</strong>");
        assert_eq!(second.id, "2");
        drop(notes);

        let reopened = Notes::open(&path).unwrap();
        assert_eq!(reopened.list().unwrap(), vec![second, first]);
    }

    #[test]
    fn rejects_bad_input_before_writing_and_accepts_unicode_at_the_limit() {
        let temp = tempfile::tempdir().unwrap();
        let notes = Notes::open(&temp.path().join("notes.sqlite3")).unwrap();
        assert!(notes.add(" \n\t ").is_err());
        assert!(notes.add("invalid\0text").is_err());
        assert!(notes.add(&"🪴".repeat(MAX_NOTE_CHARS + 1)).is_err());
        assert!(notes.list().unwrap().is_empty());
        let full = notes.add(&"🪴".repeat(MAX_NOTE_CHARS)).unwrap();
        assert_eq!(full.body.chars().count(), MAX_NOTE_CHARS);
    }

    #[test]
    fn two_connections_keep_both_writes() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("notes.sqlite3");
        let first = Notes::open(&path).unwrap();
        let second = Notes::open(&path).unwrap();

        let (one, two) = std::thread::scope(|scope| {
            let left = scope.spawn(move || first.add("first writer").unwrap());
            let right = scope.spawn(move || second.add("second writer").unwrap());
            (left.join().unwrap(), right.join().unwrap())
        });
        assert_ne!(one.id, two.id);
        let notes = Notes::open(&path).unwrap().list().unwrap();
        assert!(notes.contains(&one) && notes.contains(&two));
    }
}
