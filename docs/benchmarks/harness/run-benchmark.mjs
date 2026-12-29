#!/usr/bin/env node
/**
 * Phone-run benchmark harness for the committed flows in
 * docs/benchmarks/phone-run-flows.
 *
 * Tools and protocols:
 * - phone-run: the real merged MCP server (packages/agent-bridge/dist/mcp-server.js)
 *   in the full profile, one phone_run call per task (cold process not applicable;
 *   the MCP server and bridge session stay alive).
 * - maestro cold: one `maestro test <flow>` CLI invocation per task (JVM and
 *   driver cold start are inside the timing).
 * - maestro warm: one long-lived `maestro mcp` process; each task is one `run`
 *   tool call (process warm; one unmeasured warm-up flow first).
 * - agent-device cold: the core CLI per step (`open`, `press --settle`, `wait
 *   text`, `wait absent`, `close`), one Node process per step.
 * - agent-device warm: one long-lived `agent-device mcp` process; each task is
 *   the same per-step calls over that warm process (one unmeasured warm-up flow
 *   first).
 *
 * Reset between tasks (not counted in task time): clear Calculator data
 * (pm clear) or force-stop the other apps, wake display 0, press Home on
 * display 0, wait 1300 ms. Any failed assertion or tool call fails the harness.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  McpStdioClient,
  flowToAgentDeviceCli,
  flowToAgentDeviceMcp,
  parseFlow,
  summarize,
  toolText,
} from "./lib.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function parseArgs(argv) {
  const options = {
    device: process.env.CLOPSIE_BENCH_DEVICE ?? "",
    runs: 3,
    tools: ["phone-run", "maestro", "agent-device"],
    modes: ["cold", "warm"],
    flowDir: join(repoRoot, "docs", "benchmarks", "phone-run-flows"),
    stateDir: process.env.CLOPSIE_LINK_STATE_DIR ?? "",
    bridgeHost: process.env.CLOPSIE_BENCH_BRIDGE_HOST ?? "",
    bridgePort: 47924,
    maestroBin: process.env.MAESTRO_BIN ?? join(process.env.USERPROFILE ?? "", ".maestro", "bin", "maestro.bat"),
    agentDeviceBin: process.env.AGENT_DEVICE_BIN ?? "",
    out: "",
    flows: "",
    resetWaitMs: 1300,
    timeouts: { maestroMs: 120000, agentDeviceStepMs: 30000, agentDeviceCloseMs: 20000, phoneRunMs: 120000 },
    warmup: true,
    label: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      return value;
    };
    switch (arg) {
      case "--device":
        options.device = next();
        break;
      case "--runs":
        options.runs = Number(next());
        break;
      case "--tools":
        options.tools = next().split(",").map((s) => s.trim()).filter(Boolean);
        break;
      case "--modes":
        options.modes = next().split(",").map((s) => s.trim()).filter(Boolean);
        break;
      case "--flow-dir":
        options.flowDir = resolve(next());
        break;
      case "--state-dir":
        options.stateDir = resolve(next());
        break;
      case "--bridge-host":
        options.bridgeHost = next();
        break;
      case "--bridge-port":
        options.bridgePort = Number(next());
        break;
      case "--maestro-bin":
        options.maestroBin = resolve(next());
        break;
      case "--agent-device-bin":
        options.agentDeviceBin = resolve(next());
        break;
      case "--out":
        options.out = resolve(next());
        break;
      case "--flows":
        options.flows = next();
        break;
      case "--reset-wait-ms":
        options.resetWaitMs = Number(next());
        break;
      case "--no-warmup":
        options.warmup = false;
        break;
      case "--label":
        options.label = next();
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`unknown option: ${arg}`);
    }
  }
  if (!options.device) throw new Error("--device or CLOPSIE_BENCH_DEVICE is required");
  if (options.tools.includes("phone-run") && !options.bridgeHost) {
    throw new Error("--bridge-host or CLOPSIE_BENCH_BRIDGE_HOST is required for phone-run");
  }
  if (!Number.isInteger(options.runs) || options.runs < 1) throw new Error("--runs must be a positive integer");
  for (const tool of options.tools) {
    if (!["phone-run", "maestro", "agent-device"].includes(tool)) throw new Error(`unknown tool: ${tool}`);
  }
  for (const mode of options.modes) {
    if (!["cold", "warm"].includes(mode)) throw new Error(`unknown mode: ${mode}`);
  }
  return options;
}

const HELP = `Usage: node docs/benchmarks/harness/run-benchmark.mjs [options]

Options:
  --device <serial>            Android serial (or CLOPSIE_BENCH_DEVICE); required
  --runs <n>                   Runs per tool and mode (default 3)
  --tools <list>               phone-run,maestro,agent-device (default all)
  --modes <list>               cold,warm (default both)
  --flow-dir <dir>             Flow directory (default docs/benchmarks/phone-run-flows)
  --flows <prefixes>           Comma prefixes such as 01,02 (default all numbered flows)
  --state-dir <dir>            Fresh Link state directory for phone-run (required for phone-run)
  --bridge-host <host>         Agent Bridge LAN host for phone-run (or CLOPSIE_BENCH_BRIDGE_HOST)
  --bridge-port <port>         Agent Bridge LAN port for phone-run (default 47924)
  --maestro-bin <path>         Maestro CLI or .bat (default ~/.maestro/bin/maestro.bat)
  --agent-device-bin <path>    agent-device CLI entry (required for agent-device)
  --out <file>                 JSON results output path
  --label <text>               Free-form run label stored in the results
  --no-warmup                  Skip the unmeasured warm-up flow before warm runs
  --help                       Show this help
`;

function runProcess(command, args, { env = process.env, cwd = process.cwd(), timeoutMs = 30000 } = {}) {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const child = spawn(command, args, { env, cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // already exited
      }
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolvePromise({ code: -1, stdout, stderr: stderr + String(error), timedOut, ms: Date.now() - started });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? -1, stdout, stderr, timedOut, ms: Date.now() - started });
    });
  });
}

function adb(serial, args) {
  try {
    return execFileSync("adb", ["-s", serial, ...args], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    // Wireless ADB on this test phone occasionally drops between tasks.
    // Reconnect once to the same serial, then retry the same command.
    execFileSync("adb", ["connect", serial], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
    const retried = execFileSync("adb", ["-s", serial, ...args], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return retried;
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function isKeyguardShowing(serial) {
  try {
    const windowDump = adb(serial, ["shell", "dumpsys", "window"]);
    return (
      /mDreamingLockscreen=true/.test(windowDump) ||
      /mCurrentFocus=.*(NotificationShade|Keyguard)/.test(windowDump)
    );
  } catch {
    return false;
  }
}

async function ensureAwakeAndUnlocked(serial) {
  adb(serial, ["shell", "input", "-d", "0", "keyevent", "224"]);
  await sleep(150);
  if (isKeyguardShowing(serial)) {
    // Swipe from mid-screen: starting in the bottom gesture area triggers
    // system navigation instead of unlocking.
    adb(serial, ["shell", "input", "swipe", "360", "1100", "360", "200", "400"]);
    await sleep(700);
  }
}

async function resetForTask(serial, appId, waitMs) {
  const started = Date.now();
  if (appId === "com.darkempire78.opencalculator") {
    adb(serial, ["shell", "pm", "clear", appId]);
  } else {
    adb(serial, ["shell", "am", "force-stop", appId]);
  }
  await ensureAwakeAndUnlocked(serial);
  adb(serial, ["shell", "input", "-d", "0", "keyevent", "3"]);
  await sleep(waitMs);
  return Date.now() - started;
}

function loadFlows(options) {
  const files = readdirSync(options.flowDir)
    .filter((name) => /^\d\d-.*\.yaml$/.test(name))
    .sort();
  if (files.length !== 10) throw new Error(`expected 10 numbered A03 flows in ${options.flowDir}, found ${files.length}`);
  const prefixes = options.flows ? options.flows.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const selected = prefixes ? files.filter((name) => prefixes.some((p) => name.startsWith(p))) : files;
  if (selected.length === 0) throw new Error(`--flows ${options.flows} matched no flows`);
  return selected.map((name) => {
    const path = join(options.flowDir, name);
    const text = readFileSync(path, "utf8");
    return { name, path, text, flow: parseFlow(text) };
  });
}

function deviceInfo(serial) {
  const state = adb(serial, ["get-state"]);
  if (state !== "device") throw new Error(`adb device ${serial} not ready (state: ${state})`);
  return {
    serial,
    model: adb(serial, ["shell", "getprop", "ro.product.model"]),
    android: adb(serial, ["shell", "getprop", "ro.build.version.release"]),
    sdk: adb(serial, ["shell", "getprop", "ro.build.version.sdk"]),
  };
}

function requireFile(path, hint) {
  if (!path || !existsSync(path)) throw new Error(`${path || "(empty path)"} not found. ${hint}`);
}

function errorLine(output, fallback) {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const match = lines.find((line) => /FAILED|AssertionError|not visible|not found|Error|timed out/i.test(line));
  return (match ?? lines[lines.length - 1] ?? fallback).slice(0, 240);
}

class FlowFailure extends Error {}

function assertFlowOk(tool, mode, run, flowName, record) {
  if (record.ok) return;
  throw new FlowFailure(
    `${tool}/${mode} run ${run} flow ${flowName} failed after ${record.ms} ms: ${record.error ?? "unknown error"}`,
  );
}

async function runPhoneRunTool(options, flows, results) {
  if (!options.stateDir) throw new Error("phone-run requires --state-dir pointing at the paired temp Link state");
  const serverPath = join(repoRoot, "packages", "agent-bridge", "dist", "mcp-server.js");
  if (!existsSync(serverPath)) {
    throw new Error(`${serverPath} not found. Build it with: pnpm --filter @clopsie/agent-bridge build`);
  }
  const client = new McpStdioClient({
    command: process.execPath,
    args: [serverPath],
    env: {
      ...process.env,
      CLOPSIE_LINK_STATE_DIR: options.stateDir,
      CLOPSIE_BRIDGE_PROFILE: "full",
    },
  });
  const toolResult = { runs: [] };
  results.tools["phone-run"] = { cold: toolResult };
  let connected = false;
  try {
    await client.start();
    await client.initialize(30000);
    const connect = await client.callTool(
      "bridge_connect",
      { transport: "lan", host: options.bridgeHost, port: options.bridgePort, timeoutMs: 15000, maxFps: 3 },
      30000,
    );
    if (connect.isError) throw new Error(`bridge_connect failed: ${toolText(connect).slice(0, 240)}`);
    connected = true;
    const eye = await client.callTool("eye_start", { maxFps: 3 }, 30000);
    if (eye.isError) throw new Error(`eye_start failed: ${toolText(eye).slice(0, 240)}`);

    for (let run = 1; run <= options.runs; run++) {
      const tasks = [];
      for (const item of flows) {
        const resetMs = await resetForTask(options.device, item.flow.appId, options.resetWaitMs);
        const started = Date.now();
        const res = await client.callTool(
          "phone_run",
          { script: item.text, stopOnFailure: true, maxSteps: 40 },
          options.timeouts.phoneRunMs,
        );
        const ms = Date.now() - started;
        const text = toolText(res);
        const sc = res.structuredContent ?? {};
        const ok = res.isError !== true && sc.ok === true;
        const record = {
          file: item.name,
          ok,
          ms,
          resetMs,
          toolCalls: 1,
          outputBytes: Buffer.byteLength(text),
          stepsRun: sc.stepsRun ?? null,
          error: ok ? null : (sc.error?.message ?? sc.error ?? errorLine(text, "phone_run failed")).toString().slice(0, 240),
        };
        tasks.push(record);
        console.log(
          `phone-run run ${run} ${item.name}: ${ok ? "PASS" : "FAIL"} ${ms} ms (${record.stepsRun ?? "?"} steps)`,
        );
        assertFlowOk("phone-run", "cold", run, item.name, record);
      }
      toolResult.runs.push({ run, tasks, totalMs: tasks.reduce((sum, task) => sum + task.ms, 0) });
      if (options.out) writeResults(options.out, results);
    }
    await client.callTool("eye_stop", {}, 30000).catch(() => {});
    await client.callTool("bridge_disconnect", {}, 30000).catch(() => {});
  } finally {
    if (connected) {
      await client.callTool("bridge_disconnect", {}, 5000).catch(() => {});
    }
    await client.close();
  }
}

async function runMaestroCold(options, flows, results) {
  requireFile(options.maestroBin, "Pass --maestro-bin or install Maestro CLI.");
  const isBatch = /\.(bat|cmd)$/i.test(options.maestroBin);
  const toolResult = { runs: [] };
  (results.tools.maestro ??= {}).cold = toolResult;
  for (let run = 1; run <= options.runs; run++) {
    const tasks = [];
    for (const item of flows) {
      const resetMs = await resetForTask(options.device, item.flow.appId, options.resetWaitMs);
      const command = isBatch ? "cmd" : options.maestroBin;
      const args = isBatch
        ? ["/c", options.maestroBin, "--device", options.device, "test", item.path]
        : ["--device", options.device, "test", item.path];
      const started = Date.now();
      const res = await runProcess(command, args, {
        env: { ...process.env, ANDROID_SERIAL: options.device, MAESTRO_CLI_NO_ANALYTICS: "1" },
        timeoutMs: options.timeouts.maestroMs,
      });
      const ms = Date.now() - started;
      const output = res.stdout + res.stderr;
      const ok = !res.timedOut && res.code === 0;
      const record = {
        file: item.name,
        ok,
        ms,
        resetMs,
        toolCalls: 1,
        outputBytes: Buffer.byteLength(output),
        error: ok
          ? null
          : res.timedOut
            ? `timeout after ${options.timeouts.maestroMs} ms`
            : errorLine(output, `exit ${res.code}`),
      };
      tasks.push(record);
      console.log(`maestro/cold run ${run} ${item.name}: ${ok ? "PASS" : "FAIL"} ${ms} ms`);
      assertFlowOk("maestro", "cold", run, item.name, record);
    }
    toolResult.runs.push({ run, tasks, totalMs: tasks.reduce((sum, task) => sum + task.ms, 0) });
    if (options.out) writeResults(options.out, results);
  }
}

function maestroMcpProcess(options) {
  const isBatch = /\.(bat|cmd)$/i.test(options.maestroBin);
  return new McpStdioClient({
    command: isBatch ? "cmd" : options.maestroBin,
    args: isBatch ? ["/c", options.maestroBin, "mcp", "--no-viewer"] : ["mcp", "--no-viewer"],
    env: { ...process.env, ANDROID_SERIAL: options.device, MAESTRO_CLI_NO_ANALYTICS: "1" },
  });
}

async function maestroWarmFlow(client, options, item) {
  const started = Date.now();
  const res = await client.callTool(
    "run",
    { device_id: options.device, yaml: item.text },
    options.timeouts.maestroMs,
  );
  const ms = Date.now() - started;
  const text = toolText(res);
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // MCP may return plain text on failure
  }
  const ok = res.isError !== true && parsed?.success !== false && (parsed ? parsed.success === true || parsed.error === undefined : !/FAILED|Error/i.test(text));
  return {
    ok,
    ms,
    outputBytes: Buffer.byteLength(text),
    commandsExecuted: parsed?.commands_executed ?? null,
    message: typeof parsed?.message === "string" ? parsed.message.slice(0, 240) : null,
    error: ok ? null : (parsed?.message ?? errorLine(text, "maestro mcp run failed")).toString().slice(0, 240),
  };
}

async function runMaestroWarm(options, flows, results) {
  requireFile(options.maestroBin, "Pass --maestro-bin or install Maestro CLI.");
  const client = maestroMcpProcess(options);
  const toolResult = { runs: [] };
  (results.tools.maestro ??= {}).warm = toolResult;
  try {
    await client.start();
    await client.initialize(60000);
    if (options.warmup) {
      const first = flows[0];
      await resetForTask(options.device, first.flow.appId, options.resetWaitMs);
      const warmed = await maestroWarmFlow(client, options, first);
      toolResult.warmup = { file: first.name, ok: warmed.ok, ms: warmed.ms, error: warmed.error ?? null };
      if (!warmed.ok) throw new FlowFailure(`maestro/warm warm-up flow ${first.name} failed: ${warmed.error}`);
      console.log(`maestro/warm warm-up ${first.name}: ${warmed.ok ? "PASS" : "FAIL"} ${warmed.ms} ms (not counted)`);
    }
    for (let run = 1; run <= options.runs; run++) {
      const tasks = [];
      for (const item of flows) {
        const resetMs = await resetForTask(options.device, item.flow.appId, options.resetWaitMs);
        const out = await maestroWarmFlow(client, options, item);
        const record = {
          file: item.name,
          ok: out.ok,
          ms: out.ms,
          resetMs,
          toolCalls: 1,
          outputBytes: out.outputBytes,
          commandsExecuted: out.commandsExecuted,
          error: out.error,
        };
        tasks.push(record);
        console.log(`maestro/warm run ${run} ${item.name}: ${out.ok ? "PASS" : "FAIL"} ${out.ms} ms`);
        assertFlowOk("maestro", "warm", run, item.name, record);
      }
      toolResult.runs.push({ run, tasks, totalMs: tasks.reduce((sum, task) => sum + task.ms, 0) });
      if (options.out) writeResults(options.out, results);
    }
  } finally {
    await client.close();
  }
}

function agentDeviceCommand(options, args) {
  const bin = options.agentDeviceBin;
  if (/\.(mjs|js)$/i.test(bin)) return { command: process.execPath, args: [bin, ...args] };
  if (/\.(bat|cmd)$/i.test(bin)) return { command: "cmd", args: ["/c", bin, ...args] };
  return { command: bin, args };
}

async function runAgentDeviceCold(options, flows, results) {
  requireFile(options.agentDeviceBin, "Pass --agent-device-bin pointing at the agent-device CLI entry.");
  const toolResult = { runs: [] };
  (results.tools["agent-device"] ??= {}).cold = toolResult;
  for (let run = 1; run <= options.runs; run++) {
    const tasks = [];
    for (const item of flows) {
      const resetMs = await resetForTask(options.device, item.flow.appId, options.resetWaitMs);
      const stepArgs = flowToAgentDeviceCli(item.flow);
      const stepLog = [];
      let ok = true;
      let error = null;
      let outputBytes = 0;
      let toolCalls = 0;
      const started = Date.now();
      for (const args of stepArgs) {
        const cmd = agentDeviceCommand(options, ["--serial", options.device, ...args]);
        const res = await runProcess(cmd.command, cmd.args, { timeoutMs: options.timeouts.agentDeviceStepMs });
        toolCalls++;
        outputBytes += Buffer.byteLength(res.stdout + res.stderr);
        const stepOk = !res.timedOut && res.code === 0;
        stepLog.push({ args, ms: res.ms, ok: stepOk, ...(stepOk ? {} : { error: res.timedOut ? "timeout" : errorLine(res.stdout + res.stderr, `exit ${res.code}`) }) });
        if (!stepOk) {
          ok = false;
          error = res.timedOut
            ? `timeout after ${options.timeouts.agentDeviceStepMs} ms: ${args.join(" ")}`
            : errorLine(res.stdout + res.stderr, `${args.join(" ")} exited ${res.code}`);
          break;
        }
      }
      const closeCmd = agentDeviceCommand(options, ["--serial", options.device, "close"]);
      const closeRes = await runProcess(closeCmd.command, closeCmd.args, {
        timeoutMs: options.timeouts.agentDeviceCloseMs,
      });
      toolCalls++;
      outputBytes += Buffer.byteLength(closeRes.stdout + closeRes.stderr);
      const ms = Date.now() - started;
      const record = {
        file: item.name,
        ok,
        ms,
        resetMs,
        toolCalls,
        outputBytes,
        error,
        stepLog,
        closeOk: !closeRes.timedOut && closeRes.code === 0,
      };
      tasks.push(record);
      console.log(`agent-device/cold run ${run} ${item.name}: ${ok ? "PASS" : "FAIL"} ${ms} ms`);
      assertFlowOk("agent-device", "cold", run, item.name, record);
    }
    toolResult.runs.push({ run, tasks, totalMs: tasks.reduce((sum, task) => sum + task.ms, 0) });
    if (options.out) writeResults(options.out, results);
  }
}

async function agentDeviceWarmFlow(client, options, item) {
  requireFile(options.agentDeviceBin, "Pass --agent-device-bin pointing at the agent-device CLI entry.");
  const calls = flowToAgentDeviceMcp(item.flow);
  const stepLog = [];
  let ok = true;
  let error = null;
  let outputBytes = 0;
  const started = Date.now();
  for (const call of calls) {
    const isClose = call.tool === "close";
    let res;
    try {
      res = await client.callTool(
        call.tool,
        { serial: options.device, ...call.args },
        isClose ? options.timeouts.agentDeviceCloseMs : options.timeouts.agentDeviceStepMs,
      );
    } catch (e) {
      if (isClose) break;
      ok = false;
      error = `mcp ${call.tool}: ${String(e.message ?? e).slice(0, 200)}`;
      break;
    }
    const text = toolText(res);
    outputBytes += Buffer.byteLength(text);
    const stepOk = res.isError !== true;
    stepLog.push({
      tool: call.tool,
      args: call.args,
      ok: stepOk,
      ...(stepOk ? {} : { error: errorLine(text, "mcp tool error") }),
    });
    if (!stepOk && !isClose) {
      ok = false;
      error = errorLine(text, `mcp ${call.tool} failed`);
      break;
    }
  }
  const ms = Date.now() - started;
  return {
    ok,
    ms,
    outputBytes,
    toolCalls: calls.length,
    stepLog,
    error: ok ? null : error,
  };
}

async function runAgentDeviceWarm(options, flows, results) {
  requireFile(options.agentDeviceBin, "Pass --agent-device-bin pointing at the agent-device CLI entry.");
  const client = new McpStdioClient({
    command: process.execPath,
    args: [options.agentDeviceBin, "mcp"],
    env: { ...process.env },
  });
  const toolResult = { runs: [] };
  (results.tools["agent-device"] ??= {}).warm = toolResult;
  try {
    await client.start();
    await client.initialize(30000);
    if (options.warmup) {
      const first = flows[0];
      await resetForTask(options.device, first.flow.appId, options.resetWaitMs);
      const warmed = await agentDeviceWarmFlow(client, options, first);
      toolResult.warmup = {
        file: first.name,
        ok: warmed.ok,
        ms: warmed.ms,
        error: warmed.error ?? null,
      };
      if (!warmed.ok) throw new FlowFailure(`agent-device/warm warm-up flow ${first.name} failed: ${warmed.error}`);
      console.log(`agent-device/warm warm-up ${first.name}: ${warmed.ok ? "PASS" : "FAIL"} ${warmed.ms} ms (not counted)`);
    }
    for (let run = 1; run <= options.runs; run++) {
      const tasks = [];
      for (const item of flows) {
        const resetMs = await resetForTask(options.device, item.flow.appId, options.resetWaitMs);
        const out = await agentDeviceWarmFlow(client, options, item);
        const record = {
          file: item.name,
          ok: out.ok,
          ms: out.ms,
          resetMs,
          toolCalls: out.toolCalls,
          outputBytes: out.outputBytes,
          error: out.error,
          stepLog: out.stepLog,
        };
        tasks.push(record);
        console.log(`agent-device/warm run ${run} ${item.name}: ${out.ok ? "PASS" : "FAIL"} ${out.ms} ms`);
        assertFlowOk("agent-device", "warm", run, item.name, record);
      }
      toolResult.runs.push({ run, tasks, totalMs: tasks.reduce((sum, task) => sum + task.ms, 0) });
      if (options.out) writeResults(options.out, results);
    }
  } finally {
    await client.close();
  }
}

function summarizeToolMode(flowNames, toolMode) {
  const tasks = {};
  for (const file of flowNames) {
    const records = toolMode.runs.map((run) => run.tasks.find((task) => task.file === file)).filter(Boolean);
    const passed = records.filter((record) => record.ok);
    tasks[file] = {
      passes: passed.length,
      runs: records.length,
      ...summarize(passed.map((record) => record.ms)),
      msByRun: toolMode.runs.map((run) => run.tasks.find((task) => task.file === file)?.ms ?? null),
    };
  }
  const totalsByRun = toolMode.runs.map((run) => run.totalMs);
  const allPassedRuns = toolMode.runs.filter((run) => run.tasks.every((task) => task.ok));
  return {
    runs: toolMode.runs.length,
    passes: Object.values(tasks).reduce((sum, task) => sum + task.passes, 0),
    possible: Object.values(tasks).reduce((sum, task) => sum + task.runs, 0),
    tasks,
    totalMs: summarize(allPassedRuns.map((run) => run.totalMs)),
    totalsByRun,
    warmup: toolMode.warmup ?? null,
  };
}

function buildSummary(results) {
  const summary = {};
  for (const [tool, modes] of Object.entries(results.tools)) {
    summary[tool] = {};
    for (const [mode, data] of Object.entries(modes)) {
      summary[tool][mode] = summarizeToolMode(results.flows, data);
    }
  }
  return summary;
}

function printSummary(summary) {
  for (const [tool, modes] of Object.entries(summary)) {
    for (const [mode, data] of Object.entries(modes)) {
      console.log(`\n=== ${tool} / ${mode}: passed ${data.passes}/${data.possible} ===`);
      for (const [file, stats] of Object.entries(data.tasks)) {
        console.log(
          `  ${file}: median ${stats.medianMs} ms, range ${stats.minMs}-${stats.maxMs} ms, passes ${stats.passes}/${stats.runs}`,
        );
      }
      console.log(
        `  TOTAL: median ${data.totalMs.medianMs} ms, range ${data.totalMs.minMs}-${data.totalMs.maxMs} ms, runs ${data.totalsByRun.join(", ")}`,
      );
    }
  }
}

function writeResults(outPath, results) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(results, null, 2));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return 0;
  }
  const flows = loadFlows(options);
  const device = deviceInfo(options.device);
  const startedAt = new Date();
  const results = {
    schemaVersion: 1,
    label: options.label,
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    device,
    host: { platform: process.platform, node: process.version },
    config: {
      runs: options.runs,
      tools: options.tools,
      modes: options.modes,
      flowDir: options.flowDir,
      resetProtocol:
        "pm clear OpenCalculator or am force-stop other apps; wake display 0 (keyevent 224); if keyguard is showing swipe 360 1100 -> 360 200; press Home on display 0 (keyevent 3); wait " +
        options.resetWaitMs +
        " ms. Reset time is excluded from task time.",
      bridgeHost: options.bridgeHost,
      bridgePort: options.bridgePort,
      maestroBin: options.maestroBin,
      agentDeviceBin: options.agentDeviceBin,
      agentDeviceVersion: null,
      maestroVersion: null,
    },
    flows: flows.map((item) => item.name),
    tools: {},
  };
  const runners = {
    "phone-run": { cold: runPhoneRunTool },
    maestro: { cold: runMaestroCold, warm: runMaestroWarm },
    "agent-device": { cold: runAgentDeviceCold, warm: runAgentDeviceWarm },
  };
  let exitCode = 0;
  try {
    if (options.tools.includes("maestro")) {
      requireFile(options.maestroBin, "Pass --maestro-bin or install Maestro CLI.");
      const v = await runProcess("cmd", ["/c", options.maestroBin, "--version"], { timeoutMs: 30000 });
      results.config.maestroVersion = (v.stdout + v.stderr).trim().split(/\r?\n/).pop() ?? null;
    }
    if (options.tools.includes("agent-device")) {
      requireFile(options.agentDeviceBin, "Pass --agent-device-bin pointing at the agent-device CLI entry.");
      const cmd = agentDeviceCommand(options, ["--version"]);
      const v = await runProcess(cmd.command, cmd.args, { timeoutMs: 30000 });
      results.config.agentDeviceVersion = (v.stdout + v.stderr).trim().split(/\r?\n/).pop() ?? null;
    }
    for (const tool of options.tools) {
      for (const mode of options.modes) {
        if (tool === "phone-run" && mode === "warm") continue;
        const runner = runners[tool]?.[mode];
        if (!runner) throw new Error(`no runner for ${tool}/${mode}`);
        console.log(`\n--- ${tool} / ${mode} ---`);
        await runner(options, flows, results);
      }
    }
    results.finishedAt = new Date().toISOString();
    results.summary = buildSummary(results);
    if (options.out) writeResults(options.out, results);
    printSummary(results.summary);
    console.log(`\nResults written to ${options.out || "(no --out; not saved)"}`);
  } catch (error) {
    exitCode = 1;
    results.finishedAt = new Date().toISOString();
    if (Object.keys(results.tools).length > 0) {
      try {
        results.summary = buildSummary(results);
      } catch {
        // partial results may not have complete runs
      }
    }
    results.error = String(error?.message ?? error).slice(0, 1000);
    if (options.out) writeResults(options.out, results);
    console.error(`\nBENCHMARK FAILED: ${results.error}`);
  }
  return exitCode;
}

// Run only when invoked as a script; tests may import the helpers.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error?.stack ?? error);
      process.exitCode = 1;
    });
}

export { buildSummary, parseArgs, summarizeToolMode };
