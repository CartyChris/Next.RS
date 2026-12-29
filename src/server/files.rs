//! Static files: hashed build assets and `public/`.

use std::path::{Path, PathBuf};

use axum::{
    body::Body,
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::Response,
};

pub fn mime(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json",
        Some("txt" | "md" | "glsl" | "vert" | "frag" | "wgsl") => "text/plain; charset=utf-8",
        Some("csv") => "text/csv; charset=utf-8",
        Some("xml") => "application/xml",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("avif") => "image/avif",
        Some("ico") => "image/x-icon",
        Some("bmp") => "image/bmp",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("mp3") => "audio/mpeg",
        Some("ogg") => "audio/ogg",
        Some("wav") => "audio/wav",
        Some("m4a") => "audio/mp4",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("wasm") => "application/wasm",
        Some("pdf") => "application/pdf",
        Some("glb") => "model/gltf-binary",
        Some("gltf") => "model/gltf+json",
        Some("ktx2") => "image/ktx2",
        Some("webmanifest") => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

/// Resolve `rel` under `dir` without escaping it.
fn safe_join(dir: &Path, rel: &str) -> Option<PathBuf> {
    let parts = crate::routes::split_path(rel)?;
    if parts.is_empty() || parts.iter().any(|p| p.starts_with('.')) {
        return None;
    }
    let mut p = dir.to_path_buf();
    p.extend(parts);
    Some(p)
}

/// Whether `Accept-Encoding` accepts `encoding` with a q-value above zero.
fn accepts(headers: &HeaderMap, encoding: &str) -> bool {
    headers.get_all(header::ACCEPT_ENCODING).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).any(
        |item| {
            let mut parts = item.split(';');
            if !parts.next().unwrap_or_default().trim().eq_ignore_ascii_case(encoding) {
                return false;
            }
            let q = parts.find_map(|p| {
                let (k, v) = p.split_once('=')?;
                k.trim().eq_ignore_ascii_case("q").then(|| v.trim().parse::<f32>().unwrap_or(0.0))
            });
            q.is_none_or(|q| q > 0.0)
        },
    )
}

/// A body of `count` bytes of `path` starting at `start`.
async fn file_body(path: &Path, start: u64, count: u64) -> std::io::Result<Body> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let mut file = tokio::fs::File::open(path).await?;
    if start > 0 {
        file.seek(std::io::SeekFrom::Start(start)).await?;
    }
    let file = file.take(count);
    if count <= 256 * 1024 {
        let mut buf = Vec::with_capacity(count as usize);
        tokio::io::BufReader::new(file).read_to_end(&mut buf).await?;
        return Ok(Body::from(buf));
    }
    let stream = futures_util::stream::unfold(file, |mut f| async move {
        let mut buf = vec![0u8; 64 * 1024];
        match f.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok::<_, std::io::Error>(bytes::Bytes::from(buf)), f))
            }
            Err(e) => Some((Err(e), f)),
        }
    });
    Ok(Body::from_stream(stream))
}

#[derive(Debug, PartialEq)]
enum ByteRange {
    /// Inclusive `start..=end`.
    Satisfiable(u64, u64),
    Unsatisfiable,
}

/// One `bytes=` range against a representation of `len` bytes; `None` means ignore the header
/// (multiple ranges, malformed, or another unit), which RFC 9110 allows.
fn parse_range(value: &str, len: u64) -> Option<ByteRange> {
    let (unit, spec) = value.split_once('=')?;
    if !unit.trim().eq_ignore_ascii_case("bytes") || spec.contains(',') {
        return None;
    }
    let (a, b) = spec.trim().split_once('-')?;
    let num =
        |s: &str| if !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()) { s.parse::<u64>().ok() } else { None };
    let range = match (a.is_empty(), b.is_empty()) {
        (true, false) => {
            let n = num(b)?;
            (n > 0 && len > 0).then(|| (len.saturating_sub(n), len - 1))
        }
        (false, _) => {
            let start = num(a)?;
            let end = if b.is_empty() { u64::MAX } else { num(b)? };
            if end < start {
                return None;
            }
            (start < len).then(|| (start, end.min(len - 1)))
        }
        (true, true) => return None,
    };
    Some(range.map_or(ByteRange::Unsatisfiable, |(s, e)| ByteRange::Satisfiable(s, e)))
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/// Seconds since the Unix epoch as an IMF-fixdate (`Sun, 06 Nov 1994 08:49:37 GMT`).
fn http_date(secs: u64) -> String {
    let (days, rem) = (secs / 86_400, secs % 86_400);
    // Civil-from-days (H. Hinnant), valid for all dates after 1970.
    let z = days as i64 + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let weekday = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"][(days % 7) as usize];
    format!(
        "{weekday}, {day:02} {} {year} {:02}:{:02}:{:02} GMT",
        MONTHS[(month - 1) as usize],
        rem / 3600,
        rem / 60 % 60,
        rem % 60
    )
}

