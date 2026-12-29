//! Validates a level that the Linux guest generated, before the page uses it. Dependency-free.
//!
//! The level is JSON with exactly these keys, each once:
//! `{"seed":N,"w":N,"h":N,"walls":[[x,y],...],"gems":[[x,y],...],"start":[x,y],"exit":[x,y]}`.
//! Rules: 1 <= w, h <= 64; every point inside the grid; at most w*h/2 walls; 1..=32 gems, no two
//! on the same cell; start != exit; no gem, start or exit on a wall.
//!
//! Browser ABI (version 1): write the UTF-8 text into `levelcheck_buffer()` (capacity
//! `levelcheck_capacity()` bytes) and call `levelcheck_validate(len)`; 0 means valid, otherwise
//! one of the [`LevelError`] codes.

pub const MAX_SIDE: u32 = 64;
pub const MAX_GEMS: usize = 32;
pub const CAPACITY: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum LevelError {
    /// Not JSON, or longer than the buffer.
    Syntax = 1,
    /// Missing, unknown or repeated key, or a value of the wrong kind.
    Schema = 2,
    /// Width or height outside 1..=64.
    Dimensions = 3,
    /// Too many walls, or a gem count outside 1..=32.
    Counts = 4,
    /// A point outside the grid.
    Bounds = 5,
    /// Start on exit, or a gem, start or exit on a wall, or two gems on one cell.
    Overlap = 6,
}

#[derive(Debug, PartialEq)]
enum Value {
    Number(u64),
    Array(Vec<Value>),
    Object(Vec<(Vec<u8>, Value)>),
}

struct Parser<'a> {
    text: &'a [u8],
    at: usize,
    depth: u32,
}

impl Parser<'_> {
    fn ws(&mut self) {
        while self.text.get(self.at).is_some_and(|c| matches!(c, b' ' | b'\n' | b'\r' | b'\t')) {
            self.at += 1;
        }
    }

    fn eat(&mut self, c: u8) -> bool {
        self.ws();
        if self.text.get(self.at) == Some(&c) {
            self.at += 1;
            true
        } else {
            false
        }
    }

    fn value(&mut self) -> Result<Value, LevelError> {
        self.depth += 1;
        if self.depth > 8 {
            return Err(LevelError::Syntax);
        }
        self.ws();
        let v = match self.text.get(self.at) {
            Some(b'{') => {
                self.at += 1;
                let mut fields = Vec::new();
                if !self.eat(b'}') {
                    loop {
                        let key = self.key()?;
                        if !self.eat(b':') {
                            return Err(LevelError::Syntax);
                        }
                        fields.push((key, self.value()?));
                        if self.eat(b'}') {
                            break;
                        }
                        if !self.eat(b',') {
                            return Err(LevelError::Syntax);
                        }
                    }
                }
                Value::Object(fields)
            }
            Some(b'[') => {
                self.at += 1;
                let mut items = Vec::new();
                if !self.eat(b']') {
                    loop {
                        items.push(self.value()?);
                        if self.eat(b']') {
                            break;
                        }
                        if !self.eat(b',') {
                            return Err(LevelError::Syntax);
                        }
                    }
                }
                Value::Array(items)
            }
            Some(b'0'..=b'9') => {
                let start = self.at;
                while self.text.get(self.at).is_some_and(u8::is_ascii_digit) {
                    self.at += 1;
                }
                // No leading zeros, fractions or exponents: levels hold small integers only.
                if (self.at - start > 1 && self.text[start] == b'0') || self.at - start > 10 {
                    return Err(LevelError::Syntax);
                }
                if matches!(self.text.get(self.at), Some(b'.' | b'e' | b'E')) {
                    return Err(LevelError::Schema);
                }
                let digits = std::str::from_utf8(&self.text[start..self.at]).map_err(|_| LevelError::Syntax)?;
                Value::Number(digits.parse().map_err(|_| LevelError::Syntax)?)
            }
            Some(b'-' | b'"' | b't' | b'f' | b'n') => return Err(LevelError::Schema),
            _ => return Err(LevelError::Syntax),
        };
        self.depth -= 1;
        Ok(v)
    }

    /// A key: plain ASCII letters between quotes (no escapes are needed for this schema).
    fn key(&mut self) -> Result<Vec<u8>, LevelError> {
        if !self.eat(b'"') {
            return Err(LevelError::Syntax);
        }
        let start = self.at;
        while self.text.get(self.at).is_some_and(u8::is_ascii_alphabetic) {
            self.at += 1;
        }
        let key = self.text[start..self.at].to_vec();
        if self.text.get(self.at) != Some(&b'"') {
            return Err(LevelError::Syntax);
        }
        self.at += 1;
        Ok(key)
    }
}

fn parse(text: &[u8]) -> Result<Value, LevelError> {
    let mut p = Parser { text, at: 0, depth: 0 };
    let v = p.value()?;
    p.ws();
    if p.at != text.len() {
        return Err(LevelError::Syntax);
    }
    Ok(v)
}

