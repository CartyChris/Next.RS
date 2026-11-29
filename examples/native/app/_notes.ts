import { invoke, isTauri } from "@tauri-apps/api/core";

export type Note = { id: string; body: string };
export const noteLengthLimit = 2_000;

const previewNotes: Note[] = [];

export const nativeStorage = () => typeof window !== "undefined" && isTauri();

export async function listNotes(): Promise<Note[]> {
  return nativeStorage() ? invoke<Note[]>("list_notes") : previewNotes.slice();
}

export async function addNote(body: string): Promise<Note> {
  if (nativeStorage()) return invoke<Note>("add_note", { body });

  const text = body.trim();
  if (!text) throw new Error("Enter a note.");
  if (Array.from(text).length > noteLengthLimit || text.includes("\0")) {
    throw new Error(`Use up to ${noteLengthLimit} characters and no NUL characters.`);
  }

  const note = { id: String(previewNotes.length + 1), body: text };
  previewNotes.unshift(note);
  return note;
}
