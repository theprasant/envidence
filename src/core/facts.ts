import type { Category, ChangeScope, Coverage, Fact, JsonValue, Snapshot } from "./types.js";

const RUNTIME_TOOL_NAMES = new Set([
  "node",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "deno",
  "python",
  "python3",
  "py",
  "pip",
  "pip3",
  "uv",
  "poetry",
  "conda",
  "dotnet",
  "go",
  "cargo",
  "rustc",
  "java",
  "javac",
  "ruby",
  "php",
]);

const VOLATILE_ENV_KEYS = new Set([
  "_",
  "SHLVL",
  "PWD",
  "OLDPWD",
  "RANDOM",
  "SECONDS",
  "TMPDIR",
  "PROMPT",
  "SESSIONNAME",
  "GIT_ASKPASS",
  "COLORTERM",
  "INIT_CWD",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOWID",
  "CLAUDECODE",
  "CHROME_CRASHPAD_PIPE_NAME",
  "ELECTRON_RUN_AS_NODE",
  "ORIGINAL_XDG_CURRENT_DESKTOP",
  "APPLICATION_INSIGHTS_NO_DIAGNOSTIC_CHANNEL",
]);

// Terminals, editors, agents and package-manager scripts inject these into whatever
// they launch. They change with every new tab, so they are kept but hidden by default.
const VOLATILE_ENV_PATTERN =
  /^(npm_|pnpm_|yarn_|bun_|TERM_|WT_|VSCODE_|CURSOR_|COPILOT_|CLAUDE_CODE_|OPENCODE_|ConEmu|ITERM_|KITTY_|WEZTERM_|ALACRITTY_|GHOSTTY_|SSH_(AUTH_SOCK|AGENT_PID|CONNECTION|CLIENT|TTY)$|XDG_SESSION_|TERMINAL_EMULATOR|JEDITERM_|ENVIDENCE_)/i;

const EPHEMERAL_PORT_MIN = 49152;

const SYSTEM_SOURCES = ["services", "startup", "tasks", "programs", "hotfixes"];

export function isVolatileEnvKey(name: string): boolean {
  return VOLATILE_ENV_KEYS.has(name) || VOLATILE_ENV_PATTERN.test(name);
}

/**
 * What a snapshot collected. Snapshots written by 1.0.x have no coverage field, so it
 * is rebuilt from the profile and the collector warnings.
 */
export function coverageOf(snapshot: Snapshot): Coverage {
  if (snapshot.coverage) return snapshot.coverage;
  const full = snapshot.profile === "full";
  const warned = (prefix: string) =>
    snapshot.warnings.some(
      (warning) => warning.collector === prefix || warning.collector.startsWith(`${prefix}.`),
    );
  const coverage: Coverage = {
    basic: warned("basic") ? "failed" : "ok",
    env: "ok",
    tools: warned("tools") ? "failed" : "ok",
    listeners: warned("listeners") && snapshot.listeners.length === 0 ? "failed" : "ok",
    project: warned("project") ? "failed" : "ok",
    configs: "ok",
    hosts: snapshot.network.hostsHash ? "ok" : "skipped",
    "packages.npm": warned("packages.npm") || warned("packages") ? "failed" : "ok",
    "packages.pip": warned("packages.pip") || warned("packages") ? "failed" : "ok",
    "packages.cargo": !full ? "skipped" : warned("packages.cargo") ? "failed" : "ok",
    "packages.dotnet": !full ? "skipped" : "ok",
    "packages.vscode": !full ? "skipped" : "ok",
    "time.ntp": !full ? "skipped" : warned("time") ? "failed" : "ok",
    wsl: !full ? "skipped" : warned("wsl") ? "failed" : "ok",
  };
  for (const key of SYSTEM_SOURCES) {
    coverage[key] = !full ? "skipped" : warned("system") ? "failed" : "ok";
  }
  // A 1.0.x snapshot with zero packages for a manager it normally lists most likely
  // failed to run it. Treating that as "ok" is what produced mass removals.
  const managers = new Set(snapshot.packages.map((pkg) => pkg.manager));
  for (const manager of ["npm", "vscode"]) {
    if (coverage[`packages.${manager}`] === "ok" && !managers.has(manager as never)) {
      coverage[`packages.${manager}`] = "skipped";
    }
  }
  return coverage;
}