fn number(v: &Value) -> Result<u64, LevelError> {
    match v {
        Value::Number(n) => Ok(*n),
        _ => Err(LevelError::Schema),
    }
}

fn point(v: &Value) -> Result<(u64, u64), LevelError> {
    match v {
        Value::Array(items) if items.len() == 2 => Ok((number(&items[0])?, number(&items[1])?)),
        _ => Err(LevelError::Schema),
    }
}

fn points(v: &Value) -> Result<Vec<(u64, u64)>, LevelError> {
    match v {
        Value::Array(items) => items.iter().map(point).collect(),
        _ => Err(LevelError::Schema),
    }
}

#[derive(Debug, PartialEq)]
pub struct Level {
    pub seed: u64,
    pub w: u64,
    pub h: u64,
    pub walls: Vec<(u64, u64)>,
    pub gems: Vec<(u64, u64)>,
    pub start: (u64, u64),
    pub exit: (u64, u64),
}

const KEYS: [&[u8]; 7] = [b"seed", b"w", b"h", b"walls", b"gems", b"start", b"exit"];

pub fn validate(text: &[u8]) -> Result<Level, LevelError> {
    if text.len() > CAPACITY {
        return Err(LevelError::Syntax);
    }
    let Value::Object(fields) = parse(text)? else { return Err(LevelError::Schema) };
    let mut found: [Option<&Value>; 7] = [None; 7];
    for (key, value) in &fields {
        let i = KEYS.iter().position(|k| k == key).ok_or(LevelError::Schema)?;
        if found[i].replace(value).is_some() {
            return Err(LevelError::Schema);
        }
    }
    let [Some(seed), Some(w), Some(h), Some(walls), Some(gems), Some(start), Some(exit)] = found else {
        return Err(LevelError::Schema);
    };
    let level = Level {
        seed: number(seed)?,
        w: number(w)?,
        h: number(h)?,
        walls: points(walls)?,
        gems: points(gems)?,
        start: point(start)?,
        exit: point(exit)?,
    };
    let side = 1..=u64::from(MAX_SIDE);
    if !side.contains(&level.w) || !side.contains(&level.h) {
        return Err(LevelError::Dimensions);
    }
    let cells = level.w * level.h;
    if level.walls.len() as u64 > cells / 2 || level.gems.is_empty() || level.gems.len() > MAX_GEMS {
        return Err(LevelError::Counts);
    }
    let inside = |&(x, y): &(u64, u64)| x < level.w && y < level.h;
    let all = level.walls.iter().chain(&level.gems).chain([&level.start, &level.exit]);
    if !all.into_iter().all(inside) {
        return Err(LevelError::Bounds);
    }
    let mut grid = vec![0u8; cells as usize];
    let cell = |&(x, y): &(u64, u64)| (y * level.w + x) as usize;
    for p in &level.walls {
        grid[cell(p)] = 1;
    }
    if level.start == level.exit || grid[cell(&level.start)] != 0 || grid[cell(&level.exit)] != 0 {
        return Err(LevelError::Overlap);
    }
    for p in &level.gems {
        if grid[cell(p)] != 0 {
            return Err(LevelError::Overlap);
        }
        grid[cell(p)] = 2;
    }
    Ok(level)
}

// ---- browser ABI ----

struct Buffer(std::cell::UnsafeCell<[u8; CAPACITY]>);
// The wasm module runs on one thread.
unsafe impl Sync for Buffer {}
static BUFFER: Buffer = Buffer(std::cell::UnsafeCell::new([0; CAPACITY]));

#[unsafe(no_mangle)]
pub extern "C" fn levelcheck_abi_version() -> u32 {
    1
}

#[unsafe(no_mangle)]
pub extern "C" fn levelcheck_buffer() -> *mut u8 {
    BUFFER.0.get().cast()
}

