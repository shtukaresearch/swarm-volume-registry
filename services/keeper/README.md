# keeper

The Swarm `VolumeRegistry` keeper: one Cloudflare Worker per registry deployment. Each scheduled run enumerates the registry's active volumes, sends them through the batched `trigger(bytes32[])`, up to 8 and 4M gas to a transaction, and reports what the contract did to each. A batch reverts as a whole when any of its volumes does ([ADR-0007](../../docs/adr/0007-keeper-endpoints-revert-only-on-bugs.md)), so each batch's gas is estimated before it is sent, and a batch whose estimate reverts is reported with the decoded reason and not sent.

Each deployment runs on exactly one platform: its Worker's Cloudflare Cron Trigger (the default), or a scheduled GitHub Actions job running the same code ([Running on GitHub Actions](#running-on-github-actions)). The repository variable `KEEPER_PLATFORM_<LABEL>` (`KEEPER_PLATFORM_GNOSIS_V2` for `gnosis-v2`), `cloudflare` or `github`, says which. GitHub Actions tests the keeper on every PR, and `keeper-deploy.yml` deploys every env on Cloudflare when a keeper change merges to `main`.

| Env | Worker | Chain | Registry | Schedule |
|---|---|---|---|---|
| `sepolia-v2-rc4` | `keeper-cloudflare-sepolia-v2-rc4` | Sepolia (11155111) | v2-rc4 `0xe4913089…dad332a4` | every 10 minutes |
| `gnosis-v2` | `keeper-cloudflare-gnosis-v2` | Gnosis (100) | v2 `0x27b4d5fb…a06eef` | daily, 09:17 UTC |

Each env in [`wrangler.jsonc`](./wrangler.jsonc) is one registry deployment, keyed by its deployment label, with its own wallet and RPC credentials. This tree supports only the deployments it has envs for. A new registry deployment replaces its predecessor's env ([`RELEASING.md`](./RELEASING.md)); the predecessor's Worker keeps running what it was last deployed with until it is deleted, and `wrangler.jsonc` lists those Workers and the commits they were deployed from. Keepers may share one Telegram group; every alert names its deployment, chain and registry.

## Layout

| | |
|---|---|
| `src/index.ts` | `scheduled()` and `GET /health` |
| `src/config.ts` | validates the Worker's bindings into a config, reporting every problem at once |
| `src/client.ts` | supported chains, the per-run RPC probe, the viem client |
| `src/keeper/` | the keeper cycle: enumerate at a pinned block, trigger each volume, decode each receipt |
| `src/reporting.ts` | the one structured report per run that logs and alerts are both rendered from |
| `src/notifications/telegram.ts` | formats that report for Telegram and sends it |
| `src/gha/` | the GitHub Actions runner: the Worker's run as a job, with a job summary and annotations |
| `src/platform.ts` | which platform runs each deployment; `scripts/deployments.ts` lists them for the workflows |
| `src/schedule.ts` | cron intervals and run budgets, checked for both platforms |

## What a run reports

Every run writes one JSON object to Workers Logs, or the job log on GitHub Actions (`kind: "keeper/run"`), at the level matching its `status`:

- **`failure`** (`console.error`) — invalid configuration, no usable RPC endpoint, the registry unreadable, or any volume whose transaction failed or reverted, or whose batch was not sent because its gas estimate failed. One failed volume does not stop the rest being attempted. A reverted receipt has no logs, so the keeper replays the call on its block for the reason. A revert with no data that succeeds without the gas limit is reported as out of gas. Each failure is described in [`src/keeper/errors.ts`](./src/keeper/errors.ts) in one short line, and a batch's volumes share one failure. The invocation itself then fails, so Cron Events shows it too.
- **`warning`** (`console.warn`) — a transaction unconfirmed within `RECEIPT_TIMEOUT_MS` (its volumes are `pending`), a failover to a secondary RPC, the wallet below `MIN_BALANCE_WEI`, a `TopupSkipped` (`NoAuth`: payer revoked; `PaymentFailed`: out of BZZ or allowance; `NotActive`: retired before the batch reached it; `NotFound`: not a volume in this registry), a retirement, deferred work, or dry-run mode.
- **`ok`** (`console.log`).

