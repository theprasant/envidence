import path from "node:path";
import { basicFallback, collectBasic, collectNtp } from "../collectors/basic.js";
import { collectConfigs } from "../collectors/configs.js";
import { collectListeners } from "../collectors/listeners.js";
import { collectPackages } from "../collectors/packages.js";
import { collectProject } from "../collectors/project.js";
import { collectSystem, emptySystem } from "../collectors/system.js";
import { collectTools } from "../collectors/tools.js";
import { runProcess } from "./exec.js";
import { redactEnvRecord, redactText } from "./redact.js";
import type { Store } from "./store.js";
import type {
  Config,
  Coverage,
  ListenerInfo,
  NetworkInfo,
  Snapshot,
  SnapshotWarning,
  WslInfo,
} from "./types.js";
import { hashFile, isWindows, nowIso, snapshotId } from "./util.js";

export type CreateSnapshotOptions = {
  store: Store;
  config: Config;
  cwd: string;
  profile: "fast" | "full";
  trigger: Snapshot["trigger"];
  label?: string;
  id?: string;
  createdAt?: string;
  onProgress?: (message: string) => void;
};

export async function createSnapshot(options: CreateSnapshotOptions): Promise<Snapshot> {
  const warnings: SnapshotWarning[] = [];
  const progress = options.onProgress ?? (() => {});
  const createdAt = options.createdAt ?? nowIso();
  const profile = options.profile;

  progress("Collecting host, environment, and PATH");
  const [basicResult, toolsResult, listenersResult, projectResult] = await Promise.all([
    safe("basic", collectBasic, basicFallback()),
    safe("tools", collectTools, {} as Awaited<ReturnType<typeof collectTools>>),
    safe("listeners", collectListeners, { listeners: [], warnings: [] }),
    safe("project", () => collectProject(options.cwd, options.config), {
      project: null,
      warnings: [],
    }),
  ]);
  const basic = basicResult.value;
  warnings.push(...basicResult.warnings);
  warnings.push(...listenersResult.value.warnings);
  warnings.push(...projectResult.value.warnings);
  warnings.push(...toolsResult.warnings);

  const profilePaths = basic.shell.profiles.map((item) => item.path);
  progress("Collecting config hashes and package inventory");
  const [packagesResult, configsResult, systemResult] = await Promise.all([
    safe(
      "packages",
      () =>
        collectPackages(toolsResult.value, {
          profile,
          vscodeExtensions: options.config.collectors.vscodeExtensions,
          cargo: options.config.collectors.cargo,
          dotnet: options.config.collectors.dotnet,
        }),
      { packages: [], warnings: [], coverage: {} as Coverage },
    ),
    safe("configs", () => Promise.resolve(collectConfigs(options.store, profilePaths)), {
      configs: [],
      warnings: [],
    }),
    profile === "full"
      ? safe("system", collectSystem, emptySystem())
      : Promise.resolve({ value: emptySystem(), warnings: [] }),
  ]);
  warnings.push(...packagesResult.value.warnings);
  warnings.push(...configsResult.value.warnings);
  warnings.push(...systemResult.value.warnings);
  warnings.push(...systemResult.warnings);

  progress("Finishing snapshot");
  const [ntp, wsl] = await Promise.all([
    profile === "full" ? safe("time", collectNtp, {}) : Promise.resolve({ value: {}, warnings: [] }),
    profile === "full" && options.config.collectors.wsl
      ? safe("wsl", collectWsl, [] as WslInfo[])
      : Promise.resolve({ value: [] as WslInfo[], warnings: [] }),
  ]);
  warnings.push(...ntp.warnings);
  warnings.push(...wsl.warnings);

  const hostsPath = isWindows
    ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "drivers", "etc", "hosts")
    : "/etc/hosts";
  const hostsHash = await hashFile(hostsPath);
  const envProxies: Record<string, string> = {};
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"]) {
    if (process.env[key]) envProxies[key] = redactText(process.env[key] as string);
  }
  const network: NetworkInfo = {
    proxies: {
      winhttp: basic.network.winhttp,
      ie: basic.network.ie,
      env: envProxies,
    },
    dnsServers: basic.network.dnsServers,
    hostsHash,
  };
  const system = systemResult.value;
  if (options.config.collectors.services === false) system.services = [];
  if (options.config.collectors.startup === false) system.startup = [];
  if (options.config.collectors.tasks === false) system.tasks = [];
  if (options.config.collectors.programs === false) system.programs = [];
  if (options.config.collectors.hotfixes === false) system.hotfixes = [];

  const coverage = buildCoverage({
    profile,
    config: options.config,
    basicFailed: basicResult.warnings.length > 0,
    toolsFailed: toolsResult.warnings.length > 0,
    listenersFailed:
      listenersResult.warnings.length > 0 ||
      (listenersResult.value.warnings.length > 0 && listenersResult.value.listeners.length === 0),
    projectFailed: projectResult.warnings.length > 0,
    packagesFailed: packagesResult.warnings.length > 0,
    packageCoverage: packagesResult.value.coverage,
    systemFailed: systemResult.warnings.length > 0,
    systemSections: systemResult.value.failed,
    ntpFailed: ntp.warnings.length > 0,
    wslFailed: wsl.warnings.length > 0,
    hostsHash,
  });

  const snapshot: Snapshot = {
    schemaVersion: 1,
    id: options.id ?? snapshotId(),
    createdAt,
    label: options.label,
    trigger: options.trigger,
    profile,
    host: basic.host,
    env: {
      user: redactEnvRecord(basic.env.user, options.config.salt),
      machine: redactEnvRecord(basic.env.machine, options.config.salt),
      effective: redactEnvRecord(process.env, options.config.salt),
    },
    path: basic.path,
    tools: toolsResult.value,
    packages: packagesResult.value.packages,
    services: system.services,
    startup: system.startup,
    tasks: system.tasks,
    listeners: listenersResult.value.listeners,
    programs: system.programs,
    hotfixes: system.hotfixes,
    network,
    configs: configsResult.value.configs,
    shell: { ...basic.shell, host: detectTerminalHost(process.env) },
    time: {
      ...basic.time,
      ntpStatus: "ntpStatus" in ntp.value ? ntp.value.ntpStatus : undefined,
      lastSync: "lastSync" in ntp.value ? ntp.value.lastSync : undefined,
    },
    disks: basic.disks,
    wsl: wsl.value,
    project: projectResult.value.project,
    warnings,
    coverage,
  };
  return snapshot;
}

