import { describe, expect, it } from "vitest";
import { OpenAiCompatibleModelClient } from "./model-client.js";

const config = { apiKey: "test-key-123456", baseUrl: "https://example.test/v1", model: "m1" };
const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
const ok = (message: Record<string, unknown>) =>
  new Response(JSON.stringify({ choices: [{ message }], usage }), { status: 200 });

describe("free-route provider behaviour", () => {
  it("keeps reasoning_content so it can be sent back on the next turn", async () => {
    const client = new OpenAiCompatibleModelClient(config, {
      fetchFn: async () => ok({ content: null, reasoning_content: "why" }),
    });
    const turn = await client.complete({ messages: [{ role: "user", content: "hi" }] });
    expect(turn.reasoningContent).toBe("why");
  });

  it("waits and retries on 429, honouring Retry-After", async () => {
    const waits: number[] = [];
    let calls = 0;
    const client = new OpenAiCompatibleModelClient(config, {
      sleepFn: async (ms) => void waits.push(ms),
      fetchFn: async () =>
        ++calls === 1 ? new Response("slow down", { status: 429, headers: { "retry-after": "7" } }) : ok({ content: "x" }),
    });
    await client.complete({ messages: [{ role: "user", content: "hi" }] });
    expect(waits).toEqual([7000]);
  });

  it("marks an exhausted rate limit as a provider error", async () => {
    let calls = 0;
    const client = new OpenAiCompatibleModelClient(config, {
      sleepFn: async () => {},
      fetchFn: async () => (calls++, new Response("quota", { status: 429 })),
    });
    await expect(client.complete({ messages: [{ role: "user", content: "hi" }] })).rejects.toMatchObject({
      provider: true,
    });
    expect(calls).toBe(4);
  });
});
