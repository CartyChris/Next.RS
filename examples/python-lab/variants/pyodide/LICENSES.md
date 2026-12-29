# Licenses: CPython (Pyodide) profile

The built `dist/index.html` embeds these files from python-lab's installed `pyodide@314.0.8`
(`../../node_modules/pyodide/`, a devDependency of python-lab; nothing extra is installed here):

| Embedded | Licence | Notes |
| --- | --- | --- |
| `pyodide.mjs`, `pyodide.asm.mjs` (patched copies in `app/_vendor/`) | MPL-2.0 | The npm package states `"license": "MPL-2.0"` in its package.json; it ships no LICENSE text. The full text is at mozilla.org/MPL/2.0. |
| `pyodide.asm.wasm` | MPL-2.0 (Pyodide) and the licences of what it links statically: CPython (PSF License 2.0) and C libraries such as zlib | The npm package carries none of these notices; they are in Pyodide's and CPython's source distributions. |
| `python_stdlib.zip` | PSF License 2.0 (CPython standard library) | 614 entries, no licence file inside. |
| `pyodide-lock.json` | MPL-2.0 (Pyodide) | Package index; no package from it is loaded offline. |

The two `.mjs` files are modified MPL-2.0 files. The modification is `tools/vendor-pyodide.mjs`
(exact-match edits applied to the unmodified package files); MPL-2.0 section 3.2 asks that people who
receive the built page can learn how to get that source form, so ship this folder (or a link to it)
with the page.
