import { spawn } from "node:child_process";

/**
 * Parse the committed Maestro-compatible phone-run flows. The subset is the
 * one phone_run supports: launchApp, tapOn, inputText, extendedWaitUntil
 * (visible or notVisible), assertVisible, and assertNotVisible.
 */
export function parseFlow(text) {
  const appId = (text.match(/^appId:\s*(\S+)/m) ?? [])[1] ?? "";
  const lines = text.split(/\r?\n/);
  const steps = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const m = line.match(/^\s*-\s+(\w+):?\s*(.*)$/);
    if (!m) {
      i++;
      continue;
    }
    const cmd = m[1] ?? "";
    const rest = unquote(m[2] ?? "");
    if (cmd === "extendedWaitUntil") {
      const step = { cmd, timeout: 5000 };
      i++;
      while (i < lines.length && /^\s+\S/.test(lines[i] ?? "")) {
        const sub = (lines[i] ?? "").trim();
        const v = sub.match(/^visible:\s*(.*)$/);
        const nv = sub.match(/^notVisible:\s*(.*)$/);
        const t = sub.match(/^timeout:\s*(\d+)/);
        if (v) step.visible = unquote(v[1] ?? "");
        if (nv) step.notVisible = unquote(nv[1] ?? "");
        if (t) step.timeout = Number(t[1]);
        i++;
      }
      steps.push(step);
      continue;
    }
    steps.push({ cmd, ...(rest ? { text: rest } : {}) });
    i++;
  }
  return { appId, steps };
}

function unquote(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall through to the raw trimmed value
    }
  }
  return trimmed;
}

function selectorValue(text) {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Selector matching visible text or accessibility label in agent-device. */
export function agentDeviceSelector(text) {
  const value = selectorValue(text);
  return `text="${value}" || label="${value}"`;
}

/**
 * Translate a flow step into the agent-device core CLI argument vector used by
 * the cold-process per-step protocol.
 */
export function stepToAgentDeviceCli(step, appId) {
  switch (step.cmd) {
    case "launchApp":
      return ["open", appId];
    case "tapOn":
      return ["press", agentDeviceSelector(step.text), "--settle"];
    case "inputText":
      return ["type", step.text];
    case "extendedWaitUntil":
      if (step.visible !== undefined) return ["wait", "text", step.visible, String(step.timeout ?? 5000)];
      if (step.notVisible !== undefined) {
        return ["wait", "absent", agentDeviceSelector(step.notVisible), String(step.timeout ?? 5000)];
      }
      throw new Error(`extendedWaitUntil without visible or notVisible: ${JSON.stringify(step)}`);
    case "assertVisible":
      return ["wait", "text", step.text, "3000"];
    case "assertNotVisible":
      return ["wait", "absent", agentDeviceSelector(step.text), "3000"];
    default:
      throw new Error(`unsupported flow command for agent-device: ${step.cmd}`);
  }
}

export function flowToAgentDeviceCli(flow) {
  return flow.steps.map((step) => stepToAgentDeviceCli(step, flow.appId));
}

/**
 * Translate a flow step into the agent-device MCP tool call used by the
 * warm-process protocol. Each call runs in one long-lived MCP client process.
 */
export function stepToAgentDeviceMcp(step, appId) {
  switch (step.cmd) {
    case "launchApp":
      return { tool: "open", args: { app: appId } };
    case "tapOn":
      return { tool: "press", args: { selector: agentDeviceSelector(step.text), settle: true } };
    case "inputText":
      return { tool: "type", args: { text: step.text } };
    case "extendedWaitUntil":
      if (step.visible !== undefined) {
        return { tool: "wait", args: { kind: "text", text: step.visible, timeoutMs: step.timeout ?? 5000 } };
      }
      if (step.notVisible !== undefined) {
        return {
          tool: "wait",
          args: { absent: agentDeviceSelector(step.notVisible), timeoutMs: step.timeout ?? 5000 },
        };
      }
      throw new Error(`extendedWaitUntil without visible or notVisible: ${JSON.stringify(step)}`);
    case "assertVisible":
      return { tool: "wait", args: { kind: "text", text: step.text, timeoutMs: 3000 } };
    case "assertNotVisible":
      return { tool: "wait", args: { absent: agentDeviceSelector(step.text), timeoutMs: 3000 } };
    default:
      throw new Error(`unsupported flow command for agent-device: ${step.cmd}`);
  }
}

export function flowToAgentDeviceMcp(flow) {
  return [
    ...flow.steps.map((step) => stepToAgentDeviceMcp(step, flow.appId)),
    { tool: "close", args: {} },
  ];
}

export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 10) / 10;
}

export function summarize(values) {
  if (values.length === 0) return { n: 0, medianMs: null, minMs: null, maxMs: null, rangeMs: null };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    medianMs: median(sorted),
    minMs: sorted[0],
    maxMs: sorted[sorted.length - 1],
    rangeMs: sorted[sorted.length - 1] - sorted[0],
  };
}

/** Minimal JSON-RPC client for a stdio MCP server. */
export class McpStdioClient {
  constructor({ command, args = [], env = process.env, cwd = process.cwd() }) {
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = "";
    this.stderr = "";
  }

  async start() {
    this.child = spawn(this.command, this.args, {
      env: this.env,
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-16000);
    });
    this.child.stdout.on("data", (chunk) => this.onData(chunk));
    this.child.on("exit", (code) => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(`MCP server exited with code ${code}`));
      }
      this.pending.clear();
    });
  }

  onData(chunk) {
    this.buffer += chunk.toString();
    let index;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== undefined && this.pending.has(message.id)) {
        const { resolve, reject, timer } = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(timer);
        if (message.error) reject(new Error(message.error.message ?? JSON.stringify(message.error)));
        else resolve(message.result);
      }
    }
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  request(method, params, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${method} after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async initialize(timeoutMs = 30000) {
    await this.request(
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "clopsie-phone-run-benchmark", version: "1.0.0" },
      },
      timeoutMs,
    );
    this.notify("notifications/initialized", {});
  }

  async callTool(name, args, timeoutMs = 120000) {
    return this.request("tools/call", { name, arguments: args }, timeoutMs);
  }

  async close() {
    if (!this.child) return;
    try {
      this.child.stdin.end();
    } catch {
      // already closed
    }
    try {
      this.child.kill();
    } catch {
      // already exited
    }
    this.child = null;
  }
}

export function toolText(result) {
  return (result?.content ?? [])
    .map((entry) => (typeof entry?.text === "string" ? entry.text : ""))
    .filter(Boolean)
    .join("\n");
}