/// Parse an IMF-fixdate back to Unix seconds; other (obsolete) formats yield `None`.
fn parse_http_date(s: &str) -> Option<u64> {
    let mut it = s.trim().split(' ');
    let (_wd, day, mon, year, time, gmt) = (it.next()?, it.next()?, it.next()?, it.next()?, it.next()?, it.next()?);
    if gmt != "GMT" || it.next().is_some() {
        return None;
    }
    let day: i64 = day.parse().ok()?;
    let month = MONTHS.iter().position(|m| *m == mon)? as i64 + 1;
    let year: i64 = year.parse().ok()?;
    let mut t = time.split(':').map(|p| p.parse::<u64>().ok());
    let (h, m, sec) = (t.next()??, t.next()??, t.next()??);
    if year < 1970 || !(1..=31).contains(&day) || h > 23 || m > 59 || sec > 60 {
        return None;
    }
    // Days-from-civil (H. Hinnant).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = u64::try_from(era * 146_097 + doe - 719_468).ok()?;
    Some(days * 86_400 + h * 3600 + m * 60 + sec)
}

/// Serve `rel` from `dir`, preferring precompressed `.br` / `.gz` siblings.
pub async fn serve(dir: &Path, rel: &str, headers: &HeaderMap, immutable: bool) -> Response {
    match serve_file(dir, rel, headers, immutable).await {
        Some(r) => r,
        None => Response::builder().status(StatusCode::NOT_FOUND).body(Body::from("not found")).unwrap(),
    }
}

pub async fn serve_public(dir: &Path, path: &str, headers: &HeaderMap) -> Option<Response> {
    serve_file(dir, path, headers, false).await
}