`failures` and `warnings` each list `{ message, volumeId?, hash? }`; `volumes` has the per-volume detail, including the healthy `noop`s. In the Workers Logs query builder, filter on `status` or `deployment`.

Failures and warnings go to Telegram. `NOTIFY_WARNINGS` remains configurable, but defaults to `true` so skipped top-ups, retirements and RPC failovers are visible.

A failed run is not retried by the platform (`noRetry()`): the next tick is the retry, and an overlapping one would race the same wallet's nonce. `trigger` is idempotent, so nothing is lost by waiting.

RPC URLs are reduced to scheme and host, and the bot token and private key are masked, everywhere a report goes — viem puts the full endpoint URL in its error text.

## Configuration

Secrets, per deployment — never shared between them:

| | |
|---|---|
| `PRIVATE_KEY` | The keeper wallet, one per deployment, created and funded by `scripts/new_wallet.py`. It only pays gas: fund it with Sepolia ETH or xDAI and nothing else. Every batch is sent with its `pending` gas estimate plus 5%, at most 4M unless a single volume needs more. It pays only for the gas it uses, but the node wants the whole limit covered at the fee cap (twice the base fee) up front. |
| `RPC_URL` | Comma-separated, from independent providers. Probed every run — chain id included — and tried in order. |
| `TELEGRAM_BOT_TOKEN` | From @BotFather. |
| `TELEGRAM_CHAT_ID` | Numeric user or private-group chat ID. Deployments may post to the same group, but store it independently. |

Declared in `secrets.required`, so `wrangler deploy` refuses to ship a deployment with any of them unset. The Worker validates their shape too: a key or URL set to the wrong thing fails the run and alerts, rather than passing for an idle keeper.

Variables, in `wrangler.jsonc` per env: `DEPLOYMENT_NAME`, `CHAIN_ID`, `REGISTRY_ADDRESS`, `NOTIFY_WARNINGS`, `MIN_BALANCE_WEI` (0 disables the warning), and the cycle limits `MAX_VOLUMES_PER_CYCLE`, `CYCLE_TIMEOUT_MS`, `RECEIPT_TIMEOUT_MS`, `CONFIRMATIONS`. Not set by any deployment, but accepted: `DRY_RUN`, `VOLUME_IDS` (maintain only these), `PAGE_SIZE`.

**A run must fit inside its cron interval**, so two runs never share the wallet at once: 5 s of RPC probing, plus `CYCLE_TIMEOUT_MS` (no new transaction starts after it), plus `RECEIPT_TIMEOUT_MS` for the last one, plus 5 s of slack. `test/config.test.ts` holds each env to that, and to the 15-minute Cron Trigger limit. Transactions are sent one at a time, each with up to 8 volumes, so a run reaches roughly `8 × CYCLE_TIMEOUT_MS / block time` volumes, capped by `MAX_VOLUMES_PER_CYCLE`; each env's values and their reasons are in `wrangler.jsonc`. The rest are deferred, with a warning, and each run starts at a different point in the list so the same volumes are not deferred every time. If the active set outgrows that, raise the budget.

Every RPC request counts against the platform's per-invocation subrequest cap: 50 on Workers Free, 10,000 on Workers Paid. A run spends about 20 on fixed work (probing each endpoint twice, enumeration, nonce and fees once per cycle, the balance check, the alert), then several per transaction: its gas estimate (one more each time a batch over 4M is cut down), its send, and the receipt wait. On Workers Free, when each volume took its own transaction, runs reached about 3 volumes, whatever `CYCLE_TIMEOUT_MS` allowed.

## Setting up a deployment

Needs Workers Paid: a run signs and sends transactions, which the Free plan's 10 ms CPU and 50 subrequests per invocation do not cover.

### Initial worker deployment

A new deployment's Worker is set up by [`RELEASING.md`](./RELEASING.md): `scripts/new_wallet.py` creates and funds its wallet, `wrangler secret bulk` stores its secrets before the env merges, and the merge deploys it. `GET /health` then returns the wallet address the Worker signs with (and `503` with every validation problem if the configuration is invalid, without making RPC calls).