#[unsafe(no_mangle)]
pub extern "C" fn levelcheck_capacity() -> u32 {
    CAPACITY as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn levelcheck_validate(len: u32) -> u32 {
    let len = len as usize;
    if len > CAPACITY {
        return LevelError::Syntax as u32;
    }
    // SAFETY: single-threaded; the host wrote `len` bytes into the buffer before this call.
    let text = unsafe { std::slice::from_raw_parts(levelcheck_buffer(), len) };
    match validate(text) {
        Ok(_) => 0,
        Err(e) => e as u32,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOOD: &str = r#"{"seed":42,"w":8,"h":6,"walls":[[1,1],[2,1],[3,4]],"gems":[[5,2],[0,5]],"start":[0,0],"exit":[7,5]}"#;

    fn err(text: &str) -> LevelError {
        validate(text.as_bytes()).unwrap_err()
    }

    #[test]
    fn a_valid_level_parses_with_whitespace_and_any_key_order() {
        let level = validate(GOOD.as_bytes()).unwrap();
        assert_eq!((level.seed, level.w, level.h), (42, 8, 6));
        assert_eq!(level.walls, [(1, 1), (2, 1), (3, 4)]);
        assert_eq!(level.gems, [(5, 2), (0, 5)]);
        assert_eq!((level.start, level.exit), ((0, 0), (7, 5)));
        let spaced = "{ \"exit\" : [7, 5],\n \"start\":[0,0], \"gems\":[[5,2]], \"walls\":[], \"h\":6, \"w\":8, \"seed\":0 }\n";
        assert!(validate(spaced.as_bytes()).is_ok());
    }

    #[test]
    fn the_largest_grid_is_64_by_64() {
        let ok = r#"{"seed":1,"w":64,"h":64,"walls":[],"gems":[[63,63]],"start":[0,0],"exit":[63,0]}"#;
        assert!(validate(ok.as_bytes()).is_ok());
        assert_eq!(err(&ok.replace("\"w\":64", "\"w\":65")), LevelError::Dimensions);
        assert_eq!(err(&ok.replace("\"h\":64", "\"h\":0")), LevelError::Dimensions);
    }

    #[test]
    fn malformed_text_is_a_syntax_error() {
        for bad in ["", "{", "{\"seed\":1,}", "[1,2", "{\"seed\" 1}", "{} {}", "{\"seed\":01}", "{\"w\":12345678901}"] {
            assert_eq!(err(bad), LevelError::Syntax, "{bad:?}");
        }
        let deep = "[".repeat(20) + &"]".repeat(20);
        assert_eq!(err(&deep), LevelError::Syntax);
        assert_eq!(err(&" ".repeat(CAPACITY + 1)), LevelError::Syntax);
    }

    #[test]
    fn wrong_shapes_are_schema_errors() {
        assert_eq!(err("[]"), LevelError::Schema);
        assert_eq!(err(&GOOD.replace("\"seed\":42,", "")), LevelError::Schema, "missing key");
        assert_eq!(err(&GOOD.replace("\"seed\":42", "\"seed\":42,\"seed\":1")), LevelError::Schema, "repeated key");
        assert_eq!(err(&GOOD.replace("\"seed\":42", "\"extra\":1,\"seed\":42")), LevelError::Schema, "unknown key");
        assert_eq!(err(&GOOD.replace("[7,5]", "[7,5,1]")), LevelError::Schema, "a point has two numbers");
        assert_eq!(err(&GOOD.replace("\"w\":8", "\"w\":-8")), LevelError::Schema);
        assert_eq!(err(&GOOD.replace("\"w\":8", "\"w\":8.5")), LevelError::Schema);
        assert_eq!(err(&GOOD.replace("\"w\":8", "\"w\":\"8\"")), LevelError::Schema);
    }

    #[test]
    fn counts_bounds_and_overlaps() {
        assert_eq!(err(&GOOD.replace("[[5,2],[0,5]]", "[]")), LevelError::Counts, "no gems");
        let many: Vec<String> = (0..33).map(|i| format!("[{},{}]", i % 8, 2 + i / 8 % 3)).collect();
        assert_eq!(err(&GOOD.replace("[[5,2],[0,5]]", &format!("[{}]", many.join(",")))), LevelError::Counts);
        let walls: Vec<String> = (0..25).map(|i| format!("[{},{}]", i % 8, 1 + i / 8)).collect();
        assert_eq!(err(&GOOD.replace("[[1,1],[2,1],[3,4]]", &format!("[{}]", walls.join(",")))), LevelError::Counts, "25 > 48/2");
        assert_eq!(err(&GOOD.replace("[7,5]", "[8,5]")), LevelError::Bounds);
        assert_eq!(err(&GOOD.replace("[3,4]", "[3,6]")), LevelError::Bounds);
        assert_eq!(err(&GOOD.replace("[7,5]", "[0,0]")), LevelError::Overlap, "start on exit");
        assert_eq!(err(&GOOD.replace("[5,2]", "[1,1]")), LevelError::Overlap, "gem on a wall");
        assert_eq!(err(&GOOD.replace("[0,5]", "[5,2]")), LevelError::Overlap, "two gems on one cell");
        assert_eq!(err(&GOOD.replace("\"start\":[0,0]", "\"start\":[2,1]")), LevelError::Overlap, "start on a wall");
    }

    #[test]
    fn the_abi_reads_the_shared_buffer() {
        assert_eq!(levelcheck_abi_version(), 1);
        assert_eq!(levelcheck_capacity() as usize, CAPACITY);
        let write = |text: &str| {
            // SAFETY: tests run this ABI from one thread at a time.
            unsafe { std::ptr::copy_nonoverlapping(text.as_ptr(), levelcheck_buffer(), text.len()) };
            levelcheck_validate(text.len() as u32)
        };
        assert_eq!(write(GOOD), 0);
        assert_eq!(write("{"), LevelError::Syntax as u32);
        assert_eq!(levelcheck_validate(CAPACITY as u32 + 1), LevelError::Syntax as u32);
    }
}