fn header_str(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

async fn serve_file(dir: &Path, rel: &str, headers: &HeaderMap, immutable: bool) -> Option<Response> {
    let path = safe_join(dir, rel)?;
    let meta = tokio::fs::metadata(&path).await.ok().filter(|m| m.is_file())?;
    // A symlink inside the directory must not expose files outside it.
    let (real, root) = (tokio::fs::canonicalize(&path).await.ok()?, tokio::fs::canonicalize(dir).await.ok()?);
    if !real.starts_with(&root) {
        return None;
    }
    let mtime = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
    let len = meta.len();
    let etag = format!("\"{:x}-{:x}\"", len, mtime.map_or(0, |d| d.as_millis()));
    let modified_secs = mtime.map_or(0, |d| d.as_secs());
    let last_modified = http_date(modified_secs);
    let cache = if immutable { "public, max-age=31536000, immutable" } else { "public, max-age=0, must-revalidate" };

    let name = path.file_name()?.to_string_lossy().into_owned();
    let mut variants = Vec::new();
    for (enc, ext) in [("br", "br"), ("gzip", "gz")] {
        let candidate = path.with_file_name(format!("{name}.{ext}"));
        if tokio::fs::metadata(&candidate).await.is_ok_and(|m| m.is_file()) {
            variants.push((enc, candidate));
        }
    }
    let base = |status: StatusCode| {
        Response::builder()
            .status(status)
            .header(header::CACHE_CONTROL, cache)
            .header(header::ETAG, &etag)
            .header(header::LAST_MODIFIED, &last_modified)
    };

    // RFC 9110 §13.2.2: If-None-Match (else If-Modified-Since) is evaluated before Range.
    let not_modified = match header_str(headers, header::IF_NONE_MATCH) {
        Some(inm) => inm.split(',').map(str::trim).any(|t| t == "*" || t.strip_prefix("W/").unwrap_or(t) == etag),
        None => header_str(headers, header::IF_MODIFIED_SINCE)
            .and_then(parse_http_date)
            .is_some_and(|since| modified_secs <= since),
    };
    if not_modified {
        let mut r = base(StatusCode::NOT_MODIFIED).header(header::ACCEPT_RANGES, "bytes");
        if !variants.is_empty() {
            r = r.header(header::VARY, "accept-encoding");
        }
        return Some(r.body(Body::empty()).unwrap());
    }

    let if_range_ok = header_str(headers, header::IF_RANGE).is_none_or(|v| {
        let v = v.trim();
        (v.starts_with('"') && v == etag) || v == last_modified
    });
    let mut ranges = headers.get_all(header::RANGE).iter();
    let range = match (ranges.next().and_then(|v| v.to_str().ok()), ranges.next()) {
        (Some(v), None) if if_range_ok => parse_range(v, len),
        _ => None,
    };
    let common = |b: axum::http::response::Builder| {
        b.header(header::CONTENT_TYPE, mime(&path))
            .header(header::VARY, "accept-encoding")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
    };
    match range {
        Some(ByteRange::Unsatisfiable) => {
            return Some(
                common(base(StatusCode::RANGE_NOT_SATISFIABLE))
                    .header(header::ACCEPT_RANGES, "bytes")
                    .header(header::CONTENT_RANGE, format!("bytes */{len}"))
                    .body(Body::empty())
                    .unwrap(),
            );
        }
        Some(ByteRange::Satisfiable(start, end)) => {
            // Ranges always address the identity bytes, never a compressed variant.
            let count = end - start + 1;
            let body = file_body(&path, start, count).await.ok()?;
            return Some(
                common(base(StatusCode::PARTIAL_CONTENT))
                    .header(header::ACCEPT_RANGES, "bytes")
                    .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
                    .header(header::CONTENT_LENGTH, count)
                    .body(body)
                    .unwrap(),
            );
        }
        None => {}
    }

    let chosen = variants.into_iter().find(|(enc, _)| accepts(headers, enc));
    let (file, size) = match &chosen {
        Some((_, p)) => (p.as_path(), tokio::fs::metadata(p).await.ok()?.len()),
        None => (path.as_path(), len),
    };
    let body = file_body(file, 0, size).await.ok()?;
    let mut r = common(base(StatusCode::OK)).header(header::CONTENT_LENGTH, size);
    r = match chosen {
        Some((enc, _)) => r.header(header::CONTENT_ENCODING, HeaderValue::from_static(enc)),
        None => r.header(header::ACCEPT_RANGES, "bytes"),
    };
    Some(r.body(body).unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_join_stays_inside() {
        let d = Path::new("/srv");
        assert_eq!(safe_join(d, "a/b.js"), Some(PathBuf::from("/srv/a/b.js")));
        assert_eq!(safe_join(d, "../etc/passwd"), None);
        assert_eq!(safe_join(d, "%2e%2e/x"), None);
        assert_eq!(safe_join(d, ".env"), None);
        assert_eq!(safe_join(d, ""), None);
    }

    #[test]
    fn accept_encoding_parsing() {
        let mut h = HeaderMap::new();
        h.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("gzip, deflate, br;q=1.0"));
        assert!(accepts(&h, "br") && accepts(&h, "gzip") && !accepts(&h, "zstd"));
        h.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("br;q=0, gzip"));
        assert!(!accepts(&h, "br"));
    }

    #[test]
    fn accept_encoding_q_values() {
        let check = |v: &'static str| {
            let mut h = HeaderMap::new();
            h.insert(header::ACCEPT_ENCODING, HeaderValue::from_static(v));
            accepts(&h, "gzip")
        };
        assert!(check("gzip;q=0.5") && check(" GZip ; Q = 0.01 ") && check("br, gzip"));
        assert!(!check("gzip;q=0") && !check("gzip;q=0.0") && !check("gzip;q=x") && !check("gzipx"));
    }

    #[test]
    fn range_parsing() {
        use ByteRange::*;
        assert_eq!(parse_range("bytes=0-4", 10), Some(Satisfiable(0, 4)));
        assert_eq!(parse_range("bytes=4-", 10), Some(Satisfiable(4, 9)));
        assert_eq!(parse_range("bytes=-3", 10), Some(Satisfiable(7, 9)));
        assert_eq!(parse_range("bytes=-30", 10), Some(Satisfiable(0, 9)));
        assert_eq!(parse_range("bytes=5-99", 10), Some(Satisfiable(5, 9)));
        assert_eq!(parse_range("bytes=10-", 10), Some(Unsatisfiable));
        assert_eq!(parse_range("bytes=-0", 10), Some(Unsatisfiable));
        assert_eq!(parse_range("bytes=0-", 0), Some(Unsatisfiable));
        for bad in
            ["bytes=0-1,3-4", "bytes=3-1", "bytes=+1-2", "bytes=a-", "pages=0-1", "bytes", "bytes=-", "bytes=1-2-3"]
        {
            assert_eq!(parse_range(bad, 10), None, "{bad}");
        }
    }

    #[test]
    fn http_dates_round_trip() {
        assert_eq!(http_date(784_111_777), "Sun, 06 Nov 1994 08:49:37 GMT");
        assert_eq!(http_date(0), "Thu, 01 Jan 1970 00:00:00 GMT");
        assert_eq!(parse_http_date("Sun, 06 Nov 1994 08:49:37 GMT"), Some(784_111_777));
        for secs in [0, 951_782_400, 1_709_164_800, 4_102_444_799] {
            assert_eq!(parse_http_date(&http_date(secs)), Some(secs));
        }
        assert_eq!(parse_http_date("Sunday, 06-Nov-94 08:49:37 GMT"), None);
    }
}
