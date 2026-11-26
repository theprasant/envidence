import type { EnvValue, Snapshot } from "./types.js";
import { homeRelative, isWindows, sha256 } from "./util.js";

// Names that usually hold a secret. Matched against env var names and config keys.
export const SECRET_KEY_PATTERN =
  /(token|secret|password|passwd|pwd|api[_-]?key|apikey|auth|credential|private[_-]?key|access[_-]?key|client[_-]?secret|session|cookie|bearer|(^|[_-])key($|[_-])|(^|[_-])dsn($|[_-])|conn(ection)?[_-]?str(ing)?|(^|[_-])sas($|[_-])|signature|webhook)/i;

type ValuePattern = { pattern: RegExp; replace: (match: string, ...groups: string[]) => string };

// Each pattern says how to replace what it found, so a prefix such as "Bearer " or
// "postgres://" survives and the reader can still tell what kind of value it was.
const VALUE_PATTERNS: ValuePattern[] = [
  {
    // Credentials in any URL: https://u:p@, postgres://u:p@, redis://:p@, mongodb+srv://u:p@
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]*):([^/\s@]+)@/gi,
    replace: (_match, scheme) => `${scheme}<redacted>@`,
  },
  {
    // Secrets in query strings: ?token=..., &sig=..., &password=...
    pattern:
      /([?&](?:access_token|token|password|pwd|secret|api_key|apikey|key|sig|signature|code)=)[^&\s#"']+/gi,
    replace: (_match, prefix) => `${prefix}<redacted>`,
  },
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi,
    replace: (_match, prefix) => `${prefix}<redacted>`,
  },
  {
    pattern: /\b(Basic\s+)[A-Za-z0-9+/]{8,}=*/gi,
    replace: (_match, prefix) => `${prefix}<redacted>`,
  },
  {
    // Azure storage and service bus connection strings
    pattern: /\b((?:AccountKey|SharedAccessKey|SharedAccessSignature|Password|Pwd)=)[^;\s"']+/gi,
    replace: (_match, prefix) => `${prefix}<redacted>`,
  },
  {
    pattern: /(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----)/g,
    replace: () => "<redacted-private-key>",
  },
  // Known token shapes. These are replaced whole.
  ...[
    /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, // GitHub
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    /\bglpat-[A-Za-z0-9_-]{20,}\b/g, // GitLab
    /\bnpm_[A-Za-z0-9]{20,}\b/g, // npm
    /\bsk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic
    /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, // OpenAI
    /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, // Stripe
    /\bwhsec_[A-Za-z0-9]{16,}\b/g, // Stripe webhooks
    /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API keys
    /\bya29\.[0-9A-Za-z_-]{20,}/g, // Google OAuth
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key IDs
    /\bxox[abposre]-[A-Za-z0-9-]{10,}/g, // Slack
    /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g,
    /https:\/\/discord(?:app)?\.com\/api\/webhooks\/[0-9]+\/[A-Za-z0-9_-]+/g,
    /\bhf_[A-Za-z0-9]{30,}\b/g, // Hugging Face
    /\bdop_v1_[a-f0-9]{64}\b/g, // DigitalOcean
    /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, // SendGrid
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
  ].map((pattern) => ({ pattern, replace: () => "<redacted>" })),
];

const CONFIG_SECRET_LINE =
  /^(\s*(?:[^=:#\s]*(?:token|secret|password|passwd|pwd|api[_-]?key|apikey|auth|credential|private[_-]?key|access[_-]?key|client[_-]?secret|session|cookie)[^=:#\s]*)\s*[=:]\s*)(.+)$/i;

type CustomPattern = { name: RegExp; text: RegExp };
let customPatterns: CustomPattern[] = [];

/**
 * Adds the regular expressions from `secretPatterns` in the config. Each one marks env vars whose name
 * matches as secret, and is removed from any text Envidence stores or reports. Returns the invalid ones.
 */
export function setSecretPatterns(sources: string[]): string[] {
  const invalid: string[] = [];
  customPatterns = [];
  for (const source of sources) {
    if (typeof source !== "string" || !source) continue;
    try {
      customPatterns.push({ name: new RegExp(source, "i"), text: new RegExp(source, "gi") });
    } catch {
      invalid.push(String(source));
    }
  }
  return invalid;
}

export function isSecretKey(name: string): boolean {
  return SECRET_KEY_PATTERN.test(name) || customPatterns.some((custom) => custom.name.test(name));
}

/** True when the value itself looks like it carries a secret, whatever its name. */
export function looksSecret(value: string): boolean {
  return redactText(value) !== value;
}

export function secretHash(value: string, salt: string): string {
  return sha256(`${salt}:${value}`);
}

/** Only the length. Showing even a couple of characters narrows a short secret down. */
export function secretPreview(value: string): string {
  return `${value.length} characters`;
}

export function redactEnvValue(name: string, value: string, salt: string): EnvValue {
  if (!value) return { value: "" };
  if (isSecretKey(name) || looksSecret(value)) {
    return {
      hash: secretHash(value, salt),
      preview: secretPreview(value),
      secret: true,
    };
  }
  return { value };
}

export function redactEnvRecord(
  env: Record<string, string | undefined>,
  salt: string,
): Record<string, EnvValue> {
  const out: Record<string, EnvValue> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    out[name] = redactEnvValue(name, value, salt);
  }
  return out;
}

export function redactText(input: string): string {
  let output = input;
  for (const { pattern, replace } of VALUE_PATTERNS) {
    output = output.replace(pattern, (match: string, ...rest: unknown[]) => {
      const groups = rest.filter((item): item is string => typeof item === "string");
      return replace(match, ...groups);
    });
  }
  for (const custom of customPatterns) {
    output = output.replace(custom.text, (match) => (match ? "<redacted>" : match));
  }
  return output;
}

export function redactConfigContent(input: string): { content: string; redacted: boolean } {
  let redacted = false;
  const lines = input.split(/\r?\n/);
  const output = lines.map((line) => {
    if (CONFIG_SECRET_LINE.test(line)) {
      redacted = true;
      return line.replace(CONFIG_SECRET_LINE, "$1<redacted>");
    }
    const cleaned = redactText(line);
    if (cleaned !== line) redacted = true;
    return cleaned;
  });
  return { content: output.join("\n"), redacted };
}

export function redactUrlCredentials(input: string): string {
  return input.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]*):([^/\s@]+)@/gi, "$1<redacted>@");
}

