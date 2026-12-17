// Bundles every env in wrangler.jsonc with `wrangler deploy --dry-run`, each
// into dist/<env>: what keeper-deploy.yml ships, and the deployments it leaves
// to keeper-run.yml.
import { execFileSync } from "node:child_process";
import { experimental_readRawConfig } from "wrangler";

const { rawConfig } = experimental_readRawConfig({ config: "wrangler.jsonc" });
for (const env of Object.keys(rawConfig.env ?? {})) {
  execFileSync("wrangler", ["deploy", "--dry-run", "--env", env, "--outdir", `dist/${env}`], {
    stdio: "inherit",
  });
}