### Worker code update

1. Edit `services/keeper/src/**` (cycle logic lives in `src/keeper/`, Worker wiring in `src/index.ts`/`src/config.ts`/`src/client.ts`/`src/reporting.ts`).
2. Verify locally:

   ```bash
   pnpm install
   pnpm test           # includes whole scheduled runs against mock-chain
   pnpm typecheck
   pnpm check:deploy   # wrangler deploy --dry-run, every env
   ```

   If you changed `wrangler.jsonc`, run `pnpm types` and commit the regenerated `worker-configuration.d.ts` (CI fails if stale).

3. Push to a branch — `keeper-ci.yml` runs the same checks. It never runs a keeper cycle or deploys.
4. Merge to `main`. `keeper-deploy.yml` reruns the checks and deploys every env. To redeploy without a change, run it by hand from `main` (`gh workflow run keeper-deploy.yml`).

### Retiring a Worker

A Worker whose env has left `wrangler.jsonc` is never redeployed from this tree: it would run code written for another deployment. It keeps running until it is deleted, out of band:

```bash
pnpm exec wrangler delete --name keeper-sepolia
```

### Secret rotation

Secrets are never in `wrangler.jsonc` or git — they live in Cloudflare Workers Secrets per env (`secrets.required: PRIVATE_KEY, RPC_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID`).

Rotate one value without redeploying code:

```bash
# single value
pnpm exec wrangler secret put PRIVATE_KEY --env sepolia-v2-rc4
pnpm exec wrangler secret put RPC_URL --env sepolia-v2-rc4          # comma-separated, independent providers
pnpm exec wrangler secret put TELEGRAM_BOT_TOKEN --env sepolia-v2-rc4
pnpm exec wrangler secret put TELEGRAM_CHAT_ID --env sepolia-v2-rc4

# or atomically via file (avoids typing a key into shell history)
printf 'PRIVATE_KEY=0x…\nRPC_URL=https://…,https://…\nTELEGRAM_BOT_TOKEN=…\nTELEGRAM_CHAT_ID=-100…\n' > .secrets.sepolia-v2-rc4
pnpm exec wrangler secret bulk .secrets.sepolia-v2-rc4 --env sepolia-v2-rc4
rm .secrets.sepolia-v2-rc4
```

Validate immediately:

```bash
curl https://keeper-cloudflare-sepolia-v2-rc4.<subdomain>.workers.dev/health   # 200 + wallet if ok, 503 with every problem if not
pnpm exec wrangler tail --env sepolia-v2-rc4   # then force a cycle: curl "localhost:8787/cdn-cgi/local/scheduled?format=json" in dev, or wait one cron tick
```

Notes:

* `wrangler deploy` refuses if any `secrets.required` entry is missing; the Worker itself re-validates shape (e.g. `PRIVATE_KEY` is `0x`-hex, `RPC_URL` parses) and **fails the run and alerts** rather than reporting `ok` with no work — a bad rotation is never silent.
* `HEALTH` is unauthenticated and reveals only the wallet address, not secret values.
* Keep `PRIVATE_KEY` per deployment; keys are never shared. `TELEGRAM_CHAT_ID` is also a per-deployment secret, even when deployments post to the same group.
* After rotation, the next cron tick uses the new value; no Workers restart needed. Old secrets are overwritten in place — delete the local `.secrets.*` file after.

## Running on GitHub Actions

[`keeper-run.yml`](../../.github/workflows/keeper-run.yml) runs one keeper cycle per deployment per job: `src/gha/main.ts` reads the deployment's env from `wrangler.jsonc` (through wrangler, so the platforms cannot drift apart), takes only the secrets from the job, and calls the Worker's own `runScheduled`. The run is logged and alerted on as on Cloudflare, under the name `keeper-github-<label>`, and also:

- **Failure is the exit code**, so a failed run is a red job and GitHub's own failure email fires alongside Telegram.
- Failures and warnings become annotations on the run, and the **job summary** has the per-volume table, with explorer links.
- Telegram alerts link to the run.

