# Swarm Volume Registry

`VolumeRegistry` keeps Swarm postage batches alive. An owner wraps a batch in an on-chain *volume*. A separately authorized payer funds it through an ERC-20 allowance. Anyone can call `trigger` to top the batch back up to a fixed runway. The contract has no admin, no upgrade path and no custody of funds.

> [!NOTE]
> The current release, `v2`, is deployed on Gnosis Chain (chain ID 100), at
> `0x27b4d5fb2a10a70883941d49c43cfb6ce0a06eef`. Release candidate `v2-rc4`, with the same
> contract source, is on the Sepolia testnet for testing.

## Start here

- **[Usage](./usage.md)**: the integration reference. Deployment addresses, ABI and Solidity interfaces, setup walkthroughs with `cast`, web3.py, viem and ethers, the full API, events, errors and revert semantics, costs, and uploading with Bee.
- **[Running a keeper](./KEEPERS.md)**: operating a job that calls `trigger` on a schedule: revert semantics, gas limits, scheduling, RPC reliability and monitoring.

## For agents

Every page here is also published as plain Markdown. Fetch it instead of the HTML:

| | |
|---|---|
| Index of pages | [`llms.txt`](https://volumes.md/llms.txt) |
| Usage and keeper guide in one file | [`llms-full.txt`](https://volumes.md/llms-full.txt) |
| One page | the page's path with `.md`, e.g. [`usage.md`](https://volumes.md/usage.md) |
| ABI | the `abi` field of the [deployment record](https://raw.githubusercontent.com/shtukaresearch/swarm-volume-registry/v2/contracts/deployments/gnosis/VolumeRegistry-v2.json) |

Each HTML page also links its Markdown with `<link rel="alternate" type="text/markdown">`. The sources are in [`docs/`](https://github.com/shtukaresearch/swarm-volume-registry/tree/main/docs) on GitHub.
