//! Stylesheet minification for production builds.
//!
//! Only comments and insignificant whitespace go. Values, selectors and the order of rules are
//! never rewritten, so the browser parses exactly the same rules.

/// Minify `css`. `keep_legal` keeps `/*! … */` comments. A sheet with an unterminated comment or
/// string comes back unchanged: what a browser makes of it depends on the exact text.
pub fn minify(css: &str, keep_legal: bool) -> String {
    squeeze(css, keep_legal).unwrap_or_else(|| css.to_string())
}

/// What separated the next token from the previous one in the source.
#[derive(Clone, Copy, PartialEq)]
enum Gap {
    None,
    /// Only comments: the tokens touch, but must not fuse (`1px/**/2px`).
    Comment,
    Space,
}

fn squeeze(css: &str, keep_legal: bool) -> Option<String> {
    let src = css.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(css.len());
    let mut gap = Gap::None;
    // The last token when it is punctuation that can take its neighbour's whitespace. Escapes
    // (`.a\: .b`) end in the same bytes and must not.
    let mut prev = 0;
    let mut i = 0;
    while i < src.len() {
        let c = src[i];
        if c.is_ascii_whitespace() {
            gap = Gap::Space;
            i += 1;
            continue;
        }
        if src[i..].starts_with(b"/*") {
            let end = i + 2 + find(&src[i + 2..], b"*/")? + 2;
            if keep_legal && src.get(i + 2) == Some(&b'!') {
                separate(&mut out, gap, prev, b'/');
                out.extend_from_slice(&src[i..end]);
                (gap, prev) = (Gap::None, b'/');
            } else if gap == Gap::None {
                gap = Gap::Comment;
            }
            i = end;
            continue;
        }
        separate(&mut out, gap, prev, c);
        gap = Gap::None;
        let end = match c {
            b'"' | b'\'' => string_end(src, i)?,
            b'\\' => escape_end(src, i),
            b'(' if is_url(&out) => url_end(src, i)?,
            _ => i + 1,
        };
        // `a:b;}` needs no last semicolon. `--x:;}` and `--x: ;}` keep theirs: the value is empty.
        if c == b'}' && prev == b';' && !matches!(out.iter().nth_back(1), Some(b':' | b' ')) {
            out.pop();
        }
        out.extend_from_slice(&src[i..end]);
        prev = if end == i + 1 { c } else { 0 };
        i = end;
    }
    // Only whole characters were copied, in order.
    String::from_utf8(out).ok()
}

/// Write what must stand between the last byte of `out` and `next`.
fn separate(out: &mut Vec<u8>, gap: Gap, prev: u8, next: u8) {
    if out.is_empty() {
        return;
    }
    let empty_value = prev == b':' && matches!(next, b';' | b'}');
    let joins =
        matches!(prev, b'{' | b'}' | b';' | b',' | b'(' | b':') || matches!(next, b'{' | b'}' | b';' | b',' | b')');
    match gap {
        Gap::Space if empty_value || !joins => out.push(b' '),
        Gap::Comment if !joins => out.extend_from_slice(b"/**/"),
        _ => {}
    }
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// The end of the quoted string that starts at `i`; `None` when it is unterminated.
fn string_end(src: &[u8], i: usize) -> Option<usize> {
    let mut j = i + 1;
    while j < src.len() {
        match src[j] {
            b'\\' => j += 2,
            b'\n' => return None,
            c if c == src[i] => return Some(j + 1),
            _ => j += 1,
        }
    }
    None
}

/// The end of the escape that starts at `i`. A hex escape (`\31 `) owns the space that ends it.
fn escape_end(src: &[u8], i: usize) -> usize {
    let digits = src[i + 1..].iter().take(6).take_while(|b| b.is_ascii_hexdigit()).count();
    let mut j = i + 1 + digits;
    if digits == 0 {
        // The escaped character itself, every byte of it.
        j += 1;
        while src.get(j).is_some_and(|b| b & 0xC0 == 0x80) {
            j += 1;
        }
    } else if src[j.min(src.len())..].starts_with(b"\r\n") {
        j += 2;
    } else if src.get(j).is_some_and(u8::is_ascii_whitespace) {
        j += 1;
    }
    j.min(src.len())
}

/// Does `out` end with the function name `url`?
fn is_url(out: &[u8]) -> bool {
    let n = out.len();
    n >= 3
        && out[n - 3..].eq_ignore_ascii_case(b"url")
        && !out[..n - 3]
            .last()
            .is_some_and(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'\\') || *b >= 0x80)
}

