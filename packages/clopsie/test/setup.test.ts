import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnSyncReturns } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  chooseDevice,
  findAdb,
  normalizeReleaseTag,
  parseAdbDevices,
  parseChecksum,
  parseSetupArgs,
  runSetup,
  selectLatestRelease,
  selectReleaseAssets,
  SetupError,
  sha256File,
  type GitHubRelease,
} from "../src/setup.js";
import { parsePairArgs } from "../src/pair.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "clopsie-setup-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function release(overrides: Partial<GitHubRelease> = {}): GitHubRelease {
  const apkName = "clopsie-android-0.1.0-release.apk";
  return {
    tag_name: "clopsie-v0.1.0-dev.3",
    draft: false,
    published_at: "2026-12-26T05:20:50Z",
    assets: [
      {
        name: apkName,
        browser_download_url: `https://github.com/nasarcodes/clopsie/releases/download/v3/${apkName}`,
      },
      {
        name: `${apkName}.sha256`,
        browser_download_url: `https://github.com/nasarcodes/clopsie/releases/download/v3/${apkName}.sha256`,
      },
    ],
    ...overrides,
  };
}

function spawnResult(overrides: Partial<SpawnSyncReturns<string>> = {}): SpawnSyncReturns<string> {
  return {
    pid: 1,
    output: [null, "", ""],
    stdout: "",
    stderr: "",
    status: 0,
    signal: null,
    error: undefined,
    ...overrides,
  } as SpawnSyncReturns<string>;
}

async function fakeAdbEnv(): Promise<{ env: NodeJS.ProcessEnv; root: string }> {
  const root = await makeTempDir();
  const dir = join(root, "platform-tools");
  await writeFile(join(root, "placeholder"), "");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  const adb = join(dir, process.platform === "win32" ? "adb.exe" : "adb");
  await writeFile(adb, "");
  if (process.platform !== "win32") await chmod(adb, 0o755);
  return { env: { ANDROID_HOME: root, PATH: "" }, root };
}

describe("setup arguments and release selection", () => {
  it("normalizes release tags", () => {
    expect(normalizeReleaseTag("clopsie-v0.1.0-dev.3")).toBe("clopsie-v0.1.0-dev.3");
    expect(normalizeReleaseTag("v0.1.0-dev.3")).toBe("clopsie-v0.1.0-dev.3");
    expect(normalizeReleaseTag(" 0.1.0-dev.3 ")).toBe("clopsie-v0.1.0-dev.3");
    expect(() => normalizeReleaseTag("")).toThrow(SetupError);
    expect(() => normalizeReleaseTag("bad/version")).toThrow(SetupError);
  });

  it("parses setup options and rejects conflicting modes", () => {
    expect(parseSetupArgs(["--version", "dev.3", "--serial", "SER", "--dry-run"])).toEqual({
      version: "dev.3",
      serial: "SER",
      dryRun: true,
    });
    expect(parseSetupArgs(["--apk=local.apk"])).toEqual({ apkPath: "local.apk", dryRun: false });
    expect(() => parseSetupArgs(["--version", "dev.3", "--apk", "local.apk"])).toThrow(SetupError);
    expect(() => parseSetupArgs(["--bogus"])).toThrow(SetupError);
    expect(() => parseSetupArgs(["--version"])).toThrow(SetupError);
  });

  it("picks the newest published clopsie-v* release and skips drafts", () => {
    const picked = selectLatestRelease([
      release({ tag_name: "clopsie-v0.1.0-dev.2", published_at: "2026-12-24T12:00:00Z" }),
      release({ tag_name: "clopsie-v0.1.0-dev.3", published_at: "2026-12-26T05:20:50Z" }),
      release({ tag_name: "clopsie-v9.9.9", draft: true, published_at: "2027-01-01T00:00:00Z" }),
      release({ tag_name: "other-v1.0.0", published_at: "2027-01-01T00:00:00Z" }),
    ]);
    expect(picked.tag_name).toBe("clopsie-v0.1.0-dev.3");
    expect(() => selectLatestRelease([release({ tag_name: "other-v1" })])).toThrow(SetupError);
  });

  it("requires one APK and its checksum with safe asset URLs", () => {
    const selected = selectReleaseAssets(release());
    expect(selected.apk.name).toBe("clopsie-android-0.1.0-release.apk");
    expect(selected.checksum.name).toBe("clopsie-android-0.1.0-release.apk.sha256");

    const base = release();
    const badUrl = release({
      assets: [
        { name: "clopsie-android-0.1.0-release.apk", browser_download_url: "https://evil.example/a.apk" },
        { name: "clopsie-android-0.1.0-release.apk.sha256", browser_download_url: "https://github.com/a.sha256" },
      ],
    });
    expect(() => selectReleaseAssets(badUrl)).toThrow(/download URL/);
    expect(() => selectReleaseAssets(release({ assets: base.assets?.slice(0, 1) }))).toThrow(/checksum/);
    const multiple = release();
    expect(() =>
      selectReleaseAssets(
        release({
          assets: [
            ...(multiple.assets ?? []),
            { name: "clopsie-android-0.1.0-debug.apk", browser_download_url: "https://github.com/x.apk" },
          ],
        }),
      ),
    ).toThrow(/more than one/);
  });

  it("parses checksums strictly", () => {
    const hash = "a".repeat(64);
    expect(parseChecksum(`${hash}  file.apk\n`, "file.sha256")).toBe(hash);
    expect(() => parseChecksum("not a hash", "file.sha256")).toThrow(SetupError);
  });
});

