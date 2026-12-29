// Writes bundleable copies of Pyodide's loader (pyodide.mjs) and Emscripten module (pyodide.asm.mjs)
// to app/_vendor/ (plus .d.mts files), so the worker imports both statically and Forge bundles them.
// Reads python-lab's installed pyodide@314.0.8 (../../node_modules/pyodide). Run: npm run vendor.
//
// Every edit must match exactly once, or this script throws (review it for a new version):
// - Node branches go: IN_NODE / ENVIRONMENT_IS_NODE are false, and every `import("node:…")`,
//   `import("ws")`, `require` and `import.meta` is removed, so the client import policy passes.
// - Nothing is fetched or located by URL: loadPyodide takes `wasmModule` (a compiled
//   WebAssembly.Module, or a promise of one), `stdLibBytes` (python_stdlib.zip), `lockFileContents`
//   and `createPyodideModule`; indexURL is only a label; the jsDelivr CDN default goes.
// - The six `eval` calls go (Emscripten's EM_ASM/EM_JS of dynamically linked side modules, i.e.
//   packages with .so files; emscripten_run_script*; Node's script loader). Each now throws, naming
//   itself, because the offline page's CSP has no 'unsafe-eval'. A no-package boot uses none of them.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const pkg = new URL("../../../node_modules/pyodide/", import.meta.url);
const version = JSON.parse(readFileSync(new URL("package.json", pkg), "utf8")).version;
if (version !== "314.0.8") throw new Error(`pyodide ${version}: this script was written for 314.0.8; review it`);

const off = (what) => `throw new Error("vendored Pyodide (offline single-html build): ${what}")`;