export function factsFromSnapshot(snapshot: Snapshot): Map<string, Fact> {
  const facts = new Map<string, Fact>();
  const add = (
    category: Category,
    factPath: string,
    value: JsonValue,
    source: string,
    options: { volatile?: boolean; scope?: ChangeScope } = {},
  ): void => {
    facts.set(factKey(category, factPath), {
      category,
      path: factPath,
      value,
      volatile: options.volatile ?? false,
      source,
      scope: options.scope ?? "machine",
    });
  };

  add("host", "os", snapshot.host.os, "basic");
  add("host", "version", snapshot.host.version, "basic");
  add("host", "build", snapshot.host.build, "basic");
  add("host", "arch", snapshot.host.arch, "basic");
  add("host", "timezone", snapshot.host.timezone, "basic");
  add("host", "hostname", snapshot.host.hostname, "basic");
  add("host", "username", snapshot.host.username, "basic");

  for (const [name, entry] of Object.entries(snapshot.env.user)) {
    if (isPathEnvKey(name)) continue;
    add("env", `user.${name}`, envFactValue(entry), "basic", { volatile: VOLATILE_ENV_KEYS.has(name) });
  }
  for (const [name, entry] of Object.entries(snapshot.env.machine)) {
    if (isPathEnvKey(name)) continue;
    add("env", `machine.${name}`, envFactValue(entry), "basic", { volatile: VOLATILE_ENV_KEYS.has(name) });
  }
  for (const [name, entry] of Object.entries(snapshot.env.effective)) {
    if (isPathEnvKey(name)) continue;
    add("env", `effective.${name}`, envFactValue(entry), "env", {
      volatile: isVolatileEnvKey(name),
      scope: "session",
    });
  }

  add("path", "user", snapshot.path.user, "basic");
  add("path", "machine", snapshot.path.machine, "basic");
  add("path", "effective", snapshot.path.effective, "env", { scope: "session" });
  add("path", "duplicates", snapshot.path.duplicates, "env", { scope: "session" });
  add("path", "missing", snapshot.path.missing, "env", { scope: "session" });

  // Which binary a name resolves to depends on the PATH of the terminal Envidence runs
  // in. The diff moves a version change back to "machine" when the binary stayed put.
  for (const [name, tool] of Object.entries(snapshot.tools)) {
    const category: Category = RUNTIME_TOOL_NAMES.has(name) ? "runtimes" : "tools";
    add(category, `${name}.resolved`, tool.resolvedPath, "tools", { scope: "session" });
    add(category, `${name}.version`, tool.version, "tools", { scope: "session" });
  }

  for (const pkg of snapshot.packages) {
    add("packages", `${pkg.manager}.${pkg.name}`, pkg.version, `packages.${pkg.manager}`);
  }
  for (const service of snapshot.services) {
    add(
      "services",
      service.name,
      { displayName: service.displayName, state: service.state, startMode: service.startMode },
      "services",
    );
  }
  for (const item of snapshot.startup) {
    add("startup", `${item.scope}.${item.name}`, { command: item.command, enabled: item.enabled }, "startup");
  }
  for (const task of snapshot.tasks) {
    add(
      "tasks",
      `${task.path}${task.name}`,
      { state: task.state, triggerSummary: task.triggerSummary },
      "tasks",
    );
  }
  for (const listener of snapshot.listeners) {
    add(
      "listeners",
      `${listener.protocol}.${listener.port}`,
      { address: listener.address, processName: listener.processName },
      "listeners",
      { volatile: listener.port >= EPHEMERAL_PORT_MIN },
    );
  }
  for (const program of snapshot.programs) {
    add("programs", program.name, program.version, "programs");
  }
  for (const hotfix of snapshot.hotfixes) {
    add("hotfixes", hotfix.id, true, "hotfixes");
  }

  add("network", "proxies.winhttp", snapshot.network.proxies.winhttp ?? null, "basic");
  add("network", "proxies.ie", snapshot.network.proxies.ie ?? null, "basic");
  for (const [name, value] of Object.entries(snapshot.network.proxies.env ?? {})) {
    add("network", `proxies.env.${name}`, value, "env", { scope: "session" });
  }
  add("network", "dnsServers", snapshot.network.dnsServers, "basic");
  add("network", "hostsHash", snapshot.network.hostsHash, "hosts");

  for (const config of snapshot.configs) {
    add("configs", `${config.path}.hash`, config.hash, "configs");
    add("configs", `${config.path}.missing`, config.missing, "configs");
  }

  add("shell", "current", snapshot.shell.current, "basic");
  add("shell", "psVersion", snapshot.shell.psVersion ?? null, "basic");
  add("shell", "executionPolicy", snapshot.shell.executionPolicy ?? null, "basic");
  for (const profile of snapshot.shell.profiles) {
    add("shell", `profiles.${profile.path}`, profile.hash, "basic");
  }

  add("time", "timezone", snapshot.time.timezone, "basic");
  add("time", "ntpStatus", snapshot.time.ntpStatus ?? null, "time.ntp");
  add("time", "lastSync", snapshot.time.lastSync ?? null, "time.ntp", { volatile: true });

  for (const disk of snapshot.disks) {
    add("disks", disk.mount, { totalBytes: disk.totalBytes, freeBytes: disk.freeBytes }, "basic", {
      volatile: true,
    });
  }

  for (const distro of snapshot.wsl) {
    add("wsl", `${distro.name}.version`, distro.version, "wsl");
    add("wsl", `${distro.name}.state`, distro.state, "wsl", { volatile: true });
  }

  if (snapshot.project) {
    add("project", "id", snapshot.project.id, "project");
    add("project", "kind", snapshot.project.kind, "project");
    if (snapshot.project.git) {
      add("project", "git.branch", snapshot.project.git.branch, "project");
      add("project", "git.commit", snapshot.project.git.commit, "project");
      add("project", "git.dirtyTracked", snapshot.project.git.dirtyTracked, "project");
      add("project", "git.untracked", snapshot.project.git.untracked, "project");
      add("project", "git.stashCount", snapshot.project.git.stashCount, "project");
    }
    for (const manifest of snapshot.project.manifests) {
      add("project", `manifest.${manifest.path}`, manifest.hash, "project");
    }
    for (const lockfile of snapshot.project.lockfiles) {
      add("project", `lockfile.${lockfile.path}`, lockfile.hash, "project");
    }
    for (const config of snapshot.project.configFiles) {
      add("project", `config.${config.path}`, config.hash, "project");
    }
    add("project", "envKeys", snapshot.project.envKeys, "project");
    add("project", "ports", snapshot.project.ports, "project");
    add("project", "dockerServices", snapshot.project.services, "project");
  }

  return facts;
}

