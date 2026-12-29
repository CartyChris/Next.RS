//! HTML documents: the streamed SSR shell, the single-file artifact, and the CSP header.

use std::fmt::Write as _;

use serde_json::{Map, Value};

use super::chunks::{ChunkKind, IMPORT_FN, LinkedChunk, PLACEHOLDER};
use crate::config::{Compress, Csp, SecurityConfig};

pub const ROOT_ID: &str = "__forge_root";
pub const DATA_ID: &str = "__FORGE_DATA__";
/// The single-file app's module script (forge:file `saveSelf` copies it).
pub const APP_SCRIPT_ID: &str = "__forge_app";
pub const LIVE_RELOAD_PATH: &str = "/_forge/live.js";

pub fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

/// Make JS safe to inline in a `<script>` element: no `</script` (any case) and no `<!--`.
/// Both rewrites are no-ops for the JS itself (`\/` and `\!` mean `/` and `!` in strings,
/// templates and regexes, and the sequences cannot appear in code outside those).
///
/// CR LF and lone CR become LF first: the HTML parser does the same before the script runs
/// (so a CSP hash of the file's text matches), JS template literals read both as LF, and a
/// raw CR elsewhere is a line terminator either way.
pub fn escape_inline_script(code: &str) -> String {
    let normalized;
    let code = if code.contains('\r') {
        normalized = code.replace("\r\n", "\n").replace('\r', "\n");
        normalized.as_str()
    } else {
        code
    };
    let bytes = code.as_bytes();
    let mut out = String::with_capacity(code.len() + 16);
    let mut last = 0;
    let mut i = 0;
    while let Some(off) = memchr_lt(&bytes[i..]) {
        let at = i + off;
        let rest = &bytes[at..];
        let fix = if rest.len() >= 8 && rest[1] == b'/' && rest[2..8].eq_ignore_ascii_case(b"script") {
            Some(("<\\/", 2))
        } else if rest.starts_with(b"<!--") {
            Some(("<\\!", 2))
        } else {
            None
        };
        if let Some((with, skip)) = fix {
            out.push_str(&code[last..at]);
            out.push_str(with);
            last = at + skip;
        }
        i = at + 1;
    }
    out.push_str(&code[last..]);
    out
}

/// Make CSS safe inside `<style>`: HTML ends the element at `</style` in any letter case.
/// `<\/` is a valid CSS escape for `</` inside strings and selectors.
pub fn escape_inline_style(css: &str) -> String {
    let bytes = css.as_bytes();
    let mut out = String::with_capacity(css.len());
    let mut last = 0;
    for (at, _) in css.match_indices('<') {
        let rest = &bytes[at..];
        if rest.len() >= 7 && rest[1] == b'/' && rest[2..7].eq_ignore_ascii_case(b"style") {
            out.push_str(&css[last..at]);
            out.push_str("<\\/");
            last = at + 2;
        }
    }
    out.push_str(&css[last..]);
    out
}

fn memchr_lt(b: &[u8]) -> Option<usize> {
    b.iter().position(|&c| c == b'<')
}

/// JSON safe inside `<script type="application/json">`.
pub fn script_json(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "null".into()).replace('<', "\\u003c")
}

