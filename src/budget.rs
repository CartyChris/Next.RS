//! Context-budget arithmetic shared with `forge:ai`'s `remainingBudget` (src/runtime/js/ai.js).

/// Tokens left for a request: `max(0, capacity - usage - reserve)` over `u32`, as two saturating
/// subtractions so no intermediate sum (and no overflow) is ever formed.
pub const fn remaining_budget(capacity: u32, usage: u32, reserve: u32) -> u32 {
    capacity.saturating_sub(usage).saturating_sub(reserve)
}

#[cfg(test)]
mod tests {
    use super::remaining_budget;

    const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/budget-vectors.json");
    const EDGES: [u32; 6] = [0, 1, 2, 1 << 31, u32::MAX - 1, u32::MAX];

    fn reference(c: u32, u: u32, r: u32) -> u32 {
        (i128::from(c) - i128::from(u) - i128::from(r)).max(0) as u32
    }

    /// xorshift32 with a fixed seed: deterministic vectors without new dependencies.
    struct Rng(u32);
    impl Rng {
        fn next(&mut self) -> u32 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 17;
            self.0 ^= self.0 << 5;
            self.0
        }
        /// Mostly full-range values, sometimes small ones so differences straddle zero.
        fn value(&mut self) -> u32 {
            let v = self.next();
            if v & 3 == 0 { v >> 20 } else { v }
        }
    }

    #[test]
    fn boundaries() {
        assert_eq!(remaining_budget(0, 0, 0), 0);
        assert_eq!(remaining_budget(1, 0, 0), 1);
        assert_eq!(remaining_budget(1, 1, 0), 0);
        assert_eq!(remaining_budget(1, 0, 1), 0);
        assert_eq!(remaining_budget(u32::MAX, 0, 0), u32::MAX);
        assert_eq!(remaining_budget(u32::MAX, u32::MAX, u32::MAX), 0);
        assert_eq!(remaining_budget(u32::MAX, 1, 1), u32::MAX - 2);
        assert_eq!(remaining_budget(0, u32::MAX, u32::MAX), 0);
        for c in EDGES {
            for u in EDGES {
                for r in EDGES {
                    assert_eq!(remaining_budget(c, u, r), reference(c, u, r), "{c} {u} {r}");
                }
            }
        }
        const _: () = assert!(remaining_budget(10, 3, 4) == 3, "usable in const context");
    }

    #[test]
    fn exhaustive_small() {
        for c in 0..=64 {
            for u in 0..=64 {
                for r in 0..=64 {
                    assert_eq!(remaining_budget(c, u, r), reference(c, u, r), "{c} {u} {r}");
                }
            }
        }
    }

    #[test]
    fn random_vectors_and_monotonicity() {
        let mut rng = Rng(0x9E37_79B9);
        for _ in 0..100_000 {
            let (c, u, r) = (rng.value(), rng.value(), rng.value());
            let got = remaining_budget(c, u, r);
            assert_eq!(got, reference(c, u, r), "{c} {u} {r}");
            let d = rng.value();
            assert!(remaining_budget(c, u.saturating_add(d), r) <= got, "non-increasing in usage");
            assert!(remaining_budget(c, u, r.saturating_add(d)) <= got, "non-increasing in reserve");
            assert!(remaining_budget(c.saturating_add(d), u, r) >= got, "non-decreasing in capacity");
        }
    }

    fn vectors() -> Vec<[u32; 3]> {
        let mut out = Vec::new();
        for c in EDGES {
            for u in EDGES {
                for r in EDGES {
                    out.push([c, u, r]);
                }
            }
        }
        let mut rng = Rng(0x0BAD_5EED);
        out.extend((0..24).map(|_| [rng.value(), rng.value(), rng.value()]));
        out
    }

    fn render(vectors: &[[u32; 3]]) -> String {
        let rows: Vec<String> = vectors
            .iter()
            .map(|&[c, u, r]| {
                format!(
                    "  {{\"capacity\":{c},\"usage\":{u},\"reserve\":{r},\"expected\":{}}}",
                    remaining_budget(c, u, r)
                )
            })
            .collect();
        format!("[\n{}\n]\n", rows.join(",\n"))
    }

    /// Regenerate with `cargo test --lib budget::tests::generate_fixture -- --ignored`.
    #[test]
    #[ignore]
    fn generate_fixture() {
        std::fs::write(FIXTURE, render(&vectors())).unwrap();
    }

    #[test]
    fn fixture_matches() {
        let text = std::fs::read_to_string(FIXTURE).unwrap();
        let rows: Vec<serde_json::Value> = serde_json::from_str(&text).unwrap();
        assert!(rows.len() >= 200);
        let field = |row: &serde_json::Value, k: &str| u32::try_from(row[k].as_u64().unwrap()).unwrap();
        for row in &rows {
            let (c, u, r) = (field(row, "capacity"), field(row, "usage"), field(row, "reserve"));
            assert_eq!(remaining_budget(c, u, r), field(row, "expected"), "{row}");
        }
        assert_eq!(text, render(&vectors()), "fixture is stale: regenerate it");
    }
}
