import { createHash } from "node:crypto";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { statSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

export const REPO = "nasarcodes/clopsie";
const API_BASE = `https://api.github.com/repos/${REPO}`;
const USER_AGENT = "clopsie-setup-cli";
const RELEASE_TAG_PATTERN = /^clopsie-v/;

export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupError";
  }
}

export interface GitHubAsset {
  name: string;
  browser_download_url: string;
  size?: number;
}

export interface GitHubRelease {
  tag_name: string;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string | null;
  created_at?: string;
  assets?: GitHubAsset[];
}

export interface SetupOptions {
  version?: string;
  apkPath?: string;
  serial?: string;
  dryRun: boolean;
}

export interface SetupDeps {
  fetchFn?: typeof fetch;
  spawnSyncFn?: typeof spawnSync;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  cwd?: string;
  tmpRoot?: string;
}

export interface SetupResult {
  tag?: string;
  serial?: string;
  apkUrl?: string;
  checksumUrl?: string;
  mcpConfig: string;
}

type SpawnSyncLike = (
  command: string,
  args: readonly string[],
  options: { encoding: "utf8"; timeout: number },
) => SpawnSyncReturns<string>;

function asFetch(fetchFn: typeof fetch | undefined): typeof fetch {
  const value = fetchFn ?? globalThis.fetch;
  if (typeof value !== "function") throw new SetupError("Node.js fetch is unavailable; use Node 20 or newer.");
  return value;
}

function textWriter(fn: ((text: string) => void) | undefined): (text: string) => void {
  if (fn) return fn;
  return (text) => {
    process.stdout.write(text);
  };
}

export function parseSetupArgs(argv: readonly string[]): SetupOptions {
  const options: SetupOptions = { dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index] as string;
    const inline = raw.startsWith("--") && raw.includes("=");
    const flag = inline ? raw.slice(0, raw.indexOf("=")) : raw;
    const inlineValue = inline ? raw.slice(raw.indexOf("=") + 1) : undefined;
    const value = (): string => {
      if (inlineValue !== undefined) {
        if (inlineValue.length === 0) throw new SetupError(`${flag} requires a value`);
        return inlineValue;
      }
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new SetupError(`${flag} requires a value`);
      index += 1;
      return next;
    };
    switch (flag) {
      case "--version":
        if (options.version !== undefined) throw new SetupError("--version was given more than once");
        options.version = value();
        break;
      case "--apk":
        if (options.apkPath !== undefined) throw new SetupError("--apk was given more than once");
        options.apkPath = value();
        break;
      case "--serial":
        if (options.serial !== undefined) throw new SetupError("--serial was given more than once");
        options.serial = value();
        break;
      case "--dry-run":
        if (inlineValue !== undefined) throw new SetupError("--dry-run does not take a value");
        options.dryRun = true;
        break;
      default:
        throw new SetupError(`unknown setup option: ${raw}`);
    }
  }
  if (options.version !== undefined && options.apkPath !== undefined) {
    throw new SetupError("use either --version or --apk, not both");
  }
  if (options.serial !== undefined && options.serial.trim().length === 0) {
    throw new SetupError("--serial must not be empty");
  }
  return options;
}

export function normalizeReleaseTag(input: string): string {
  let raw = input.trim();
  if (/^clopsie-/i.test(raw)) raw = raw.slice("clopsie-".length);
  if (/^v/i.test(raw)) raw = raw.slice(1);
  if (raw.length === 0) {
    throw new SetupError("Invalid version value. Use a release tag such as clopsie-v0.1.0-dev.3.");
  }
  if (!/^[0-9A-Za-z._-]+$/.test(raw)) {
    throw new SetupError(
      `Invalid version value "${input}". Only letters, digits, dots, hyphens, and underscores are allowed.`,
    );
  }
  return `clopsie-v${raw}`;
}

