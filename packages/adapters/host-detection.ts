import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Manifest } from "../core/model.ts";

type Host = Manifest["hosts"][number];
export interface LocalHostDetection {
  surface: "local-cli";
  status: "unchecked" | "detected" | "unavailable" | "unrecognized";
  version: string | null;
  trust: "unverified";
}

const run = promisify(execFile);

function inside(parent: string, file: string) {
  const rel = path.relative(parent, file);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

async function hostSearchPath(root: string) {
  const dirs = new Set<string>();
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const real = await fs.realpath(dir).catch(() => null);
    if (real && !inside(root, real) && !inside(root, dir)) dirs.add(real);
  }
  return [...dirs];
}

export async function findClient(host: Host, root: string, dirs: string[], platform = process.platform) {
  const names = platform === "win32" ? [host + ".exe", host + ".cmd"] : [host];
  for (const dir of dirs) {
    for (const name of names) {
      const real = await fs.realpath(path.join(dir, name)).catch(() => null);
      if (!real || inside(root, real) || !(await fs.stat(real)).isFile()) continue;
      try { await fs.access(real, constants.X_OK); return real; }
      catch { /* A later PATH entry can provide the client. */ }
    }
  }
  return null;
}

export async function detectLocalHost(root: string, host: Host, probe: boolean): Promise<LocalHostDetection> {
  const result: LocalHostDetection = {surface:"local-cli", status:"unchecked", version:null, trust:"unverified"};
  if (!probe) return result;
  root = await fs.realpath(root);
  const dirs = await hostSearchPath(root);
  const executable = await findClient(host, root, dirs);
  if (!executable) return {...result, status:"unavailable"};

  const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "repo-pattern-host-"));
  try {
    const env = {
      PATH: dirs.join(path.delimiter), HOME: home, USERPROFILE: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home,
      APPDATA: home, LOCALAPPDATA: home, TMPDIR: home, TEMP: home, TMP: home,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
      ...(process.platform === "win32" ? {SystemRoot:process.env.SystemRoot} : {}),
    };
    const options = {cwd:home, env, timeout:4000, maxBuffer:8192, windowsHide:true};
    const isCmd = process.platform === "win32" && path.extname(executable).toLowerCase() === ".cmd";
    // npm installs .cmd shims on Windows. Pass the resolved path as data, keeping shell syntax fixed.
    const {stdout} = isCmd
      ? await run(path.join(process.env.SystemRoot!, "System32", "cmd.exe"),
        ["/d", "/v:off", "/s", "/c", '""%REPO_PATTERN_HOST_SHIM%" --version"'],
        {...options, env:{...env, REPO_PATTERN_HOST_SHIM:executable}, windowsVerbatimArguments:true})
      : await run(executable, ["--version"], options);
    const pattern = host === "claude" ? /^(\d+\.\d+\.\d+(?:[-+][\w.-]+)?) \(Claude Code\)$/ : /^codex-cli (\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/;
    const version = pattern.exec(stdout.trim())?.[1];
    return version ? {...result, status:"detected", version} : {...result, status:"unrecognized"};
  } catch { return {...result, status:"unrecognized"}; }
  finally { await fs.rm(home, {recursive:true, force:true}); }
}
