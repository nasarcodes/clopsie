import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM harness helper has no TypeScript declaration
import {
  agentDeviceSelector,
  flowToAgentDeviceCli,
  flowToAgentDeviceMcp,
  median,
  parseFlow,
  summarize,
} from "../../../docs/benchmarks/harness/lib.mjs";

const flowsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "docs",
  "benchmarks",
  "phone-run-flows",
);

function flowFiles(): string[] {
  return readdirSync(flowsDir)
    .filter((name) => /^\d\d-.*\.yaml$/.test(name))
    .sort();
}

function readFlow(name: string) {
  return parseFlow(readFileSync(join(flowsDir, name), "utf8"));
}

describe("phone-run benchmark harness helpers", () => {
  it("parses every committed A03 flow and translates it for both agent-device protocols", () => {
    const files = flowFiles();
    expect(files).toHaveLength(10);
    for (const file of files) {
      const flow = readFlow(file);
      expect(flow.appId, file).not.toBe("");
      expect(flow.steps.length, file).toBeGreaterThanOrEqual(3);
      const cli = flowToAgentDeviceCli(flow);
      expect(cli.length, file).toBe(flow.steps.length);
      const mcp = flowToAgentDeviceMcp(flow);
      expect(mcp.length, file).toBe(flow.steps.length + 1);
      expect(mcp[mcp.length - 1]?.tool, file).toBe("close");
    }
  });

  it("uses explicit text or label selectors for tap targets", () => {
    const flow = readFlow("02-calculator-clear.yaml");
    const cli = flowToAgentDeviceCli(flow);
    expect(cli).toContainEqual(["press", 'text="÷" || label="÷"', "--settle"]);
    expect(cli).toContainEqual(["press", 'text="=" || label="="', "--settle"]);
    expect(agentDeviceSelector('Can"t')).toBe('text="Can\\"t" || label="Can\\"t"');
  });

  it("waits for disappearance with the absent target on both protocols", () => {
    const flow = readFlow("03-calculator-backspace.yaml");
    const cli = flowToAgentDeviceCli(flow);
    expect(cli[cli.length - 1]).toEqual([
      "wait",
      "absent",
      'text="Can\'t divide by 0" || label="Can\'t divide by 0"',
      "3000",
    ]);
    const mcp = flowToAgentDeviceMcp(flow);
    expect(mcp[mcp.length - 2]).toEqual({
      tool: "wait",
      args: { absent: 'text="Can\'t divide by 0" || label="Can\'t divide by 0"', timeoutMs: 3000 },
    });
  });

  it("parses extendedWaitUntil notVisible with timeout", () => {
    const flow = readFlow("02-calculator-clear.yaml");
    const wait = flow.steps.find((step: { cmd: string; notVisible?: string }) => step.cmd === "extendedWaitUntil" && step.notVisible);
    expect(wait).toBeDefined();
    expect(wait.timeout).toBe(4000);
    expect(wait.visible).toBeUndefined();
  });

  it("computes median and range for odd and even run counts", () => {
    expect(median([30, 10, 20])).toBe(20);
    expect(median([10, 20, 30, 40])).toBe(25);
    expect(median([])).toBeNull();
    expect(summarize([30, 10, 20])).toEqual({ n: 3, medianMs: 20, minMs: 10, maxMs: 30, rangeMs: 20 });
  });
});
