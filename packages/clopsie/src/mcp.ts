import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export function mcpServerPath(): string {
  return fileURLToPath(new URL("./mcp-server.js", import.meta.url));
}

export function runMcp(): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [mcpServerPath()], {
      stdio: "inherit",
      env: process.env,
    });
    const forward = (signal: NodeJS.Signals) => {
      if (!child.killed) child.kill(signal);
    };
    process.once("SIGINT", forward);
    process.once("SIGTERM", forward);
    child.once("error", (error) => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      rejectPromise(error);
    });
    child.once("exit", (code, signal) => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      if (signal) resolvePromise(1);
      else resolvePromise(code ?? 1);
    });
  });
}
