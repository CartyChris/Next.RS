# Rattle: proving remaining_budget (opt-in)

`forge rattle` is optional tooling for proving the context-budget rule with
[Anthropic Rattle](https://github.com/anthropics/rattle), pinned at rev
`3237c1496bb7566637d2bacf51c67d8c984d4e56`. Rattle is unaudited research software. None of
these commands are part of `forge build`, `forge check` or any default workflow.

**Nothing in this repository has been proved.** Real proofs need an isolated x86-64 Linux runner
with AVX2, Bazel (or bazelisk) and the pinned compiler; bootstrapping that compiler needs about
32 GiB of memory. The development host for this feature had no Bazel and no access to the
upstream repository, so no proof has run.

## Templates are not upstream syntax

`forge rattle init` writes templates that were **not checked against upstream rattle** at the
pinned rev. `src/main.rt`, `BUILD.bazel` and `MODULE.bazel` each start with:

```
Template: not checked against upstream rattle 3237c1496bb7566637d2bacf51c67d8c984d4e56; replace with the upstream guide's syntax before running
```

`src/main.rt` is a comment-only sketch of the contract, not Rattle code. The `load()` path in
`BUILD.bazel` and the dependency in `MODULE.bazel` are documented placeholders. Replace all three
from the upstream guide before running a proof.

## Commands

| Command | What it does | Exit |
|---|---|---|
| `forge rattle doctor [--json] [--toolchain P]` | Checks arch (x86_64 Linux), AVX2 (`/proc/cpuinfo`), bazelisk/bazel on PATH and its version, the toolchain (`--toolchain` or `RATTLE_TOOLCHAIN`) exists, and available memory against the 32 GiB bootstrap note (advisory). Each check is ok, missing or unsupported, with a fix. macOS and other hosts report unsupported for proofs. | always 0 |
| `forge rattle init [dir] [--toolchain P]` | Scaffolds a separate Bazel module (see below). Identical files are skipped; a differing file is an error and nothing is written. Executes nothing. | 0 / 1 |
| `forge rattle check [dir] [--toolchain P] [--timeout S]` | Runs doctor. If any required check fails: prints `NOT RUN: <reasons>` and the reproduction commands, runs nothing. Otherwise runs `bazel build //:remaining_budget --action_env=RATTLE_TOOLCHAIN=<path>` in the module with a timeout (default 3600 s), logs to `proofs/last-run.log`, and then requires and validates `proofs/verdict.json`. Never passes `--unproved`. | 0 pass · 1 otherwise · 3 unavailable |
| `forge rattle report [dir] [--json]` | Validates `proofs/verdict.json` and recomputes the input digests. | 0 only for an effective pass |

`doctor --json` is schema-stable: `{schemaVersion: 1, tool: "rattle", rev, ready, checks: [{id,
status, required, detail, fix}]}` with checks `arch`, `avx2`, `bazel`, `toolchain`, `memory` in
that order; `fix` is null exactly when `status` is `ok`. `ready` is true when every required check
(all but `memory`) is ok.

The check flags shown are the generic Bazel ones. If the upstream guide requires more flags for
the pinned rev, add them on the runner, never `--unproved`.

## The module

```
MODULE.bazel                 module name, pinned rev, toolchain path (placeholder unless --toolchain)
BUILD.bazel                  rattle_binary(name = "remaining_budget")
src/main.rt                  template (see above)
specs/remaining_budget.md    the contract in prose and math
specs/false_contract.md      a deliberately false variant and the rejection it must get
proofs/README.md             verdict schema
```

The contract: `remaining = max(0, capacity - usage - reserve)` over u32, computed as two
saturating subtractions; the result lies in `[0, capacity]` and is monotonic (non-increasing in
usage and reserve, non-decreasing in capacity). The false variant claims `result > 0` whenever
`capacity > 0`; a correct toolchain must reject it (counterexample `1, 1, 0`). Run it first: a
`pass` for the false variant means the setup cannot be trusted.

## Verdict file and report

`proofs/verdict.json` (unknown keys anywhere are rejected):

```json
{
  "schemaVersion": 1, "tool": "rattle", "rev": "3237c14…", "target": "remaining_budget",
  "verdict": "pass | fail | stale | unavailable | untrusted | pending",
  "assumptions": [], "axioms": [],
  "inputs": { "sourceSha256": "…", "specSha256": "…", "proofSha256": "…", "toolchain": "…", "options": [] }
}
```

A verdict file is an imported claim: it is parsed as data and never executed. `report` derives the
effective verdict:

- **UNTRUSTED** if `axioms` is non-empty or any option contains `--unproved` or `.dev`.
- **STALE** if the SHA-256 of `src/`, `specs/` or `proofs/` (excluding `verdict.json` and
  `last-run.log`) differs from the recorded digest. A tree digest is SHA-256 over each regular
  file in sorted relative-path order: the path, a NUL byte, the length as u64 little-endian, then
  the contents. Symlinks are rejected.
- Otherwise the declared verdict.

Untrusted takes precedence over stale. The MCP tool `forge_rattle_report` returns the same
validated report for a module path (read-only, runs nothing).

## Parity is not a proof

The production rule lives in `src/budget.rs` (`nextrs::budget::remaining_budget`) and in
`forge:ai`'s `remainingBudget`, which share the vectors in `tests/fixtures/budget-vectors.json`.
Those parity tests show that the two implementations agree on the vectors; they do not transfer a
Rattle theorem to either implementation. A pass for the Rattle module covers the Rattle source
only.