export function selectLatestRelease(releases: readonly GitHubRelease[]): GitHubRelease {
  const candidates = releases.filter(
    (release) => release.draft !== true && typeof release.tag_name === "string" && RELEASE_TAG_PATTERN.test(release.tag_name),
  );
  if (candidates.length === 0) {
    throw new SetupError(
      `No published clopsie-v* release was found in ${REPO} yet. See https://github.com/${REPO}/releases, or pass --apk to install a local APK.`,
    );
  }
  candidates.sort((a, b) => {
    const left = Date.parse(a.published_at ?? a.created_at ?? "");
    const right = Date.parse(b.published_at ?? b.created_at ?? "");
    return (Number.isFinite(right) ? right : 0) - (Number.isFinite(left) ? left : 0);
  });
  return candidates[0] as GitHubRelease;
}

function validateAsset(asset: GitHubAsset, tag: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(asset.name)) {
    throw new SetupError(`Release ${tag} has an unexpected asset name "${asset.name}". Refusing to download it.`);
  }
  if (!/^https:\/\/github\.com\//.test(asset.browser_download_url)) {
    throw new SetupError(`Release ${tag} has an unexpected download URL for ${asset.name}. Refusing to download it.`);
  }
}

export function selectReleaseAssets(release: GitHubRelease): {
  tag: string;
  apk: GitHubAsset;
  checksum: GitHubAsset;
} {
  const tag = release.tag_name;
  const assets = release.assets ?? [];
  const apks = assets.filter((asset) => /^clopsie-android-[A-Za-z0-9._-]+\.apk$/.test(asset.name));
  if (apks.length === 0) {
    throw new SetupError(`Release ${tag} has no clopsie-android-*.apk asset. See https://github.com/${REPO}/releases/tag/${tag}.`);
  }
  if (apks.length > 1) {
    throw new SetupError(
      `Release ${tag} has more than one Android APK asset (${apks.map((asset) => asset.name).join(", ")}). Refusing to guess which one to install. Use --apk to pick a local APK.`,
    );
  }
  const apk = apks[0] as GitHubAsset;
  const checksumName = `${apk.name}.sha256`;
  const checksum = assets.find((asset) => asset.name === checksumName);
  if (checksum === undefined) {
    throw new SetupError(`Release ${tag} is missing the checksum asset ${checksumName}. Refusing to install an APK that cannot be verified.`);
  }
  validateAsset(apk, tag);
  validateAsset(checksum, tag);
  return { tag, apk, checksum };
}

export function parseChecksum(content: string, source: string): string {
  const match = /^\s*([0-9a-fA-F]{64})\b/m.exec(content);
  if (!match) {
    throw new SetupError(`Checksum file ${source} is malformed: expected a 64-character SHA-256 hex value.`);
  }
  return (match[1] as string).toLowerCase();
}

export async function sha256File(path: string): Promise<string> {
  const data = await readFile(path);
  return createHash("sha256").update(data).digest("hex");
}

async function fetchGitHubJson<T>(url: string, fetchFn: typeof fetch): Promise<T> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": USER_AGENT,
      },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new SetupError(`Could not reach GitHub (${REPO}). Check your network or proxy. Details: ${errorText(error)}`);
  }
  if (!response.ok) {
    throw new SetupError(`GitHub request failed (${response.status}) for ${url}.`);
  }
  return (await response.json()) as T;
}

async function fetchRelease(options: SetupOptions, fetchFn: typeof fetch): Promise<GitHubRelease> {
  if (options.version !== undefined) {
    const tag = normalizeReleaseTag(options.version);
    try {
      return await fetchGitHubJson<GitHubRelease>(`${API_BASE}/releases/tags/${encodeURIComponent(tag)}`, fetchFn);
    } catch (error) {
      throw new SetupError(
        `Could not find GitHub Release "${tag}" in ${REPO}. Check the tag at https://github.com/${REPO}/releases. Details: ${errorText(error)}`,
      );
    }
  }
  try {
    const releases = await fetchGitHubJson<GitHubRelease[]>(`${API_BASE}/releases?per_page=100`, fetchFn);
    return selectLatestRelease(Array.isArray(releases) ? releases : []);
  } catch (error) {
    if (error instanceof SetupError) throw error;
    throw new SetupError(`Could not list releases from GitHub (${REPO}). Check your network or proxy. Details: ${errorText(error)}`);
  }
}

