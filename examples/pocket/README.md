# Pocket catalog

Edit `app/catalog.json` to make a browsable offline collection for field notes, a reading list, or game assets. Forge bundles the data, styles, and illustrations into one HTML file. The project has no npm dependencies.

```sh
forge dev
forge test
forge build --target single-html
```

Open `dist/index.html` in a browser and try a search or change the category. To distribute a revised collection, edit the JSON and rebuild.

## Catalog fields

| Field | Rule |
| --- | --- |
| `title` | Text, up to 72 characters |
| `records` | Array of up to 64 items |
| `records[].name` | Text, up to 64 characters |
| `records[].category` | Text, up to 32 characters. Use the same spelling and case to group related items. |
| `records[].description` | Text, up to 220 characters |
| `records[].shape` | Optional preview. Choose `orb`, `column`, `prism`, `vessel`, `tile`, or `loop`. |

Text fields must contain a non-whitespace character. Lengths count Unicode code points. Omit `shape` when you want the default illustration. Add only the fields listed above. The validator reads [`catalog.schema.json`](catalog.schema.json) and `forge test` reports the first invalid field. The catalog displays that message when the JSON parses. Malformed JSON produces a bundler error.

## Prompt for a local model

```text
Write one JSON object for an offline guide to three fictional hiking trails.

Set the root field "title" to "Trail Notes". Set the root field "records" to three objects, in the order below. Each record has exactly three fields: name, category, description. Use the exact values for name and category from the corresponding row. Write one natural sentence for each description, preserving the terrain facts given.

name | category | terrain facts to describe
River Walk | Easy | a flat path along a riverbank
Ridge Loop | Moderate | a climb along a rocky ridgeline
Meadow Spur | Easy | an open grassland path
```

If your model runner supports grammar-constrained generation, pass `catalog.schema.json` as the JSON Schema and keep the expected fields in the prompt. For a local llama.cpp chat endpoint, set the request's `response_format` to `{ "type": "json_schema", "json_schema": { "name": "pocket_catalog", "schema": … } }`, replacing `…` with the schema object. The backend may enforce a subset of JSON Schema keywords during decoding. To constrain a particular task more tightly, copy the schema and add a `const` for the title or an `enum` for permitted categories.

Inspect the response for the requested title, names, descriptions, and categories before replacing `app/catalog.json`. Then run `forge test` and rebuild. In the built app, select Moderate and search for `ridge`. The result should contain one item named Ridge Loop.