A scheduled run picks the deployments on `github` whose Cron Trigger in `wrangler.jsonc` is the schedule that fired. `keeper-run.yml` lists only the crons that may run there: `test/gha.test.ts` holds each to every deployment with that cron, so that a run plus setup fits the job's 20 min timeout and the timeout fits the interval. Moving another deployment to GitHub Actions means adding its cron, and a deployment whose cron is not listed is never scheduled. A deployment on `github` is never deployed to Cloudflare, and the code it runs is whatever `main` holds at the next run: there is nothing to deploy.

### What the scheduler can and cannot do

GitHub's scheduler is the weak part, and it fails quietly:

- `schedule` fires **only on the default branch**.
- Runs are often late under load, sometimes by an hour or more, and occasionally dropped. The minimum interval is 5 minutes.
- In a public repository, scheduled workflows are **disabled after 60 days without repository activity**.

That suits Gnosis: one run a day against ~7 days of `graceBlocks`. Sepolia's `graceBlocks` (~1 h) is too short, so it stays on Cloudflare; dispatch it to exercise the path.

**Set `HEARTBEAT_URL`** to catch a schedule that stops: Telegram cannot say that nothing ran. The runner requests it after every run that maintained its volumes (not a failed run, not a dry run), so a dead-man's-switch service such as [healthchecks.io](https://healthchecks.io), with a 1-day period and a few hours' grace, alerts when the schedule stops firing *or* keeps failing. If the workflow was disabled for inactivity, re-enable it with `gh workflow enable keeper-run.yml`.

### Setup

Each deployment's secrets live in the GitHub Environment **`keeper-<label>`** (`keeper-gnosis-v2`):

- *Deployment branches*: the default branch only, so no other branch runs with the key.
- **No required reviewers**: a reviewer gate would hold every scheduled run.
- Secrets: the same four as the Worker's (`PRIVATE_KEY`, `RPC_URL`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`), and optionally `HEARTBEAT_URL`; unset, nothing alerts when runs stop. Keep `TELEGRAM_CHAT_ID` a secret, not a variable: a step's variables are printed in clear at the top of its public log.

Run logs of a public repository are world-readable. GitHub masks a secret only as the whole stored string, so the runner also masks each `RPC_URL` entry, the key with and without `0x`, the token's secret half and `HEARTBEAT_URL` before anything runs; the report scrubber stays behind that.

[`RELEASING.md`](./RELEASING.md) sets up a new deployment on either platform. To check one by hand, dispatch **keeper-run** (`gh workflow run keeper-run.yml -f environment=<label>`); `dry_run` defaults to on. A real run of a deployment that runs on Cloudflare is only safe with a **different wallet** from the Worker's, and the run warns about it.

To move a deployment between platforms, stop the old scheduler before starting the new one: delete the Worker (`pnpm exec wrangler delete --name keeper-cloudflare-<label>`) before setting `KEEPER_PLATFORM_<LABEL>=github`, and unset the variable before recreating the Worker. A missed run costs one interval of runway; two schedulers on one wallet race for its nonce.

## Working on it

```bash
pnpm install
pnpm test           # includes whole scheduled runs against a mock chain
pnpm typecheck
pnpm check:deploy   # bundles every env, as CI does
```

After changing `wrangler.jsonc`, run `pnpm types` and commit `worker-configuration.d.ts`; CI fails if it is stale.

To run it locally against a real chain, put the four secrets in `.dev.vars.<env>` (see `.dev.vars.example`), then:

```bash
pnpm dev --env gnosis-v2 --var DRY_RUN:true
curl "localhost:8787/cdn-cgi/local/scheduled?format=json"
```

`DRY_RUN` estimates each batch and sends nothing — the safe way to check a new deployment's RPC and registry. Only `secrets.required` names are read from `.dev.vars.<env>`; override anything else with `--var NAME:value`.

The GitHub Actions runner runs locally too, with the secrets in the environment:

```bash
KEEPER_ENV=gnosis-v2 DRY_RUN=true PRIVATE_KEY=0x… RPC_URL=https://… \
  TELEGRAM_BOT_TOKEN=… TELEGRAM_CHAT_ID=… pnpm start:gha
```
