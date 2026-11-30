import "./catalog.css";
import data from "./catalog.json";
import { filterRecords, validateCatalog } from "./_catalog.js";

const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (text) => text.replace(/[&<>"']/g, (char) => entities[char]);

function item(record) {
  const shape = record.shape ?? "plain";
  return `<li class="card">
    <article>
      <div class="art" aria-hidden="true"><span class="shape ${shape}"></span></div>
      <div class="details">
        <p class="category">${escape(record.category)}</p>
        <h2>${escape(record.name)}</h2>
        <p class="description">${escape(record.description)}</p>
      </div>
    </article>
  </li>`;
}

function resultText(shown, total) {
  return shown === total ? `${total} ${total === 1 ? "item" : "items"}` : `${shown} of ${total} items`;
}

function readCatalog(value) {
  try {
    const catalog = validateCatalog(value);
    const categories = [...new Set(catalog.records.map((record) => record.category))].sort();
    return { catalog, categories };
  } catch (error) {
    return { error: error.message };
  }
}

function markup({ catalog, categories, error }) {
  if (error) {
    return `<main><h1>Catalog unavailable</h1><div class="message error" role="alert">
      <p>Fix the catalog in <code>app/catalog.json</code>, then rebuild.</p>
      <p><code>${escape(error)}</code></p>
    </div></main>`;
  }
  const options = categories.map((category) => `<option value="${escape(category)}">${escape(category)}</option>`).join("");
  return `<main>
    <header class="page-header"><h1>${escape(catalog.title)}</h1></header>
    <div class="filters" role="search" aria-label="Catalog">
      <div class="field">
        <label for="catalog-search">Search collection</label>
        <input id="catalog-search" type="search" maxlength="100" placeholder="Try a name or keyword">
      </div>
      <div class="field">
        <label for="catalog-category">Category</label>
        <select id="catalog-category"><option value="">All categories</option>${options}</select>
      </div>
    </div>
    <p class="results" id="catalog-count" role="status" aria-atomic="true">${resultText(catalog.records.length, catalog.records.length)}</p>
    <ul class="grid" id="catalog-grid" role="list">${catalog.records.map(item).join("")}</ul>
    <p class="message" id="catalog-empty"${catalog.records.length ? " hidden" : ""}>${catalog.records.length ? "No items match your search. Try different filters." : "No items yet."}</p>
  </main>`;
}

export function renderCatalog(value) {
  return markup(readCatalog(value));
}

const state = readCatalog(data);

export const meta = { title: state.catalog?.title ?? "Catalog unavailable" };

export function render() {
  return markup(state);
}

export function mount(el) {
  if (!state.catalog) return;
  const records = state.catalog.records;
  const search = el.querySelector("#catalog-search");
  const category = el.querySelector("#catalog-category");
  const grid = el.querySelector("#catalog-grid");
  const count = el.querySelector("#catalog-count");
  const empty = el.querySelector("#catalog-empty");
  const update = () => {
    const selected = state.categories[category.selectedIndex - 1] ?? "";
    const visible = filterRecords(records, search.value, selected);
    grid.innerHTML = visible.map(item).join("");
    count.textContent = resultText(visible.length, records.length);
    empty.hidden = visible.length > 0;
  };
  search.addEventListener("input", update);
  category.addEventListener("change", update);
  return () => {
    search.removeEventListener("input", update);
    category.removeEventListener("change", update);
  };
}