/// The end of what may be copied verbatim after `url` at the `(` in `i`: all of an unquoted
/// address (it may hold `/*`, `;` or `,`), or just the `(` when the address is quoted.
fn url_end(src: &[u8], i: usize) -> Option<usize> {
    let first = src[i + 1..].iter().find(|b| !b.is_ascii_whitespace())?;
    if matches!(first, b'"' | b'\'') {
        return Some(i + 1);
    }
    let mut j = i + 1;
    while j < src.len() {
        match src[j] {
            b'\\' => j += 2,
            b')' => return Some(j + 1),
            _ => j += 1,
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::minify;

    fn min(css: &str) -> String {
        minify(css, true)
    }

    #[test]
    fn drops_comments_whitespace_and_last_semicolons() {
        assert_eq!(
            min(
                "/* x */\n.a,\n.b {\n  color : red;\n  margin: 0  auto;\n}\n\n@media (min-width: 40rem) {\n  a { b: c; }\n}\n"
            ),
            ".a,.b{color :red;margin:0 auto}@media (min-width:40rem){a{b:c}}"
        );
    }

    #[test]
    fn keeps_whitespace_that_means_something() {
        for css in [
            "a :hover{b:c}",
            "a:hover{b:c}",
            "a .b>.c + .d{width:calc(1px + (2px - 3px) * 2)}",
            "@media screen and (min-width:1px){a{b:c}}",
            "a{--on:;--off: ;--json:{ \"a\" : 1 }}",
            "a{--x: }",
            "a{font:12px/1.5 \"A  B\",serif}",
            ".\\31  .b{c:d}",
            ".a\\: .b\\, .c\\{ d{e:f}",
            ".w-1\\/2\\:x .é\\é{c:d}",
        ] {
            let out = min(css);
            assert_eq!(out, css.replace("{ \"a\" : 1 }", "{\"a\" :1}"), "{css}");
            assert_eq!(min(&out), out, "stable");
        }
    }

    #[test]
    fn a_comment_never_joins_or_splits_tokens() {
        assert_eq!(min("div/* x */.a{b:1px/* y */2px}"), "div/**/.a{b:1px/**/2px}");
        assert_eq!(min("div /* x */ .a{/* y */b:c/* z */;}"), "div .a{b:c}");
    }

    #[test]
    fn strings_and_urls_are_copied_verbatim() {
        for css in [
            "a{content:\"/* no */  ; }\"}",
            "a{content:'it\\'s  {ok}'}",
            "a{content:\"one\\\n  two\"}",
            "a{b:url(data:image/svg+xml;utf8,/*x*/,a  b)}",
            "a{b:URL( x.png )}",
        ] {
            assert_eq!(min(css), css);
        }
        assert_eq!(min("a{b:url( \"x  y.png\" ) , url(z.png)}"), "a{b:url(\"x  y.png\"),url(z.png)}");
    }

    #[test]
    fn legal_comments_follow_the_setting() {
        assert_eq!(minify("/*! MIT */\na { b: c }", true), "/*! MIT */ a{b:c}");
        assert_eq!(minify("/*! MIT */\na { b: c }", false), "a{b:c}");
    }

    #[test]
    fn broken_sheets_are_left_alone() {
        for css in ["a { b: c } /* open", "a { content: \"open\n; }", "a { b: url(x.png"] {
            assert_eq!(min(css), css);
        }
    }

    #[test]
    fn forge_ui_styles_shrink() {
        let css = crate::build::generated::UI_FILES.iter().find(|(n, _)| *n == "styles.css").unwrap().1;
        let out = min(css);
        assert!(out.len() * 10 < css.len() * 9, "{} -> {}", css.len(), out.len());
        let count = |s: &str, c: char| s.matches(c).count();
        assert_eq!(count(&out, '{'), count(&out, '}'));
    }
}
