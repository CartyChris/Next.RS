//! What a single HTML file contains and what it reaches at runtime: section sizes, inlined
//! `data:` payloads (and duplicates), workers, WASM and every absolute URL in its code.

use std::collections::BTreeMap;
use std::io::Read as _;
use std::path::{Path, PathBuf};

use anyhow::{Context as _, Result};
use base64::Engine as _;
use serde::Serialize;

use super::chunks::ChunkKind;
use super::html::{CHUNK_TYPE, DATA_ID, base122_decode};

pub const OFFLINE: &str = "self-contained-offline";
pub const CONNECTED: &str = "connected-client";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inspection {
    pub total_bytes: usize,
    pub sections: Sections,
    /// The app's code: one `entry` script, or the chunks of a build with lazy chunks.
    pub chunks: Vec<ChunkInfo>,
    /// JavaScript decoded before the app starts: the module script(s) plus `entry` and
    /// `initial` chunks (what `build.budget.maxEntryBytes` limits).
    pub entry_bytes: usize,
    pub payloads: Vec<PayloadKind>,
    pub duplicates: Vec<Duplicate>,
    pub duplicate_bytes: usize,
    /// `__forgeWorkerUrl(` and `__forgeModuleWorkerUrl(` call sites: workers bundled into the file.
    pub workers: usize,
    pub wasm: Wasm,
    /// Absolute URLs in code, styles and markup (outside `data:` payloads), each with its class.
    pub urls: Vec<UrlRef>,
    /// `self-contained-offline` when no URL is `runtime`.
    pub classification: &'static str,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sections {
    pub css_bytes: usize,
    pub data_bytes: usize,
    /// Script elements as they appear in the HTML.
    pub script_bytes: usize,
    /// The JavaScript they run, after unpacking.
    pub js_bytes: usize,
    pub packed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkInfo {
    pub name: String,
    pub kind: ChunkKind,
    /// Bytes of its text in the HTML.
    pub packed_bytes: usize,
    /// Bytes of JavaScript after unpacking.
    pub decoded_bytes: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PayloadKind {
    pub mime: String,
    pub count: usize,
    /// Decoded bytes.
    pub bytes: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Duplicate {
    pub mime: String,
    pub bytes: usize,
    pub copies: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Wasm {
    pub count: usize,
    pub bytes: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UrlRef {
    pub url: String,
    pub host: String,
    pub count: usize,
    /// Text around the first occurrence (of the first runtime use, if any), on one line.
    pub context: String,
    pub class: UrlClass,
}

/// What a URL found in the file means for offline use. Ordered: a URL takes the highest class
/// of any of its occurrences.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UrlClass {
    /// Inert text: inside a code or style comment, or a built-in error-message prefix.
    Reference,
    /// Matches a `build.offlineAllow` prefix.
    Allowed,
    /// Anything else: the app may fetch or link it at runtime.
    Runtime,
}

/// Prefixes that bundled libraries only concatenate into error or warning text, never fetch.
const INERT_PREFIXES: &[&str] = &[
    // React 19 `formatProdErrorMessage`: "Minified React error #N; visit https://react.dev/errors/N …".
    "https://react.dev/errors/",
    // The same message in React 17/18 builds.
    "https://reactjs.org/docs/error-decoder.html",
    // onnxruntime-web `console.warn` when `numThreads > 1` without cross-origin isolation.
    "https://web.dev/cross-origin-isolation-guide/",
    // Emscripten loaders (e.g. @micropython/micropython-webassembly-pyscript 1.29.0-6,
    // micropython.mjs:1:8945): `err(`warning: Loading from a file URI … See https://emscripten.org/docs/…`)`.
    "https://emscripten.org/docs/getting_started/FAQ.html",
];

/// `.forge/build-report.json` for a single-html build.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildReport {
    pub target: &'static str,
    pub offline: bool,
    /// The whole file, gzipped.
    pub gzip_bytes: usize,
    #[serde(flatten)]
    pub inspection: Inspection,
    pub top_modules: Vec<ModuleSize>,
    pub packages: Vec<Package>,
    pub budget: BudgetReport,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleSize {
    pub module: String,
    pub bytes: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Package {
    pub name: String,
    pub version: Option<String>,
    pub license: Option<String>,
    pub bytes: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetReport {
    pub max_bytes: Option<u64>,
    pub max_gzip_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_entry_bytes: Option<u64>,
    pub ok: bool,
}

/// npm packages among the largest modules, with `package.json` version and license.
pub fn packages(root: &Path, modules: &[(String, usize)]) -> Vec<Package> {
    let mut out: Vec<(String, Package)> = Vec::new();
    for (module, bytes) in modules {
        const NM: &str = "node_modules/";
        let Some(at) = module.rfind(NM) else { continue };
        let after = &module[at + NM.len()..];
        let parts: Vec<&str> = after.split('/').collect();
        let take = if after.starts_with('@') { 2 } else { 1 };
        if parts.len() <= take {
            continue;
        }
        let name = parts[..take].join("/");
        let dir = format!("{}{name}", &module[..at + NM.len()]);
        match out.iter_mut().find(|(d, _)| *d == dir) {
            Some((_, p)) => p.bytes += bytes,
            None => {
                let json: serde_json::Value = std::fs::read(root.join(&dir).join("package.json"))
                    .ok()
                    .and_then(|b| serde_json::from_slice(&b).ok())
                    .unwrap_or_default();
                let field = |v: &serde_json::Value| v.as_str().map(str::to_string);
                let license = field(&json["license"]).or_else(|| field(&json["license"]["type"]));
                out.push((dir, Package { name, version: field(&json["version"]), license, bytes: *bytes }));
            }
        }
    }
    let mut out: Vec<Package> = out.into_iter().map(|(_, p)| p).collect();
    out.sort_by_key(|p| std::cmp::Reverse(p.bytes));
    out
}

/// `build.offlineAllow` of the project that built `file`, when `file` is
/// `<project>/dist/index.html` and `<project>/forge.config.json` exists: the config's path
/// and its prefixes. `forge inspect` applies them so it classifies a build as the build did.
pub fn project_offline_allow(file: &Path) -> Result<Option<(PathBuf, Vec<String>)>> {
    let file = std::fs::canonicalize(file).with_context(|| format!("reading {}", file.display()))?;
    let dist = file.parent().filter(|_| file.file_name().is_some_and(|n| n == "index.html"));
    let Some(project) = dist.filter(|d| d.file_name().is_some_and(|n| n == "dist")).and_then(Path::parent) else {
        return Ok(None);
    };
    let path = project.join(crate::config::CONFIG_FILE);
    let Ok(text) = std::fs::read_to_string(&path) else { return Ok(None) };
    let config: crate::config::Config =
        serde_json::from_str(&text).with_context(|| format!("invalid {}", path.display()))?;
    Ok(Some((path, config.build.offline_allow)))
}

pub fn inspect_html(html: &str) -> Result<Inspection> {
    inspect_html_with(html, &[])
}

/// The pieces of a single HTML file that inspection reads.
struct Parts<'h> {
    sections: Sections,
    css: Vec<&'h str>,
    /// Each script's JavaScript after unpacking, with its chunk name (`app` for a plain script).
    js: Vec<(String, String)>,
    /// The markup with style and code contents cut out (the boot data stays).
    rest: String,
    chunks: Vec<ChunkInfo>,
    entry_bytes: usize,
}

/// Every script's JavaScript as it runs: `(chunk name, code)`, `app` for a plain module script.
pub fn decoded_scripts(html: &str) -> Result<Vec<(String, String)>> {
    Ok(read_parts(html)?.js)
}

fn read_parts(html: &str) -> Result<Parts<'_>> {
    let mut sections = Sections::default();
    let mut css = Vec::new();
    let mut js: Vec<(String, String)> = Vec::new();
    let mut rest = String::with_capacity(html.len());
    let mut last = 0;
    let mut chunks: Vec<ChunkInfo> = Vec::new();
    // Executable scripts: (bytes in the HTML, decoded bytes).
    let mut apps: Vec<(usize, usize)> = Vec::new();
    let mut entry_bytes = 0;
    let lower = html.to_ascii_lowercase();
    let mut at = 0;
    while let Some(off) = lower[at..].find('<') {
        let open = at + off;
        let tag = if lower[open..].starts_with("<style") {
            "style"
        } else if lower[open..].starts_with("<script") {
            "script"
        } else {
            at = open + 1;
            continue;
        };
        let Some(gt) = lower[open..].find('>') else { break };
        let start = open + gt + 1;
        let close = format!("</{tag}");
        let end = lower[start..].find(&close).map_or(html.len(), |i| start + i);
        let attrs = &html[open..start];
        let text = &html[start..end];
        if tag == "style" {
            sections.css_bytes += text.len();
            css.push(text);
        } else if attrs.contains(&format!(r#"id="{DATA_ID}""#)) {
            sections.data_bytes += text.len();
            at = end;
            continue;
        } else if attr(attrs, "type").is_some_and(|t| t.eq_ignore_ascii_case(CHUNK_TYPE)) {
            // ASCII case-insensitive, as `script[type=…]` matches in HTML documents.
            sections.script_bytes += text.len();
            let name = attr(attrs, "data-name").unwrap_or_default();
            if chunks.iter().any(|c| c.name == name) {
                anyhow::bail!(
                    "duplicate chunk element {name:?}: a single-html file holds each chunk once (markup in the page, or the file was modified)"
                );
            }
            let kind = attr(attrs, "data-kind").as_deref().and_then(ChunkKind::parse).unwrap_or(ChunkKind::Lazy);
            let code = match attr(attrs, "data-deflated") {
                Some(len) => {
                    sections.packed = true;
                    let corrupt = |why: String| anyhow::anyhow!("packed chunk {name} is corrupt: {why}");
                    let len: usize = len.parse().map_err(|_| corrupt("bad data-deflated".into()))?;
                    inflate(&base122_decode(text, len).map_err(corrupt)?).map_err(corrupt)?
                }
                None => text.to_string(),
            };
            if kind != ChunkKind::Lazy {
                entry_bytes += code.len();
            }
            chunks.push(ChunkInfo { name: name.clone(), kind, packed_bytes: text.len(), decoded_bytes: code.len() });
            js.push((name, code));
        } else {
            sections.script_bytes += text.len();
            let code = match unpack(text)? {
                Some(code) => {
                    sections.packed = true;
                    code
                }
                None => text.to_string(),
            };
            entry_bytes += code.len();
            apps.push((text.len(), code.len()));
            js.push(("app".to_string(), code));
        }
        rest.push_str(&html[last..start]);
        last = end;
        at = end;
    }
    rest.push_str(&html[last..]);
    sections.js_bytes = js.iter().map(|(_, code)| code.len()).sum();
    if chunks.is_empty() {
        // One script runs the whole app: report it as the entry.
        chunks = apps
            .iter()
            .map(|&(packed_bytes, decoded_bytes)| ChunkInfo {
                name: "app".into(),
                kind: ChunkKind::Entry,
                packed_bytes,
                decoded_bytes,
            })
            .collect();
    }
    Ok(Parts { sections, css, js, rest, chunks, entry_bytes })
}

/// [`inspect_html`], classing URLs that start with an `allow` prefix as `allowed`.
pub fn inspect_html_with(html: &str, allow: &[String]) -> Result<Inspection> {
    let Parts { sections, css, js, rest, chunks, entry_bytes } = read_parts(html)?;
    let texts: Vec<(&str, Lang)> = js
        .iter()
        .map(|(_, code)| (code.as_str(), Lang::Js))
        .chain(css.into_iter().map(|c| (c, Lang::Css)))
        .chain([(rest.as_str(), Lang::Markup)])
        .collect();
    let mut kinds: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    let mut seen: BTreeMap<[u8; 32], (String, usize, usize)> = BTreeMap::new();
    let mut wasm = Wasm::default();
    let mut urls: Vec<UrlRef> = Vec::new();
    for &(text, lang) in &texts {
        let payloads = data_urls(text);
        let mut blanked = String::with_capacity(text.len());
        let mut last = 0;
        for p in &payloads {
            let kind = kinds.entry(p.mime.clone()).or_default();
            kind.0 += 1;
            kind.1 += p.bytes.len();
            if p.mime == "application/wasm" {
                wasm.count += 1;
                wasm.bytes += p.bytes.len();
            }
            seen.entry(*blake3::hash(&p.bytes).as_bytes()).or_insert_with(|| (p.mime.clone(), p.bytes.len(), 0)).2 += 1;
            blanked.push_str(&text[last..p.start]);
            blanked.push(' ');
            last = p.end;
        }
        blanked.push_str(&text[last..]);
        let comments = comment_ranges(&blanked, lang);
        for (start, end) in url_spans(&blanked) {
            let url = &blanked[start..end];
            let host = host_of(url);
            if host.eq_ignore_ascii_case("www.w3.org") {
                continue;
            }
            let class = if comments.iter().any(|&(a, b)| a <= start && start < b)
                || INERT_PREFIXES.iter().any(|p| url.starts_with(p))
                || schema_identifier(&blanked, start, end)
            {
                UrlClass::Reference
            } else if allow.iter().any(|p| url.starts_with(p.as_str())) {
                UrlClass::Allowed
            } else {
                UrlClass::Runtime
            };
            match urls.iter_mut().find(|u| u.url == url) {
                Some(u) => {
                    u.count += 1;
                    if class > u.class {
                        u.class = class;
                        u.context = context(&blanked, start, end);
                    }
                }
                None => {
                    urls.push(UrlRef { url: url.into(), host, count: 1, context: context(&blanked, start, end), class })
                }
            }
        }
    }
    let mut duplicates: Vec<Duplicate> = seen
        .into_values()
        .filter(|(_, _, copies)| *copies > 1)
        .map(|(mime, bytes, copies)| Duplicate { mime, bytes, copies })
        .collect();
    duplicates.sort_by_key(|d| std::cmp::Reverse(d.bytes * (d.copies - 1)));
    let workers = js
        .iter()
        .map(|(_, code)| code.matches("__forgeWorkerUrl(").count() + code.matches("__forgeModuleWorkerUrl(").count())
        .sum();
    Ok(Inspection {
        total_bytes: html.len(),
        sections,
        chunks,
        entry_bytes,
        payloads: kinds.into_iter().map(|(mime, (count, bytes))| PayloadKind { mime, count, bytes }).collect(),
        duplicate_bytes: duplicates.iter().map(|d| d.bytes * (d.copies - 1)).sum(),
        duplicates,
        workers,
        wasm,
        classification: if urls.iter().any(|u| u.class == UrlClass::Runtime) { CONNECTED } else { OFFLINE },
        urls,
    })
}

/// The code inside a packed loader (`html::single_file_script`), or `None` for a plain script.
fn unpack(script: &str) -> Result<Option<String>> {
    const HEAD: &str = r#"const s=""#;
    const MID: &str = r#"",I=[0,10,13,34,92,60],b=new Uint8Array("#;
    let Some(body) = script.strip_prefix(HEAD) else { return Ok(None) };
    let Some(quote) = body.find('"') else { return Ok(None) };
    let (text, tail) = body.split_at(quote);
    let Some(tail) = tail.strip_prefix(MID) else { return Ok(None) };
    let corrupt = |why: String| anyhow::anyhow!("packed app script is corrupt: {why}");
    let len: usize =
        tail.split(')').next().and_then(|n| n.parse().ok()).ok_or_else(|| corrupt("missing byte length".into()))?;
    let bytes = base122_decode(text, len).map_err(corrupt)?;
    inflate(&bytes).map(Some).map_err(corrupt)
}

/// A whole deflate-raw stream as UTF-8 text.
fn inflate(bytes: &[u8]) -> std::result::Result<String, String> {
    let mut inflater = flate2::read::DeflateDecoder::new(bytes);
    let mut code = Vec::new();
    inflater.read_to_end(&mut code).map_err(|e| e.to_string())?;
    if inflater.total_in() != bytes.len() as u64 {
        return Err("data after the end of the deflate stream".into());
    }
    String::from_utf8(code).map_err(|e| e.to_string())
}

/// The value of attribute `name` (any letter case, quoted either way or not) in a start tag,
/// entity-decoded. The first one counts when it repeats, as in the HTML parser.
fn attr(tag: &str, name: &str) -> Option<String> {
    let b = tag.as_bytes();
    // Skip `<tagname`.
    let mut i = b.iter().position(|c| c.is_ascii_whitespace() || *c == b'/' || *c == b'>').unwrap_or(b.len());
    while i < b.len() {
        while i < b.len() && (b[i].is_ascii_whitespace() || b[i] == b'/') {
            i += 1;
        }
        if i >= b.len() || b[i] == b'>' {
            return None;
        }
        let start = i;
        while i < b.len() && !b[i].is_ascii_whitespace() && !matches!(b[i], b'=' | b'>' | b'/') {
            i += 1;
        }
        let key = &tag[start..i];
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut value = "";
        if i < b.len() && b[i] == b'=' {
            i += 1;
            while i < b.len() && b[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < b.len() && (b[i] == b'"' || b[i] == b'\'') {
                let q = b[i];
                let from = i + 1;
                let to = b[from..].iter().position(|c| *c == q).map_or(b.len(), |p| from + p);
                value = &tag[from..to];
                i = to + 1;
            } else {
                let from = i;
                while i < b.len() && !b[i].is_ascii_whitespace() && b[i] != b'>' {
                    i += 1;
                }
                value = &tag[from..i];
            }
        }
        if key.eq_ignore_ascii_case(name) {
            return Some(
                value
                    .replace("&quot;", "\"")
                    .replace("&#39;", "'")
                    .replace("&lt;", "<")
                    .replace("&gt;", ">")
                    .replace("&amp;", "&"),
            );
        }
    }
    None
}

struct DataUrl {
    start: usize,
    end: usize,
    mime: String,
    bytes: Vec<u8>,
}

/// `data:<mime>[;params][;base64],<payload>` URLs, ending where their quote, `url(` or word ends.
fn data_urls(text: &str) -> Vec<DataUrl> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(off) = text[from..].find("data:") {
        let start = from + off;
        from = start + 5;
        let mime_char = |c: u8| c.is_ascii_alphanumeric() || b"!#$&^_.+-/".contains(&c);
        let mime_end = (from..b.len()).find(|&i| !mime_char(b[i])).unwrap_or(b.len());
        let mime = &text[from..mime_end];
        if mime.matches('/').count() != 1 || mime.starts_with('/') || mime.ends_with('/') {
            continue;
        }
        let Some(comma) = text[mime_end..].find(',').map(|i| mime_end + i) else { continue };
        let params = &text[mime_end..comma];
        if !params.is_empty() && (!params.starts_with(';') || params.bytes().any(|c| b"\"'`<> \t\r\n".contains(&c))) {
            continue;
        }
        let base64 = params.split(';').any(|p| p.eq_ignore_ascii_case("base64"));
        let closer = match start.checked_sub(1).map(|i| b[i]) {
            Some(q @ (b'"' | b'\'' | b'`')) => Some(q),
            Some(b'(') => Some(b')'),
            _ => None,
        };
        let stop = |c: u8| match closer {
            _ if base64 => !(c.is_ascii_alphanumeric() || b"+/=".contains(&c)),
            Some(q) => c == q || c == b'\n',
            None => c.is_ascii_whitespace() || b"\"'`<>)".contains(&c),
        };
        let end = (comma + 1..b.len()).find(|&i| stop(b[i])).unwrap_or(b.len());
        let payload = &text[comma + 1..end];
        let bytes = if base64 {
            base64::engine::general_purpose::STANDARD.decode(payload).unwrap_or_else(|_| payload.as_bytes().to_vec())
        } else {
            percent_encoding::percent_decode_str(payload).collect()
        };
        out.push(DataUrl { start, end, mime: mime.to_ascii_lowercase(), bytes });
        from = end.max(from);
    }
    out
}

/// Whether the URL at `start..end` is a whole string (or `${}`-free template) that is the value of a `$schema` or `$id`
/// key (JSON or a JS object literal, quoted or bare key) and nothing follows it in that value:
/// a JSON-Schema identifier, never fetched.
fn schema_identifier(text: &str, start: usize, end: usize) -> bool {
    let b = text.as_bytes();
    let Some(&quote) = start.checked_sub(1).and_then(|i| b.get(i)) else { return false };
    if !b"\"'`".contains(&quote) || b.get(end) != Some(&quote) || (quote == b'`' && text[start..end].contains("${")) {
        return false;
    }
    // The string is the whole value: next comes `,`, `}` or the end of the text.
    if !text[end + 1..].trim_start().bytes().next().is_none_or(|c| c == b',' || c == b'}') {
        return false;
    }
    let before = text[..start - 1].trim_end();
    let Some(before) = before.strip_suffix(':') else { return false };
    let key = before.trim_end();
    let key = match key.as_bytes().last() {
        Some(&q) if q == b'"' || q == b'\'' => {
            let inner = &key[..key.len() - 1];
            match inner.strip_suffix("$schema").or_else(|| inner.strip_suffix("$id")) {
                Some(rest) => return rest.ends_with(q as char),
                None => return false,
            }
        }
        _ => key,
    };
    match key.strip_suffix("$schema").or_else(|| key.strip_suffix("$id")) {
        Some(rest) => !rest.bytes().last().is_some_and(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'$'),
        None => false,
    }
}

/// Byte ranges matching `(?:https?|wss?)://[A-Za-z0-9.\-:\[\]]+[^\s"'`<>)\\]*`.
fn url_spans(text: &str) -> Vec<(usize, usize)> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(off) = text[from..].find("://") {
        let sep = from + off;
        from = sep + 3;
        let before = &text[..sep];
        let Some(scheme) = ["https", "http", "wss", "ws"].into_iter().find(|s| before.ends_with(s)) else { continue };
        let host_char = |c: u8| c.is_ascii_alphanumeric() || b".-:[]".contains(&c);
        if !b.get(from).is_some_and(|&c| host_char(c)) {
            continue;
        }
        let end =
            (from..b.len()).find(|&i| b[i].is_ascii_whitespace() || b"\"'`<>)\\".contains(&b[i])).unwrap_or(b.len());
        out.push((sep - scheme.len(), end));
        from = end;
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Lang {
    Js,
    Css,
    Markup,
}

/// Byte ranges of comments: `/* */` and `//` in JavaScript, `/* */` in CSS, `<!-- -->` in markup.
/// The JavaScript scanner skips strings, templates (with `${}` nesting) and regex literals, and
/// also counts comments of code embedded in a template literal (a shader or stylesheet): `//`
/// or `/*` at the start of the literal or after whitespace. `'…'` and `"…"` strings are plain
/// data: a URL in them stays a runtime URL whatever precedes it.
fn comment_ranges(text: &str, lang: Lang) -> Vec<(usize, usize)> {
    let b = text.as_bytes();
    let find = |from: usize, pat: &str| text[from..].find(pat).map_or(b.len(), |i| from + i + pat.len());
    let mut out = Vec::new();
    let mut i = 0;
    match lang {
        Lang::Markup => {
            while let Some(off) = text[i..].find("<!--") {
                let start = i + off;
                i = find(start + 4, "-->");
                out.push((start, i));
            }
        }
        Lang::Css => {
            while i < b.len() {
                match b[i] {
                    q @ (b'"' | b'\'') => i = skip_quoted(b, i, q),
                    b'/' if b.get(i + 1) == Some(&b'*') => {
                        let end = find(i + 2, "*/");
                        out.push((i, end));
                        i = end;
                    }
                    _ => i += 1,
                }
            }
        }
        Lang::Js => {
            // Brace depth at each open `${`; `depth` counts braces in code.
            let mut templates: Vec<usize> = Vec::new();
            let mut depth = 0usize;
            // The last significant code byte and, if it ends a word, that word.
            let mut prev = 0u8;
            let mut word = (0, 0);
            while i < b.len() {
                let c = b[i];
                let next = b.get(i + 1).copied();
                if c == b'`' || (c == b'}' && templates.last() == Some(&depth)) {
                    if c == b'}' {
                        templates.pop();
                    }
                    let (end, interp) = skip_template(b, i + 1, &mut out);
                    if interp {
                        templates.push(depth);
                    }
                    i = end;
                    prev = b'`';
                    continue;
                }
                match c {
                    b'"' | b'\'' => {
                        i = skip_quoted(b, i, c);
                        prev = c;
                        continue;
                    }
                    b'/' if next == Some(b'/') => {
                        let end = text[i..].find('\n').map_or(b.len(), |n| i + n);
                        out.push((i, end));
                        i = end;
                        continue;
                    }
                    b'/' if next == Some(b'*') => {
                        let end = find(i + 2, "*/");
                        out.push((i, end));
                        i = end;
                        continue;
                    }
                    b'/' => {
                        const KEYWORDS: &[&str] = &[
                            "return",
                            "typeof",
                            "case",
                            "do",
                            "else",
                            "in",
                            "of",
                            "new",
                            "delete",
                            "void",
                            "throw",
                            "instanceof",
                            "yield",
                            "await",
                        ];
                        let after_word = word.1 == i_before(b, i) && word.1 > word.0;
                        let keyword = after_word && KEYWORDS.contains(&&text[word.0..word.1]);
                        let division =
                            !keyword && (prev.is_ascii_alphanumeric() || b"_$)]".contains(&prev) || prev >= 0x80);
                        if division {
                            i += 1;
                            prev = b'/';
                        } else {
                            i = skip_regex(b, i + 1);
                            prev = b'/';
                        }
                        continue;
                    }
                    b'{' => depth += 1,
                    b'}' => depth = depth.saturating_sub(1),
                    _ => {}
                }
                if c.is_ascii_alphanumeric() || c == b'_' || c == b'$' || c >= 0x80 {
                    let start = i;
                    while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] == b'$' || b[i] >= 0x80)
                    {
                        i += 1;
                    }
                    word = (start, i);
                    prev = b[i - 1];
                    continue;
                }
                if !c.is_ascii_whitespace() {
                    prev = c;
                }
                i += 1;
            }
        }
    }
    out
}

/// The end of the code before `i`, skipping whitespace back (the end of a word right before `/`).
fn i_before(b: &[u8], mut i: usize) -> usize {
    while i > 0 && b[i - 1].is_ascii_whitespace() {
        i -= 1;
    }
    i
}

/// Past a `'…'`/`"…"` literal opening at `open` (ends at its quote or a raw newline).
fn skip_quoted(b: &[u8], open: usize, quote: u8) -> usize {
    let mut i = open + 1;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'\n' => return i,
            c if c == quote => return i + 1,
            _ => i += 1,
        }
    }
    b.len()
}

/// Past template text starting at `i`; `true` when it stopped at `${` rather than a closing backtick.
fn skip_template(b: &[u8], start: usize, out: &mut Vec<(usize, usize)>) -> (usize, bool) {
    let mut i = start;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'`' => {
                embedded_comments(b, start, i, out);
                return (i + 1, false);
            }
            b'$' if b.get(i + 1) == Some(&b'{') => {
                embedded_comments(b, start, i, out);
                return (i + 2, true);
            }
            _ => i += 1,
        }
    }
    embedded_comments(b, start, b.len(), out);
    (b.len(), false)
}

