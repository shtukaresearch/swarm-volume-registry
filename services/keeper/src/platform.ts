/**
 * Which platform runs each deployment. Node only: the workflows and the GitHub
 * Actions runner read it; the Worker never imports it.
 *
 * A deployment runs on exactly one platform: its Worker's Cloudflare Cron
 * Trigger, or `.github/workflows/keeper-run.yml`. Two schedulers sharing one
 * wallet would race for its nonce (docs/KEEPERS.md). The choice is the
 * repository variable `KEEPER_PLATFORM_<LABEL>`, not a committed setting, so
 * each repository that runs this tree makes it for itself: a fork can run a
 * deployment on GitHub Actions while its upstream runs none.
 */
import { join } from "node:path";
import { experimental_readRawConfig, unstable_readConfig } from "wrangler";

export const WRANGLER = join(import.meta.dirname, "..", "wrangler.jsonc");

export const PLATFORMS = ["cloudflare", "github"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** Every env in wrangler.jsonc: the deployments this tree runs. */
export const deploymentLabels = (config = WRANGLER): string[] =>
  Object.keys(experimental_readRawConfig({ config }).rawConfig.env ?? {});

/** `gnosis-v2` → `KEEPER_PLATFORM_GNOSIS_V2`. */
export const platformVariable = (label: string): string =>
  `KEEPER_PLATFORM_${label.toUpperCase().replaceAll("-", "_")}`;

/**
 * The deployment's platform: `cloudflare` while its variable is unset. Any
 * other value throws, rather than leave the deployment on neither.
 */
export function platformOf(label: string, vars: Record<string, string | undefined>): Platform {
  const value = vars[platformVariable(label)] ?? "";
  if (value === "") return "cloudflare";
  if ((PLATFORMS as readonly string[]).includes(value)) return value as Platform;
  throw new Error(`${platformVariable(label)} must be ${PLATFORMS.join(" or ")}, got "${value}"`);
}

/**
 * The deployments on `platform`, and with `cron`, only those whose Cron
 * Trigger it is: the ones a scheduled keeper-run.yml run is for.
 */
export function deploymentsOn(
  platform: Platform,
  vars: Record<string, string | undefined>,
  cron?: string,
  config = WRANGLER,
): string[] {
  return deploymentLabels(config).filter(
    (label) =>
      platformOf(label, vars) === platform &&
      (cron === undefined || unstable_readConfig({ config, env: label }).triggers.crons.includes(cron)),
  );
}