describe("adb device selection", () => {
  it("parses authorized and unauthorized devices", () => {
    const devices = parseAdbDevices(
      "List of devices attached\nSER123\tdevice\nSER456\tunauthorized\n192.168.1.50:5555\tdevice product:a03\n\n",
    );
    expect(devices).toEqual([
      { serial: "SER123", state: "device" },
      { serial: "SER456", state: "unauthorized" },
      { serial: "192.168.1.50:5555", state: "device" },
    ]);
  });

  it("selects one device, honors --serial, and fails clearly on multiple", () => {
    expect(chooseDevice([{ serial: "SER1", state: "device" }])).toBe("SER1");
    expect(
      chooseDevice(
        [
          { serial: "SER1", state: "device" },
          { serial: "SER2", state: "device" },
        ],
        "SER2",
      ),
    ).toBe("SER2");
    expect(() =>
      chooseDevice([
        { serial: "SER1", state: "device" },
        { serial: "SER2", state: "device" },
      ]),
    ).toThrow(/--serial/);
    expect(() => chooseDevice([{ serial: "SER1", state: "unauthorized" }])).toThrow(/unauthorized/);
    expect(() => chooseDevice([])).toThrow(/No Android device/);
  });

  it("finds adb from ANDROID_HOME", async () => {
    const { env } = await fakeAdbEnv();
    expect(findAdb(env, process.platform)).toContain("adb");
    expect(() => findAdb({ PATH: "" }, process.platform)).toThrow(SetupError);
  });
});

