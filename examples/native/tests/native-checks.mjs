import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";
import { addNote, listNotes, nativeStorage, noteLengthLimit } from "../app/_notes.ts";

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

test("browser preview stores notes newest first and rejects invalid text", async () => {
  assert.equal(nativeStorage(), false);
  assert.deepEqual(await listNotes(), []);
  await assert.rejects(addNote("   "), /Enter a note/);
  await assert.rejects(addNote("invalid\0text"), /NUL/);
  await assert.rejects(addNote("🪴".repeat(noteLengthLimit + 1)), /Use up to/);
  const first = await addNote("  one\nline  ");
  const second = await addNote("🪴".repeat(noteLengthLimit));
  assert.deepEqual(first, { id: "1", body: "one\nline" });
  assert.equal(second.id, "2");
  assert.deepEqual(await listNotes(), [second, first]);
});

test("desktop bridge forwards the Rust command names and arguments", async (context) => {
  globalThis.window = {};
  globalThis.isTauri = true;
  context.after(() => {
    delete globalThis.window;
    delete globalThis.isTauri;
  });

  const note = { id: "41", body: "by Rust" };
  mockIPC((command, args) => {
    if (command === "list_notes") {
      assert.deepEqual(args, {});
      return [note];
    }
    assert.equal(command, "add_note");
    assert.deepEqual(args, { body: "  by Rust  " });
    return note;
  });

  assert.equal(nativeStorage(), true);
  assert.deepEqual(await listNotes(), [note]);
  assert.deepEqual(await addNote("  by Rust  "), note);
  mockIPC(() => { throw new Error("storage unavailable"); });
  await assert.rejects(listNotes(), /storage unavailable/);
});

test("desktop loads the Forge output and grants only local notes commands", () => {
  const packageJson = JSON.parse(read("../package.json"));
  const forge = JSON.parse(read("../forge.config.json"));
  const tauri = JSON.parse(read("../src-tauri/tauri.conf.json"));
  const notes = JSON.parse(read("../src-tauri/capabilities/notes.json"));
  const build = read("../src-tauri/build.rs");
  const commands = read("../src-tauri/src/main.rs");

  assert.equal(tauri.build.frontendDist, `../${forge.distDir}`);
  assert.equal(forge.build.compress, false);
  assert.equal(packageJson.scripts["web:build"], "forge build --target single-html");
  assert.equal(tauri.build.devUrl, undefined);
  assert.equal(packageJson.scripts["desktop:dev"], "tauri dev --no-dev-server");
  assert.deepEqual(tauri.app.security.capabilities, [notes.identifier]);
  assert.deepEqual(notes.windows, [tauri.app.windows[0].label]);
  assert.equal(notes.remote, undefined);
  assert.deepEqual(notes.permissions, ["allow-list-notes", "allow-add-note"]);
  for (const name of ["list_notes", "add_note"]) {
    assert.ok(build.includes(`"${name}"`));
    assert.match(commands, new RegExp(`async fn ${name}\\(`));
  }
});
