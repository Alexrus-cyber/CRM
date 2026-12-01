import { getCurrentUser } from "@/lib/auth";
import { fetchAgent, resolveSafeAgentUrl } from "@/lib/agentConfig";
import { hasAgentAccess } from "@/lib/aiPolicy";
import { checkApiRateLimit, extractClientIp, rateLimitErrorResponse } from "@/lib/rateLimit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const CAPTCHA_ACTIONS = new Set(["refresh", "click", "type", "key", "scroll", "complete", "cancel"]);

export async function POST(req: Request) {
  const me = await getCurrentUser();
  if (!me) return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (!hasAgentAccess(me)) {
    return Response.json({ error: "Доступ к Агенту не выдан главным администратором" }, { status: 403 });
  }

  const rateLimit = checkApiRateLimit({
    scope: "ai_agent_captcha",
    userId: me.id,
    ip: extractClientIp(req.headers),
    maxRequests: 120,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return rateLimitErrorResponse(rateLimit);

  const raw = await req.text().catch(() => "");
  if (!raw || raw.length > 16_000) {
    return Response.json({ error: "Некорректный или слишком большой запрос" }, { status: 400 });
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid body");
    body = parsed as Record<string, unknown>;
  } catch {
    return Response.json({ error: "Некорректный JSON" }, { status: 400 });
  }

  const challengeId = typeof body.challengeId === "string" ? body.challengeId.trim() : "";
  const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
  if (!challengeId || challengeId.length > 100) {
    return Response.json({ error: "Не указана CAPTCHA-сессия" }, { status: 400 });
  }
  if (!CAPTCHA_ACTIONS.has(action)) {
    return Response.json({ error: "Недопустимое действие CAPTCHA" }, { status: 400 });
  }

  const forwarded: Record<string, unknown> = {
    challengeId,
    action,
    ownerUserId: me.id,
  };
  if (action === "click") {
    const x = Number(body.x);
    const y = Number(body.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 2560 || y > 2000) {
      return Response.json({ error: "Координаты клика вне допустимых границ" }, { status: 400 });
    }
    forwarded.x = Math.trunc(x);
    forwarded.y = Math.trunc(y);
  } else if (action === "type") {
    const text = typeof body.text === "string" ? body.text : "";
    if (!text || text.length > 1000) {
      return Response.json({ error: "Текст должен содержать от 1 до 1000 символов" }, { status: 400 });
    }
    forwarded.text = text;
  } else if (action === "key") {
    const key = typeof body.key === "string" ? body.key.trim() : "";
    const allowedKeys = new Set([
      "Enter", "Tab", "Escape", "Space", "Backspace", "Delete",
      "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End", "PageDown", "PageUp",
    ]);
    if (!allowedKeys.has(key)) return Response.json({ error: "Недопустимая клавиша" }, { status: 400 });
    forwarded.key = key;
  } else if (action === "scroll") {
    const deltaY = Number(body.deltaY);
    const x = Number(body.x ?? 1280);
    const y = Number(body.y ?? 900);
    if (!Number.isFinite(deltaY) || !Number.isFinite(x) || !Number.isFinite(y) || Math.abs(deltaY) > 1000) {
      return Response.json({ error: "Недопустимая прокрутка" }, { status: 400 });
    }
    forwarded.deltaY = Math.trunc(deltaY);
    forwarded.x = Math.trunc(Math.max(0, Math.min(2560, x)));
    forwarded.y = Math.trunc(Math.max(0, Math.min(2000, y)));
  }

  let agentUrl: string;
  try {
    agentUrl = resolveSafeAgentUrl();
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Агент недоступен" }, { status: 400 });
  }

  try {
    const { response } = await fetchAgent(
      agentUrl,
      "/captcha/action",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(forwarded),
        cache: "no-store",
      },
      { timeoutMs: 20_000, reqSignal: req.signal },
    );
    const result = await response.json().catch(() => ({ error: `Агент ответил HTTP ${response.status}` }));
    return Response.json(result, {
      status: response.status,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error ?? "");
    return Response.json({ error: `Не удалось связаться с CAPTCHA-сессией Агента: ${detail}` }, { status: 503 });
  }
}
