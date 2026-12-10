# Agent instructions

Build, test and design conventions are in [`CONTRIBUTING.md`](CONTRIBUTING.md); read it
before changing code. The rules below cover pull requests.

## Scope

- One change per PR. Keep unrelated fixes, refactors and doc rewrites out; mention them
  in the description as follow-ups instead.
- Do not stack PRs for unrelated changes. Pointing a deployment at a new release (a
  keeper env switched to the next registry) is its own PR.
- Describe a PR against its base branch, `main`. If a PR is retargeted, rewrite its
  description against the new base.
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

A runbook covers every step still done by hand: initial deployment, updates and secret
rotation. Code redeploys are CI's job, so the keeper runbook covers creating a
deployment, its wallet and its secrets.

Merging to `main` deploys: a change under `services/keeper/` redeploys the keeper, and
one under `services/indexer/` that raises the version in `pyproject.toml` publishes to
PyPI. Say so in the description when a PR does either, and link the runbook steps a
deployer has to follow.

## Secrets and configuration

- Do not commit anything that identifies our accounts, such as a webhook URL containing
  the Cloudflare account name. Make it a secret.
- For each new secret or variable, the runbook and the description state whether it is
  required, what happens when an optional one is unset, and where it is set (a
  developer's machine, GitHub secrets, the Cloudflare secret store).
- Do not hardcode a value that can be configured or measured, such as a chat ID or a
  gas limit (estimate it). If a constant is unavoidable, say why in the description.

## Title

Conventional Commits with a scope where one applies, in the imperative, lower case:
`feat(keeper): run the keeper on AWS Lambda`, `fix(verify): …`, `docs: …`,
`deploy: record v2 Gnosis deployment`.

## Description

List what the PR changes and nothing else. No preamble, no restating the title, no
summary of the summary, no "this PR aims to", no closing remarks.

1. **Context**: the problem and why this change solves it, enough for a reviewer who has
   not followed the work to understand the PR. Usually one or two sentences. Link the
   issue (`Closes #N`) or audit finding.
2. **Changes**: what the PR does differently, in terms of behaviour, interfaces and
   decisions. Do not list the files changed; GitHub already shows them. Name a file,
   function or flag only when a reviewer needs it to follow the change.
3. **Testing**, only for checks CI does not run: a live run, a fork test against a
   chain, a deployment read back from an RPC. Do not paste test commands or pass counts;
   CI already reports them. Say what has not been tried live.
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
