export const ANTHROPIC_HAIKU_MODEL = "claude-haiku-5-5";
const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AnthropicCallOptions {
  messages: AnthropicMessage[];
  system?: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  apiKey?: string;
}

export function getAnthropicApiKey(explicitKey?: string): string | undefined {
  const key = (explicitKey || process.env.ANTHROPIC_API_KEY || "").trim();
  if (!key || key === "your-anthropic-api-key") {
    return undefined;
  }
  return key;
}

export function hasAnthropicApiKey(explicitKey?: string): boolean {
  return Boolean(getAnthropicApiKey(explicitKey));
}

function buildAnthropicPayload(options: AnthropicCallOptions, stream: boolean) {
  const payload: Record<string, unknown> = {
    model: options.model || ANTHROPIC_HAIKU_MODEL,
    max_tokens: options.maxTokens ?? 2000,
    messages: options.messages.map((m) => ({
      role: m.role,
      content: m.content,
    })),
    stream,
  };

  if (options.system && options.system.trim()) {
    payload.system = options.system;
  }

  // Note: claude-haiku-5-5 deprecates the `temperature` parameter (returns HTTP 400).
  const modelId = options.model || ANTHROPIC_HAIKU_MODEL;
  if (options.temperature !== undefined && !modelId.includes("5-5")) {
    payload.temperature = options.temperature;
  }

  return payload;
}

/**
 * Invokes Anthropic Messages API (non-streaming) and returns the assistant text.
 */
export async function invokeAnthropicMessages(
  options: AnthropicCallOptions
): Promise<string> {
  const apiKey = getAnthropicApiKey(options.apiKey);
  if (!apiKey) {
    throw new Error("ANTHROPIC_API_KEY is not configured.");
  }

  const res = await fetch(ANTHROPIC_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    },
    body: JSON.stringify(buildAnthropicPayload(options, false)),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Anthropic API HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }

  const data: any = await res.json();
  const text = Array.isArray(data?.content)
    ? data.content
        .filter((block: any) => block?.type === "text" && typeof block?.text === "string")
        .map((block: any) => block.text)
        .join("")
    : "";

  if (!text.trim()) {
    throw new Error("Anthropic API returned an empty response.");
  }

  return text;
}

/**
 * Opens an Anthropic Messages API streaming response and returns an async iterable of text chunks.
 * Throws before returning the stream if the HTTP handshake fails, allowing clean fallback to Bedrock.
 */
export async function openAnthropicMessageStream(
  options: AnthropicCallOptions
): Promise<AsyncGenerator<string, void, unknown>> {
  const apiKey = getAnthropicApiKey(options.apiKey);
  if (!apiKey) {
    throw new Error("ANTHROPIC_API_KEY is not configured.");
  }

  const res = await fetch(ANTHROPIC_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    },
    body: JSON.stringify(buildAnthropicPayload(options, true)),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Anthropic API stream HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }

  if (!res.body) {
    throw new Error("Anthropic API returned an empty response body.");
  }

  const reader = res.body.getReader();

  async function* readChunks(): AsyncGenerator<string, void, unknown> {
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const jsonStr = trimmed.slice(5).trim();
          if (!jsonStr || jsonStr === "[DONE]") continue;

          try {
            const event = JSON.parse(jsonStr);
            if (
              event?.type === "content_block_delta" &&
              event?.delta?.type === "text_delta" &&
              typeof event?.delta?.text === "string"
            ) {
              yield event.delta.text;
            } else if (event?.type === "error") {
              throw new Error(event?.error?.message || "Anthropic stream error");
            }
          } catch (parseErr: any) {
            if (parseErr?.message?.includes("Anthropic stream error")) {
              throw parseErr;
            }
            // Ignore partial/non-JSON SSE lines
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  return readChunks();
}
