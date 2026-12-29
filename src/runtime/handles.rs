//! Generational handles: a slot index and that slot's generation packed into one integer that
//! survives a round trip through a JS number (< 2^53). A stale or forged handle never reaches a
//! newer value, and a slot whose generation would wrap is retired instead of reused.

const SLOT_BITS: u32 = 20;
const MAX_SLOTS: usize = 1 << SLOT_BITS;
/// Slot bits plus a 32-bit generation.
const HANDLE_LIMIT: f64 = (1u64 << (SLOT_BITS + 32)) as f64;

/// Why a handle no longer names a value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gone {
    /// Never issued, already freed, or not an integer handle.
    Stale,
    /// Freed by [`Slab::revoke`] (its owner ended) and not reused since.
    Revoked,
}

enum State<T> {
    Free,
    Live(T),
    /// Taken out for an async read; only [`Slab::put_back`] with the same handle returns it.
    Out,
}

struct Slot<K, T> {
    generation: u32,
    /// The generation that [`Slab::revoke`] freed, so its handle reads as revoked, not stale.
    revoked: Option<u32>,
    tag: K,
    state: State<T>,
}

pub struct Slab<K, T> {
    slots: Vec<Slot<K, T>>,
    free: Vec<u32>,
}

impl<K, T> Default for Slab<K, T> {
    fn default() -> Self {
        Self { slots: Vec::new(), free: Vec::new() }
    }
}

fn pack(slot: usize, generation: u32) -> f64 {
    ((u64::from(generation) << SLOT_BITS) | slot as u64) as f64
}

fn unpack(handle: f64) -> Option<(usize, u32)> {
    if !(handle.is_finite() && handle.fract() == 0.0 && (0.0..HANDLE_LIMIT).contains(&handle)) {
        return None;
    }
    let h = handle as u64;
    Some(((h & (MAX_SLOTS as u64 - 1)) as usize, (h >> SLOT_BITS) as u32))
}

impl<K: Copy + PartialEq, T> Slab<K, T> {
    /// Store `value`; `None` when every slot is in use.
    pub fn insert(&mut self, tag: K, value: T) -> Option<f64> {
        if let Some(i) = self.free.pop() {
            let slot = &mut self.slots[i as usize];
            slot.tag = tag;
            slot.revoked = None;
            slot.state = State::Live(value);
            return Some(pack(i as usize, slot.generation));
        }
        if self.slots.len() >= MAX_SLOTS {
            return None;
        }
        self.slots.push(Slot { generation: 1, revoked: None, tag, state: State::Live(value) });
        Some(pack(self.slots.len() - 1, 1))
    }

    fn slot(&mut self, handle: f64) -> Result<&mut Slot<K, T>, Gone> {
        let (i, generation) = unpack(handle).ok_or(Gone::Stale)?;
        let slot = self.slots.get_mut(i).ok_or(Gone::Stale)?;
        if slot.generation == generation && !matches!(slot.state, State::Free) {
            Ok(slot)
        } else if slot.revoked == Some(generation) {
            Err(Gone::Revoked)
        } else {
            Err(Gone::Stale)
        }
    }

    /// The tag of a live or taken handle.
    pub fn tag(&mut self, handle: f64) -> Result<K, Gone> {
        self.slot(handle).map(|s| s.tag)
    }

    /// Take the value out for an async step; the handle stays reserved until put back or freed.
    pub fn take(&mut self, handle: f64) -> Result<(K, T), Gone> {
        let slot = self.slot(handle)?;
        match std::mem::replace(&mut slot.state, State::Out) {
            State::Live(v) => Ok((slot.tag, v)),
            other => {
                slot.state = other;
                Err(Gone::Stale)
            }
        }
    }

    /// Return a taken value. Gives it back when the handle was freed or revoked meanwhile.
    pub fn put_back(&mut self, handle: f64, value: T) -> Result<(), T> {
        match self.slot(handle) {
            Ok(slot) if matches!(slot.state, State::Out) => {
                slot.state = State::Live(value);
                Ok(())
            }
            _ => Err(value),
        }
    }

    /// Free a live or taken handle, returning the value if it was live.
    pub fn remove(&mut self, handle: f64) -> Option<T> {
        let (i, _) = unpack(handle)?;
        self.slot(handle).ok()?;
        self.release(i, false)
    }

