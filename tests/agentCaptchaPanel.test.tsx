import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AgentCaptchaPanel } from "@/components/agent/AgentCaptchaPanel";

const challenge = {
  challengeId: "challenge-opaque",
  provider: "hCaptcha",
  title: "Security check",
  url: "https://example.test/verify",
  screenshot: "data:image/jpeg;base64,ZmFrZQ==",
  viewport: { width: 800, height: 500 },
  instructions: "Пройдите проверку вручную",
};

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

describe("AgentCaptchaPanel", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("передаёт клики пользователя в тот же браузер и ждёт явного продолжения", async () => {
    const onResolved = vi.fn();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        ok: true,
        challengeDetected: true,
        message: "Проверка всё ещё видна",
        screenshot: challenge.screenshot,
        viewport: challenge.viewport,
      }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, completed: true }));
    vi.stubGlobal("fetch", fetchMock);

    render(<AgentCaptchaPanel challenge={challenge} onResolved={onResolved} />);
    expect(screen.getByText(/не решает и не обходит проверку автоматически/i)).toBeTruthy();

    const image = screen.getByRole("img", { name: /снимок captcha/i });
    vi.spyOn(image, "getBoundingClientRect").mockReturnValue({
      left: 10,
      top: 20,
      width: 400,
      height: 250,
      right: 410,
      bottom: 270,
      x: 10,
      y: 20,
      toJSON: () => ({}),
    } as DOMRect);
    fireEvent.click(image, { clientX: 110, clientY: 70 });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const clickBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(clickBody).toEqual({ challengeId: "challenge-opaque", action: "click", x: 200, y: 100 });
    expect(onResolved).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /проверить и продолжить/i }));
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1));
    const completeBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(completeBody).toEqual({ challengeId: "challenge-opaque", action: "complete" });
  });
});
