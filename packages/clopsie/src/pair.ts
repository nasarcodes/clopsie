import { randomUUID } from "node:crypto";
import { hostname, homedir } from "node:os";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createLinkNode, defaultLinkStateDir, type LinkDevice } from "@clopsie/link-core";
import { SetupError } from "./setup.js";
import { VERSION } from "./version.js";

export interface PairOptions {
  host: string;
  port: number;
  code: string;
  fingerprint: string;
  stateDir?: string;
  sas?: string;
  timeoutMs: number;
}

interface StoredDeviceFile {
  version: 1;
  device: LinkDevice;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapPlatform(platform: NodeJS.Platform): LinkDevice["platform"] {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  if (platform === "linux") return "linux";
  return "unknown";
}

function parseStoredDevice(value: unknown): LinkDevice | null {
  if (!isRecord(value) || !isRecord(value.device)) return null;
  const device = value.device;
  if (
    typeof device.id !== "string" ||
    device.id.trim() === "" ||
    typeof device.name !== "string" ||
    device.name.trim() === "" ||
    typeof device.platform !== "string" ||
    typeof device.version !== "string"
  ) {
    return null;
  }
  if (!["android", "windows", "linux", "macos", "unknown"].includes(device.platform)) return null;
  return {
    id: device.id,
    name: device.name,
    platform: device.platform as LinkDevice["platform"],
    version: device.version,
  };
}

async function resolveDevice(stateDir: string, platform: NodeJS.Platform): Promise<LinkDevice> {
  const path = join(stateDir, "device.json");
  try {
    const raw = await readFile(path, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new SetupError(`Invalid Link device file at ${path}: not valid JSON; remove it or use another --state-dir.`);
    }
    const device = parseStoredDevice(parsed);
    if (!device) {
      throw new SetupError(`Invalid Link device file at ${path}: expected a device object; remove it or use another --state-dir.`);
    }
    return device;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const device: LinkDevice = {
    id: randomUUID(),
    name: hostname() || "clopsie-pc",
    platform: mapPlatform(platform),
    version: VERSION,
  };
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const stored: StoredDeviceFile = { version: 1, device };
  await writeFile(path, `${JSON.stringify(stored, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  return device;
}

function requiredValue(argv: readonly string[], index: number, flag: string): { value: string; nextIndex: number } {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new SetupError(`${flag} requires a value`);
  return { value, nextIndex: index + 1 };
}

export function parsePairArgs(argv: readonly string[]): PairOptions {
  const values: Record<string, string> = {};
  const allowed = new Set(["host", "port", "code", "fingerprint", "state-dir", "sas", "timeout-ms"]);
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index] as string;
    if (!raw.startsWith("--")) throw new SetupError(`unknown pair argument: ${raw}`);
    const inline = raw.includes("=");
    const flag = inline ? raw.slice(2, raw.indexOf("=")) : raw.slice(2);
    if (!allowed.has(flag)) throw new SetupError(`unknown pair option: --${flag}`);
    let value: string;
    if (inline) {
      value = raw.slice(raw.indexOf("=") + 1);
      if (value.length === 0) throw new SetupError(`--${flag} requires a value`);
    } else {
      const read = requiredValue(argv, index, `--${flag}`);
      value = read.value;
      index = read.nextIndex;
    }
    if (values[flag] !== undefined) throw new SetupError(`--${flag} was given more than once`);
    values[flag] = value;
  }
  for (const required of ["host", "code", "fingerprint"]) {
    if (!values[required] || values[required]?.trim() === "") throw new SetupError(`--${required} is required`);
  }
  const portRaw = values.port ?? "47923";
  if (!/^\d+$/.test(portRaw)) throw new SetupError("--port must be an integer between 1 and 65535");
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new SetupError("--port must be an integer between 1 and 65535");
  }
  const timeoutRaw = values["timeout-ms"] ?? "120000";
  if (!/^\d+$/.test(timeoutRaw)) throw new SetupError("--timeout-ms must be a positive integer");
  const timeoutMs = Number.parseInt(timeoutRaw, 10);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000) throw new SetupError("--timeout-ms must be at least 1000");
  return {
    host: (values.host as string).trim(),
    port,
    code: (values.code as string).trim(),
    fingerprint: (values.fingerprint as string).trim(),
    timeoutMs,
    ...(values["state-dir"] !== undefined ? { stateDir: values["state-dir"] } : {}),
    ...(values.sas !== undefined ? { sas: values.sas.trim() } : {}),
  };
}

export async function runPair(
  options: PairOptions,
  output: (text: string) => void = (text) => process.stdout.write(text),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  cwd: string = process.cwd(),
): Promise<void> {
  const stateDir = resolve(cwd, options.stateDir ?? env.CLOPSIE_LINK_STATE_DIR ?? defaultLinkStateDir());
  const device = await resolveDevice(stateDir, platform);
  const node = await createLinkNode({ device, stateDir, destinationDir: join(homedir(), "Clopsie", "incoming") });
  try {
    const record = await node.pairWithPeer({
      host: options.host,
      port: options.port,
      code: options.code,
      fingerprint: options.fingerprint,
      timeoutMs: options.timeoutMs,
      onSas: (sas) => {
        output(`SAS: ${sas}\nCompare this SAS with the one shown on the phone.\n`);
      },
      ...(options.sas !== undefined ? { expectedSas: options.sas } : {}),
    });
    output(`Paired with ${record.device.name} (${record.device.id})\nFingerprint: ${record.fingerprint}\n`);
  } finally {
    await node.close().catch(() => {});
  }
}

export function pairUsage(): string {
  return [
    "Usage: clopsie pair --host <ip> --code <code> --fingerprint <sha256> [options]",
    "",
    "Pairs this PC with a Clopsie phone over pinned TLS on the LAN, using the",
    "pairing code and certificate fingerprint shown in Clopsie -> Link.",
    "",
    "Options:",
    "  --host <ip>          Phone LAN address",
    "  --port <n>           Phone Link port (default: 47923)",
    "  --code <code>        One-time pairing code from the phone",
    "  --fingerprint <hex>  Phone certificate SHA-256 fingerprint shown on the phone",
    "  --sas <digits>       Check the SAS without an interactive prompt",
    "  --state-dir <dir>    Link state directory (default: ~/.clopsie/link)",
    "  --timeout-ms <ms>    Pairing timeout in ms (default: 120000)",
    "  --help, -h           Show this help",
  ].join("\n");
}
