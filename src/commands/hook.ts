import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import { printJson, withContext } from "../cli/context.js";
import { runProcess } from "../core/exec.js";
import { isWindows } from "../core/util.js";

type Shell = "pwsh" | "powershell" | "bash" | "zsh";

const START = "# >>> envidence hook >>>";
const END = "# <<< envidence hook <<<";
const MARKERS = [
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "composer.json",
  "Gemfile",
];

export function hookBlock(shell: Shell): string {
  if (shell === "pwsh" || shell === "powershell") {
    const files = MARKERS.map((file) => `'${file}'`).join(", ");
    return `${START}
# Saves a quick Envidence snapshot when you cd into a project. Envidence itself
# waits an hour between saves per folder and only keeps a save if something changed.
# Remove it with: evd hook uninstall
function global:__envidence_hook {
  if ($PWD.Path -eq $global:__envidence_last) { return }
  $global:__envidence_last = $PWD.Path
  foreach ($f in @(${files})) {
    if (Test-Path -LiteralPath $f) {
      if ($IsWindows -or $env:OS -eq 'Windows_NT') {
        Start-Process -FilePath 'evd' -ArgumentList 'save', '--auto', '--quiet' -WindowStyle Hidden -ErrorAction SilentlyContinue
      } else {
        Start-Process -FilePath 'evd' -ArgumentList 'save', '--auto', '--quiet' -RedirectStandardOutput '/dev/null' -ErrorAction SilentlyContinue
      }
      break
    }
  }
}
if (-not $global:__envidence_prompt) {
  $global:__envidence_prompt = $function:prompt
  function global:prompt { __envidence_hook; & $global:__envidence_prompt }
}
${END}
`;
  }
  const checks = MARKERS.map((file) => `[ -e "${file}" ]`).join(" || ");
  const body = `__envidence_hook() {
  [ "$PWD" = "\${__ENVIDENCE_LAST:-}" ] && return
  __ENVIDENCE_LAST="$PWD"
  if ${checks}; then
    (evd save --auto --quiet >/dev/null 2>&1 &)
  fi
}`;
  if (shell === "zsh") {
    return `${START}
# Saves a quick Envidence snapshot when you cd into a project. Remove: evd hook uninstall
${body}
autoload -Uz add-zsh-hook
add-zsh-hook chpwd __envidence_hook
${END}
`;
  }
  return `${START}
# Saves a quick Envidence snapshot when you cd into a project. Remove: evd hook uninstall
${body}
case ";\${PROMPT_COMMAND:-};" in
  *";__envidence_hook;"*) ;;
  *) PROMPT_COMMAND="__envidence_hook\${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;
esac
${END}
`;
}

function detectShell(): Shell {
  if (isWindows) {
    return (process.env.PSModulePath ?? "").toLowerCase().includes("\\powershell\\7") ? "pwsh" : "powershell";
  }
  const name = path.basename(process.env.SHELL ?? "bash");
  if (name === "zsh") return "zsh";
  if (name === "pwsh") return "pwsh";
  return "bash";
}

async function profilePath(shell: Shell): Promise<string> {
  if (shell === "bash") return path.join(os.homedir(), ".bashrc");
  if (shell === "zsh") return path.join(process.env.ZDOTDIR ?? os.homedir(), ".zshrc");
  const exe = shell === "pwsh" ? "pwsh" : "powershell.exe";
  const result = await runProcess(
    exe,
    ["-NoProfile", "-NoLogo", "-Command", "$PROFILE.CurrentUserAllHosts"],
    {
      timeoutMs: 10_000,
    },
  );
  const file = result.stdout.trim().split(/\r?\n/).pop()?.trim();
  if (result.code !== 0 || !file)
    throw new Error(`Could not ask ${exe} for its profile path. Pass --file instead.`);
  return file;
}

/** Removes an existing hook block, leaving the rest of the file exactly as it was. */
export function withoutHook(text: string): string {
  const start = text.indexOf(START);
  if (start === -1) return text;
  const end = text.indexOf(END, start);
  if (end === -1) return text;
  let after = end + END.length;
  if (text[after] === "\r") after += 1;
  if (text[after] === "\n") after += 1;
  return text.slice(0, start) + text.slice(after);
}

type HookOptions = { shell?: Shell; file?: string };

export function registerHook(program: Command): void {
  const hook = program
    .command("hook")
    .description("Optional shell hook that saves a quick snapshot when you cd into a project");

  const resolve = async (options: HookOptions) => {
    const shell = options.shell ?? detectShell();
    if (!["pwsh", "powershell", "bash", "zsh"].includes(shell)) {
      throw new Error(`Unsupported shell "${shell}". Use pwsh, powershell, bash or zsh.`);
    }
    return { shell, file: options.file ? path.resolve(options.file) : await profilePath(shell) };
  };

  hook
    .command("print")
    .description("Print the hook for your shell without installing it")
    .option("--shell <shell>", "pwsh, powershell, bash or zsh (default: detected)")
    .action((options: HookOptions) => {
      process.stdout.write(hookBlock(options.shell ?? detectShell()));
    });

  hook
    .command("install")
    .description("Add the hook to your shell profile (a backup is written first)")
    .option("--shell <shell>", "pwsh, powershell, bash or zsh (default: detected)")
    .option("--file <path>", "profile file to edit (default: the shell's own profile)")
    .action(async (options: HookOptions, command: Command) => {
      await withContext(command, async (context) => {
        const { shell, file } = await resolve(options);
        const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
        if (existing) copyFileSync(file, `${file}.envidence-backup`);
        else mkdirSync(path.dirname(file), { recursive: true });
        const base = withoutHook(existing);
        const separator = base.length === 0 || base.endsWith("\n") ? "" : "\n";
        writeFileSync(file, `${base}${separator}${hookBlock(shell)}`, "utf8");
        if (context.json) return printJson({ installed: true, shell, file });
        context.logger.success(`Added the hook to ${file}`);
        if (existing) context.logger.raw(pc.dim(`  Backup: ${file}.envidence-backup`));
        context.logger.raw(pc.dim("  Open a new terminal for it to take effect."));
      });
    });

  hook
    .command("uninstall")
    .description("Remove the hook from your shell profile")
    .option("--shell <shell>", "pwsh, powershell, bash or zsh (default: detected)")
    .option("--file <path>", "profile file to edit")
    .action(async (options: HookOptions, command: Command) => {
      await withContext(command, async (context) => {
        const { file } = await resolve(options);
        const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
        const cleaned = withoutHook(existing);
        if (cleaned === existing) {
          if (context.json) return printJson({ removed: false, file });
          context.logger.info(`No Envidence hook found in ${file}.`);
          return;
        }
        writeFileSync(file, cleaned, "utf8");
        if (context.json) return printJson({ removed: true, file });
        context.logger.success(`Removed the hook from ${file}`);
      });
    });
}
