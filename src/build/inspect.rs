//! What a single HTML file contains and what it reaches at runtime: section sizes, inlined
//! `data:` payloads (and duplicates), workers, WASM and every absolute URL in its code.

use std::collections::BTreeMap;
use std::io::Read as _;
use std::path::Path;

use anyhow::Result;
use base64::Engine as _;
use serde::Serialize;

use super::html::{DATA_ID, base122_decode};

pub const OFFLINE: &str = "self-contained-offline";
pub const CONNECTED: &str = "connected-client";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inspection {
    pub total_bytes: usize,
    pub sections: Sections,
    pub payloads: Vec<PayloadKind>,
    pub duplicates: Vec<Duplicate>,
    pub duplicate_bytes: usize,
    /// `__forgeWorkerUrl(` call sites: workers bundled into the file.
    pub workers: usize,
    pub wasm: Wasm,
    /// Absolute URLs in code, styles and markup (outside `data:` payloads).
    pub urls: Vec<UrlRef>,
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
    /// Text around the first occurrence, on one line.
    pub context: String,
}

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

pub fn inspect_html(html: &str) -> Result<Inspection> {
    let mut sections = Sections::default();
    let mut css = Vec::new();
    let mut js = Vec::new();
    // The markup with style and code contents cut out (the boot data stays).
    let mut rest = String::with_capacity(html.len());
    let mut last = 0;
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
        } else {
            sections.script_bytes += text.len();
            match unpack(text)? {
                Some(code) => {
                    sections.packed = true;
                    js.push(code);
                }
                None => js.push(text.to_string()),
            }
        }
        rest.push_str(&html[last..start]);
        last = end;
        at = end;
    }
    rest.push_str(&html[last..]);
    sections.js_bytes = js.iter().map(String::len).sum();

    let texts: Vec<&str> = js.iter().map(String::as_str).chain(css).chain([rest.as_str()]).collect();
    let mut kinds: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    let mut seen: BTreeMap<[u8; 32], (String, usize, usize)> = BTreeMap::new();
    let mut wasm = Wasm::default();
    let mut urls: Vec<UrlRef> = Vec::new();
    for text in &texts {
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
        for (start, end) in url_spans(&blanked) {
            let url = &blanked[start..end];
            let host = host_of(url);
            if host.eq_ignore_ascii_case("www.w3.org") {
                continue;
            }
            match urls.iter_mut().find(|u| u.url == url) {
                Some(u) => u.count += 1,
                None => urls.push(UrlRef { url: url.into(), host, count: 1, context: context(&blanked, start, end) }),
            }
        }
    }
    let mut duplicates: Vec<Duplicate> = seen
        .into_values()
        .filter(|(_, _, copies)| *copies > 1)
        .map(|(mime, bytes, copies)| Duplicate { mime, bytes, copies })
        .collect();
    duplicates.sort_by_key(|d| std::cmp::Reverse(d.bytes * (d.copies - 1)));
    let workers = js.iter().map(|code| code.matches("__forgeWorkerUrl(").count()).sum();
    Ok(Inspection {
        total_bytes: html.len(),
        sections,
        payloads: kinds.into_iter().map(|(mime, (count, bytes))| PayloadKind { mime, count, bytes }).collect(),
        duplicate_bytes: duplicates.iter().map(|d| d.bytes * (d.copies - 1)).sum(),
        duplicates,
        workers,
        wasm,
        classification: if urls.is_empty() { OFFLINE } else { CONNECTED },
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
    let mut inflater = flate2::read::DeflateDecoder::new(&bytes[..]);
    let mut code = Vec::new();
    inflater.read_to_end(&mut code).map_err(|e| corrupt(e.to_string()))?;
    if inflater.total_in() != bytes.len() as u64 {
        return Err(corrupt("data after the end of the deflate stream".into()));
    }
    String::from_utf8(code).map(Some).map_err(|e| corrupt(e.to_string()))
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
        let _ = writeln!(out, "Runtime URLs {}", self.urls.len());
        for u in &self.urls {
            let _ = writeln!(out, "  {} ×{}  …{}…", u.url, u.count, u.context);
        }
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
    fn packed_scripts_are_decoded() {
        let js = "export const greeting = 'hello';".repeat(50);
        let (tag, packed) = super::super::html::single_file_script(&js, crate::config::Compress::On, None);
        assert!(packed);
        let i = inspect_html(&format!("<html><body>{tag}</body></html>")).unwrap();
        assert!(i.sections.packed);
        assert_eq!(i.sections.js_bytes, js.len());
        assert_eq!(i.classification, OFFLINE);
    }
}