async function downloadAsset(asset: GitHubAsset, destination: string, fetchFn: typeof fetch): Promise<void> {
  let response: Response;
  try {
    response = await fetchFn(asset.browser_download_url, {
      headers: { Accept: "application/octet-stream", "User-Agent": USER_AGENT },
      redirect: "follow",
      signal: AbortSignal.timeout(300_000),
    });
  } catch (error) {
    throw new SetupError(`Download failed for ${asset.name}: ${errorText(error)}`);
  }
  if (!response.ok) {
    throw new SetupError(`Download failed for ${asset.name}: HTTP ${response.status}`);
  }
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length === 0) throw new SetupError(`Downloaded file ${asset.name} is empty.`);
  await writeFile(destination, data);
}

export function parseAdbDevices(output: string): Array<{ serial: string; state: string }> {
  const devices: Array<{ serial: string; state: string }> = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) continue;
    const parts = line.split(/\s+/);
    if (parts.length >= 2 && parts[0] && parts[1]) devices.push({ serial: parts[0], state: parts[1] });
  }
  return devices;
}

export function chooseDevice(
  devices: readonly { serial: string; state: string }[],
  requestedSerial?: string,
): string {
  if (requestedSerial !== undefined) {
    const device = devices.find((entry) => entry.serial === requestedSerial);
    if (!device) {
      const connected = devices.map((entry) => entry.serial);
      const suffix = connected.length === 0 ? "no devices are connected" : `connected: ${connected.join(", ")}`;
      throw new SetupError(`Device ${requestedSerial} was not found (${suffix}).`);
    }
    if (device.state !== "device") {
      throw new SetupError(`Device ${requestedSerial} is ${device.state}. Unlock it, accept the USB debugging prompt, then retry.`);
    }
    return device.serial;
  }
  const authorized = devices.filter((entry) => entry.state === "device");
  if (authorized.length === 0) {
    const blocked = devices.filter((entry) => entry.state !== "device");
    if (blocked.length > 0) {
      throw new SetupError(
        `No authorized device found (${blocked.map((entry) => `${entry.serial}: ${entry.state}`).join(", ")}). Unlock the phone and accept the USB debugging prompt.`,
      );
    }
    throw new SetupError("No Android device found. Connect a phone with USB debugging enabled, then retry.");
  }
  if (authorized.length > 1) {
    throw new SetupError(
      `More than one device is connected (${authorized.map((entry) => entry.serial).join(", ")}). Pass --serial <serial>.`,
    );
  }
  return (authorized[0] as { serial: string }).serial;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function findAdb(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const exe = platform === "win32" ? "adb.exe" : "adb";
  const candidates: string[] = [];
  for (const root of [env.ANDROID_HOME, env.ANDROID_SDK_ROOT]) {
    if (root && root.trim().length > 0) candidates.push(join(root, "platform-tools", exe));
  }
  const home = homedir();
  if (platform === "win32") {
    if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, "Android", "Sdk", "platform-tools", exe));
  } else if (platform === "darwin") {
    candidates.push(join(home, "Library", "Android", "sdk", "platform-tools", exe));
  } else {
    candidates.push(join(home, "Android", "Sdk", "platform-tools", exe), join(home, "Android", "sdk", "platform-tools", exe));
  }
  const pathVar = env.PATH ?? env.Path ?? "";
  for (const directory of pathVar.split(delimiter)) {
    if (directory.trim().length > 0) candidates.push(join(directory, exe));
  }
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  throw new SetupError(
    "adb was not found. Install Android SDK platform-tools (https://developer.android.com/tools/releases/platform-tools), add its folder to PATH, then reopen the terminal.",
  );
}

