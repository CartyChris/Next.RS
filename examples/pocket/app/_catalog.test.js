import { expect, test } from "forge:test";
import data from "./catalog.json";
import { filterRecords, validateCatalog } from "./_catalog.js";
import { renderCatalog } from "./page.js";

const record = { name: "Fern", category: "Plants", description: "Shade tolerant." };

test("the editable catalog meets its contract", () => {
  expect(validateCatalog(data)).toEqual(data);
});

test("search matches words across fields and combines with the category", () => {
  const records = [record, { ...record, category: "Books" }];
  expect(filterRecords(records, " SHADE   fer ", "Plants")).toEqual([record]);
  expect(filterRecords(records, "plants", "Books")).toEqual([]);
  expect(filterRecords(records, " ", "")).toEqual(records);
});

test("invalid catalog fields report their paths and bounds", () => {
  expect(() => validateCatalog(null)).toThrow("catalog: expected an object");
  expect(() => validateCatalog({ title: "collect", records: Array(65).fill(record) })).toThrow("records: expected an array with at most 64 records");
  expect(() => validateCatalog({ title: " ", records: [] })).toThrow("title: expected 1–72 characters");
  expect(() => validateCatalog({ title: "collect", records: [{ ...record, name: 4 }] })).toThrow("records[0].name: expected 1–64 characters");
  expect(() => validateCatalog({ title: "collect", records: [{ ...record, description: "a".repeat(221) }] })).toThrow("records[0].description: expected 1–220 characters");
  expect(() => validateCatalog({ title: "collect", records: [{ ...record, shape: "triangle" }] })).toThrow("records[0].shape: expected one of");
  expect(() => validateCatalog({ title: "collect", records: [{ ...record, shape: null }] })).toThrow("records[0].shape: expected one of");
  expect(() => validateCatalog({ title: "collect", records: [{ ...record, url: "example" }] })).toThrow("records[0].url: unknown field");
});

test("text limits count Unicode code points and reject whitespace-only values", () => {
  const title = "𠮷".repeat(72);
  expect(validateCatalog({ title, records: [] }).title).toBe(title);
  expect(() => validateCatalog({ title: `${title}𠮷`, records: [] })).toThrow("title: expected 1–72 characters");
  expect(() => validateCatalog({ title: "Garden", records: [{ ...record, description: "\t\n\u00a0\u3000" }] })).toThrow("records[0].description: expected 1–220 characters");
});

test("an invalid spec renders its error and no browse controls", () => {
  const html = renderCatalog({ title: "Garden", records: [{ ...record, category: null }] });
  expect(html).toContain('role="alert"');
  expect(html).toContain("records[0].category: expected 1–32 characters");
  expect(html).not.toContain('type="search"');
});

test("catalog text is escaped in the title, cards and filter options", () => {
  const html = renderCatalog({ title: "<Greenhouse>", records: [{ ...record, category: 'A "quoted" <tag>' }] });
  expect(html).toContain("&lt;Greenhouse&gt;");
  expect(html).toContain("A &quot;quoted&quot; &lt;tag&gt;");
  expect(html).not.toContain("<tag>");
});

test("an empty catalog and a shape-free item both render", () => {
  expect(renderCatalog({ title: "Garden", records: [] })).toContain("No items yet.");
  expect(renderCatalog({ title: "Garden", records: [record] })).toContain("<h2>Fern</h2>");
});
