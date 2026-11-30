// Test the distributable files on their own, at phone width and without a network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { chromium, webkit } = createRequire(import.meta.url)("playwright");
const forge = resolve(process.argv[2] || "target/debug/forge");
const root = resolve(import.meta.dirname, "../..");
const directory = await mkdtemp(join(tmpdir(), "forge-offline-"));
try {
  for (const project of ["pocket", "native"]) {
    const source = join(root, "examples", project);
    execFileSync(forge, ["build", source, "--target", "single-html"]);
    await copyFile(join(source, "dist/index.html"), join(directory, project + ".html"));
  }
  for (const engine of [chromium, webkit]) {
    const executablePath = engine === chromium ? process.env.CHROMIUM_PATH : undefined;
    const browser = await engine.launch({ executablePath });
    try {
      const context = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true });
      // WebKit's offline switch also blocks file: navigations. Deny network schemes explicitly.
      await context.route(/^https?:/i, (route) => route.abort());
      const page = await context.newPage();
      const problems = [];
      page.on("pageerror", (error) => problems.push(error.message));
      page.on("request", (request) => {
        if (/^https?:/i.test(request.url())) problems.push(request.url());
      });
      await page.goto(pathToFileURL(join(directory, "pocket.html")).href);
      const search = page.getByRole("searchbox", { name: "Search collection" });
      await search.fill("halo");
      await page.getByRole("status").filter({ hasText: "1 of 6 items" }).waitFor();
      await page.getByRole("heading", { name: "Halo Orb" }).waitFor();
      await page.getByLabel("Category", { exact: true }).selectOption("Architecture");
      await page.getByText("No items match", { exact: false }).waitFor();
      await search.fill("");
      await page.getByRole("heading", { name: "Basalt Column" }).waitFor();
      await page.getByLabel("Category", { exact: true }).selectOption("");
      assert.equal(await page.getByRole("listitem").count(), 6);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "mobile width");

      await page.goto(pathToFileURL(join(directory, "native.html")).href);
      await page.getByRole("textbox", { name: "New note" }).fill("Inspect the bronze vase.");
      await page.getByRole("button", { name: "Save note" }).click();
      await page.getByRole("listitem").filter({ hasText: "Inspect the bronze vase." }).waitFor();
      await page.reload();
      await page.getByText("No notes yet.").waitFor();
      assert.deepEqual(problems, [], "offline app errors or external requests");
      console.log(engine.name(), "passed isolated file, search, filter and native browser-preview checks");
    } finally {
      await browser.close();
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