type CoverageInput = {
  profile: "fast" | "full";
  config: Config;
  basicFailed: boolean;
  toolsFailed: boolean;
  listenersFailed: boolean;
  projectFailed: boolean;
  packagesFailed: boolean;
  packageCoverage: Coverage;
  systemFailed: boolean;
  systemSections: string[];
  ntpFailed: boolean;
  wslFailed: boolean;
  hostsHash: string | null;
};

/**
 * Records which sources this snapshot really collected. Anything not "ok" is left out
 * when two snapshots are compared.
 */
export function buildCoverage(input: CoverageInput): Coverage {
  const full = input.profile === "full";
  const windows = isWindows;
  const coverage: Coverage = {
    basic: input.basicFailed ? "failed" : "ok",
    env: "ok",
    tools: input.toolsFailed ? "failed" : "ok",
    listeners: input.listenersFailed ? "failed" : "ok",
    project: !input.config.project.scan ? "skipped" : input.projectFailed ? "failed" : "ok",
    configs: "ok",
    hosts: input.hostsHash ? "ok" : "skipped",
  };
  if (input.packagesFailed) {
    for (const key of [
      "packages.npm",
      "packages.pip",
      "packages.cargo",
      "packages.dotnet",
      "packages.vscode",
    ]) {
      coverage[key] = "failed";
    }
  } else {
    Object.assign(coverage, input.packageCoverage);
  }
  const systemKeys: Array<[string, boolean]> = [
    ["services", input.config.collectors.services],
    ["startup", input.config.collectors.startup],
    ["tasks", input.config.collectors.tasks],
    ["programs", input.config.collectors.programs],
    ["hotfixes", input.config.collectors.hotfixes],
  ];
  for (const [key, enabled] of systemKeys) {
    if (!windows || !full || !enabled) coverage[key] = "skipped";
    else if (input.systemFailed || input.systemSections.includes(key)) coverage[key] = "failed";
    else coverage[key] = "ok";
  }
  coverage["time.ntp"] = !windows || !full ? "skipped" : input.ntpFailed ? "failed" : "ok";
  coverage.wsl =
    !windows || !full || !input.config.collectors.wsl ? "skipped" : input.wslFailed ? "failed" : "ok";
  return coverage;
}

/** Best guess at the terminal or editor this process runs in. */
export function detectTerminalHost(env: NodeJS.ProcessEnv): string | undefined {
  const program = env.TERM_PROGRAM?.toLowerCase();
  if (program === "vscode") {
    if (env.CURSOR_TRACE_ID) return "Cursor";
    return "VS Code";
  }
  if (env.TERMINAL_EMULATOR?.includes("JetBrains")) return "JetBrains terminal";
  if (env.WT_SESSION) return "Windows Terminal";
  if (env.ConEmuPID) return "ConEmu";
  if (program === "apple_terminal") return "Terminal.app";
  if (program === "iterm.app") return "iTerm2";
  if (program === "wezterm") return "WezTerm";
  if (program === "ghostty") return "Ghostty";
  if (env.KITTY_WINDOW_ID) return "kitty";
  if (env.ALACRITTY_WINDOW_ID || env.ALACRITTY_SOCKET) return "Alacritty";
  if (env.TMUX) return "tmux";
  if (program) return env.TERM_PROGRAM;
  if (env.SSH_CONNECTION) return "SSH session";
  return undefined;
}

async function safe<T>(
  collector: string,
  fn: () => Promise<T>,
  fallback: T,
): Promise<{ value: T; warnings: SnapshotWarning[] }> {
  try {
    const value = await fn();
    return { value, warnings: [] };
  } catch (error) {
    return {
      value: fallback,
      warnings: [
        {
          collector,
          message: `${collector} failed: ${(error as Error).message}`,
        },
      ],
    };
  }
}

async function collectWsl(): Promise<WslInfo[]> {
  if (!isWindows) return [];
  const result = await runProcess("wsl.exe", ["-l", "-v"], { timeoutMs: 5000 });
  if (result.code !== 0) return [];
  const decoded = result.stdout.includes("\0")
    ? Buffer.from(result.stdout, "utf8").toString("utf16le")
    : result.stdout;
  const out: WslInfo[] = [];
  for (const line of decoded.split(/\r?\n/)) {
    const trimmed = line.replace(/^\*/, "").trim();
    if (!trimmed || /^name\s+/i.test(trimmed)) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;
    const version = parts[parts.length - 1] ?? "";
    if (!/^\d+$/.test(version)) continue;
    const state = parts[parts.length - 2] ?? "";
    const name = parts.slice(0, -2).join(" ");
    if (name) out.push({ name, state, version });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function listenerKey(listener: ListenerInfo): string {
  return `${listener.protocol}:${listener.port}`;
}