export function factKey(category: Category, path: string): string {
  return `${category}:${path}`;
}

export function parseFactKey(key: string): { category: Category; path: string } {
  const index = key.indexOf(":");
  return {
    category: key.slice(0, index) as Category,
    path: key.slice(index + 1),
  };
}

/** Human name for a coverage key, used in "not compared" notes. */
export function sourceLabel(source: string): string {
  const labels: Record<string, string> = {
    basic: "host, user and machine environment",
    env: "this terminal's environment",
    tools: "tool versions",
    listeners: "listening ports",
    project: "project files",
    configs: "config files",
    hosts: "hosts file",
    "packages.npm": "global npm packages",
    "packages.pip": "pip packages",
    "packages.cargo": "cargo packages",
    "packages.dotnet": ".NET tools",
    "packages.vscode": "VS Code extensions",
    services: "Windows services",
    startup: "startup entries",
    tasks: "scheduled tasks",
    programs: "installed programs",
    hotfixes: "Windows updates",
    "time.ntp": "time sync",
    wsl: "WSL distros",
  };
  return labels[source] ?? source;
}

function envFactValue(entry: {
  value?: string;
  hash?: string;
  preview?: string;
  secret?: boolean;
}): JsonValue {
  if (entry.secret) {
    // Compare by salted hash only. The preview is display-only and its format may change.
    return { secret: true, hash: entry.hash ?? null };
  }
  return entry.value ?? "";
}

function isPathEnvKey(name: string): boolean {
  return name === "PATH" || name === "Path";
}
