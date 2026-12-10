# Agent instructions

Build, test and design conventions are in [`CONTRIBUTING.md`](CONTRIBUTING.md); read it
before changing code. The rules below cover pull requests.

## Scope

- One change per PR. Keep unrelated fixes, refactors and doc rewrites out; mention them
  in the description as follow-ups instead.
- Changes to the keeper stay under `services/keeper/`, documented in its
  [README](services/keeper/README.md). Do not edit [`docs/KEEPERS.md`](docs/KEEPERS.md),
  the guide for anyone writing a keeper, in a keeper PR. If the change makes the guide
  wrong, say so in the description.

## Releases and deployment

A PR that changes how something is released or deployed updates the runbook for that
step in the same PR:

| Change | Runbook |
|---|---|
| Contract deployment, export, verification or tagging: `contracts/script/`, `contracts/deployments.toml`, `contracts/foundry.toml`, the `contracts/deployments/` or `contracts/broadcast/` layout, release names, GitHub release notes | [`RELEASING.md`](RELEASING.md) (Part A) |
| Indexer package registration or publishing: `services/indexer/`, `.github/workflows/publish-python.yml` | [`services/indexer/docs/RELEASING.md`](services/indexer/docs/RELEASING.md) (Part B) |
| Keeper deployment: `services/keeper/wrangler.jsonc`, its hosting, wallets, secrets, `.github/workflows/keeper-deploy.yml` | [`services/keeper/RELEASING.md`](services/keeper/RELEASING.md) (Part C) |

This includes new or renamed commands, flags, environment variables, secrets,
prerequisites, and steps that are added, removed or reordered. If the overview in
`RELEASING.md` (release names, the summaries of Parts B and C) no longer holds, update
it too.

Merging to `main` deploys: a change under `services/keeper/` redeploys the keeper, and
one under `services/indexer/` that raises the version in `pyproject.toml` publishes to
PyPI. Say so in the description when a PR does either.

## Title

Conventional Commits with a scope where one applies, in the imperative, lower case:
`feat(keeper): run the keeper on AWS Lambda`, `fix(verify): …`, `docs: …`,
`deploy: record v2 Gnosis deployment`.

## Description

List what the PR changes and nothing else. No preamble, no restating the title, no
summary of the summary, no "this PR aims to", no closing remarks.

1. **Why**, in one or two sentences, only when the title doesn't make it obvious. Link
   the issue (`Closes #N`) or audit finding.
2. **Changes**: a bullet list of concrete changes, naming files, functions, flags or
   behaviour. One bullet per change; nest only where a change has parts.
3. **Testing**: the commands actually run and their result (`forge test`: 125 passed,
   7 skipped). Say what was not tested, such as a live deployment or verification.
4. **Follow-ups**, if any: work deliberately left out.

Prefer a table over prose for comparisons, before/after results and deployment facts
(addresses, transactions, parameters). State facts plainly; do not hedge what was
verified or claim what was not.

A [mermaid](https://mermaid.js.org/) diagram is optional but welcome when the PR changes
a flow: a keeper run, the release sequence, how the indexer follows deployments. Keep it
to the part that changed.

````markdown
```mermaid
sequenceDiagram
    Scheduler->>Keeper: run
    Keeper->>VolumeRegistry: trigger(volumeIds)
```
````