/// Past a regex literal whose body starts at `i` (to its closing `/` outside a class, or a newline).
fn skip_regex(b: &[u8], mut i: usize) -> usize {
    let mut class = false;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'\n' => return i,
            b'[' => {
                class = true;
                i += 1;
            }
            b']' => {
                class = false;
                i += 1;
            }
            b'/' if !class => return i + 1,
            _ => i += 1,
        }
    }
    b.len()
}

/// Comments of code held in a template literal's text `start..end`: `//` to the next newline
/// (raw or `\n`) and `/* */`, when the opener begins the text or follows whitespace.
fn embedded_comments(b: &[u8], start: usize, end: usize, out: &mut Vec<(usize, usize)>) {
    let end = end.min(b.len());
    let mut i = start;
    // Whether the text so far ends in whitespace (an escaped `\n` or `\t` counts).
    let mut space = true;
    while i < end {
        match (b[i], b.get(i + 1).copied()) {
            (b'\\', Some(c)) => {
                space = matches!(c, b'n' | b't' | b'r');
                i += 2;
            }
            (b'/', Some(b'/')) if space => {
                let mut j = i + 2;
                while j < end && b[j] != b'\n' && !(b[j] == b'\\' && b.get(j + 1) == Some(&b'n')) {
                    j += 1;
                }
                out.push((i, j));
                i = j;
            }
            (b'/', Some(b'*')) if space => {
                let mut j = i + 2;
                while j < end && !(b[j] == b'*' && b.get(j + 1) == Some(&b'/')) {
                    j += 1;
                }
                let j = (j + 2).min(end);
                out.push((i, j));
                i = j;
                space = false;
            }
            (c, _) => {
                space = c.is_ascii_whitespace();
                i += 1;
            }
        }
    }
}

