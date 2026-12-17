// Prints deployments as a JSON array of env names. With no arguments, every env
// in wrangler.jsonc. With a platform, the envs on it, which keeper-deploy.yml
// (`cloudflare`) and keeper-run.yml (`github`) act on; each one's platform
// comes from REPOSITORY_VARS, the workflow's `toJSON(vars)`. With `--cron`,
// only the envs whose Cron Trigger is that schedule.
//
//   pnpm --silent deployments [cloudflare|github] [--cron "<expr>"]
import { parseArgs } from "node:util";
import { PLATFORMS, deploymentLabels, deploymentsOn, type Platform } from "../src/platform.js";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { cron: { type: "string" } },
});
const [platform] = positionals;

if (platform === undefined) {
  console.log(JSON.stringify(deploymentLabels()));
} else if (!(PLATFORMS as readonly string[]).includes(platform)) {
  console.error(`platform must be ${PLATFORMS.join(" or ")}, got "${platform}"`);
  process.exitCode = 1;
} else {
  const vars = JSON.parse(process.env.REPOSITORY_VARS || "{}") as Record<string, string>;
  console.log(JSON.stringify(deploymentsOn(platform as Platform, vars, values.cron)));
}