function patch(file, edits) {
  let source = readFileSync(new URL(file, pkg), "utf8");
  for (const [find, replace] of edits) {
    const at = source.indexOf(find);
    if (at < 0 || source.indexOf(find, at + 1) >= 0) {
      throw new Error(`${file}: expected exactly one ${JSON.stringify(find.slice(0, 80))}; review this script for the new version`);
    }
    source = source.slice(0, at) + replace + source.slice(at + find.length);
  }
  const left = [
    [/\bimport\(/, "a dynamic import"],
    [/import\.meta/, "import.meta"],
    [/\beval\(/, "an eval call"],
    [/\bnew Function\b/, "new Function"],
    [/typeof require\b/, "a free require"],
    [/https?:\/\/[A-Za-z0-9]/, "an http(s) URL"],
  ].filter(([re]) => re.test(source));
  if (left.length) throw new Error(`${file}: ${left.map(([, what]) => what).join(", ")} left after patching`);
  return source;
}

// esbuild's `__require` shim reads the free `require`, which Rolldown turns into its own shim.
const ESBUILD_REQUIRE = {
  R: `R=(e=>typeof require<"u"?require:typeof Proxy<"u"?new Proxy(e,{get:(t,n)=>(typeof require<"u"?require:t)[n]}):e)(function(e){if(typeof require<"u")return require.apply(this,arguments);throw Error('Dynamic require of "'+e+'" is not supported')});`,
  I: `I=(t=>typeof require<"u"?require:typeof Proxy<"u"?new Proxy(t,{get:(e,r)=>(typeof require<"u"?require:e)[r]}):t)(function(t){if(typeof require<"u")return require.apply(this,arguments);throw Error('Dynamic require of "'+t+'" is not supported')});`,
};
const noRequire = (v) => [ESBUILD_REQUIRE[v], `${v}=function(m){${off('no require ("+m+")')}};`];

const loader = patch("pyodide.mjs", [
  noRequire("R"),
  // Runtime detection: never Node.
  ['n=typeof process=="object"&&typeof process.versions=="object"&&typeof process.versions.node=="string"&&!process.browser,', "n=!1,"],
  // initNodeModules: node:url, node:fs, node:fs/promises, node:vm, node:path, node:crypto, ws, node:child_process.
  ['async function C(){if(!f.IN_NODE||($=(await import("node:url")).default,B=await import("node:fs"),L=await import("node:fs/promises"),se=(await import("node:vm")).default,x=await import("node:path"),T=x.sep,typeof R<"u"))return;let e=B,t=await import("node:crypto"),n=await import("ws"),i=await import("node:child_process"),s={fs:e,crypto:t,ws:n,child_process:i};globalThis.require=function(r){return s[r]}}', "async function C(){}"],
  // indexURL is a label only (a blob: worker location cannot be a base URL).
  ['f.IN_NODE?w=le:f.IN_SHELL?w=o(e=>e,"resolvePath"):w=ce;', 'w=o(e=>e,"resolvePath");'],
  ['f.IN_NODE?_=de:f.IN_SHELL?_=ue:_=fe;', `_=o(e=>{${off('no file is loaded by URL ("+e+")')}},"getBinaryResponse");`],
  ['f.IN_NODE?O=me:O=o(async e=>await import(e),"loadScript");async function me(e){return e.startsWith("file://")&&(e=e.slice(7)),e.includes("://")?await import(e):await import($.pathToFileURL(e).href)}o(me,"nodeLoadScript");', `O=o(async e=>{${off('no script is loaded ("+e+")')}},"loadScript");`],
  ['async function H(e){if(f.IN_NODE){await C();let t=await L.readFile(e,{encoding:"utf8"});return JSON.parse(t)}else if(f.IN_SHELL){let t=read(e);return JSON.parse(t)}else return await(await fetch(e)).json()}', `async function H(e){${off("pass lockFileContents")}}`],
  ['if(f.IN_NODE&&!t.startsWith("file://")&&(t=`file://${t}`),f.IN_NODE_ESM){let i=await import("node:path");return(await import("node:url")).fileURLToPath(i.dirname(t))}', ""],
  ["e.cdnUrl=k(e.packageBaseUrl??`https://cdn.jsdelivr.net/pyodide/v${U}/full/`)", "e.cdnUrl=k(e.packageBaseUrl)"],
  // The stdlib zip comes as bytes, the wasm as a compiled module; Pyodide's own imports stay.
  ['function he(e){let t=j(e);', "function he(e){let t=Promise.resolve(e);"],
  ['return e.stdLibURL!=null?t=e.stdLibURL:t=e.indexURL+"python_stdlib.zip",[he(t)', "return t=e.stdLibBytes,[he(t)"],
  ['instantiateWasm:Ie(e.indexURL)}', "instantiateWasm:Ie(e.wasmModule)}"],
  ['let{binary:t,response:n}=_(e+"pyodide.asm.wasm"),i=K();', "let i=K();"],
  ["try{let l;n?l=await WebAssembly.instantiateStreaming(n,s):l=await WebAssembly.instantiate(await t,s);let{instance:d,module:u}=l;r(d,u)}", "try{let u=await e,d=await WebAssembly.instantiate(u,s);r(d,u)}"],
  ["let t=`${e.indexURL}pyodide.asm.mjs`;return(await O(t)).default}", `${off("pass createPyodideModule")}}`],
]);

const asm = patch("pyodide.asm.mjs", [
  noRequire("I"),
  ['var ENVIRONMENT_IS_NODE=globalThis.process?.versions?.node&&globalThis.process?.type!="renderer";', "var ENVIRONMENT_IS_NODE=false;"],
  ['if(ENVIRONMENT_IS_NODE){const{createRequire}=await import("node:module");var require=createRequire(import.meta.url)}', `var require=id=>{${off('no Node.js built-in ("+id+")')}};`],
  ["var _scriptName=import.meta.url;", 'var _scriptName=globalThis.location?.href??"";'],
  ['return new URL("pyodide.asm.wasm",import.meta.url).href}', 'return"pyodide.asm.wasm"}'],
  ["ASM_CONSTS[start]=eval(func)}", `${off("EM_ASM in a side module needs eval")}}`],
  ["moduleExports[name]=eval(func)}", `${off("EM_JS in a side module needs eval")}}`],
  ["function _emscripten_run_script(ptr){ptr>>>=0;eval(UTF8ToString(ptr))}", `function _emscripten_run_script(ptr){${off("emscripten_run_script needs eval")}}`],
  ["function _emscripten_run_script_int(ptr){ptr>>>=0;return eval(UTF8ToString(ptr))|0}", `function _emscripten_run_script_int(ptr){${off("emscripten_run_script_int needs eval")}}`],
  ["ptr>>>=0;var s=eval(UTF8ToString(ptr));", `${off("emscripten_run_script_string needs eval")};var s;`],
  ["if(ENVIRONMENT_IS_NODE){try{var data=await readAsync(url,false);eval(data);loadDone()}catch(e){err(e);loadError()}return}", ""],
  ['async function _r(){if(!_.IN_NODE||(gr=(await import("node:url")).default,Ge=await import("node:fs"),Z=await import("node:fs/promises"),zn=(await import("node:vm")).default,vt=await import("node:path"),br=vt.sep,typeof I<"u"))return;let t=Ge,e=await import("node:crypto"),r=await import("ws"),n=await import("node:child_process"),o={fs:t,crypto:e,ws:r,child_process:n};globalThis.require=function(i){return o[i]}}', "async function _r(){}"],
  ['_.IN_NODE?mr=Yn:mr=a(async t=>await import(t),"loadScript");async function Yn(t){return t.startsWith("file://")&&(t=t.slice(7)),t.includes("://")?await import(t):await import(gr.pathToFileURL(t).href)}a(Yn,"nodeLoadScript");', `mr=a(async t=>{${off('no script is loaded ("+t+")')}},"loadScript");`],
  ['let[t,e,r]=await Promise.all([import("node:net"),import("node:tls"),import("node:stream")]);Qe=t,Lt=e,Ut=a(n=>r.Duplex.toWeb(n),"_duplexToWeb")', off("no sockets")],
  ["let r=new URL(`https://${t}`);", `${off("no sockets")};let r;`],
]);

const dir = new URL("../app/_vendor/", import.meta.url);
mkdirSync(dir, { recursive: true });
const note = "// Generated by tools/vendor-pyodide.mjs; the worker checks each export's shape.\n";
writeFileSync(new URL("pyodide.mjs", dir), loader);
writeFileSync(new URL("pyodide.d.mts", dir), `${note}export declare const loadPyodide: unknown;\nexport declare const version: unknown;\n`);
writeFileSync(new URL("pyodide.asm.mjs", dir), asm);
writeFileSync(new URL("pyodide.asm.d.mts", dir), `${note}declare const createPyodideModule: unknown;\nexport default createPyodideModule;\n`);
console.log(`vendored pyodide ${version}: pyodide.mjs ${loader.length} B, pyodide.asm.mjs ${asm.length} B`);