fn host_of(url: &str) -> String {
    let after = &url[url.find("://").map_or(0, |i| i + 3)..];
    let host_char = |c: char| c.is_ascii_alphanumeric() || ".-:[]".contains(c);
    let authority = &after[..after.find(|c| !host_char(c)).unwrap_or(after.len())];
    match url::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_string)) {
        Some(host) => host,
        None => authority.to_string(),
    }
}

/// About 40 characters around `start..end`, whitespace folded to single spaces.
fn context(text: &str, start: usize, end: usize) -> String {
    let mut from = start.saturating_sub(20);
    while !text.is_char_boundary(from) {
        from -= 1;
    }
    let mut to = (end + 20).min(text.len());
    while !text.is_char_boundary(to) {
        to += 1;
    }
    text[from..to].split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Inspection {
    /// URLs the file may reach at runtime (not allowed, not inert references).
    pub fn runtime_urls(&self) -> usize {
        self.urls.iter().filter(|u| u.class == UrlClass::Runtime).count()
    }

    /// A compact table for people.
    pub fn human(&self) -> String {
        use std::fmt::Write as _;
        let kb = |n: usize| format!("{:.1} kB", n as f64 / 1024.0);
        let s = &self.sections;
        let mut out = String::new();
        let _ = writeln!(out, "Sections");
        let _ = writeln!(out, "  total      {:>10}", kb(self.total_bytes));
        let _ = writeln!(out, "  css        {:>10}", kb(s.css_bytes));
        let _ = writeln!(out, "  data       {:>10}", kb(s.data_bytes));
        let packed = if s.packed { "  (packed)" } else { "" };
        let _ = writeln!(out, "  script     {:>10}{packed}", kb(s.script_bytes));
        let _ = writeln!(out, "  js         {:>10}", kb(s.js_bytes));
        let _ = writeln!(out, "Chunks       {} ({} before start-up)", self.chunks.len(), kb(self.entry_bytes));
        let width = self.chunks.iter().map(|c| c.name.len()).max().unwrap_or(0);
        for c in &self.chunks {
            let _ = writeln!(
                out,
                "  {:<8} {:<width$} {:>10} packed {:>10} decoded",
                c.kind.as_str(),
                c.name,
                kb(c.packed_bytes),
                kb(c.decoded_bytes)
            );
        }
        let _ = writeln!(out, "Payloads");
        if self.payloads.is_empty() {
            let _ = writeln!(out, "  none");
        }
        for p in &self.payloads {
            let _ = writeln!(out, "  {:<28} {:>4} × {:>10}", p.mime, p.count, kb(p.bytes));
        }
        let _ = writeln!(out, "Duplicates   {} ({} wasted)", self.duplicates.len(), kb(self.duplicate_bytes));
        for d in &self.duplicates {
            let _ = writeln!(out, "  {:<28} {:>4} × {:>10}", d.mime, d.copies, kb(d.bytes));
        }
        let _ = writeln!(out, "Workers      {}", self.workers);
        let _ = writeln!(out, "WASM         {} ({})", self.wasm.count, kb(self.wasm.bytes));
        let _ = writeln!(out, "Runtime URLs {}", self.runtime_urls());
        for u in self.urls.iter().filter(|u| u.class == UrlClass::Runtime) {
            let _ = writeln!(out, "  {} ×{}  …{}…", u.url, u.count, u.context);
        }
        let count = |class| self.urls.iter().filter(|u| u.class == class).count();
        let _ = writeln!(
            out,
            "Other URLs   {} allowed, {} reference (comments, error text)",
            count(UrlClass::Allowed),
            count(UrlClass::Reference)
        );
        let _ = write!(out, "Classification: {}", self.classification);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_payloads_urls_and_workers() {
        let html = concat!(
            r#"<!doctype html><html><head><style>a{background:url(data:image/png;base64,AAAA)}</style>"#,
            r#"<script type="application/json" id="__FORGE_DATA__">{"x":1}</script></head><body>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg"></svg>"#,
            r#"<script type="module">const a="data:image/png;base64,AAAA",b='data:image/svg+xml,%3Csvg%20xmlns="http://www.w3.org/2000/svg"/%3E';"#,
            r#"new Worker(new URL(globalThis.__forgeWorkerUrl("x")));fetch("https://api.example.com/v1?q=1");new WebSocket(`wss://rt.example.com:8443/s`);fetch("https://api.example.com/v1?q=1")</script></body></html>"#,
        );
        let i = inspect_html(html).unwrap();
        assert_eq!(i.sections.data_bytes, 7);
        assert!(!i.sections.packed && i.sections.css_bytes > 0);
        let png = i.payloads.iter().find(|p| p.mime == "image/png").unwrap();
        assert_eq!((png.count, png.bytes), (2, 6));
        assert_eq!(i.duplicates.len(), 1);
        assert_eq!((i.duplicates[0].copies, i.duplicate_bytes), (2, 3));
        assert_eq!(i.workers, 1);
        let urls: Vec<_> = i.urls.iter().map(|u| (u.url.as_str(), u.host.as_str(), u.count)).collect();
        assert_eq!(
            urls,
            [
                ("https://api.example.com/v1?q=1", "api.example.com", 2),
                ("wss://rt.example.com:8443/s", "rt.example.com", 1)
            ]
        );
        assert!(i.urls[0].context.contains("fetch(\"https://api.example.com"));
        assert_eq!(i.classification, CONNECTED);
    }

    #[test]
    fn attributes_in_any_case_and_quoting() {
        let tag =
            r#"<script TYPE='Application/X-Forge-Chunk' data-name=chunks/a.js data-NAME="second" data-kind = "lazy">"#;
        assert_eq!(attr(tag, "type").as_deref(), Some("Application/X-Forge-Chunk"));
        assert_eq!(attr(tag, "data-name").as_deref(), Some("chunks/a.js"), "the first one counts");
        assert_eq!(attr(tag, "data-kind").as_deref(), Some("lazy"));
        assert_eq!(attr(r#"<script async type="module">"#, "type").as_deref(), Some("module"));
        assert_eq!(attr("<script>", "type"), None);
        assert_eq!(attr(r#"<script data-x="a&amp;b">"#, "data-x").as_deref(), Some("a&b"));
    }

    #[test]
    fn packed_scripts_are_decoded() {
        let js = "export const greeting = 'hello';".repeat(50);
        let (tag, packed) = super::super::html::single_file_script(&js, crate::config::Compress::On, None);
        assert!(packed);
        let i = inspect_html(&format!("<html><body>{tag}</body></html>")).unwrap();
        assert!(i.sections.packed);
        assert_eq!(i.sections.js_bytes, js.len());
        assert_eq!(i.classification, OFFLINE);
    }

    fn classes(i: &Inspection) -> Vec<(&str, UrlClass)> {
        i.urls.iter().map(|u| (u.url.as_str(), u.class)).collect()
    }

    #[test]
    fn urls_in_comments_and_error_strings_are_references() {
        let js = concat!(
            "/* see https://a.example/block */ const s = \"a//b https://not.comment/x\", g = \"// https://g.example/glsl-line\", h = '/* https://h.example/quoted-block */';\n",
            "// https://b.example/line\n",
            "const r = /\"[/]/g, q = 4 / 2 / 1; fetch('https://api.example.com/'+q); // https://c.example/after\n",
            "function n(e){return `https://react.dev/errors/`+e} const t = `${`https://d.example/nested`}`;\n",
            "const glsl = `\n\t// https://www.shadertoy.com/view/WtyXRy\n x = 1; /* https://e.example/glsl */`;\n",
            "const re = x ? /'/ : 0; if (a) return /\"/.test(b); const u = 'https://f.example/after-regex';",
        );
        let html = format!(
            "<html><head><style>/* https://css.example/c */ a{{b:url(\"https://font.example/a\")}}</style></head><body><!-- https://html.example/c --><script type=\"module\">{js}</script></body></html>"
        );
        let i = inspect_html(&html).unwrap();
        let mut got = classes(&i);
        got.sort();
        let mut want = vec![
            ("https://a.example/block", UrlClass::Reference),
            ("https://not.comment/x", UrlClass::Runtime),
            ("https://g.example/glsl-line", UrlClass::Runtime),
            ("https://h.example/quoted-block", UrlClass::Runtime),
            ("https://b.example/line", UrlClass::Reference),
            ("https://api.example.com/", UrlClass::Runtime),
            ("https://c.example/after", UrlClass::Reference),
            ("https://react.dev/errors/", UrlClass::Reference),
            ("https://d.example/nested", UrlClass::Runtime),
            ("https://www.shadertoy.com/view/WtyXRy", UrlClass::Reference),
            ("https://e.example/glsl", UrlClass::Reference),
            ("https://f.example/after-regex", UrlClass::Runtime),
            ("https://css.example/c", UrlClass::Reference),
            ("https://font.example/a", UrlClass::Runtime),
            ("https://html.example/c", UrlClass::Reference),
        ];
        want.sort();
        assert_eq!(got, want);
        assert_eq!(i.classification, CONNECTED);
    }

    #[test]
    fn only_runtime_urls_make_a_file_connected() {
        let html = "<script>// https://x.example/doc\nconst m = 'See https://web.dev/cross-origin-isolation-guide/ for more';fetch('https://api.example.com/v1')</script>";
        let i = inspect_html_with(html, &["https://api.example.com/".into()]).unwrap();
        let mut got = classes(&i);
        got.sort();
        assert_eq!(
            got,
            [
                ("https://api.example.com/v1", UrlClass::Allowed),
                ("https://web.dev/cross-origin-isolation-guide/", UrlClass::Reference),
                ("https://x.example/doc", UrlClass::Reference)
            ]
        );
        assert_eq!(i.classification, OFFLINE);
        assert_eq!(i.runtime_urls(), 0);
        let human = i.human();
        assert!(human.contains("Runtime URLs 0") && human.contains("1 allowed, 2 reference"), "{human}");
        assert_eq!(inspect_html(html).unwrap().classification, CONNECTED);
    }

    #[test]
    fn a_url_used_anywhere_at_runtime_is_runtime() {
        let html = "<script>// https://api.example.com/v1\nfetch('https://api.example.com/v1')</script>";
        let i = inspect_html(html).unwrap();
        assert_eq!(classes(&i), [("https://api.example.com/v1", UrlClass::Runtime)]);
        assert_eq!(i.urls[0].count, 2);
        assert!(i.urls[0].context.contains("fetch("), "{}", i.urls[0].context);
    }

    #[test]
    fn json_schema_identifiers_are_references() {
        let js = concat!(
            r#"const a = {"$schema": "https://json-schema.org/draft/2020-12/schema", "$id":"https://x.example/s.json"};"#,
            r#"const b = {$schema: 'https://b.example/schema', $id : "https://b.example/id"};"#,
            r#"const c = {"schema": "https://c.example/notkey", x$id: "https://c.example/x"}; fetch("https://c.example/f");"#,
            r#"const d = {"$id": "https://d.example/" + p};"#,
            "const e = {$schema:`https://e.example/minified`,$id:`https://e.example/${v}`};",
        );
        let html = format!("<html><body><script>{js}</script></body></html>");
        let i = inspect_html(&html).unwrap();
        let mut got = classes(&i);
        got.sort();
        let mut want = vec![
            ("https://json-schema.org/draft/2020-12/schema", UrlClass::Reference),
            ("https://x.example/s.json", UrlClass::Reference),
            ("https://b.example/schema", UrlClass::Reference),
            ("https://b.example/id", UrlClass::Reference),
            ("https://c.example/notkey", UrlClass::Runtime),
            ("https://c.example/x", UrlClass::Runtime),
            ("https://c.example/f", UrlClass::Runtime),
            ("https://d.example/", UrlClass::Runtime),
            ("https://e.example/minified", UrlClass::Reference),
            ("https://e.example/${v}", UrlClass::Runtime),
        ];
        want.sort();
        assert_eq!(got, want);
    }
}
