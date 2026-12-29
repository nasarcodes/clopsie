#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { runMcp } from "./mcp.js";
import { pairUsage, parsePairArgs, runPair } from "./pair.js";
import { parseSetupArgs, runSetup, setupUsage } from "./setup.js";
import { VERSION } from "./version.js";

export function topUsage(): string {
  return [
    `Clopsie ${VERSION}`,
    "",
    "Local Android control for AI agents over MCP, plus a developer-preview installer.",
    "",
    "Usage:",
    "  clopsie setup [options]   Download, verify, and install the Clopsie Android APK",
    "  clopsie pair [options]    Pair this PC with the phone over LAN TLS",
    "  clopsie mcp               Run the Clopsie Agent Bridge MCP stdio server",
    "  clopsie --version         Show this version",
    "  clopsie --help            Show this help",
    "",
    `Run "clopsie setup --help" or "clopsie pair --help" for command options.`,
  ].join("\n");
}

export async function main(argv: readonly string[]): Promise<number> {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    process.stdout.write(`${topUsage()}\n`);
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "-v") {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const [command, ...rest] = argv;
  try {
    if (command === "setup") {
      if (rest.includes("--help") || rest.includes("-h")) {
        process.stdout.write(`${setupUsage()}\n`);
        return 0;
      }
      const options = parseSetupArgs(rest);
      await runSetup(options);
      return 0;
    }
    if (command === "pair") {
      if (rest.includes("--help") || rest.includes("-h")) {
        process.stdout.write(`${pairUsage()}\n`);
        return 0;
      }
      const options = parsePairArgs(rest);
      await runPair(options);
      return 0;
    }
    if (command === "mcp") {
      return await runMcp();
    }
    process.stderr.write(`clopsie: unknown command "${command ?? ""}"\n\n${topUsage()}\n`);
    return 2;
  } catch (error) {
    process.stderr.write(`clopsie: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const current = fileURLToPath(import.meta.url);
    const candidate = resolve(entry);
    if (process.platform === "win32") return candidate.toLowerCase() === current.toLowerCase();
    return candidate === current;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
