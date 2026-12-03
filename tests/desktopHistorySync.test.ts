import { describe, expect, it } from "vitest";
import {
  samePersistedAgentMessage,
  samePersistedChatMessage,
  shouldPreserveTrailingAssistantDraft,
} from "../launcher/ui/history_sync.js";

describe("сверка истории desktop-чата с сохранёнными сообщениями", () => {
  it("не считает историю актуальной только потому, что совпало число сообщений", () => {
    const local = [
      { role: "user", text: "Проверь страницу", reasoning: "" },
      { role: "assistant", text: "Локальный частичный ответ", reasoning: "" },
    ];
    const saved = [
      { role: "user", text: "Проверь страницу", reasoning: "" },
      { role: "assistant", text: "Сохранённый полный ответ", reasoning: "" },
    ];

    expect(local).toHaveLength(saved.length);
    expect(samePersistedChatMessage(local[1], saved[1])).toBe(false);
  });

  it("сравнивает содержимое агента, действия и файлы, игнорируя только локальные превью", () => {
    const local = {
      role: "assistant",
      content: "Открыл страницу",
      reasoning: "Проверяю",
      actions: [{ type: "browser_inspect", url: "https://example.test", preview: "data:image/jpeg;base64,LOCAL" }],
      files: [],
    };
    const persisted = {
      ...local,
      actions: [{ type: "browser_inspect", url: "https://example.test", preview: "data:image/jpeg;base64,SERVER" }],
    };
    expect(samePersistedAgentMessage(local, persisted)).toBe(true);
    expect(samePersistedAgentMessage(local, { ...persisted, content: "Ответ из БД" })).toBe(false);
    expect(samePersistedAgentMessage(local, {
      ...persisted,
      actions: [{ type: "browser_inspect", url: "https://other.test" }],
    })).toBe(false);
  });

  it("сохраняет локальный последний ответ только пока сервер ещё не записал его", () => {
    const previous = [
      { role: "user", content: "Проверь сайт" },
      { role: "assistant", content: "Ответ, пока только в UI" },
    ];
    const historyWithoutAssistant = [{ role: "user", content: "Проверь сайт" }];

    expect(shouldPreserveTrailingAssistantDraft(previous, historyWithoutAssistant, true)).toBe(true);
    expect(shouldPreserveTrailingAssistantDraft(previous, [
      previous[0], { role: "assistant", content: "Ответ, уже сохранённый в БД" },
    ], true)).toBe(false);
    expect(shouldPreserveTrailingAssistantDraft(previous, [{ role: "system", content: "чужая история" }], true)).toBe(false);
    expect(shouldPreserveTrailingAssistantDraft(previous, historyWithoutAssistant, false)).toBe(false);
  });
});
