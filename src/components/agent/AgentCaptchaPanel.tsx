"use client";

import { useState, type MouseEvent } from "react";
import { Check, Keyboard, Loader2, MousePointer2, RefreshCw, ShieldAlert, X } from "lucide-react";

type CaptchaViewport = { width: number; height: number };

export type AgentCaptchaChallenge = {
  challengeId: string;
  provider: string;
  title: string;
  url: string;
  screenshot: string;
  viewport: CaptchaViewport;
  instructions?: string;
  expiresInSeconds?: number;
};

type CaptchaActionResponse = {
  error?: string;
  message?: string;
  screenshot?: string;
  url?: string;
  title?: string;
  viewport?: CaptchaViewport;
  completed?: boolean;
  cancelled?: boolean;
};

const KEYS = [
  "Enter",
  "Tab",
  "Escape",
  "Space",
  "Backspace",
  "Delete",
  "ArrowDown",
  "ArrowUp",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageDown",
  "PageUp",
] as const;

export function AgentCaptchaPanel({ challenge: initialChallenge, onResolved }: {
  challenge: AgentCaptchaChallenge;
  onResolved: () => void;
}) {
  const [challenge, setChallenge] = useState(initialChallenge);
  const [busy, setBusy] = useState(false);
  const [typedText, setTypedText] = useState("");
  const [key, setKey] = useState<(typeof KEYS)[number]>("Enter");
  const [status, setStatus] = useState("");

  async function act(action: string, extra: Record<string, unknown> = {}) {
    if (busy) return;
    setBusy(true);
    setStatus("");
    try {
      const response = await fetch("/api/ai/agent/captcha", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeId: challenge.challengeId, action, ...extra }),
      });
      const data = (await response.json().catch(() => ({}))) as CaptchaActionResponse;
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      if (data.completed || data.cancelled) {
        onResolved();
        return;
      }
      setChallenge((previous) => ({
        ...previous,
        ...(data.screenshot ? { screenshot: data.screenshot } : {}),
        ...(data.url ? { url: data.url } : {}),
        ...(data.title ? { title: data.title } : {}),
        ...(data.viewport ? { viewport: data.viewport } : {}),
      }));
      setStatus(data.message || (action === "refresh" ? "Экран обновлён." : "Действие отправлено в браузер."));
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  function clickScreenshot(event: MouseEvent<HTMLImageElement>) {
    if (busy) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;
    const x = Math.round(((event.clientX - bounds.left) / bounds.width) * challenge.viewport.width);
    const y = Math.round(((event.clientY - bounds.top) / bounds.height) * challenge.viewport.height);
    void act("click", { x, y });
  }

  return (
    <section className="rounded-2xl border border-amber-400/40 bg-amber-950/20 p-4 shadow-lg" aria-label="Ручное прохождение CAPTCHA">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-semibold text-amber-200">
            <ShieldAlert size={16} /> Требуется ваша помощь: CAPTCHA
          </div>
          <p className="mt-1 text-xs text-amber-100/80">
            {challenge.provider || "Проверка безопасности сайта"} · Агент остановлен и ждёт. Пройдите проверку вручную в этой вкладке браузера.
          </p>
          <p className="mt-1 text-[10px] text-amber-100/70">Агент не решает и не обходит проверку автоматически.</p>
          {challenge.url && <p className="mt-1 max-w-full truncate text-[10px] text-muted" title={challenge.url}>{challenge.url}</p>}
        </div>
        <button
          type="button"
          onClick={() => void act("refresh")}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/30 px-2.5 py-1.5 text-xs text-amber-100 hover:bg-amber-400/10 disabled:opacity-50"
        >
          {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
          Обновить экран
        </button>
      </div>

      <div className="mt-3 overflow-hidden rounded-xl border border-white/10 bg-black/40">
        {challenge.screenshot.startsWith("data:image/") ? (
          <img
            src={challenge.screenshot}
            alt={`Снимок CAPTCHA в браузере: ${challenge.title || challenge.provider}`}
            onClick={clickScreenshot}
            className="mx-auto block h-auto max-h-[60vh] max-w-full cursor-crosshair object-contain"
            draggable={false}
          />
        ) : (
          <div className="p-6 text-center text-xs text-muted">Снимок страницы недоступен. Обновите экран или отмените ожидание.</div>
        )}
      </div>
      <p className="mt-1.5 text-[10px] text-muted">Нажмите на нужную область снимка, чтобы выполнить клик в том же браузере. Доступные действия отправляются только по вашему нажатию.</p>

      <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_auto]">
        <div className="flex min-w-0 gap-2">
          <input
            value={typedText}
            onChange={(event) => setTypedText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && typedText.trim()) {
                event.preventDefault();
                const text = typedText;
                setTypedText("");
                void act("type", { text });
              }
            }}
            maxLength={1000}
            className="min-w-0 flex-1 rounded-lg border border-white/15 bg-black/25 px-3 py-2 text-xs outline-none focus:border-amber-300/60"
            placeholder="Введите текст только если этого требует проверка"
            aria-label="Текст для ручного ввода в CAPTCHA-страницу"
          />
          <button
            type="button"
            onClick={() => {
              const text = typedText;
              setTypedText("");
              void act("type", { text });
            }}
            disabled={busy || !typedText.trim()}
            className="inline-flex items-center gap-1 rounded-lg border border-white/15 px-3 py-2 text-xs hover:bg-white/5 disabled:opacity-40"
          >
            <Keyboard size={13} /> Ввести
          </button>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={key}
            onChange={(event) => setKey(event.target.value as (typeof KEYS)[number])}
            className="min-w-0 flex-1 rounded-lg border border-white/15 bg-black/25 px-2 py-2 text-xs sm:flex-none"
            aria-label="Клавиша для ручного ввода"
          >
            {KEYS.map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
          <button
            type="button"
            onClick={() => void act("key", { key })}
            disabled={busy}
            className="rounded-lg border border-white/15 px-3 py-2 text-xs hover:bg-white/5 disabled:opacity-40"
          >Нажать</button>
          <button type="button" onClick={() => void act("scroll", { deltaY: -600 })} disabled={busy} className="rounded-lg border border-white/15 px-2.5 py-2 text-xs hover:bg-white/5 disabled:opacity-40" aria-label="Прокрутить вверх">↑</button>
          <button type="button" onClick={() => void act("scroll", { deltaY: 600 })} disabled={busy} className="rounded-lg border border-white/15 px-2.5 py-2 text-xs hover:bg-white/5 disabled:opacity-40" aria-label="Прокрутить вниз">↓</button>
        </div>
      </div>

      {status && <p className="mt-2 text-xs text-amber-100/90" role="status">{status}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void act("complete")}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
        >
          {busy ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
          Проверить и продолжить
        </button>
        <button
          type="button"
          onClick={() => void act("cancel")}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/30 px-3 py-2 text-xs text-red-300 hover:bg-red-500/10 disabled:opacity-50"
        >
          <X size={13} /> Отменить ожидание
        </button>
        <span className="ml-auto inline-flex items-center gap-1 text-[10px] text-muted">
          <MousePointer2 size={12} /> Проверка выполняется человеком
        </span>
      </div>
    </section>
  );
}