    fn release(&mut self, i: usize, revoke: bool) -> Option<T> {
        let slot = &mut self.slots[i];
        let old = std::mem::replace(&mut slot.state, State::Free);
        slot.revoked = revoke.then_some(slot.generation);
        // A wrapped generation could name an old handle again: retire the slot instead.
        if slot.generation < u32::MAX {
            slot.generation += 1;
            self.free.push(i as u32);
        }
        match old {
            State::Live(v) => Some(v),
            _ => None,
        }
    }

    /// Free every live or taken value tagged `tag`; their handles read as [`Gone::Revoked`].
    pub fn revoke(&mut self, tag: K) -> usize {
        let hits: Vec<usize> = (0..self.slots.len())
            .filter(|&i| self.slots[i].tag == tag && !matches!(self.slots[i].state, State::Free))
            .collect();
        for &i in &hits {
            self.release(i, true);
        }
        hits.len()
    }

    /// Move every value tagged `from` to `to`; returns how many.
    pub fn retag(&mut self, from: K, to: K) -> usize {
        let mut n = 0;
        for slot in &mut self.slots {
            if slot.tag == from && !matches!(slot.state, State::Free) {
                slot.tag = to;
                n += 1;
            }
        }
        n
    }

    /// Values (live or taken) tagged `tag`.
    pub fn count(&self, tag: K) -> usize {
        self.slots.iter().filter(|s| s.tag == tag && !matches!(s.state, State::Free)).count()
    }

    /// Values held (live or taken).
    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.slots.iter().filter(|s| !matches!(s.state, State::Free)).count()
    }

    #[cfg(test)]
    fn set_generation(&mut self, handle: f64, generation: u32) -> f64 {
        let (i, _) = unpack(handle).unwrap();
        self.slots[i].generation = generation;
        pack(i, generation)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_handles_never_reach_a_reused_slot() {
        let mut s: Slab<u8, &str> = Slab::default();
        let a = s.insert(0, "a").unwrap();
        assert_eq!(s.remove(a), Some("a"));
        let b = s.insert(0, "b").unwrap();
        assert_ne!(a, b, "same slot, new generation");
        assert_eq!(unpack(a).unwrap().0, unpack(b).unwrap().0);
        assert!(matches!(s.take(a), Err(Gone::Stale)));
        assert_eq!(s.remove(a), None);
        assert_eq!(s.take(b).map(|(_, v)| v), Ok("b"));
    }

    #[test]
    fn forged_handles_are_rejected() {
        let mut s: Slab<u8, u32> = Slab::default();
        let a = s.insert(0, 7).unwrap();
        for forged in [a + 0.5, -a, a + HANDLE_LIMIT, f64::NAN, f64::INFINITY, 0.0, a + 1.0] {
            assert!(s.take(forged).is_err(), "{forged}");
        }
        assert!(s.take(a).is_ok());
    }

    #[test]
    fn wrapping_generations_retire_the_slot() {
        let mut s: Slab<u8, u32> = Slab::default();
        let first = s.insert(0, 1).unwrap();
        let last = s.set_generation(first, u32::MAX);
        assert_eq!(s.remove(last), Some(1));
        let next = s.insert(0, 2).unwrap();
        assert_ne!(unpack(next).unwrap().0, unpack(last).unwrap().0, "retired slot is not reused");
        assert!(s.take(last).is_err() && s.take(first).is_err());
        assert!(pack(MAX_SLOTS - 1, u32::MAX) < 9_007_199_254_740_992.0, "fits a JS number exactly");
    }

    #[test]
    fn revoked_handles_say_so_and_taken_values_cannot_return() {
        let mut s: Slab<u8, u32> = Slab::default();
        s.insert(1, 10).unwrap();
        let b = s.insert(2, 20).unwrap();
        let (_, taken) = s.take(b).unwrap();
        assert_eq!(s.revoke(2), 1);
        assert_eq!(s.put_back(b, taken), Err(20), "revoked while out");
        assert_eq!(s.take(b).map(|_| ()), Err(Gone::Revoked));
        assert_eq!(s.retag(1, 3), 1);
        assert!(s.count(3) == 1 && s.count(1) == 0);
        assert_eq!(s.len(), 1);
        let c = s.insert(1, 30).unwrap();
        assert_eq!(s.take(b).map(|_| ()), Err(Gone::Stale), "a reused slot forgets the revocation");
        assert!(s.take(c).is_ok());
    }
}
