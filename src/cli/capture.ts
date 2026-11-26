import { createSnapshot } from "../core/snapshot.js";
import type { Snapshot } from "../core/types.js";
import { formatDuration } from "../core/util.js";
import type { CliContext } from "./context.js";

export type Profile = "fast" | "full";

export function pickProfile(
  options: { fast?: boolean; full?: boolean; profile?: string },
  fallback: Profile,
): Profile {
  if (options.profile === "fast" || options.profile === "full") return options.profile;
  if (options.full) return "full";
  if (options.fast) return "fast";
  return fallback;
}

/** Takes a snapshot with a spinner. It is not saved; call store.saveSnapshot for that. */
export async function capture(
  context: CliContext,
  options: { profile: Profile; trigger: Snapshot["trigger"]; label?: string; verb?: string },
): Promise<{ snapshot: Snapshot; durationMs: number }> {
  const spinner = context.logger.spinner(`${options.verb ?? "Reading"} this machine (${options.profile})`);
  const started = Date.now();
  try {
    const snapshot = await createSnapshot({
      store: context.store,
      config: context.config,
      cwd: process.cwd(),
      profile: options.profile,
      trigger: options.trigger,
      label: options.label,
      onProgress: (message) => spinner.update(message),
    });
    const durationMs = Date.now() - started;
    spinner.stop();
    return { snapshot, durationMs };
  } catch (error) {
    spinner.fail("Could not read this machine");
    throw error;
  }
}

export function durationNote(ms: number): string {
  return formatDuration(ms);
}
