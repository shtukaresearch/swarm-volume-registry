// Bundles every env in wrangler.jsonc with `wrangler deploy --dry-run`, each
// into dist/<env>: the same set keeper-deploy.yml ships.
import { execFileSync } from "node:child_process";
import { experimental_readRawConfig } from "wrangler";

const { rawConfig } = experimental_readRawConfig({ config: "wrangler.jsonc" });
for (const env of Object.keys(rawConfig.env ?? {})) {
  execFileSync("wrangler", ["deploy", "--dry-run", "--env", env, "--outdir", `dist/${env}`], {
    stdio: "inherit",
  });
}
