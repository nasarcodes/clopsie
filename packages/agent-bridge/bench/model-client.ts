/**
 * Minimal OpenAI-compatible chat-completions client for the LLM benchmark arms.
 *
 * The API key, base URL, and model come from the environment only. Token usage
 * is read from the provider `usage` response fields; it is never estimated from
 * prompt or response bytes. No function in this file logs request headers.
 */

export const BENCH_MODEL_ENV_KEYS = {
  apiKey: "CLOPSIE_BENCH_API_KEY",
  baseUrl: "CLOPSIE_BENCH_BASE_URL",
  model: "CLOPSIE_BENCH_MODEL",
} as const;

export const DEFAULT_BENCH_BASE_URL = "https://api.openai.com/v1";

export interface BenchModelConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export class BenchModelConfigError extends Error {
  readonly variable: string;

  constructor(variable: string, message: string) {
    super(message);
    this.name = "BenchModelConfigError";
    this.variable = variable;
  }
}

export class BenchModelApiError extends Error {
  readonly status: number | undefined;

  /** True when the provider or network failed, so the model itself never answered. */
  readonly provider: boolean;

  constructor(message: string, status?: number, provider = false) {
    super(message);
    this.provider = provider;
    this.name = "BenchModelApiError";
    this.status = status;
  }
}

/** Replace bearer tokens, sk-style keys, and bench key assignments with [REDACTED]. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/((?:CLOPSIE_BENCH_API_KEY|api[_-]?key)\s*[:=]\s*)\S+/gi, "$1[REDACTED]")
    .replace(/(Authorization\s*[:=]\s*)(?:Bearer\s+[^\s]+\s*)?\S+/gi, "$1[REDACTED]");
}

function requiredEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  hint: string,
): string {
  const value = env[key]?.trim();
  if (value === undefined || value.length === 0) {
    throw new BenchModelConfigError(key, `${key} is not set. ${hint} No model call was made.`);
  }
  return value;
}

/**
 * Resolve the model config from the environment. Throws naming the missing
 * variable before any network or phone access happens.
 */
export function resolveBenchModelConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BenchModelConfig {
  const apiKey = requiredEnv(
    env,
    BENCH_MODEL_ENV_KEYS.apiKey,
    "Set it in your shell environment; never pass the key on a command line or in chat.",
  );
  const model = requiredEnv(
    env,
    BENCH_MODEL_ENV_KEYS.model,
    "Set it to a tool-calling model id supported by your provider.",
  );
  const rawBaseUrl = env[BENCH_MODEL_ENV_KEYS.baseUrl]?.trim();
  const baseUrl = (rawBaseUrl === undefined || rawBaseUrl.length === 0 ? DEFAULT_BENCH_BASE_URL : rawBaseUrl).replace(
    /\/+$/,
    "",
  );
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new BenchModelConfigError(
      BENCH_MODEL_ENV_KEYS.baseUrl,
      `${BENCH_MODEL_ENV_KEYS.baseUrl} must be an http(s) URL, got a value that is not a URL. No model call was made.`,
    );
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new BenchModelConfigError(
      BENCH_MODEL_ENV_KEYS.baseUrl,
      `${BENCH_MODEL_ENV_KEYS.baseUrl} must use https (http is allowed only for localhost). No model call was made.`,
    );
  }
  return { apiKey, baseUrl, model };
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ModelToolCall {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ModelTurnResult {
  content: string | null;
  toolCalls: ModelToolCall[];
  usage: ModelUsage;
  finishReason: string | null;
  model?: string;
  reasoningContent?: string;
}

export interface ModelToolCallMessage {
  id?: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: ModelToolCallMessage[];
  /** DeepSeek-style thinking models require this to be sent back when tools are in use. */
  reasoning_content?: string;
}

export interface ModelToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
}

export interface ModelRequest {
  messages: readonly ModelMessage[];
  tools?: readonly ModelToolDefinition[];
  temperature?: number;
  maxTokens?: number;
}

