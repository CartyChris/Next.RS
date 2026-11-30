# Branch cleanup on November 29, 2026

The default branch at the time of the audit was `main` at [abf762b](https://github.com/CartyChris/Next.RS/commit/abf762bae718b6814bde80e21a930b5d042e3ea0). GitHub listed zero open pull requests. This record preserves the two branch names and the exact commits to which they pointed before cleanup.

| Branch selected for removal | Last commit | Merge into main | Commits unique to branch | Commits main was ahead |
| --- | --- | --- | ---: | ---: |
| `feat/rust-webgl2-model-backend` | `49db4e4bf499d7a03fe09ecf6d620e6f3ce65cee` | [PR #3](https://github.com/CartyChris/Next.RS/pull/3), `0f14198cffb58a5f42ecb792ec9c0b816460eab4` | 0 | 7 |
| `integration/agent-workflows` | `b9300ad327d548373a4872f27a4cf7879bcf917e` | [PR #4](https://github.com/CartyChris/Next.RS/pull/4), `abf762bae718b6814bde80e21a930b5d042e3ea0` | 0 | 1 |

## Reasons for retiring the branch names

- **Rust/WebGL2 feature branch.** PR #3 incorporated the Rust renderer and mixed-renderer templates. Every commit on the feature branch is an ancestor of the audited main commit. Its old tip predates the later renderer fixes on main. Keeping the branch would leave a second, older entry point to the templates.
- **Agent workflows integration branch.** PR #4 incorporated the Pocket and native templates, reusable mesh workflows, CI and accessibility improvements, and the paused-rendering fix. Its tip and the audited main commit had the same Git tree, `ffc41660e822c0a01f4dff78cd773730b7c27aad`. The extra commit on main recorded the merge.

Only the two branch references are in scope for deletion. Both sets of files and commits remain reachable from main and the merged pull requests. Application code, release tags, repository settings, and CI configuration are outside this cleanup.

## Why the checks showed 10 and 11

On the merge commit all ten CI jobs passed. On the integration tip those ten jobs passed, plus **TypeScript and browser behavior** from the separate Forge UI workflow. At the audited revision, [CI](https://github.com/CartyChris/Next.RS/blob/abf762bae718b6814bde80e21a930b5d042e3ea0/.github/workflows/ci.yml) ran on pushes to main and pull requests. [Forge UI](https://github.com/CartyChris/Next.RS/blob/abf762bae718b6814bde80e21a930b5d042e3ea0/.github/workflows/forge-ui.yml) ran on pull requests touching listed files and on manual dispatch. The integration PR touched those files. Its [Forge UI run](https://github.com/CartyChris/Next.RS/actions/runs/46327304728) succeeded. GitHub counted the jobs associated with each commit.

## Recovery

From a clone with current main history, either of these commands recreates the original local branch exactly. To restore it on GitHub, push that branch by name to origin.

```sh
git branch feat/rust-webgl2-model-backend 49db4e4bf499d7a03fe09ecf6d620e6f3ce65cee
git branch integration/agent-workflows b9300ad327d548373a4872f27a4cf7879bcf917e
```

## Completed cleanup

GitHub deleted both named branches. Its All branches view and an independent `git ls-remote --heads origin` each showed only `refs/heads/main` at `a377e1ffc98ad7880007183388e8373cd62eaa0d`. `git fetch --prune` reported both branch removals. All ten main-branch checks passed on that archive commit. The only file added since PR #4 was this log. Both original branch tips remain ancestors of main.
