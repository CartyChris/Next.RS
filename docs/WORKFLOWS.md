# Agent workflows

Pick a heading with `forge docs --read workflows --outline`. Read just that task with `--section "Pocket catalog"`. MCP clients can request the same heading from `forge_docs_read` with `{"doc":"workflows","section":"Pocket catalog"}`. Run the commands inside the generated project unless a command creates it.

## Pocket catalog

Build a searchable collection, field guide or asset inventory in one offline HTML file. The template owns the layout, input handling, filtering and accessibility. Give the model only the current `app/catalog.json` and the requested content change.

```sh
forge new field-guide --template pocket
cd field-guide
forge test
forge build --target single-html
```

For a model runner with structured output, use the generated `catalog.schema.json` as its JSON Schema. Give the model the desired title and a short list of item names and categories. The generated README includes a complete prompt. Save the response as `app/catalog.json`. Run `forge test` and compare the title and categories with the brief. Pass back the first mismatched field if repair is needed. Rebuild, open `dist/index.html` offline, search for a unique item name, try a missing term, and clear the search. Stop when the tests and interaction pass.

## Web application

Start with `forge new workspace --template starter`, then `cd workspace` and `npm install`. Change one route and its test together. Use `forge docs --read ui --outline` to find a component, or request its props by name with MCP's `forge_ui_component`. Use `forge themes` to choose an existing preset. Run `forge check`, `npx tsc -p .` and `forge test`.

For a full-stack app, implement reads in a loader and mutations in an API route. Run `forge build` and `forge start`. Exercise a write followed by a read. For a standalone tool, keep interactions in the browser, build with `--target single-html`, and test the file from a clean directory with the network disabled. Request-time APIs require a running server.

## Procedural mesh

Start with `forge new studio --template models-rust`. Run `rustup target add wasm32-unknown-unknown`, then `cd studio` and `npm ci`. Use `python3 tools/mesh.py --help` for offline authoring. Generate a small mesh JSON file, import it in Model Lab, inspect it from the side and export a GLB. Compare dimensions and triangles before increasing detail. Build with `forge build --target single-html`. Use the `models` document for the supported OBJ and GLB subset, Rust ABI and viewer checks.

For image reconstruction, run a model such as TripoSR on the authoring machine and keep the generated mesh as an input asset. Inspect the back, silhouette, scale and licensing of the source image. The Model Lab importer supports static geometry. Use a material-aware pipeline for textured or rigged assets. Meshoptimizer is an optional authoring tool when a measured mesh budget justifies it. [TripoSR paper](https://arxiv.org/abs/2403.02151) · [MIT implementation](https://github.com/VAST-AI-Research/TripoSR) · [meshoptimizer](https://github.com/zeux/meshoptimizer)

## Native notes

Use `forge new notes --template native`, enter `notes`, and follow the generated project's README for system prerequisites, local development and packaging. The React view calls a small Rust backend in the desktop build. Test a write, restart the app and read the record back. The web preview and packaged desktop use different storage. Read `forge docs --read native` for the platform and persistence contract.

## Working with a small model

Send one file or example, one edit and one observable success condition. Run the actual toolchain after each candidate. Pass back the shortest error that names the field, file or interaction. Keep the first passing result. The 1–3B experiments motivating this loop used Python coding benchmarks. Use the generated app's own acceptance checks to evaluate a particular model on this framework. [Feedback Over Form](https://arxiv.org/abs/2604.21950)

The Pocket README's three-trail prompt was exercised with MiniCPM5-2B Q4_K_M in llama.cpp build b12849 on two CPU threads. Using Pocket's generic JSON Schema, one run returned the requested title and three correctly categorized records in 39.1 seconds. The result passed Forge validation and offline browser filtering. Its descriptions retained the terrain facts but used sentence fragments. An earlier prompt that supplied the original catalog produced a stale title and a null preview shape. The validator caught the shape error. Checking the brief caught the title error. This is one reproducible task, not a general model benchmark. [Model weights](https://huggingface.co/openbmb/MiniCPM5-2B-GGUF/tree/8ad02b786ab81e33d465e1c80562640c55ab2877)