export interface BenchModelClient {
  readonly model: string;
  complete(request: ModelRequest): Promise<ModelTurnResult>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function usageInt(value: Record<string, unknown>, key: string): number {
  const field = value[key];
  if (typeof field !== "number" || !Number.isSafeInteger(field) || field < 0) {
    throw new BenchModelApiError(`model response usage.${key} must be a non-negative integer`);
  }
  return field;
}

/** Parse usage from the provider response fields. Missing usage is an error, never an estimate. */
export function parseModelUsage(value: unknown): ModelUsage {
  if (!isRecord(value)) {
    throw new BenchModelApiError("model response is missing the usage object");
  }
  const promptTokens = usageInt(value, "prompt_tokens");
  const completionTokens = usageInt(value, "completion_tokens");
  const totalField = value["total_tokens"];
  const totalTokens =
    typeof totalField === "number" && Number.isSafeInteger(totalField) && totalField >= 0
      ? totalField
      : promptTokens + completionTokens;
  return { promptTokens, completionTokens, totalTokens };
}

function parseToolCallArguments(name: string, value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (typeof value !== "string") {
    throw new BenchModelApiError(`model tool call arguments for ${name} must be a JSON object string`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new BenchModelApiError(`model tool call arguments for ${name} are not valid JSON`);
  }
  if (!isRecord(parsed)) {
    throw new BenchModelApiError(`model tool call arguments for ${name} must be a JSON object`);
  }
  return parsed;
}

export function parseModelToolCalls(message: Record<string, unknown>): ModelToolCall[] {
  const raw = message["tool_calls"];
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new BenchModelApiError("model response tool_calls must be an array");
  return raw.map((entry, index) => {
    if (!isRecord(entry) || !isRecord(entry["function"])) {
      throw new BenchModelApiError(`model response tool_calls[${index}] is malformed`);
    }
    const fn = entry["function"];
    const name = fn["name"];
    if (typeof name !== "string" || name.length === 0) {
      throw new BenchModelApiError(`model response tool_calls[${index}] is missing a function name`);
    }
    const id = entry["id"];
    return {
      ...(typeof id === "string" && id.length > 0 ? { id } : {}),
      name,
      arguments: parseToolCallArguments(name, fn["arguments"]),
    };
  });
}

/** Parse one OpenAI-compatible chat completion response into a turn plus its API usage. */
export function parseChatCompletionTurn(value: unknown): ModelTurnResult {
  if (!isRecord(value)) throw new BenchModelApiError("model response must be a JSON object");
  const choices = value["choices"];
  if (!Array.isArray(choices) || choices.length === 0 || !isRecord(choices[0])) {
    throw new BenchModelApiError("model response is missing choices[0]");
  }
  const choice = choices[0];
  const message = choice["message"];
  if (!isRecord(message)) throw new BenchModelApiError("model response choice is missing a message object");
  const content = message["content"];
  const finishReason = choice["finish_reason"];
  const model = value["model"];
  const reasoning = message["reasoning_content"];
  return {
    content: typeof content === "string" ? content : null,
    toolCalls: parseModelToolCalls(message),
    usage: parseModelUsage(value["usage"]),
    finishReason: typeof finishReason === "string" ? finishReason : null,
    ...(typeof model === "string" && model.length > 0 ? { model } : {}),
    ...(typeof reasoning === "string" ? { reasoningContent: reasoning } : {}),
  };
}

export type BenchFetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface OpenAiCompatibleClientOptions {
  fetchFn?: BenchFetchFn;
  timeoutMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

const RETRY_STATUSES = [429, 500, 502, 503, 504];
const MAX_ATTEMPTS = 4;

export class OpenAiCompatibleModelClient implements BenchModelClient {
  readonly model: string;
  private readonly fetchFn: BenchFetchFn;
  private readonly timeoutMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(
    private readonly config: BenchModelConfig,
    options: OpenAiCompatibleClientOptions = {},
  ) {
    this.model = config.model;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.sleepFn = options.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private endpoint(): string {
    return this.config.baseUrl.endsWith("/chat/completions")
      ? this.config.baseUrl
      : `${this.config.baseUrl}/chat/completions`;
  }

  /** Redact pattern-shaped secrets and the exact configured key before anything reaches logs or errors. */
  private redact(text: string): string {
    const redacted = redactSecrets(text);
    return this.config.apiKey.length > 0 ? redacted.split(this.config.apiKey).join("[REDACTED]") : redacted;
  }

  async complete(request: ModelRequest): Promise<ModelTurnResult> {
    const endpoint = this.endpoint();
    const origin = this.redact(new URL(endpoint).origin);
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: request.messages,
      temperature: request.temperature ?? 0,
      // These models accept function tools on chat completions only without reasoning.
      ...(/^gpt-6-(luna|sol)/.test(this.config.model) ? { reasoning_effort: "none" } : {}),
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      ...(request.tools !== undefined && request.tools.length > 0
        ? { tools: request.tools, tool_choice: "auto" }
        : {}),
    };
    let response: Response;
    for (let attempt = 1; ; attempt += 1) {
      try {
        response = await this.fetchFn(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.config.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new BenchModelApiError(`model request to ${origin} failed: ${this.redact(message)}`, undefined, true);
      }
      if (response.ok || !RETRY_STATUSES.includes(response.status) || attempt === MAX_ATTEMPTS) break;
      const retryAfter = Number(response.headers.get("retry-after"));
      await this.sleepFn(retryAfter > 0 ? Math.min(retryAfter, 60) * 1000 : attempt * 5_000);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new BenchModelApiError(
        `model API error ${response.status} from ${origin}: ${this.redact(text.slice(0, 300))}`,
        response.status,
        [401, 402, 403, 413, ...RETRY_STATUSES].includes(response.status),
      );
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new BenchModelApiError(`model API response from ${origin} is not valid JSON`, response.status);
    }
    return parseChatCompletionTurn(parsed);
  }
}
