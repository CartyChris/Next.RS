import { useEffect, useState, type FormEvent } from "react";
import { addNote, listNotes, nativeStorage, noteLengthLimit, type Note } from "./_notes";
import "./notes.css";

export const ssr = false;

function errorMessage(error: unknown, fallback: string): string {
  if (typeof error === "string") return error;
  return error instanceof Error ? error.message : fallback;
}

export default function NotesPage() {
  const [draft, setDraft] = useState("");
  const [notes, setNotes] = useState<Note[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "saving" | "error">("loading");
  const [error, setError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    listNotes().then((items) => {
      if (!active) return;
      setNotes(items);
      setStatus("ready");
    }).catch((cause: unknown) => {
      if (!active) return;
      setError(errorMessage(cause, "Your notes could not be loaded."));
      setStatus("error");
    });
    return () => { active = false; };
  }, [loadAttempt]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (status !== "ready" || !draft.trim()) return;
    setStatus("saving");
    setError("");
    try {
      const note = await addNote(draft);
      setNotes((current) => [note, ...current]);
      setDraft("");
    } catch (cause: unknown) {
      setError(errorMessage(cause, "Your note could not be saved."));
    } finally {
      setStatus("ready");
    }
  }

  const length = Array.from(draft.trim()).length;
  const tooLong = length > noteLengthLimit;

  return (
    <main>
      <header>
        <h1>Native Notes</h1>
        <p>{nativeStorage() ? "Saved on this device" : "Browser preview · notes reset on reload"}</p>
      </header>

      <form onSubmit={save}>
        <label htmlFor="note">New note</label>
        <textarea
          id="note"
          rows={4}
          value={draft}
          disabled={status === "saving"}
          onChange={(event) => setDraft(event.target.value)}
          aria-describedby="note-count"
          aria-invalid={tooLong}
        />
        <div className="form-footer">
          <span id="note-count" className={tooLong ? "error" : ""}>{length} / {noteLengthLimit}</span>
          <button disabled={status !== "ready" || length === 0 || tooLong}>
            {status === "saving" ? "Saving…" : "Save note"}
          </button>
        </div>
      </form>

      <section aria-labelledby="notes-heading">
        <h2 id="notes-heading">Saved notes</h2>
        {error && <p className="error" role="alert">{error}</p>}
        {status === "loading" && <p role="status">Loading notes…</p>}
        {status === "error" && (
          <button type="button" onClick={() => {
            setError("");
            setStatus("loading");
            setLoadAttempt((current) => current + 1);
          }}>Retry</button>
        )}
        {notes.length > 0 && (
          <ul>{notes.map((note) => <li key={note.id}>{note.body}</li>)}</ul>
        )}
        {notes.length === 0 && (status === "ready" || status === "saving") && <p>No notes yet.</p>}
      </section>
    </main>
  );
}