export function redactHostValue(input: string): string {
  const hostname = process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? "";
  const username = process.env.USERNAME ?? process.env.USER ?? "";
  let output = input;
  if (username) {
    output = output.replace(new RegExp(escapeRegExp(username), "gi"), "<user>");
  }
  if (hostname) {
    output = output.replace(new RegExp(escapeRegExp(hostname), "gi"), "<host>");
  }
  return output;
}

export type RedactionLevel = "none" | "standard" | "strict";

export function redactPathForReport(input: string, level: RedactionLevel): string {
  if (level === "none") return input;
  let output = homeRelative(input);
  output = redactHostValue(output);
  if (level === "strict") {
    const normalized = output.replaceAll("\\", "/");
    const parts = normalized.split("/").filter(Boolean);
    if (parts.length > 2) {
      output = `<path>/.../${parts.slice(-1)[0]}`;
    }
  }
  return output;
}

export function redactSnapshot(snapshot: Snapshot, level: RedactionLevel): Snapshot {
  if (level === "none") return snapshot;
  const clone = structuredClone(snapshot) as Snapshot;
  clone.host.hostname = level === "strict" ? "<host>" : redactHostValue(clone.host.hostname);
  clone.host.username = level === "strict" ? "<user>" : redactHostValue(clone.host.username);
  if (clone.project) {
    clone.project.root = redactPathForReport(clone.project.root, level);
    if (clone.project.git?.remote) {
      clone.project.git.remote = redactUrlCredentials(clone.project.git.remote);
      if (level === "strict") clone.project.git.remote = "<remote>";
    }
    clone.project.envReferences = clone.project.envReferences.map((ref) => ({
      ...ref,
      file: redactPathForReport(ref.file, level),
    }));
    clone.project.configFiles = clone.project.configFiles.map((file) => ({
      ...file,
      path: redactPathForReport(file.path, level),
    }));
    clone.project.manifests = clone.project.manifests.map((file) => ({
      ...file,
      path: redactPathForReport(file.path, level),
    }));
    clone.project.lockfiles = clone.project.lockfiles.map((file) => ({
      ...file,
      path: redactPathForReport(file.path, level),
    }));
  }
  clone.configs = clone.configs.map((file) => ({
    ...file,
    path: redactPathForReport(file.path, level),
  }));
  clone.shell.profiles = clone.shell.profiles.map((profile) => ({
    ...profile,
    path: redactPathForReport(profile.path, level),
  }));
  clone.startup = clone.startup.map((item) => ({
    ...item,
    command: redactPathForReport(redactText(item.command), level),
  }));
  clone.listeners = clone.listeners.map((item) => ({
    ...item,
    processPath: item.processPath ? redactPathForReport(item.processPath, level) : undefined,
  }));
  clone.tasks = clone.tasks.map((item) => ({
    ...item,
    path: redactPathForReport(item.path, level),
  }));
  clone.services = clone.services.map((item) => ({
    ...item,
    pathName: item.pathName ? redactPathForReport(item.pathName, level) : undefined,
  }));
  clone.packages = clone.packages.map((item) => ({ ...item }));
  return clone;
}

export function assertNoSecrets(input: string, level: RedactionLevel): string[] {
  if (level === "none") return [];
  const findings: string[] = [];
  for (const { pattern } of VALUE_PATTERNS) {
    const matches = input.match(pattern);
    if (matches) findings.push(...matches.filter((match) => !match.includes("<redacted")).slice(0, 3));
  }
  return findings;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactCommandForDisplay(command: string): string {
  return redactText(command);
}

export function isProbablySensitivePath(input: string): boolean {
  const normalized = input.replaceAll("\\", "/").toLowerCase();
  return [
    "/.ssh/",
    "/.gnupg/",
    "/.aws/",
    "/.azure/",
    "/.kube/",
    "/.docker/config.json",
    "/cookies",
    "/login data",
    "/keychain",
    "/credentials",
  ].some((fragment) => normalized.includes(fragment));
}

export function isWindowsPath(input: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(input) || isWindows;
}
