export type AiChatUpstreamChunk = {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
    };
    message?: { content?: string | null; reasoning_content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  error?: { message?: string };
};

export type AiChatSseReadResult = {
  completed: boolean;
  sawDoneSentinel: boolean;
  sawFinishReason: boolean;
};

/**
 * Reads an OpenAI-compatible SSE response without assuming TCP chunks align with SSE
 * lines. A normal EOF is only considered a successful completion after `[DONE]` or a
 * non-null `finish_reason`; otherwise callers can surface an incomplete-stream error.
 * A final data line without a trailing newline is still parsed before returning.
 */
export async function readAiChatSseStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onChunk: (chunk: AiChatUpstreamChunk) => void,
): Promise<AiChatSseReadResult> {
  const decoder = new TextDecoder();
  let buffer = "";
  let sawDoneSentinel = false;
  let sawFinishReason = false;

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line || line.startsWith(":")) return;
    if (!line.startsWith("data:")) return;

    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === "[DONE]") {
      sawDoneSentinel = true;
      return;
    }

    let chunk: AiChatUpstreamChunk;
    try {
      chunk = JSON.parse(payload) as AiChatUpstreamChunk;
    } catch {
      // Ignore service-specific/non-JSON lines just as the previous route did.
      return;
    }

    if (Array.isArray(chunk.choices) && chunk.choices.some(
      (choice) => typeof choice?.finish_reason === "string" && choice.finish_reason.trim().length > 0,
    )) {
      sawFinishReason = true;
    }
    onChunk(chunk);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      processLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }

  buffer += decoder.decode();
  if (buffer.trim()) processLine(buffer);

  return {
    completed: sawDoneSentinel || sawFinishReason,
    sawDoneSentinel,
    sawFinishReason,
  };
}