function adbRun(
  adbPath: string,
  args: readonly string[],
  spawnSyncFn: SpawnSyncLike,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSyncFn(adbPath, args, { encoding: "utf8", timeout: 300_000 });
  if (result.error) throw new SetupError(`Could not run adb: ${result.error.message}`);
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function mcpConfig(): string {
  return JSON.stringify(
    {
      mcpServers: {
        clopsie: {
          command: "npx",
          args: ["-y", "clopsie", "mcp"],
        },
      },
    },
    null,
    2,
  );
}

export async function runSetup(options: SetupOptions, deps: SetupDeps = {}): Promise<SetupResult> {
  const fetchFn = asFetch(deps.fetchFn);
  const spawnSyncFn = (deps.spawnSyncFn ?? spawnSync) as SpawnSyncLike;
  const write = textWriter(deps.stdout);
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const cwd = deps.cwd ?? process.cwd();
  const config = mcpConfig();

  let tag: string | undefined;
  let release: GitHubRelease | undefined;
  let assets: { apk: GitHubAsset; checksum: GitHubAsset } | undefined;
  if (options.apkPath === undefined) {
    release = await fetchRelease(options, fetchFn);
    const selected = selectReleaseAssets(release);
    tag = selected.tag;
    assets = { apk: selected.apk, checksum: selected.checksum };
  }

  let localApk: string | undefined;
  let localChecksum: string | undefined;
  if (options.apkPath !== undefined) {
    localApk = resolve(cwd, options.apkPath);
    if (!isFile(localApk)) throw new SetupError(`APK not found: ${localApk}`);
    localChecksum = `${localApk}.sha256`;
    if (!isFile(localChecksum)) {
      throw new SetupError(
        `Checksum file not found next to the APK: ${localChecksum}. Put the matching .sha256 file there, or omit --apk to download and verify the release.`,
      );
    }
  }

  let adbPath: string;
  let serial: string;
  try {
    adbPath = findAdb(env, platform);
    const devices = adbRun(adbPath, ["devices"], spawnSyncFn);
    if (devices.status !== 0) {
      throw new SetupError(`adb devices failed (exit code ${devices.status}): ${(devices.stderr || devices.stdout).trim()}`);
    }
    serial = chooseDevice(parseAdbDevices(devices.stdout), options.serial);
  } catch (error) {
    if (options.dryRun) throw error;
    throw error;
  }

  if (options.dryRun) {
    write(`[clopsie] Dry run; nothing will be downloaded or installed.\n`);
    if (tag !== undefined) write(`[clopsie] Release: ${tag}\n`);
    if (assets !== undefined) {
      write(`[clopsie] APK: ${assets.apk.browser_download_url}\n`);
      write(`[clopsie] Checksum: ${assets.checksum.browser_download_url}\n`);
    }
    if (localApk !== undefined) {
      const expected = parseChecksum(await readFile(localChecksum as string, "utf8"), localChecksum as string);
      const actual = await sha256File(localApk);
      if (actual !== expected) throw new SetupError(`SHA-256 mismatch for ${localApk}: expected ${expected}, got ${actual}. Refusing to install.`);
      write(`[clopsie] Local APK: ${localApk} (checksum verified)\n`);
    }
    write(`[clopsie] adb: ${adbPath}\n`);
    write(`[clopsie] Device: ${serial}\n`);
    write(`[clopsie] Command: ${adbPath} -s ${serial} install -r <apk>\n`);
    write(`[clopsie] MCP config:\n${config}\n`);
    return { ...(tag !== undefined ? { tag } : {}), serial, ...(assets ? { apkUrl: assets.apk.browser_download_url, checksumUrl: assets.checksum.browser_download_url } : {}), mcpConfig: config };
  }

  const tempRoot = deps.tmpRoot ?? tmpdir();
  let tempDir: string | undefined;
  try {
    let installPath: string;
    if (localApk !== undefined) {
      installPath = localApk;
      const expected = parseChecksum(await readFile(localChecksum as string, "utf8"), localChecksum as string);
      const actual = await sha256File(installPath);
      if (actual !== expected) {
        throw new SetupError(`SHA-256 mismatch for ${installPath}: expected ${expected}, got ${actual}. Refusing to install.`);
      }
      write(`[clopsie] Verified SHA-256: ${actual}\n`);
    } else {
      if (!assets || !tag) throw new SetupError("internal error: release assets were not resolved");
      tempDir = await mkdtemp(join(tempRoot, "clopsie-setup-"));
      await chmod(tempDir, 0o700).catch(() => {});
      installPath = join(tempDir, assets.apk.name);
      const checksumPath = join(tempDir, assets.checksum.name);
      write(`[clopsie] Downloading ${tag}: ${assets.apk.name}\n`);
      await downloadAsset(assets.apk, installPath, fetchFn);
      await downloadAsset(assets.checksum, checksumPath, fetchFn);
      const expected = parseChecksum(await readFile(checksumPath, "utf8"), assets.checksum.name);
      const actual = await sha256File(installPath);
      if (actual !== expected) {
        throw new SetupError(`SHA-256 mismatch for ${assets.apk.name}: expected ${expected}, got ${actual}. Refusing to install.`);
      }
      write(`[clopsie] Verified SHA-256: ${actual}\n`);
    }

    write(`[clopsie] Installing on ${serial}...\n`);
    const install = adbRun(adbPath, ["-s", serial, "install", "-r", installPath], spawnSyncFn);
    const combined = `${install.stdout}\n${install.stderr}`;
    if (install.stdout.trim().length > 0) write(install.stdout.endsWith("\n") ? install.stdout : `${install.stdout}\n`);
    if (install.status !== 0) {
      const hints: string[] = [];
      if (/UPDATE_INCOMPATIBLE|signatures do not match|signature/i.test(combined)) {
        hints.push(
          `If clopsie-v0.1.0-dev.2 or earlier debug-signed builds are installed, uninstall once (this deletes app data), then rerun: adb -s ${serial} uninstall org.clopsie.app`,
        );
      }
      if (/USER_RESTRICTED/i.test(combined)) {
        hints.push("Enable USB debugging and Install via USB in Developer options, accept the phone prompt, then retry.");
      }
      throw new SetupError(
        `adb install failed (exit code ${install.status}): ${(install.stderr || install.stdout).trim()}${hints.length > 0 ? `\nHint: ${hints.join(" ")}` : ""}`,
      );
    }
    write(`[clopsie] Installed Clopsie on ${serial}.\n`);
    write(`\nNext steps on the phone:\n`);
    write(`  1. Open Clopsie -> Settings -> Agent Bridge, read and acknowledge the misuse disclaimer, then enable Agent Bridge.\n`);
    write(`  2. Enable the Clopsie interaction capture accessibility service.\n`);
    write(`  3. In Clopsie -> Link, start Link service and create a pairing code. Note the phone certificate fingerprint.\n`);
    write(`\nPair this PC from a terminal:\n`);
    write(`  npx -y clopsie pair --host <phone-lan-ip> --port 47923 --code <pairing-code> --fingerprint <phone-fingerprint>\n`);
    write(`\nThen choose the phone's paired PC and allow remote control in Clopsie -> Settings -> Agent Bridge.\n`);
    write(`\nMCP server config (add to your MCP client):\n${config}\n`);
    return { ...(tag !== undefined ? { tag } : {}), serial, ...(assets ? { apkUrl: assets.apk.browser_download_url, checksumUrl: assets.checksum.browser_download_url } : {}), mcpConfig: config };
  } finally {
    if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function setupUsage(): string {
  return [
    "Usage: clopsie setup [options]",
    "",
    "Downloads the latest Clopsie developer-preview APK from GitHub Releases, verifies",
    "its SHA-256 checksum, finds adb and a connected device, and installs the APK.",
    "It does not print or store secrets.",
    "",
    "Options:",
    "  --version <tag|version>  Install a specific clopsie-v* release tag (default: latest)",
    "  --apk <path>             Install a local APK with a matching <path>.sha256 file",
    "  --serial <serial>        Target one adb device when several are connected",
    "  --dry-run                Show the release, checksum URL, adb and device without installing",
    "  --help, -h               Show this help",
  ].join("\n");
}