describe("runSetup", () => {
  it("dry-run resolves release and device without downloading or installing", async () => {
    const { env } = await fakeAdbEnv();
    let fetchCalls = 0;
    const output: string[] = [];
    const result = await runSetup(
      { dryRun: true },
      {
        env,
        platform: process.platform,
        fetchFn: (async (input: string | URL | Request) => {
          fetchCalls += 1;
          expect(String(input)).toContain("/releases?per_page=100");
          return new Response(JSON.stringify([release()]), { status: 200 });
        }) as typeof fetch,
        spawnSyncFn: ((_command: string, args: readonly string[]) => {
          expect(args).toEqual(["devices"]);
          return spawnResult({ stdout: "List of devices attached\nSER123\tdevice\n" });
        }) as unknown as typeof import("node:child_process").spawnSync,
        stdout: (text) => output.push(text),
      },
    );
    expect(fetchCalls).toBe(1);
    expect(result.tag).toBe("clopsie-v0.1.0-dev.3");
    expect(result.serial).toBe("SER123");
    expect(output.join("")).toContain("Dry run");
    expect(output.join("")).toContain("clopsie-android-0.1.0-release.apk");
    expect(output.join("")).toContain('"command": "npx"');
  });

  it("verifies a local APK checksum and installs with -r", async () => {
    const { env, root } = await fakeAdbEnv();
    const apk = join(root, "local.apk");
    await writeFile(apk, "fake apk bytes");
    const hash = await sha256File(apk);
    await writeFile(`${apk}.sha256`, `${hash}  local.apk\n`);
    const calls: string[][] = [];
    const output: string[] = [];
    const result = await runSetup(
      { apkPath: apk, dryRun: false },
      {
        env,
        platform: process.platform,
        fetchFn: (async () => {
          throw new Error("network must not be called for --apk");
        }) as typeof fetch,
        spawnSyncFn: ((_command: string, args: readonly string[]) => {
          calls.push([...args]);
          if (args[0] === "devices") {
            return spawnResult({ stdout: "List of devices attached\nSER123\tdevice\n" });
          }
          return spawnResult({ stdout: "Performing Streamed Install\nSuccess\n" });
        }) as unknown as typeof import("node:child_process").spawnSync,
        stdout: (text) => output.push(text),
      },
    );
    expect(calls[1]).toEqual(["-s", "SER123", "install", "-r", apk]);
    expect(result.serial).toBe("SER123");
    expect(output.join("")).toContain("Installed Clopsie on SER123.");
    expect(output.join("")).toContain("clopsie pair");
  });

  it("fails closed on a local APK checksum mismatch", async () => {
    const { env, root } = await fakeAdbEnv();
    const apk = join(root, "local.apk");
    await writeFile(apk, "fake apk bytes");
    await writeFile(`${apk}.sha256`, `${"b".repeat(64)}  local.apk\n`);
    await expect(
      runSetup(
        { apkPath: apk, dryRun: false },
        {
          env,
          platform: process.platform,
          spawnSyncFn: (() =>
            spawnResult({ stdout: "List of devices attached\nSER123\tdevice\n" })) as unknown as typeof import("node:child_process").spawnSync,
          stdout: () => {},
        },
      ),
    ).rejects.toThrow(/SHA-256 mismatch/);
  });

  it("reports a useful hint when adb install hits a signature mismatch", async () => {
    const { env, root } = await fakeAdbEnv();
    const apk = join(root, "local.apk");
    await writeFile(apk, "fake apk bytes");
    const hash = await sha256File(apk);
    await writeFile(`${apk}.sha256`, `${hash}  local.apk\n`);
    await expect(
      runSetup(
        { apkPath: apk, dryRun: false, serial: "SER123" },
        {
          env,
          platform: process.platform,
          spawnSyncFn: ((_command: string, args: readonly string[]) => {
            if (args[0] === "devices") return spawnResult({ stdout: "List of devices attached\nSER123\tdevice\n" });
            return spawnResult({
              status: 1,
              stderr: "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Package org.clopsie.app signatures do not match]",
            });
          }) as unknown as typeof import("node:child_process").spawnSync,
          stdout: () => {},
        },
      ),
    ).rejects.toThrow(/uninstall org\.clopsie\.app/);
  });
});

describe("pair arguments", () => {
  it("parses required pairing options and defaults", () => {
    const options = parsePairArgs([
      "--host",
      "192.168.1.2",
      "--code",
      "123456",
      "--fingerprint",
      "a".repeat(64),
      "--state-dir",
      "tmp/link",
    ]);
    expect(options).toEqual({
      host: "192.168.1.2",
      port: 47923,
      code: "123456",
      fingerprint: "a".repeat(64),
      stateDir: "tmp/link",
      timeoutMs: 120000,
    });
    expect(() => parsePairArgs(["--host", "1.2.3.4"])).toThrow(/--code is required/);
    expect(() => parsePairArgs(["--host", "1.2.3.4", "--code", "1", "--fingerprint", "a".repeat(64), "--port", "70000"])).toThrow(/port/);
  });
});
