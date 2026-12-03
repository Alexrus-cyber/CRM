import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  hasAgentAccess: vi.fn(),
  fetchAgent: vi.fn(),
  resolveSafeAgentUrl: vi.fn(),
  checkApiRateLimit: vi.fn(),
  extractClientIp: vi.fn(),
  rateLimitErrorResponse: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getCurrentUser: mocks.getCurrentUser }));
vi.mock("@/lib/aiPolicy", () => ({ hasAgentAccess: mocks.hasAgentAccess }));
vi.mock("@/lib/agentConfig", () => ({
  fetchAgent: mocks.fetchAgent,
  resolveSafeAgentUrl: mocks.resolveSafeAgentUrl,
}));
vi.mock("@/lib/rateLimit", () => ({
  checkApiRateLimit: mocks.checkApiRateLimit,
  extractClientIp: mocks.extractClientIp,
  rateLimitErrorResponse: mocks.rateLimitErrorResponse,
}));

import { POST } from "@/app/api/ai/agent/captcha/route";

function makeRequest(body: unknown) {
  return new Request("http://localhost/api/ai/agent/captcha", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "192.0.2.10" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/ai/agent/captcha", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getCurrentUser.mockResolvedValue({ id: 42, role: "super_admin" });
    mocks.hasAgentAccess.mockReturnValue(true);
    mocks.checkApiRateLimit.mockReturnValue({ allowed: true });
    mocks.extractClientIp.mockReturnValue("192.0.2.10");
    mocks.resolveSafeAgentUrl.mockReturnValue("http://127.0.0.1:8899");
    mocks.fetchAgent.mockResolvedValue({ response: Response.json({ ok: true, completed: true }) });
  });

  it("требует аутентификацию и доступ к Агенту", async () => {
    mocks.getCurrentUser.mockResolvedValueOnce(null);
    const unauth = await POST(makeRequest({ challengeId: "x", action: "complete" }));
    expect(unauth.status).toBe(401);

    mocks.hasAgentAccess.mockReturnValueOnce(false);
    const forbidden = await POST(makeRequest({ challengeId: "x", action: "complete" }));
    expect(forbidden.status).toBe(403);
    expect(mocks.fetchAgent).not.toHaveBeenCalled();
  });

  it("валидирует действия и не принимает произвольные CDP/script-команды", async () => {
    const invalid = await POST(makeRequest({ challengeId: "x", action: "evaluate", script: "alert(1)" }));
    expect(invalid.status).toBe(400);
    expect(mocks.fetchAgent).not.toHaveBeenCalled();
  });

  it("проксирует только ручной клик и добавляет ID аутентифицированного владельца", async () => {
    const response = await POST(makeRequest({
      challengeId: "opaque-session-id",
      action: "click",
      x: 120,
      y: 90,
      ownerUserId: 999,
      script: "must be ignored",
    }));

    expect(response.status).toBe(200);
    expect(mocks.fetchAgent).toHaveBeenCalledTimes(1);
    const [url, path, init] = mocks.fetchAgent.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:8899");
    expect(path).toBe("/captcha/action");
    expect(JSON.parse(String(init.body))).toEqual({
      challengeId: "opaque-session-id",
      action: "click",
      ownerUserId: 42,
      x: 120,
      y: 90,
    });
  });
});
