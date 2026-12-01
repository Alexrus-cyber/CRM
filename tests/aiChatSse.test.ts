import { describe, expect, it } from "vitest";
import { readAiChatSseStream } from "@/lib/aiChatSse";

function streamFrom(chunks: string[]) {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[index++]));
    },
  });
}

describe("readAiChatSseStream", () => {
  it("собирает разорванные SSE-чанки и распознаёт штатный [DONE]", async () => {
    const payload =
      'data: {"choices":[{"delta":{"content":"Привет"},"finish_reason":null}]}\n\n' +
      "data: [DONE]\n\n";
    const chunks = [payload.slice(0, 9), payload.slice(9, 37), payload.slice(37, 64), payload.slice(64)];
    const received: string[] = [];

    const result = await readAiChatSseStream(streamFrom(chunks).getReader(), (chunk) => {
      const delta = chunk.choices?.[0]?.delta?.content;
      if (delta) received.push(delta);
    });

    expect(received).toEqual(["Привет"]);
    expect(result).toEqual({ completed: true, sawDoneSentinel: true, sawFinishReason: false });
  });

  it("обрабатывает последнюю строку без перевода строки и помечает EOF без сигнала завершения как неполный", async () => {
    const received: string[] = [];
    const result = await readAiChatSseStream(
      streamFrom(['data: {"choices":[{"delta":{"content":"Частичный ответ"},"finish_reason":null}]}']).getReader(),
      (chunk) => {
        const delta = chunk.choices?.[0]?.delta?.content;
        if (delta) received.push(delta);
      },
    );

    expect(received).toEqual(["Частичный ответ"]);
    expect(result).toEqual({ completed: false, sawDoneSentinel: false, sawFinishReason: false });
  });

  it("считает финальную причину остановки подтверждением, но не принимает пустой finish_reason", async () => {
    const stream = streamFrom([
      'data: {"choices":[{"delta":{"content":"Готово"},"finish_reason":"stop"}]}',
    ]);
    const result = await readAiChatSseStream(stream.getReader(), () => undefined);
    expect(result).toEqual({ completed: true, sawDoneSentinel: false, sawFinishReason: true });

    const emptyReasonStream = streamFrom([
      'data: {"choices":[{"delta":{"content":"Ответ"},"finish_reason":""}]}',
    ]);
    const emptyReasonResult = await readAiChatSseStream(emptyReasonStream.getReader(), () => undefined);
    expect(emptyReasonResult).toEqual({ completed: false, sawDoneSentinel: false, sawFinishReason: false });
  });
});