/// `<title>` and friends from a page's resolved `meta` export.
pub fn meta_tags(meta: &Map<String, Value>, default_title: &str) -> String {
    let str_of = |k: &str| meta.get(k).and_then(Value::as_str);
    let mut out = format!("<title>{}</title>", escape_html(str_of("title").unwrap_or(default_title)));
    let mut tag = |attr: &str, name: &str, content: Option<&str>| {
        if let Some(c) = content {
            let _ = write!(out, r#"<meta {attr}="{name}" content="{}">"#, escape_html(c));
        }
    };
    tag("name", "description", str_of("description"));
    tag("name", "theme-color", str_of("themeColor"));
    tag("name", "robots", str_of("robots"));
    tag("property", "og:title", str_of("title"));
    tag("property", "og:description", str_of("description"));
    tag("property", "og:image", str_of("image"));
    if let Some(icon) = str_of("icon") {
        let _ = write!(out, r#"<link rel="icon" href="{}">"#, escape_html(icon));
    }
    if let Some(c) = str_of("canonical") {
        let _ = write!(out, r#"<link rel="canonical" href="{}">"#, escape_html(c));
    }
    out
}

pub struct Document<'a> {
    pub lang: &'a str,
    pub head_tags: String,
    pub css_href: Option<&'a str>,
    pub script_src: &'a str,
    pub preload: &'a [String],
    pub boot: &'a str,
    pub nonce: Option<&'a str>,
    pub live_reload: bool,
}

impl Document<'_> {
    /// Everything before the app markup. The client script is a deferred module in the head,
    /// so it runs after the whole (possibly streamed) body has been parsed.
    pub fn open(&self) -> String {
        let mut out = String::with_capacity(1024);
        let _ = write!(
            out,
            r#"<!doctype html><html lang="{}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">{}"#,
            escape_html(self.lang),
            self.head_tags
        );
        if let Some(css) = self.css_href {
            let _ = write!(out, r#"<link rel="stylesheet" href="{css}">"#);
        }
        for href in self.preload {
            let _ = write!(out, r#"<link rel="modulepreload" href="{href}">"#);
        }
        let _ = write!(out, r#"<script type="application/json" id="{DATA_ID}">{}</script>"#, self.boot);
        let _ = write!(out, r#"<script type="module" src="{}"></script>"#, self.script_src);
        if self.live_reload {
            let _ = write!(out, r#"<script type="module" src="{LIVE_RELOAD_PATH}"></script>"#);
        }
        let _ = write!(out, r#"</head><body><div id="{ROOT_ID}">"#);
        out
    }

    pub fn close() -> &'static str {
        "</div></body></html>"
    }
}

pub struct SingleFile<'a> {
    /// More than one chunk: an inert element per chunk plus the loader. Empty: one inline script.
    pub chunks: &'a [LinkedChunk],
    pub lang: &'a str,
    pub head_tags: String,
    pub css: &'a str,
    pub js: &'a str,
    pub boot: &'a str,
    pub body: &'a str,
    /// Ship the script deflated and inflate it in the browser.
    pub compress: Compress,
    /// Strict offline: a CSP `<meta>` that allows only this file's own script and inline data.
    pub offline: bool,
    pub allow_eval: bool,
}

/// The `type` of the inert elements that hold a single-file app's chunks.
pub const CHUNK_TYPE: &str = "application/x-forge-chunk";

/// `"auto"` compression applies from this script size, when it saves at least a quarter.
/// Below it the readable inline script is worth more than a few kilobytes.
const AUTO_COMPRESS_MIN: usize = 16 * 1024;

/// Byte values that cannot appear raw in a JS string inside `<script>`: NUL and CR are
/// rewritten by the HTML parser, LF / `"` / `\` end or escape the string, `<` could start
/// `</script`. Everything else in 0x01..0x7f passes through both parsers unchanged.
const B122_ILLEGAL: [u8; 6] = [0, b'\n', b'\r', b'"', b'\\', b'<'];

/// Binary as text at 7 bits per byte (base64 manages 6). The input is cut into 7-bit groups;
/// a legal group is one ASCII character, an illegal one is folded with the next group into a
/// single two-byte UTF-8 character: code point `(illegal index + 1) << 7 | next group`.
/// Decoding needs the byte length: trailing padding bits are dropped.
pub fn base122(bytes: &[u8]) -> String {
    let mut groups = Vec::with_capacity(bytes.len() * 8 / 7 + 2);
    let (mut acc, mut bits) = (0u32, 0u32);
    for &b in bytes {
        acc = (acc << 8) | u32::from(b);
        bits += 8;
        while bits >= 7 {
            bits -= 7;
            groups.push(((acc >> bits) & 0x7f) as u8);
        }
        acc &= (1 << bits) - 1;
    }
    if bits > 0 {
        groups.push(((acc << (7 - bits)) & 0x7f) as u8);
    }
    let mut out = String::with_capacity(groups.len() + groups.len() / 8);
    let mut i = 0;
    while i < groups.len() {
        let g = groups[i];
        match B122_ILLEGAL.iter().position(|&c| c == g) {
            Some(k) => {
                let next = groups.get(i + 1).copied().unwrap_or(0);
                out.push(char::from_u32(((k as u32 + 1) << 7) | u32::from(next)).expect("below U+0400"));
                i += 2;
            }
            None => {
                out.push(char::from(g));
                i += 1;
            }
        }
    }
    out
}

/// The inverse of `base122`: `len` bytes from the text, or why the text is not valid.
pub fn base122_decode(text: &str, len: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(len);
    let (mut a, mut k) = (0u32, 0u32);
    let mut put = |g: u32| {
        a = ((a << 7) | g) & 16383;
        k += 7;
        if k > 7 {
            k -= 8;
            if out.len() < len {
                out.push((a >> k) as u8);
            }
        }
    };
    for c in text.chars() {
        let c = c as u32;
        if c > 127 {
            let illegal = B122_ILLEGAL.get(((c >> 7) as usize).wrapping_sub(1)).ok_or("character out of range")?;
            put(u32::from(*illegal));
            put(c & 127);
        } else {
            put(c);
        }
    }
    if out.len() < len {
        return Err(format!("{} of {len} bytes", out.len()));
    }
    Ok(out)
}

/// The inverse of `base122` in JS, as a statement that defines `b` (the bytes).
fn base122_decoder(text: &str, len: usize) -> String {
    format!(
        r#"const s="{text}",I=[0,10,13,34,92,60],b=new Uint8Array({len});let a=0,k=0,j=0;const p=g=>{{a=(a<<7|g)&16383;if((k+=7)>7)b[j++]=a>>(k-=8)}};for(let i=0;i<s.length;i++){{const c=s.charCodeAt(i);c>127?(p(I[(c>>7)-1]),p(c&127)):p(c)}}"#
    )
}

/// The module `<script>` element for a single-file app, and whether it is compressed.
/// Compressed: deflate-raw, then `base122` text, inflated with `DecompressionStream` and
/// imported from a blob URL, so the code runs as the same ES module it would be inline.
pub fn single_file_script(js: &str, compress: Compress, id: Option<&str>) -> (String, bool) {
    let id = id.map(|i| format!(r#" id="{i}""#)).unwrap_or_default();
    let inline = || format!(r#"<script type="module"{id}>{}</script>"#, escape_inline_script(js));
    let packed = || {
        let bytes = deflate(js.as_bytes());
        format!(
            r#"<script type="module"{id}>{};await import(URL.createObjectURL(new Blob([await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob()],{{type:"text/javascript"}})));</script>"#,
            base122_decoder(&base122(&bytes), bytes.len())
        )
    };
    match compress {
        Compress::Off => (inline(), false),
        Compress::On => (packed(), true),
        Compress::Auto if js.len() < AUTO_COMPRESS_MIN => (inline(), false),
        Compress::Auto => {
            let (plain, small) = (inline(), packed());
            if small.len() * 4 <= plain.len() * 3 { (small, true) } else { (plain, false) }
        }
    }
}

/// An inert element holding one chunk: packed (deflate-raw + `base122`, with `data-deflated` the
/// packed byte length) or plain text. Lazy chunks are packed unless compression is off; the
/// entry and its static imports follow `build.compress` like a one-chunk build.
///
/// Also returns the SHA-256 (hex) of the bytes the loader reads back from the element (the
/// inflated code, or the element's text): the loader refuses a chunk that does not match.
pub fn chunk_element(chunk: &LinkedChunk, compress: Compress) -> anyhow::Result<(String, String)> {
    use sha2::Digest as _;
    let hex = |b: &[u8]| sha2::Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect::<String>();
    let pack = match (compress, chunk.kind) {
        (Compress::Off, _) => false,
        (Compress::On, _) | (Compress::Auto, ChunkKind::Lazy) => true,
        (Compress::Auto, _) => {
            chunk.code.len() >= AUTO_COMPRESS_MIN
                && deflate(chunk.code.as_bytes()).len() * 8 / 7 * 4 <= chunk.code.len() * 3
        }
    };
    let open = format!(
        r#"<script type="{CHUNK_TYPE}" data-name="{}" data-kind="{}""#,
        escape_html(&chunk.name),
        chunk.kind.as_str()
    );
    if pack {
        let bytes = deflate(chunk.code.as_bytes());
        let element =
            format!(r#"{open} data-deflated="{}">{}</script>"#, bytes.len(), escape_inline_script(&base122(&bytes)));
        Ok((element, hex(chunk.code.as_bytes())))
    } else {
        // The HTML parser turns NUL into U+FFFD: the text would no longer match its hash.
        if let Some(at) = chunk.code.find('\0') {
            anyhow::bail!(
                "single-html: chunk {} holds a NUL byte at offset {at}, which cannot be stored as plain text; write it as an escape such as \\u0000, or set build.compress to true",
                chunk.name
            );
        }
        let text = escape_inline_script(&chunk.code);
        let element = format!("{open}>{text}</script>");
        Ok((element, hex(text.as_bytes())))
    }
}

/// SHA-256's initial hash values and round constants, for the loader's fallback digest.
const SHA256_CONSTANTS: &str = "6a09e667bb67ae853c6ef372a54ff53a510e527f9b05688c1f83d9ab5be0cd19\
428a2f9871374491b5c0fbcfe9b5dba53956c25b59f111f1923f82a4ab1c5ed5d807aa9812835b01243185be550c7dc3\
72be5d7480deb1fe9bdc06a7c19bf174e49b69c1efbe47860fc19dc6240ca1cc2de92c6f4a7484aa5cb0a9dc76f988da\
983e5152a831c66db00327c8bf597fc7c6e00bf3d5a7914706ca63511429296727b70a852e1b21384d2c6dfc53380d13\
650a7354766a0abb81c2c92e92722c85a2bfe8a1a81a664bc24b8b70c76c51a3d192e819d6990624f40e3585106aa070\
19a4c1161e376c082748774c34b0bcb5391c0cb34ed8aa4a5b9cca4f682e6ff3748f82ee78a5636f84c878148cc70208\
90befffaa4506cebbef9a3f7c67178f2";

/// The module script that starts a chunked single-file app. `G` (pinned with the rest of this
/// script by the offline CSP hash) maps each chunk to its static imports and its SHA-256. Chunk
/// elements are read from `document.head` only (markup in the body cannot add or replace one),
/// a name may appear once, and a chunk whose bytes do not match its hash is never imported.
/// `__forgeImport(name)` decodes a chunk on first use, first making blob URLs for the chunks it
/// imports statically and substituting them for their placeholders. The entry loads at once.
/// The digest is `crypto.subtle`'s where the page has it (secure contexts, `file://` included
/// in current browsers), else a small SHA-256 in the loader (pages served over plain http).
pub fn chunk_loader(chunks: &[LinkedChunk], hashes: &[String]) -> String {
    let graph: Vec<Value> = chunks
        .iter()
        .zip(hashes)
        .map(|(c, h)| {
            Value::from(vec![
                Value::from(c.name.clone()),
                Value::from(vec![Value::from(c.deps.clone()), Value::from(h.clone())]),
            ])
        })
        .collect();
    let entry = chunks.iter().find(|c| c.kind == ChunkKind::Entry).map_or("", |c| c.name.as_str());
    let code = format!(
        r#"const G=new Map({graph}),C=new Map,U=Object.create(null),M=Object.create(null),I=[0,10,13,34,92,60],E=m=>new Error("forge: "+m),Q="{SHA256_CONSTANTS}".match(/.{{8}}/g).map(x=>parseInt(x,16)),S=d=>{{const l=d.length,t=Math.ceil((l+9)/64)*64,m=new Uint8Array(t),v=new DataView(m.buffer),w=new Uint32Array(64),r=(x,n)=>x>>>n|x<<32-n;let h=Q.slice(0,8);m.set(d);m[l]=128;v.setUint32(t-8,l/2**29);v.setUint32(t-4,l*8);for(let o=0;o<t;o+=64){{for(let i=0;i<64;i++)w[i]=i<16?v.getUint32(o+i*4):w[i-16]+(r(w[i-15],7)^r(w[i-15],18)^w[i-15]>>>3)+w[i-7]+(r(w[i-2],17)^r(w[i-2],19)^w[i-2]>>>10);let[a,b,c,f,e,g,k,j]=h;for(let i=0;i<64;i++){{const x=j+(r(e,6)^r(e,11)^r(e,25))+(e&g^~e&k)+Q[i+8]+w[i]|0,y=(r(a,2)^r(a,13)^r(a,22))+(a&b^a&c^b&c)|0;j=k;k=g;g=e;e=f+x|0;f=c;c=b;b=a;a=x+y|0}}h=[a,b,c,f,e,g,k,j].map((x,i)=>x+h[i]|0)}}return h.map(x=>(x>>>0).toString(16).padStart(8,"0")).join("")}},F=async b=>{{const s=globalThis.crypto?.subtle;return s?Array.from(new Uint8Array(await s.digest("SHA-256",b)),x=>x.toString(16).padStart(2,"0")).join(""):S(b)}};for(const e of document.head.children)if(e.localName==="script"&&e.type==="{CHUNK_TYPE}"&&G.has(e.dataset.name)){{const n=e.dataset.name;if(C.has(n))throw E("duplicate chunk "+n+": the file was modified");C.set(n,e)}}const D=(s,n)=>{{const b=new Uint8Array(n);let a=0,k=0,j=0;const p=g=>{{a=(a<<7|g)&16383;if((k+=7)>7)b[j++]=a>>(k-=8)}};for(let i=0;i<s.length;i++){{const c=s.charCodeAt(i);c>127?(p(I[(c>>7)-1]),p(c&127)):p(c)}}return b}};const T=async n=>{{const e=C.get(n);if(!e)throw E("missing chunk "+n);const t=e.textContent,z=e.dataset.deflated,b=z?new Uint8Array(await new Response(new Blob([D(t,+z)]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer()):new TextEncoder().encode(t);if(await F(b)!==G.get(n)[1])throw E("chunk "+n+" failed its integrity check (the file was modified); it was not loaded");return new TextDecoder().decode(b)}};const L=n=>U[n]??=(async()=>{{let t=await T(n);for(const d of G.get(n)[0])t=t.split(JSON.stringify("{PLACEHOLDER}"+d)).join(JSON.stringify(await L(d)));return URL.createObjectURL(new Blob([t],{{type:"text/javascript"}}))}})();globalThis.{IMPORT_FN}=n=>M[n]??=L(n).then(u=>import(u));await {IMPORT_FN}({});"#,
        serde_json::to_string(&entry).unwrap_or_default(),
        graph = Value::Array(graph),
    );
    format!(r#"<script type="module" id="{APP_SCRIPT_ID}">{}</script>"#, escape_inline_script(&code))
}

impl SingleFile<'_> {
    pub fn render(&self) -> anyhow::Result<String> {
        let mut elements = String::new();
        let mut hashes = Vec::with_capacity(self.chunks.len());
        for chunk in self.chunks {
            let (element, hash) = chunk_element(chunk, self.compress)?;
            elements.push_str(&element);
            hashes.push(hash);
        }
        let script = if self.chunks.is_empty() {
            single_file_script(self.js, self.compress, Some(APP_SCRIPT_ID)).0
        } else {
            chunk_loader(self.chunks, &hashes)
        };
        let mut out = String::with_capacity(self.js.len() + self.css.len() + self.body.len() + 1024);
        let _ = write!(out, r#"<!doctype html><html lang="{}"><head><meta charset="utf-8">"#, escape_html(self.lang));
        if self.offline {
            let _ = write!(
                out,
                r#"<meta http-equiv="Content-Security-Policy" content="{}">"#,
                offline_csp(&script, self.allow_eval)
            );
        }
        let _ =
            write!(out, r#"<meta name="viewport" content="width=device-width, initial-scale=1">{}"#, self.head_tags);
        if !self.css.is_empty() {
            let _ = write!(out, "<style>{}</style>", escape_inline_style(self.css));
        }
        let _ = write!(out, r#"<script type="application/json" id="{DATA_ID}">{}</script>"#, self.boot);
        // In the head, so `forge:file`'s saveSelf (which copies the head) keeps them.
        out.push_str(&elements);
        let _ = write!(out, r#"</head><body><div id="{ROOT_ID}">{}</div>"#, self.body);
        out.push_str(&script);
        out.push_str("</body></html>");
        Ok(out)
    }
}

/// The strict offline policy: nothing loads from outside the file; the app script is pinned by hash.
fn offline_csp(script_element: &str, allow_eval: bool) -> String {
    use base64::Engine as _;
    use sha2::Digest as _;
    let text = &script_element[script_element.find('>').map_or(0, |i| i + 1)..];
    let text = text.strip_suffix("</script>").unwrap_or(text);
    let hash = base64::engine::general_purpose::STANDARD.encode(sha2::Sha256::digest(text.as_bytes()));
    let eval = if allow_eval { " 'unsafe-eval'" } else { "" };
    format!(
        "default-src 'none'; script-src 'sha256-{hash}' blob: 'wasm-unsafe-eval'{eval}; worker-src blob:; \
         style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; \
         connect-src data: blob:; base-uri 'none'; form-action 'none'"
    )
}

pub fn deflate(bytes: &[u8]) -> Vec<u8> {
    use std::io::Write;
    let mut enc = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::best());
    enc.write_all(bytes).expect("in-memory write");
    enc.finish().expect("in-memory write")
}

/// The Content-Security-Policy for a response, or `None` when disabled.
pub fn csp(security: &SecurityConfig, nonce: &str, dev: bool) -> Option<String> {
    match &security.csp {
        Some(Csp::Enabled(false)) => return None,
        Some(Csp::Custom(s)) => return Some(s.replace("{nonce}", nonce)),
        _ => {}
    }
    let eval = if security.allow_eval { " 'unsafe-eval'" } else { "" };
    let mut connect = String::from("'self'");
    for origin in &security.connect_src {
        connect.push(' ');
        connect.push_str(origin);
    }
    if dev {
        connect.push_str(" ws: wss:");
    }
    Some(format!(
        "default-src 'self'; script-src 'self' 'nonce-{nonce}' 'wasm-unsafe-eval'{eval}; style-src 'self' 'unsafe-inline'; \
         img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src {connect}; \
         worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_script_escaping() {
        assert_eq!(escape_inline_script(r#"a="</script>";b="</SCRIPT >""#), r#"a="<\/script>";b="<\/SCRIPT >""#);
        assert_eq!(escape_inline_script("x='<!-- y'"), r"x='<\!-- y'");
        assert_eq!(escape_inline_script("if (a<b) c</scrip;"), "if (a<b) c</scrip;");
        assert_eq!(escape_inline_script("ünïcödé</script"), r"ünïcödé<\/script");
        assert_eq!(escape_inline_script("/*! a\r\nb\rc */x=`\r\n`"), "/*! a\nb\nc */x=`\n`");
    }

    #[test]
    fn inline_style_escaping() {
        let css = "a{content:'</style><script>x</script>'} b{content:'</STYLE >'} c{}";
        let out = escape_inline_style(css);
        assert!(!out.to_ascii_lowercase().contains("</style"), "{out}");
        assert_eq!(escape_inline_style("a{color:red}"), "a{color:red}");
    }

    #[test]
    fn script_json_cannot_close_the_tag() {
        let v = serde_json::json!({"x": "</script><script>alert(1)</script>"});
        assert!(!script_json(&v).contains("</"));
    }

    #[test]
    fn meta_is_escaped() {
        let meta: Map<String, Value> = serde_json::from_str(r#"{"title":"a <b> & \"c\"","description":"d"}"#).unwrap();
        let tags = meta_tags(&meta, "x");
        assert!(tags.starts_with("<title>a &lt;b&gt; &amp; &quot;c&quot;</title>"));
        assert!(tags.contains(r#"<meta name="description" content="d">"#));
    }

    #[test]
    fn single_file_document() {
        let html = SingleFile {
            chunks: &[],
            lang: "en",
            head_tags: "<title>t</title>".into(),
            css: "body{color:red}",
            js: "console.log('</script>')",
            boot: "{}",
            body: "<main>hi</main>",
            compress: Compress::Auto,
            offline: false,
            allow_eval: false,
        }
        .render()
        .unwrap();
        assert!(html.contains("<style>body{color:red}</style>"));
        assert!(html.contains(r#"<div id="__forge_root"><main>hi</main></div>"#));
        assert!(html.contains(r"console.log('<\/script>')"));
        assert_eq!(html.matches("</script>").count(), 2);
    }

    #[test]
    fn offline_csp_hashes_the_lf_normalised_script_the_file_holds() {
        use base64::Engine as _;
        use sha2::Digest as _;
        let html = SingleFile {
            chunks: &[],
            lang: "en",
            head_tags: String::new(),
            css: "",
            js: "/*! Legal\r\n * notice\r */\r\nconsole.log(`a\r\nb`)",
            boot: "{}",
            body: "",
            compress: Compress::Off,
            offline: true,
            allow_eval: false,
        }
        .render()
        .unwrap();
        assert!(!html.contains('\r'), "{html}");
        let open = r#"<script type="module" id="__forge_app">"#;
        let start = html.find(open).unwrap() + open.len();
        let text = &html[start..start + html[start..].find("</script>").unwrap()];
        assert_eq!(text, "/*! Legal\n * notice\n */\nconsole.log(`a\nb`)");
        let hash = base64::engine::general_purpose::STANDARD.encode(sha2::Sha256::digest(text.as_bytes()));
        assert!(html.contains(&format!("'sha256-{hash}'")));
    }

    #[test]
    fn chunked_document_has_one_hashed_loader_and_inert_chunks() {
        use crate::build::chunks::{ChunkKind, LinkedChunk};
        let chunks = [
            LinkedChunk {
                name: "client.a.js".into(),
                code: "export const a='</script>';".into(),
                deps: vec![],
                kind: ChunkKind::Entry,
            },
            LinkedChunk {
                name: "chunks/x.b.js".into(),
                code: "import{a}from\"forge-chunk:client.a.js\";export const x=a;".repeat(20),
                deps: vec!["client.a.js".into()],
                kind: ChunkKind::Lazy,
            },
        ];
        let html = SingleFile {
            chunks: &chunks,
            lang: "en",
            head_tags: String::new(),
            css: "",
            js: "",
            boot: "null",
            body: "",
            compress: Compress::Auto,
            offline: true,
            allow_eval: false,
        }
        .render()
        .unwrap();
        assert_eq!(html.matches(r#"<script type="module""#).count(), 1);
        assert_eq!(html.matches("'sha256-").count(), 1);
        let entry = r#"<script type="application/x-forge-chunk" data-name="client.a.js" data-kind="entry">export const a='<\/script>';</script>"#;
        assert!(html.contains(entry), "a small entry stays plain text: {html}");
        assert!(
            html.contains(r#"data-name="chunks/x.b.js" data-kind="lazy" data-deflated=""#),
            "lazy chunks are packed"
        );
        assert!(html.find("x-forge-chunk").unwrap() < html.find("</head>").unwrap());
        let sha = |b: &[u8]| {
            use sha2::Digest as _;
            sha2::Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect::<String>()
        };
        // The plain entry is hashed as the element's text (escaped), the packed chunk as its code.
        let graph = format!(
            r#"G=new Map([["client.a.js",[[],"{}"]],["chunks/x.b.js",[["client.a.js"],"{}"]]])"#,
            sha(br"export const a='<\/script>';"),
            sha(chunks[1].code.as_bytes())
        );
        assert!(html.contains(&graph), "{html}");
        assert!(html.contains(r#"await __forgeImport("client.a.js");</script>"#));
        let i = crate::build::inspect::inspect_html(&html).unwrap();
        let got: Vec<(&str, ChunkKind, usize)> =
            i.chunks.iter().map(|c| (c.name.as_str(), c.kind, c.decoded_bytes)).collect();
        assert_eq!(
            got,
            [
                ("client.a.js", ChunkKind::Entry, "export const a='<\\/script>';".len()),
                ("chunks/x.b.js", ChunkKind::Lazy, chunks[1].code.len())
            ]
        );
        assert!(i.entry_bytes < i.sections.js_bytes);
    }

    #[test]
    fn a_nul_byte_fails_a_plain_chunk_but_not_a_packed_one() {
        use crate::build::chunks::{ChunkKind, LinkedChunk};
        let chunk = LinkedChunk {
            name: "chunks/z.c.js".into(),
            code: "export const z=String.raw`a\0b`;".into(),
            deps: vec![],
            kind: ChunkKind::Lazy,
        };
        let err = chunk_element(&chunk, Compress::Off).unwrap_err().to_string();
        assert!(err.contains("chunks/z.c.js") && err.contains("NUL byte at offset 27"), "{err}");
        let (element, _) = chunk_element(&chunk, Compress::On).unwrap();
        assert!(!element.contains('\0'));
    }

    /// The JS decoder, transcribed.
    fn unbase122(s: &str, len: usize) -> Vec<u8> {
        let mut out = Vec::with_capacity(len);
        let (mut a, mut k) = (0u32, 0u32);
        let mut put = |g: u32| {
            a = ((a << 7) | g) & 16383;
            k += 7;
            if k > 7 {
                k -= 8;
                if out.len() < len {
                    out.push((a >> k) as u8);
                }
            }
        };
        for c in s.chars() {
            let c = c as u32;
            if c > 127 {
                put(u32::from(B122_ILLEGAL[(c >> 7) as usize - 1]));
                put(c & 127);
            } else {
                put(c);
            }
        }
        out
    }

    #[test]
    fn base122_round_trips_and_stays_script_safe() {
        let mut x = 0x9e37_79b9_7f4a_7c15u64;
        let mut cases: Vec<Vec<u8>> = vec![vec![], vec![0], vec![0, 0], b"</script>".to_vec(), (0..=255).collect()];
        for len in [1usize, 2, 6, 7, 8, 13, 100, 4096] {
            cases.push(
                (0..len)
                    .map(|_| {
                        x ^= x << 13;
                        x ^= x >> 7;
                        x ^= x << 17;
                        x as u8
                    })
                    .collect(),
            );
        }
        for bytes in &cases {
            let text = base122(bytes);
            assert_eq!(unbase122(&text, bytes.len()), *bytes);
            assert!(!text.chars().any(|c| matches!(c, '\0' | '\n' | '\r' | '"' | '\\' | '<')));
            assert!(text.len() <= bytes.len() * 8 / 7 + 2, "{} > 8/7 of {}", text.len(), bytes.len());
        }
    }

    #[test]
    fn base122_decode_inverts_the_encoder() {
        let mut x = 0x2545_f491_4f6c_dd1du64;
        for len in [0usize, 1, 7, 8, 1000] {
            let bytes: Vec<u8> = (0..len)
                .map(|_| {
                    x ^= x << 13;
                    x ^= x >> 7;
                    x ^= x << 17;
                    x as u8
                })
                .collect();
            assert_eq!(base122_decode(&base122(&bytes), len).unwrap(), bytes, "len {len}");
        }
        assert!(base122_decode("ab", 8).is_err(), "too short");
        assert!(base122_decode("\u{0400}", 1).is_err(), "out of range");
    }

    #[test]
    fn auto_compression_needs_size_and_savings() {
        // Small scripts stay readable.
        let small = "console.log(1);".repeat(100);
        assert!(!single_file_script(&small, Compress::Auto, None).1);
        assert!(single_file_script(&small, Compress::On, None).1);
        // Large, repetitive code compresses well.
        let big: String = (0..4000).map(|i| format!("export const v{i} = {{ id: {i}, label: \"item\" }};\n")).collect();
        let (tag, packed) = single_file_script(&big, Compress::Auto, None);
        assert!(packed && tag.len() * 3 < big.len(), "{} vs {}", tag.len(), big.len());
        assert!(!single_file_script(&big, Compress::Off, None).1);
        // Incompressible bytes do not pay for base64.
        let mut x = 0x2545_f491_4f6c_dd1du64;
        let noise: String = (0..40_000)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                char::from(b'!' + (x % 90) as u8)
            })
            .collect();
        assert!(!single_file_script(&noise, Compress::Auto, None).1);
    }

    #[test]
    fn csp_modes() {
        let mut sec = SecurityConfig::default();
        let p = csp(&sec, "abc", false).unwrap();
        assert!(p.contains("'nonce-abc'") && !p.contains("'unsafe-eval'") && p.contains("'wasm-unsafe-eval'"));
        sec.allow_eval = true;
        sec.connect_src = vec!["https://api.openai.com".into()];
        let p = csp(&sec, "abc", false).unwrap();
        assert!(p.contains("'unsafe-eval'") && p.contains("connect-src 'self' https://api.openai.com"));
        sec.csp = Some(Csp::Enabled(false));
        assert!(csp(&sec, "abc", false).is_none());
    }
}
