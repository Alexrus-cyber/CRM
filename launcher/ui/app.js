import { mountNotificationCenter } from "/notification_center.js";
import { watchTaskAssignments, taskNotificationText } from "/task_notifications.js";
import { mountChatTab } from "/tab_chat.js";
import { mountTeamTab } from "/tab_team.js";
import { mountAgentTab } from "/tab_agent.js";
import { mountOperatorTab } from "/tab_operator.js";
import { mountLimitsTab } from "/tab_limits.js";

const TOKEN = document.querySelector('meta[name="crm-harness-token"]')?.getAttribute("content") || "";

export function harnessToken() {
  return TOKEN;
}

export function withHtQuery(url) {
  if (!TOKEN) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}ht=${encodeURIComponent(TOKEN)}`;
}

export async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (TOKEN) headers.set("X-Harness-Token", TOKEN);
  const res = await fetch(url, { ...options, headers });
  return res;
}

let authRecoverPromise = null;
let authBannerNotice = "";

async function handleUnexpectedUnauthorized() {
  if (authRecoverPromise) return authRecoverPromise;
  authRecoverPromise = (async () => {
    try {
      const checkRes = await apiFetch("/api/app/crm/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (checkRes.status === 401) {
        if (appState.eventsSource) {
          try { appState.eventsSource.close(); } catch {}
          appState.eventsSource = null;
        }
        authBannerNotice = "Сессия CRM истекла или недействительна — войдите заново.";
        await boot({ skipRefresh: true });
      }
    } catch {
      /* сеть временно недоступна */
    } finally {
      setTimeout(() => { authRecoverPromise = null; }, 2000);
    }
  })();
  return authRecoverPromise;
}

export async function apiJson(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && typeof options.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await apiFetch(url, { ...options, headers });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const cleanUrl = String(url || "").split("?")[0];
    const fallbackMsg = res.status === 404
      ? `Маршрут ${cleanUrl} не найден на сервере CRM (HTTP 404)`
      : `HTTP ${res.status} (${cleanUrl})`;
    const msg = (data && (data.error || data.message)) || fallbackMsg;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    if (res.status === 401 && !String(url).startsWith("/api/app/crm/")) {
      handleUnexpectedUnauthorized();
    }
    throw err;
  }
  return data;
}

export function showToast(message, kind = "info", timeoutMs = 4200) {
  const host = document.getElementById("toast-container");
  if (!host) return;
  const text = String(message || "");
  const cls = `toast ${kind === "error" ? "toast-error" : kind === "ok" ? "toast-ok" : ""}`;
  for (const existing of host.children) {
    if (existing.className === cls && existing.textContent === text) {
      return;
    }
  }
  const el = document.createElement("div");
  el.className = cls;
  el.textContent = text;
  host.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, timeoutMs);
}

export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatTokens(n) {
  if (n === null || n === undefined) return "без лимита";
  const num = Number(n);
  if (!Number.isFinite(num)) return "—";
  return new Intl.NumberFormat("ru-RU").format(Math.round(num));
}

export function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} Б`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} КБ`;
  return `${(b / (1024 * 1024)).toFixed(1)} МБ`;
}

function isDesktopWebview() {
  return Boolean(
    window.pywebview
      || appState.boot?.hasActiveWebview
      || appState.boot?.windowBackend === "pywebview",
  );
}

function extractFilenameFromDisposition(cd, fallback = "file.bin") {
  const raw = String(cd || "");
  if (!raw) return fallback;
  const utfMatch = raw.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/);
  if (utfMatch) {
    try {
      const dec = decodeURIComponent(utfMatch[1].trim().replace(/^"|"$/g, ""));
      if (dec) return dec.split("/").pop() || fallback;
    } catch {}
  }
  const plainMatch = raw.match(/filename\s*=\s*"([^"\r\n]+)"|filename\s*=\s*([^;\r\n]+)/);
  if (plainMatch) {
    const val = (plainMatch[1] || plainMatch[2] || "").trim().replace(/^"|"$/g, "");
    if (val) return val.split("/").pop() || fallback;
  }
  return fallback;
}

function base64ToBlob(data, mime = "application/octet-stream") {
  const clean = String(data || "").includes(",") && String(data || "").startsWith("data:")
    ? String(data).split(",", 2)[1]
    : String(data || "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime || "application/octet-stream" });
}

function triggerBrowserBlobDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name || "file.bin";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function saveViaNativeDialog({ url = "", sandboxPath = "", name = "file.bin", data = "" }) {
  const res = await apiJson("/api/app/save-file", {
    method: "POST",
    body: JSON.stringify({
      ...(url ? { url } : {}),
      ...(sandboxPath ? { sandboxPath } : {}),
      ...(name ? { name } : {}),
      ...(data ? { dataBase64: data } : {}),
    }),
  });
  if (res?.cancelled) return false;
  if (res?.ok) {
    showToast(`✓ Сохранено: ${res.path || res.name}`, "ok");
    return true;
  }
  throw new Error(res?.error || "Не удалось сохранить файл");
}

export async function downloadFile({ url = "", sandboxPath = "", name = "", data = "", mime = "" } = {}) {
  const fallbackName = String(
    name
      || (sandboxPath ? String(sandboxPath).replace(/\\/g, "/").split("/").pop() : "")
      || "file.bin",
  );
  const targetUrl = url
    ? String(url)
    : (sandboxPath ? withHtQuery(`/api/ai/agent/sandbox?download=${encodeURIComponent(String(sandboxPath))}`) : "");

  if (isDesktopWebview()) {
    try {
      await saveViaNativeDialog({ url: targetUrl, sandboxPath: String(sandboxPath || ""), name: fallbackName, data: String(data || "") });
    } catch (err) {
      showToast(err?.message || "Не удалось сохранить файл", "error");
    }
    return;
  }

  if (targetUrl) {
    try {
      const resp = await apiFetch(targetUrl);
      if (!resp.ok) {
        let errMsg = `Ошибка скачивания (HTTP ${resp.status})`;
        try {
          const text = await resp.text();
          const parsed = text ? JSON.parse(text) : null;
          if (parsed?.error) errMsg = String(parsed.error);
          else if (text && text.length < 220) errMsg = text;
        } catch {}
        if (data) {
          triggerBrowserBlobDownload(base64ToBlob(data, mime), fallbackName);
          return;
        }
        showToast(errMsg, "error");
        return;
      }
      const blob = await resp.blob();
      const finalName = extractFilenameFromDisposition(resp.headers.get("Content-Disposition"), fallbackName);
      triggerBrowserBlobDownload(blob, finalName);
      return;
    } catch {
      if (data) {
        try {
          triggerBrowserBlobDownload(base64ToBlob(data, mime), fallbackName);
          return;
        } catch {}
      }
      try {
        await saveViaNativeDialog({ url: targetUrl, sandboxPath: String(sandboxPath || ""), name: fallbackName, data: String(data || "") });
      } catch (err) {
        showToast(err?.message || "Не удалось скачать файл", "error");
      }
      return;
    }
  }

  if (data) {
    try {
      triggerBrowserBlobDownload(base64ToBlob(data, mime), fallbackName);
    } catch {
      try {
        await saveViaNativeDialog({ name: fallbackName, data: String(data) });
      } catch {
        showToast("Не удалось подготовить файл для скачивания", "error");
      }
    }
  }
}

export async function triggerFileDownload(file) {
  if (!file) return;
  const rel = String(file.sandboxPath || file.path || "");
  const name = String(file.name || (rel ? rel.replace(/\\/g, "/").split("/").pop() : "") || "file.bin");
  await downloadFile({
    sandboxPath: rel,
    name,
    data: file.data ? String(file.data) : "",
    mime: file.mime ? String(file.mime) : "",
  });
}

export function confirmDialog({
  title = "Подтвердите действие",
  message = "Вы уверены?",
  confirmLabel = "Удалить",
  cancelLabel = "Отмена",
  danger = true,
} = {}) {
  return new Promise((resolve) => {
    const host = document.getElementById("modal-container") || document.body;
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    backdrop.innerHTML = `
      <div class="modal-card" role="dialog" aria-modal="true">
        <h3 class="modal-title">${esc(title)}</h3>
        <div class="modal-body">${esc(message)}</div>
        <div class="modal-actions">
          <button type="button" class="btn btn-sm" data-modal-cancel>${esc(cancelLabel)}</button>
          <button type="button" class="btn btn-sm ${danger ? "btn-danger" : "btn-primary"}" data-modal-ok>${esc(confirmLabel)}</button>
        </div>
      </div>
    `;
    const cleanup = (result) => {
      document.removeEventListener("keydown", onKey);
      backdrop.remove();
      resolve(result);
    };
    const onKey = (ev) => {
      if (ev.key === "Escape") { ev.preventDefault(); cleanup(false); }
      if (ev.key === "Enter") { ev.preventDefault(); cleanup(true); }
    };
    backdrop.onclick = (ev) => {
      if (ev.target === backdrop) cleanup(false);
    };
    backdrop.querySelector("[data-modal-cancel]").onclick = () => cleanup(false);
    backdrop.querySelector("[data-modal-ok]").onclick = () => cleanup(true);
    document.addEventListener("keydown", onKey);
    host.appendChild(backdrop);
    backdrop.querySelector("[data-modal-ok]").focus();
  });
}

export function promptDialog({
  title = "Введите название",
  message = "",
  defaultValue = "",
  placeholder = "",
  confirmLabel = "Сохранить",
  cancelLabel = "Отмена",
} = {}) {
  return new Promise((resolve) => {
    const host = document.getElementById("modal-container") || document.body;
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    backdrop.innerHTML = `
      <div class="modal-card" role="dialog" aria-modal="true">
        <h3 class="modal-title">${esc(title)}</h3>
        ${message ? `<div class="modal-body">${esc(message)}</div>` : ""}
        <input class="input" data-modal-input value="${esc(defaultValue)}" placeholder="${esc(placeholder)}" />
        <div class="modal-actions">
          <button type="button" class="btn btn-sm" data-modal-cancel>${esc(cancelLabel)}</button>
          <button type="button" class="btn btn-sm btn-primary" data-modal-ok>${esc(confirmLabel)}</button>
        </div>
      </div>
    `;
    const input = backdrop.querySelector("[data-modal-input]");
    const cleanup = (result) => {
      document.removeEventListener("keydown", onKey);
      backdrop.remove();
      resolve(result);
    };
    const submit = () => cleanup(input.value.trim());
    const onKey = (ev) => {
      if (ev.key === "Escape") { ev.preventDefault(); cleanup(null); }
    };
    input.onkeydown = (ev) => {
      if (ev.key === "Enter") { ev.preventDefault(); submit(); }
    };
    backdrop.onclick = (ev) => {
      if (ev.target === backdrop) cleanup(null);
    };
    backdrop.querySelector("[data-modal-cancel]").onclick = () => cleanup(null);
    backdrop.querySelector("[data-modal-ok]").onclick = submit;
    document.addEventListener("keydown", onKey);
    host.appendChild(backdrop);
    input.focus();
    input.select();
  });
}

export function openImageModal({
  src,
  title = "Просмотр изображения",
  subtitle = "",
  fileName = "",
  onReattach = null,
} = {}) {
  if (!src) return;
  const host = document.getElementById("modal-container") || document.body;
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  const safeName = String(fileName || title || "image.png").replace(/[<>:"/\\|?*]+/g, "_") || "image.png";
  backdrop.innerHTML = `
    <div class="modal-card img-modal-card" role="dialog" aria-modal="true">
      <div class="row-between">
        <div>
          <h3 class="modal-title" style="margin:0;">${esc(title)}</h3>
          ${subtitle ? `<div class="muted" style="font-size:11px; margin-top:2px;">${esc(subtitle)}</div>` : ""}
        </div>
        <button type="button" class="btn btn-xs btn-ghost" data-img-close title="Закрыть">✕</button>
      </div>
      <img class="img-modal-stage" src="${esc(src)}" alt="${esc(title)}" />
      <div class="modal-actions">
        ${typeof onReattach === "function" ? `<button type="button" class="btn btn-sm" data-img-reattach>↩ Прикрепить к запросу</button>` : ""}
        <button type="button" class="btn btn-sm btn-primary" data-img-download>⬇ Скачать</button>
        <button type="button" class="btn btn-sm" data-img-close-btn>Закрыть</button>
      </div>
    </div>
  `;
  const cleanup = () => {
    document.removeEventListener("keydown", onKey);
    backdrop.remove();
  };
  const onKey = (ev) => {
    if (ev.key === "Escape") { ev.preventDefault(); cleanup(); }
  };
  backdrop.onclick = (ev) => {
    if (ev.target === backdrop) cleanup();
  };
  backdrop.querySelector("[data-img-close]").onclick = cleanup;
  backdrop.querySelector("[data-img-close-btn]").onclick = cleanup;
  backdrop.querySelector("[data-img-download]").onclick = () => {
    if (String(src).startsWith("data:")) {
      downloadFile({ data: src, name: safeName });
    } else {
      downloadFile({ url: src, name: safeName });
    }
  };
  const reattachBtn = backdrop.querySelector("[data-img-reattach]");
  if (reattachBtn && typeof onReattach === "function") {
    reattachBtn.onclick = () => {
      onReattach();
      cleanup();
    };
  }
  document.addEventListener("keydown", onKey);
  host.appendChild(backdrop);
}

export function captureReasoningScroll(container, scrollMap, keyAttr = "data-detail-key") {
  if (!container || !scrollMap) return;
  container.querySelectorAll(`details[${keyAttr}]`).forEach((det) => {
    const key = det.getAttribute(keyAttr);
    const body = det.querySelector(".reasoning-body");
    if (!key || !body || !det.open) return;
    const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
    const prev = scrollMap.get(key);
    if (maxScroll <= 2) {
      scrollMap.set(key, { sticky: prev ? prev.sticky : true, scrollTop: body.scrollTop });
    } else {
      const atBottom = (maxScroll - body.scrollTop) <= 24;
      scrollMap.set(key, { sticky: atBottom, scrollTop: body.scrollTop });
    }
  });
}

export function syncReasoningBodyScroll(bodyEl, scrollMap, key) {
  if (!bodyEl || !scrollMap || !key) return;
  const saved = scrollMap.get(key);
  if (!saved || saved.sticky) {
    bodyEl.scrollTop = bodyEl.scrollHeight;
    scrollMap.set(key, { sticky: true, scrollTop: bodyEl.scrollTop });
  }
}

export function bindAndRestoreReasoningScroll(container, scrollMap, keyAttr = "data-detail-key", onToggleKey = null) {
  if (!container || !scrollMap) return;
  container.querySelectorAll(`details[${keyAttr}]`).forEach((det) => {
    const key = det.getAttribute(keyAttr);
    const body = det.querySelector(".reasoning-body");
    if (!key) return;
    if (body) {
      body.onscroll = () => {
        const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
        const atBottom = maxScroll <= 2 || (maxScroll - body.scrollTop) <= 24;
        scrollMap.set(key, { sticky: atBottom, scrollTop: body.scrollTop });
      };
      const saved = scrollMap.get(key);
      if (!saved || saved.sticky) {
        body.scrollTop = body.scrollHeight;
        scrollMap.set(key, { sticky: true, scrollTop: body.scrollTop });
      } else {
        body.scrollTop = Math.min(saved.scrollTop, Math.max(0, body.scrollHeight - body.clientHeight));
      }
    }
    det.ontoggle = () => {
      if (typeof onToggleKey === "function") onToggleKey(key, det.open);
      if (det.open && body) {
        const saved = scrollMap.get(key);
        if (!saved || saved.sticky) {
          body.scrollTop = body.scrollHeight;
        } else {
          body.scrollTop = Math.min(saved.scrollTop, Math.max(0, body.scrollHeight - body.clientHeight));
        }
      }
    };
  });
}

export function formatDateTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return String(iso);
  }
}

export function sanitizeLinkUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (trimmed.startsWith("/")) return trimmed;
  try {
    const u = new URL(trimmed);
    if (u.protocol === "http:" || u.protocol === "https:") return u.toString();
  } catch {
    /* ignore */
  }
  return "#";
}

function markdownDownloadInfo(label, safeUrl) {
  const relativeUrl = safeUrl.startsWith("/") && !safeUrl.startsWith("//");
  const pathname = safeUrl.split(/[?#]/, 1)[0].toLowerCase();
  const query = safeUrl.includes("?") ? new URLSearchParams(safeUrl.slice(safeUrl.indexOf("?") + 1).split("#", 1)[0]) : new URLSearchParams();
  const appDownload = relativeUrl && (
    /^\/api\/agent\/file\/\d+\/?$/i.test(pathname)
    || /^\/api\/agent\/transcripts\/\d+\/?$/i.test(pathname)
    || (/^\/api\/ai\/agent\/sandbox\/?$/i.test(pathname) && query.has("download"))
  );
  const labelLooksLikeDownload = /^\s*(?:⬇\uFE0F?|↓|⇩|⤓)/u.test(label) || /скачать|download/i.test(label);
  if (!appDownload && !labelLooksLikeDownload) return null;

  const labelFileName = label.match(/[\p{L}\p{N}_-][\p{L}\p{N}._-]*\.[\p{L}\p{N}]{1,10}/u)?.[0];
  let queryFileName = "";
  if (!labelFileName) {
    try { queryFileName = String(query.get("download") || "").split(/[\\/]/).filter(Boolean).pop() || ""; } catch { /* no filename in URL */ }
  }
  return { appDownload, fileName: labelFileName || queryFileName || "Файл агента" };
}

export function renderMarkdown(mdText) {
  const source = String(mdText || "");
  const codeBlocks = [];
  const withPlaceholders = source.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || "code", code: String(code || "").replace(/\n$/, "") });
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  const renderInline = (line) => {
    let out = esc(line);
    out = out.replace(/`([^`\n]+)`/g, (_m, code) => `<code class="inline-code">${code}</code>`);
    out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label, url) => {
      const rawUrl = String(url).replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
      const safeUrl = sanitizeLinkUrl(rawUrl);
      const downloadInfo = markdownDownloadInfo(label, safeUrl);
      const linkClass = downloadInfo ? "md-download-link" : "md-link";
      const visibleLabel = downloadInfo ? label.replace(/^\s*(?:⬇\uFE0F?|↓|⇩|⤓)\s*/u, "") || label : label;
      const href = downloadInfo?.appDownload && !/[?&]ht=/i.test(safeUrl) ? withHtQuery(safeUrl) : safeUrl;
      const downloadAttrs = downloadInfo?.appDownload
        ? ` data-app-download data-dl-name="${esc(downloadInfo.fileName)}"`
        : "";
      return `<a class="${linkClass}" href="${esc(href)}" target="_blank" rel="noopener noreferrer"${downloadAttrs}>${visibleLabel}</a>`;
    });
    out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
    return out;
  };

  const lines = withPlaceholders.split(/\r?\n/);
  const html = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) { html.push("</ul>"); inUl = false; }
    if (inOl) { html.push("</ol>"); inOl = false; }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    const cbMatch = trimmed.match(/^\u0000CODEBLOCK_(\d+)\u0000$/);
    if (cbMatch) {
      closeLists();
      const cb = codeBlocks[Number(cbMatch[1])];
      const codeId = `cb-${Math.random().toString(36).slice(2, 9)}`;
      html.push(
        `<div class="code-block-wrap">` +
          `<div class="code-block-head"><span>${esc(cb.lang)}</span>` +
          `<button type="button" class="btn btn-xs btn-ghost" data-copy-target="${codeId}">Копировать</button></div>` +
          `<pre id="${codeId}">${esc(cb.code)}</pre></div>`
      );
      continue;
    }

    if (!trimmed) {
      closeLists();
      continue;
    }

    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      closeLists();
      const lvl = hMatch[1].length;
      html.push(`<h${lvl}>${renderInline(hMatch[2])}</h${lvl}>`);
      continue;
    }

    if (trimmed.startsWith("> ")) {
      closeLists();
      html.push(`<blockquote>${renderInline(trimmed.slice(2))}</blockquote>`);
      continue;
    }

    if (/^[-*•]\s+/.test(trimmed)) {
      if (inOl) { html.push("</ol>"); inOl = false; }
      if (!inUl) { html.push("<ul>"); inUl = true; }
      html.push(`<li>${renderInline(trimmed.replace(/^[-*•]\s+/, ""))}</li>`);
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      if (inUl) { html.push("</ul>"); inUl = false; }
      if (!inOl) { html.push("<ol>"); inOl = true; }
      html.push(`<li>${renderInline(trimmed.replace(/^\d+\.\s+/, ""))}</li>`);
      continue;
    }

    closeLists();
    html.push(`<p>${renderInline(rawLine)}</p>`);
  }
  closeLists();

  return `<div class="md-body">${html.join("")}</div>`;
}

document.addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-copy-target]");
  if (!btn) return;
  const id = btn.getAttribute("data-copy-target");
  const pre = id ? document.getElementById(id) : null;
  if (!pre) return;
  const txt = pre.textContent || "";
  navigator.clipboard?.writeText(txt).catch(() => {});
  apiJson("/api/app/clipboard", { method: "POST", body: JSON.stringify({ text: txt }) }).catch(() => {});
  const old = btn.textContent;
  btn.textContent = "Скопировано";
  setTimeout(() => { btn.textContent = old; }, 1400);
});

export async function readBrowserFileToAttachment(file) {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  const b64 = btoa(binary);
  return apiJson("/api/app/extract-file", {
    method: "POST",
    body: JSON.stringify({
      name: file.name || "file.txt",
      mime: file.type || "",
      dataBase64: b64,
    }),
  });
}

export async function readClipboardImages(clipboardData) {
  const files = [];
  if (clipboardData && clipboardData.items) {
    for (const item of clipboardData.items) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  } else if (clipboardData && clipboardData.files) {
    for (const f of clipboardData.files) files.push(f);
  }
  return files;
}

export async function consumeSseStream(res, onEvent) {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  const processBlock = (block) => {
    const lines = block.split(/\r?\n/);
    let eventName = "message";
    const dataParts = [];
    for (const l of lines) {
      if (l.startsWith(":")) {
        onEvent("__keepalive__", null);
        return;
      }
      if (l.startsWith("event:")) {
        eventName = l.slice(6).trim();
      } else if (l.startsWith("data:")) {
        dataParts.push(l.slice(5).trimStart());
      }
    }
    if (dataParts.length === 0) return;
    const raw = dataParts.join("\n").trim();
    if (!raw || raw === "[DONE]") return;
    try {
      const parsed = JSON.parse(raw);
      onEvent(eventName, parsed);
    } catch {
      onEvent(eventName, { raw });
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    while (true) {
      const match = /\r?\n\r?\n/.exec(buf);
      if (!match) break;
      const frame = buf.slice(0, match.index);
      buf = buf.slice(match.index + match[0].length);
      if (frame.trim()) processBlock(frame);
    }
  }
  if (buf.trim()) processBlock(buf.trim());
}

const appState = {
  boot: null,
  activeTab: "chat",
  eventsSource: null,
  messageNotificationCleanup: null,
  notificationCenterCleanup: null,
  messageNotificationTimer: null,
  messageNotificationsUnsupported: false,
  switchTab: null,
  reconnectTimer: null,
  autoPollTimer: null,
  focusHandler: null,
  visHandler: null,
  listeners: new Set(),
  tabsApi: {},
};

// Handle file drops across the window. The RAG zones have their own upload flow.
function dropHandler(event) {
  if (event.target.closest?.(".rag-drop-zone") || document.querySelector("dialog[open], .modal-backdrop")) return;
  const panel = document.getElementById("panel-" + appState.activeTab);
  if (!panel || panel.hidden || panel.querySelector("#ag-panel-chat[hidden]")) return;
  return appState.tabsApi[appState.activeTab]?.addFiles;
}

document.addEventListener("dragover", (event) => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  const handler = dropHandler(event);
  document.body.classList.toggle("file-drop-active", Boolean(handler));
  if (event.defaultPrevented) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = handler ? "copy" : "none";
});
document.addEventListener("dragleave", (event) => {
  if (!event.relatedTarget) document.body.classList.remove("file-drop-active");
});
document.addEventListener("drop", (event) => {
  document.body.classList.remove("file-drop-active");
  if (event.defaultPrevented || !event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  const files = Array.from(event.dataTransfer.files);
  if (files.length) dropHandler(event)?.(files);
});

export function subscribeAppEvents(fn) {
  appState.listeners.add(fn);
  return () => appState.listeners.delete(fn);
}

export async function saveHarnessStatePatch(patch) {
  if (!patch || typeof patch !== "object") return;
  if (appState.boot) {
    const cur = appState.boot.harnessState && typeof appState.boot.harnessState === "object"
      ? { ...appState.boot.harnessState }
      : {};
    for (const [k, v] of Object.entries(patch)) {
      if (k === "agentSettings" && v && typeof v === "object") {
        cur.agentSettings = { ...(cur.agentSettings || {}), ...v };
      } else {
        cur[k] = v;
      }
    }
    appState.boot.harnessState = cur;
  }
  const res = await apiJson("/api/app/prefs", {
    method: "POST",
    body: JSON.stringify({ harnessState: patch }),
  });
  if (res?.harnessState && appState.boot) {
    appState.boot.harnessState = res.harnessState;
  }
  return res;
}

export async function openExternalUrl(url) {
  try {
    const res = await apiJson("/api/app/open-external", {
      method: "POST",
      body: JSON.stringify({ url }),
    });
    if (res?.ok) return true;
  } catch {
    showToast("Не удалось открыть ссылку", "error");
  }
  return false;
}

export function splitRagChunksClient(text, chunkSize = 1600, overlap = 160) {
  const clean = String(text || "").trim();
  if (!clean) return [];
  const out = [];
  let pos = 0;
  const n = clean.length;
  while (pos < n) {
    let end = Math.min(pos + chunkSize, n);
    if (end < n) {
      const nl = clean.lastIndexOf("\n", end);
      if (nl > pos + Math.floor(chunkSize * 0.5)) end = nl;
    }
    const piece = clean.slice(pos, end).trim();
    if (piece) out.push(piece);
    if (end >= n) break;
    pos = Math.max(end - overlap, pos + 1);
  }
  return out;
}

export async function uploadFilesToRag({ files, folderId = 0, suggestedFolderName = "", onStatus } = {}) {
  const fileList = Array.from(files || []);
  if (!fileList.length) return { ok: false, cancelled: true };

  let targetId = Number(folderId || 0) || 0;
  if (!targetId) {
    const relName = fileList[0]?.webkitRelativePath ? String(fileList[0].webkitRelativePath).split("/")[0] : "";
    const defName = (suggestedFolderName || relName || (fileList.length === 1 ? fileList[0].name.replace(/\.[^.]+$/, "") : "Документы RAG")).slice(0, 100);
    const chosenName = await promptDialog({
      title: "Создать папку RAG для загрузки",
      message: `Выбрано файлов: ${fileList.length}. Укажите название новой папки базы знаний:`,
      defaultValue: defName,
      placeholder: "Название папки RAG",
      confirmLabel: "Создать и загрузить",
    });
    if (chosenName === null) return { ok: false, cancelled: true };
    const cleanName = chosenName.trim() || defName;
    const created = await apiJson("/api/ai/rag", { method: "POST", body: JSON.stringify({ name: cleanName }) });
    targetId = Number(created?.folder?.id || 0);
    if (!targetId) throw new Error("Не удалось создать папку RAG");
  }

  const items = [];
  let skipped = 0;
  for (let i = 0; i < fileList.length; i++) {
    const file = fileList[i];
    if (onStatus) onStatus(`Чтение файлов: ${i + 1}/${fileList.length}…`);
    try {
      const parsed = await readBrowserFileToAttachment(file);
      if (parsed?.text && String(parsed.text).trim()) {
        const relPath = (file.webkitRelativePath || parsed.name || file.name || "file").slice(0, 400);
        const chunks = splitRagChunksClient(parsed.text);
        if (chunks.length) items.push({ path: relPath, chunks });
        else skipped++;
      } else {
        skipped++;
      }
    } catch {
      skipped++;
    }
  }
  if (!items.length) {
    throw new Error("В выбранных файлах не найден читаемый текст для RAG");
  }

  let totalAdded = 0;
  let batch = [];
  let batchChars = 0;
  let uploadedItems = 0;
  const flush = async () => {
    if (!batch.length) return;
    if (onStatus) onStatus(`Загрузка в базу: ${uploadedItems}/${items.length}…`);
    const res = await apiJson("/api/ai/rag/chunks", {
      method: "POST",
      body: JSON.stringify({ folderId: targetId, items: batch }),
    });
    totalAdded += Number(res?.added || 0);
    uploadedItems += batch.length;
    batch = [];
    batchChars = 0;
  };
  for (const item of items) {
    const chLen = item.chunks.reduce((s, c) => s + c.length, 0);
    if (batch.length && (batch.length >= 80 || batchChars + chLen > 2_000_000)) {
      await flush();
    }
    batch.push(item);
    batchChars += chLen;
  }
  await flush();
  if (onStatus) onStatus(`✓ Загружено фрагментов: ${totalAdded}${skipped ? ` (пропущено файлов: ${skipped})` : ""}`);
  return { ok: true, folderId: targetId, added: totalAdded, filesIndexed: items.length, skipped };
}

export async function importFolderToRagNative({ folderId = 0, folderName = "", onStatus } = {}) {
  if (onStatus) onStatus("Выбор и индексация папки с ПК…");
  const res = await apiJson("/api/app/rag/import-folder", {
    method: "POST",
    body: JSON.stringify({
      ...(folderId > 0 ? { folderId } : {}),
      ...(folderName ? { folderName } : {}),
    }),
  });
  if (res?.cancelled) {
    if (onStatus) onStatus("");
    return { ok: false, cancelled: true };
  }
  if (onStatus) {
    onStatus(`✓ Загружено файлов: ${res.filesIndexed || 0}, фрагментов: ${res.addedChunks || 0}`);
  }
  return res;
}

async function readClipboardTextReliable() {
  try {
    if (navigator.clipboard?.readText) {
      const txt = await navigator.clipboard.readText();
      if (typeof txt === "string" && txt.length > 0) return txt;
    }
  } catch {
    /* WebView2 / pywebview без разрешения Clipboard API */
  }
  try {
    const res = await apiJson("/api/app/clipboard");
    if (typeof res?.text === "string") return res.text;
  } catch {
    /* ignore */
  }
  return "";
}

async function writeClipboardTextReliable(text) {
  const val = String(text || "");
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(val);
  } catch {
    /* ignore */
  }
  apiJson("/api/app/clipboard", { method: "POST", body: JSON.stringify({ text: val }) }).catch(() => {});
}

function isEditableInput(el) {
  if (!el) return false;
  if (el.tagName === "TEXTAREA") return !el.disabled && !el.readOnly;
  if (el.tagName === "INPUT") {
    const t = (el.type || "text").toLowerCase();
    const textTypes = new Set(["text", "search", "url", "email", "password", "tel", "number"]);
    return textTypes.has(t) && !el.disabled && !el.readOnly;
  }
  return Boolean(el.isContentEditable);
}

function initGlobalContextMenu() {
  if (window.__crmContextMenuBound) return;
  window.__crmContextMenuBound = true;
  let activeMenu = null;

  const closeMenu = () => {
    if (activeMenu) {
      activeMenu.remove();
      activeMenu = null;
    }
  };

  document.addEventListener("mousedown", (ev) => {
    if (activeMenu && !activeMenu.contains(ev.target)) closeMenu();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") closeMenu();
  });
  window.addEventListener("blur", closeMenu);
  window.addEventListener("resize", closeMenu);
  document.addEventListener("scroll", closeMenu, true);

  document.addEventListener("contextmenu", (ev) => {
    if (ev.shiftKey) return;
    const rawTarget = ev.target;
    const field = rawTarget?.closest?.("input, textarea, [contenteditable='true']") || null;
    const isInputOrTa = field && (field.tagName === "INPUT" || field.tagName === "TEXTAREA");
    const editable = isEditableInput(field);
    const selectionText = String(window.getSelection?.()?.toString() || "");
    const fieldSelStart = isInputOrTa && typeof field.selectionStart === "number" ? field.selectionStart : 0;
    const fieldSelEnd = isInputOrTa && typeof field.selectionEnd === "number" ? field.selectionEnd : 0;
    const hasFieldSel = isInputOrTa && fieldSelEnd > fieldSelStart;
    const isPassword = isInputOrTa && (field.type || "").toLowerCase() === "password";
    const copyText = hasFieldSel ? (isPassword ? "" : String(field.value || "").slice(fieldSelStart, fieldSelEnd)) : selectionText;

    if (!editable && !isInputOrTa && !copyText) return;

    ev.preventDefault();
    closeMenu();

    const menu = document.createElement("div");
    menu.className = "ctx-menu";
    menu.setAttribute("role", "menu");

    const addItem = (label, kbd, disabled, onClick) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ctx-menu-item";
      btn.disabled = Boolean(disabled);
      btn.innerHTML = `<span>${esc(label)}</span>${kbd ? `<span class="ctx-menu-kbd">${esc(kbd)}</span>` : ""}`;
      btn.onmousedown = (e) => e.preventDefault();
      btn.onclick = async () => {
        closeMenu();
        await onClick();
      };
      menu.appendChild(btn);
    };

    if (editable) {
      addItem("📥 Вставить", "Ctrl+V", false, async () => {
        const clipText = await readClipboardTextReliable();
        if (!clipText) return;
        field.focus();
        if (isInputOrTa) {
          const val = String(field.value || "");
          const s = Math.min(fieldSelStart, val.length);
          const e = Math.min(Math.max(fieldSelEnd, s), val.length);
          if (typeof field.setRangeText === "function" && (field.type || "text").toLowerCase() !== "number") {
            field.setRangeText(clipText, s, e, "end");
          } else {
            field.value = val.slice(0, s) + clipText + val.slice(e);
            try {
              field.setSelectionRange(s + clipText.length, s + clipText.length);
            } catch {}
          }
          field.dispatchEvent(new Event("input", { bubbles: true }));
          field.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (field.isContentEditable) {
          document.execCommand("insertText", false, clipText);
        }
      });
      addItem("✂ Вырезать", "Ctrl+X", !hasFieldSel || isPassword, async () => {
        if (!copyText) return;
        await writeClipboardTextReliable(copyText);
        field.focus();
        if (isInputOrTa) {
          const val = String(field.value || "");
          if (typeof field.setRangeText === "function" && (field.type || "text").toLowerCase() !== "number") {
            field.setRangeText("", fieldSelStart, fieldSelEnd, "end");
          } else {
            field.value = val.slice(0, fieldSelStart) + val.slice(fieldSelEnd);
          }
          field.dispatchEvent(new Event("input", { bubbles: true }));
          field.dispatchEvent(new Event("change", { bubbles: true }));
        }
      });
    }

    addItem("📋 Копировать", "Ctrl+C", !copyText, async () => {
      if (copyText) await writeClipboardTextReliable(copyText);
    });

    if (isInputOrTa) {
      const sep = document.createElement("div");
      sep.className = "ctx-menu-sep";
      menu.appendChild(sep);
      addItem("☑ Выделить всё", "Ctrl+A", !String(field.value || "").length, () => {
        field.focus();
        field.select();
      });
    }

    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    const x = Math.min(ev.clientX, Math.max(6, window.innerWidth - rect.width - 8));
    const y = Math.min(ev.clientY, Math.max(6, window.innerHeight - rect.height - 8));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    activeMenu = menu;
  });
}
initGlobalContextMenu();

function initGlobalDownloadDelegate() {
  if (window.__crmDownloadDelegateBound) return;
  window.__crmDownloadDelegateBound = true;
  document.addEventListener("click", (ev) => {
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const link = ev.target?.closest?.("a[data-app-download]");
    if (!link) return;
    const href = link.getAttribute("href") || "";
    if (!href || href === "#") return;
    ev.preventDefault();
    const dlName = link.getAttribute("data-dl-name") || link.getAttribute("download") || "";
    downloadFile({ url: href, name: dlName });
  });
}
initGlobalDownloadDelegate();

function applyTheme(theme) {
  const dark = theme !== "light";
  document.documentElement.classList.toggle("dark", dark);
}

function renderLogin(state) {
  appState.notificationCenterCleanup?.();
  appState.notificationCenterCleanup = null;
  appState.messageNotificationCleanup?.();
  appState.messageNotificationCleanup = null;
  clearInterval(appState.messageNotificationTimer);
  appState.messageNotificationTimer = null;
  document.getElementById("toast-container")?.replaceChildren();
  if (appState.autoPollTimer) { clearInterval(appState.autoPollTimer); appState.autoPollTimer = null; }
  if (appState.reconnectTimer) { clearTimeout(appState.reconnectTimer); appState.reconnectTimer = null; }
  if (appState.focusHandler) { window.removeEventListener("focus", appState.focusHandler); appState.focusHandler = null; }
  if (appState.visHandler) { document.removeEventListener("visibilitychange", appState.visHandler); appState.visHandler = null; }
  applyTheme(state.theme);
  const root = document.getElementById("app-root");
  root.innerHTML = `
    <div class="login-wrap">
      <div class="card glow-accent login-card">
        <div class="row mb-2">
          <div class="logo-box">✦</div>
          <div>
            <h1 class="header-title">Nova CRM · ИИ Harness</h1>
            <p class="header-subtitle">Подключитесь к базе данных через учётку сайта CRM</p>
          </div>
        </div>

        <form id="login-form" class="col mt-3">
          <div>
            <label class="field-label">1. Адрес сервера CRM</label>
            <div class="row">
              <input id="login-url" class="input" style="flex:1" value="${esc(state.crmUrl || "http://localhost:3000")}" placeholder="https://crm.example.com или http://localhost:3000" required />
              <button type="button" id="btn-check-crm" class="btn btn-sm">Проверить</button>
            </div>
            <div id="crm-check-msg" class="mt-1" style="font-size:11px;"></div>
          </div>

          <div>
            <label class="field-label">2. Email</label>
            <input id="login-email" type="email" class="input" value="${esc(state.crmEmail || "")}" placeholder="user@company.com" required />
          </div>

          <div>
            <label class="field-label">Пароль</label>
            <input id="login-password" type="password" class="input" placeholder="••••••••" required />
          </div>

          <div id="totp-wrap" style="display:none;">
            <label class="field-label">Код двухфакторной аутентификации (2FA)</label>
            <input id="login-totp" class="input mono" placeholder="6-значный код" maxlength="10" />
          </div>

          <label class="row mt-1" style="cursor:pointer; font-size:11.5px;">
            <input id="login-remember" type="checkbox" ${state.rememberKey ? "checked" : ""} />
            <span>Запомнить сессию и ключи на этом компьютере</span>
          </label>

          <div id="login-error" class="alert-box alert-error" style="${authBannerNotice ? "display:block;" : "display:none;"}">${authBannerNotice ? esc(authBannerNotice) : ""}</div>

          <button type="submit" id="btn-login-submit" class="btn btn-primary mt-2" style="width:100%; padding:10px;">
            Войти в Nova CRM Harness
          </button>
        </form>

        <div class="row-between mt-3" style="font-size:11px; color:var(--muted);">
          <span>Версия ${esc(state.appVersion || "")}</span>
          <button type="button" id="btn-toggle-theme-login" class="btn btn-xs btn-ghost">
            ${state.theme === "light" ? "🌙 Тёмная тема" : "☀️ Светлая тема"}
          </button>
        </div>
      </div>
    </div>
  `;

  const urlEl = document.getElementById("login-url");
  const checkMsgEl = document.getElementById("crm-check-msg");
  const errEl = document.getElementById("login-error");
  const totpWrap = document.getElementById("totp-wrap");

  document.getElementById("btn-toggle-theme-login").onclick = async () => {
    const next = state.theme === "light" ? "dark" : "light";
    state.theme = next;
    applyTheme(next);
    await apiJson("/api/app/theme", { method: "POST", body: JSON.stringify({ theme: next }) }).catch(() => {});
    renderLogin(state);
  };

  document.getElementById("btn-check-crm").onclick = async () => {
    checkMsgEl.innerHTML = `<span class="muted">Проверяю доступность сервера…</span>`;
    try {
      const res = await apiJson("/api/app/crm/check", {
        method: "POST",
        body: JSON.stringify({ serverUrl: urlEl.value }),
      });
      checkMsgEl.innerHTML = `<span class="text-emerald">✓ ${esc(res.message)}</span>`;
      if (res.serverUrl) urlEl.value = res.serverUrl;
    } catch (err) {
      checkMsgEl.innerHTML = `<span class="text-red">✕ ${esc(err.message)}</span>`;
    }
  };

  document.getElementById("login-form").onsubmit = async (ev) => {
    ev.preventDefault();
    authBannerNotice = "";
    errEl.style.display = "none";
    const btn = document.getElementById("btn-login-submit");
    btn.disabled = true;
    btn.textContent = "Подключение к CRM…";
    try {
      await apiJson("/api/app/crm/login", {
        method: "POST",
        body: JSON.stringify({
          serverUrl: urlEl.value,
          email: document.getElementById("login-email").value,
          password: document.getElementById("login-password").value,
          totpCode: document.getElementById("login-totp").value,
          remember: document.getElementById("login-remember").checked,
        }),
      });
      await boot();
    } catch (err) {
      if (err.data && err.data.requiresTotp) {
        totpWrap.style.display = "block";
        document.getElementById("login-totp").focus();
      }
      errEl.textContent = err.message;
      errEl.style.display = "block";
      btn.disabled = false;
      btn.textContent = "Войти в Nova CRM Harness";
    }
  };
}

function openTeamConversationFromNotification(chat) {
  if (typeof window !== "undefined") {
    try { window.focus(); } catch {}
  }
  const switchTab = appState.switchTab;
  if (typeof switchTab === "function") switchTab("team");
  const teamApi = appState.tabsApi.team;
  if (!teamApi || typeof teamApi.openConversation !== "function") return;
  teamApi.openConversation({
    roomId: Number(chat.roomId) || 0,
    peerId: chat.recipientId !== null && chat.recipientId !== undefined ? Number(chat.senderId) || 0 : 0,
  });
}

function openTaskInCrm(taskId) {
  const url = new URL("/tasks", appState.boot.crmUrl);
  url.searchParams.set("task", String(taskId));
  void openExternalUrl(url.href);
}

function showBrowserMessageNotification(chat, title, body) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return false;
  try {
    const notification = new Notification(title, { body, tag: chat.taskId ? `crm-task-${chat.taskId}` : `crm-chat-${chat.messageId}` });
    notification.onclick = () => {
      try { notification.close(); } catch {}
      if (chat.taskId) openTaskInCrm(chat.taskId);
      else openTeamConversationFromNotification(chat);
    };
    setTimeout(() => { try { notification.close(); } catch {} }, 9000);
    return true;
  } catch {
    // Some embedded WebViews expose Notification but block the native OS prompt.
    appState.messageNotificationsUnsupported = true;
    appState.tabsApi.team?.updateNotificationButton?.();
    return false;
  }
}

function showDesktopMessageNotification(chat) {
  const title = chat.roomName ? `${chat.senderName || "Новое сообщение"} · ${chat.roomName}` : (chat.senderName || "Новое сообщение");
  const body = String(chat.preview || "Новое сообщение").slice(0, 180);
  const hidden = document.hidden || !document.hasFocus();
  const inTeamTab = appState.activeTab === "team";
  const nativeNotificationsAvailable = Boolean(appState.boot?.nativeNotificationsAvailable);
  const nativeNotificationsEnabled = Boolean(appState.boot?.harnessState?.desktopNotificationsEnabled);
  if (hidden && nativeNotificationsAvailable) {
    if (nativeNotificationsEnabled) {
      void apiJson("/api/app/notification", {
        method: "POST",
        body: JSON.stringify({ title, message: body }),
      }).catch(() => {
        // Keep browser notifications as a fallback if the Python bridge fails.
        showBrowserMessageNotification(chat, title, body);
      });
    }
    // Respect the in-app opt-out instead of falling through to browser notifications.
    return;
  }
  if (hidden && showBrowserMessageNotification(chat, title, body)) return;
  if (!hidden && chat.taskId) {
    const button = document.createElement("button");
    button.className = "toast task-toast";
    button.type = "button";
    button.textContent = `${title} · ${body}`;
    button.onclick = () => {
      openTaskInCrm(chat.taskId);
      button.remove();
    };
    document.getElementById("toast-container")?.appendChild(button);
    setTimeout(() => button.remove(), 12000);
  } else if (!hidden && !inTeamTab) {
    showToast(`${title}: ${body}`, "info");
  }
}

function startDesktopMessageNotifications() {
  if (appState.messageNotificationCleanup) {
    try { appState.messageNotificationCleanup(); } catch {}
    appState.messageNotificationCleanup = null;
  }
  if (appState.messageNotificationTimer) {
    clearInterval(appState.messageNotificationTimer);
    appState.messageNotificationTimer = null;
  }
  const userId = Number(appState.boot?.profile?.user?.id) || 0;
  if (!userId || !appState.boot?.authenticated) return;
  let cursor = 0;
  let baselineReady = false;
  const queued = [];
  const seen = new Set();
  const display = (chat) => {
    const id = Number(chat?.messageId ?? chat?.id) || 0;
    if (!id || seen.has(id) || Number(chat.senderId) === userId) return;
    seen.add(id);
    if (seen.size > 300) seen.delete(seen.values().next().value);
    cursor = Math.max(cursor, id);
    showDesktopMessageNotification({
      ...chat,
      messageId: id,
      senderName: chat.senderName || "Новое сообщение",
      preview: chat.preview || chat.content || "Новое сообщение",
    });
  };
  const unsubscribe = subscribeAppEvents((event) => {
    if (event?.scope !== "chat" || !event.chat) return;
    if (!baselineReady) queued.push(event.chat);
    else display(event.chat);
  });
  const stopAssignments = watchTaskAssignments({
    userId,
    server: appState.boot.crmUrl,
    canDisplay: () => {
      if (!document.hidden && document.hasFocus()) return true;
      if (appState.boot?.nativeNotificationsAvailable) {
        return Boolean(appState.boot.harnessState?.desktopNotificationsEnabled);
      }
      return typeof Notification !== "undefined" && Notification.permission === "granted";
    },
    load: () => apiJson("/api/tasks/notifications"),
    subscribe: (refresh) => subscribeAppEvents((event) => {
      if (event?.scope === "tasks") refresh();
    }),
    notify: (task) => showDesktopMessageNotification({
      taskId: task.id,
      senderName: `Вам назначена задача #${task.id}`,
      preview: taskNotificationText(task),
    }),
  });
  appState.messageNotificationCleanup = () => {
    unsubscribe();
    stopAssignments();
  };
  const baseline = async () => {
    try {
      const data = await apiJson("/api/chat/notifications?after=0");
      cursor = Math.max(cursor, Number(data.lastId) || 0);
      baselineReady = true;
      for (const event of queued.splice(0)) {
        const eventId = Number(event.messageId) || 0;
        if (eventId > cursor) display(event);
        else if (eventId) seen.add(eventId);
      }
    } catch {
      baselineReady = true;
      for (const event of queued.splice(0)) display(event);
    }
  };
  void baseline();
  const poll = async () => {
    if (!baselineReady) return;
    try {
      const data = await apiJson(`/api/chat/notifications?after=${cursor}`);
      const messages = Array.isArray(data.messages) ? data.messages : [];
      for (const message of messages) display(message);
      const newestVisibleMessage = messages.reduce((max, message) => Math.max(max, Number(message.id) || 0), 0);
      // Endpoint batches at most five rows; do not jump past the rest of a backlog.
      cursor = Math.max(cursor, newestVisibleMessage || Number(data.lastId) || 0);
    } catch {
      /* SSE remains the primary channel; retry quietly on the next tick */
    }
  };
  appState.messageNotificationTimer = setInterval(poll, 20000);
}

function startEventsStream() {
  if (appState.eventsSource) {
    try { appState.eventsSource.close(); } catch {}
    appState.eventsSource = null;
  }
  if (appState.reconnectTimer) {
    clearTimeout(appState.reconnectTimer);
    appState.reconnectTimer = null;
  }
  const src = new EventSource(withHtQuery("/api/events"));
  const notify = (kind, rawData) => {
    try {
      const payload = rawData ? JSON.parse(rawData) : {};
      for (const fn of appState.listeners) fn({ ...payload, _event: kind });
    } catch {
      /* ignore */
    }
  };
  src.addEventListener("update", (ev) => notify("update", ev.data));
  src.onmessage = (ev) => notify("message", ev.data);
  src.onerror = () => {
    try { src.close(); } catch {}
    if (appState.eventsSource === src) appState.eventsSource = null;
    if (!appState.reconnectTimer) {
      appState.reconnectTimer = setTimeout(() => {
        appState.reconnectTimer = null;
        if (appState.boot?.authenticated) startEventsStream();
      }, 5000);
    }
  };
  appState.eventsSource = src;
}

function renderMain(state) {
  appState.notificationCenterCleanup?.();
  appState.notificationCenterCleanup = null;
  applyTheme(state.theme);
  const profile = state.profile || {};
  const user = profile.user || {};
  const agentAllowed = Boolean(user.canUseAgent);
  const operatorAllowed = Boolean(user.canUseOperator);

  const tabs = [
    { id: "chat", label: "💬 Чат с моделью", hint: "Диалог с моделью, файлы, картинки, RAG, режимы раздумий" },
    { id: "team", label: "👥 Команда и чат", hint: "Сотрудники, личные переписки, группы, общий чат и боты" },
  ];
  if (agentAllowed) {
    tabs.push({ id: "agent", label: "🤖 Агент", hint: "Агент с инструментами, песочница, субагенты и Надсмотрщик" });
  }
  if (operatorAllowed) {
    tabs.push({ id: "operator", label: "🖥️ Оператор", hint: "Бот управления рабочим столом, планировщик и очередь задач" });
  }
  tabs.push({ id: "limits", label: "📊 Лимиты и расход", hint: "Квоты по ролям, расход токенов и диагностика .exe" });

  if (!tabs.some((t) => t.id === appState.activeTab)) {
    appState.activeTab = "chat";
  }

  const root = document.getElementById("app-root");
  root.innerHTML = `
    <div class="app-shell ${appState.activeTab === "team" ? "team-view-active" : ""}">
      <header class="app-header">
        <div class="header-title-wrap">
          <div class="logo-box">✦</div>
          <div>
            <h1 class="header-title">CRM · Команда и ИИ</h1>
            <p class="header-subtitle">
              <span class="mono">${esc(state.crmUrl)}</span> ·
              <b>${esc(user.name || "")}</b> (${esc(user.roleLabel || user.role || "")})
            </p>
          </div>
        </div>
        <div class="header-actions">
          ${agentAllowed ? `<span id="hdr-agent-badge" class="badge"><span class="dot ${state.agentHealth?.available ? "dot-green" : "dot-gray"}"></span> Агент</span>` : ""}
          ${operatorAllowed ? `<span id="hdr-op-badge" class="badge"><span class="dot ${state.operatorRunning ? "dot-green" : "dot-gray"}"></span> Оператор</span>` : ""}
          <div id="notification-center"></div>
          <button type="button" id="btn-refresh-profile" class="btn btn-sm" title="Обновить профиль и лимиты с сервера CRM">↻ Синхронизировать</button>
          <button type="button" id="btn-toggle-theme" class="btn btn-sm" title="Переключить тему">${state.theme === "light" ? "🌙" : "☀️"}</button>
          <button type="button" id="btn-logout" class="btn btn-sm btn-danger">Выйти</button>
        </div>
      </header>

      <nav class="tabs-bar" role="tablist">
        ${tabs.map((t) => `
          <button type="button" role="tab" class="tab-btn ${t.id === appState.activeTab ? "active" : ""}" data-main-tab="${t.id}" title="${esc(t.hint)}">
            ${esc(t.label)}
          </button>
        `).join("")}
      </nav>

      <main id="tabs-panels">
        ${tabs.map((t) => `<section class="tab-panel" id="panel-${t.id}" ${t.id === appState.activeTab ? "" : "hidden"}></section>`).join("")}
      </main>
    </div>
  `;

  const refreshActiveTab = (opts = {}) => {
    const api = appState.tabsApi[appState.activeTab];
    if (api && typeof api.refresh === "function") {
      try {
        return api.refresh(opts);
      } catch {
        return null;
      }
    }
    return null;
  };

  const switchTab = (tabId) => {
    appState.activeTab = tabId;
    root.querySelector(".app-shell")?.classList.toggle("team-view-active", tabId === "team");
    document.querySelectorAll("[data-main-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-main-tab") === tabId);
    });
    document.querySelectorAll(".tab-panel").forEach((panel) => {
      panel.hidden = panel.id !== `panel-${tabId}`;
    });
    apiJson("/api/app/prefs", {
      method: "POST",
      body: JSON.stringify({ harnessState: { activeTab: tabId } }),
    }).catch(() => {});
    refreshActiveTab({ reason: "tab" });
  };
  appState.switchTab = switchTab;

  document.querySelectorAll("[data-main-tab]").forEach((btn) => {
    btn.onclick = () => switchTab(btn.getAttribute("data-main-tab"));
  });

  document.getElementById("btn-toggle-theme").onclick = async () => {
    const next = state.theme === "light" ? "dark" : "light";
    state.theme = next;
    applyTheme(next);
    document.getElementById("btn-toggle-theme").textContent = next === "light" ? "🌙" : "☀️";
    await apiJson("/api/app/theme", { method: "POST", body: JSON.stringify({ theme: next }) }).catch(() => {});
  };

  document.getElementById("btn-refresh-profile").onclick = async () => {
    try {
      const res = await apiJson("/api/app/crm/refresh", { method: "POST", body: JSON.stringify({}) });
      state.profile = res.profile;
      showToast("Профиль и права обновлены", "ok");
      renderMain(state);
    } catch (err) {
      showToast(err.message, "error");
      if (err.status === 401) await boot();
    }
  };

  document.getElementById("btn-logout").onclick = async () => {
    if (appState.messageNotificationCleanup) { try { appState.messageNotificationCleanup(); } catch {} appState.messageNotificationCleanup = null; }
    if (appState.messageNotificationTimer) { clearInterval(appState.messageNotificationTimer); appState.messageNotificationTimer = null; }
    if (appState.eventsSource) {
      try { appState.eventsSource.close(); } catch {}
      appState.eventsSource = null;
    }
    await apiJson("/api/app/crm/logout", { method: "POST", body: "{}" }).catch(() => {});
    await boot();
  };

  const ctx = {
    getState: () => appState.boot,
    isDesktopNotificationsUnsupported: () => appState.messageNotificationsUnsupported,
    markDesktopNotificationsUnsupported: () => { appState.messageNotificationsUnsupported = true; },
    refreshProfile: async () => {
      const res = await apiJson("/api/app/crm/refresh", { method: "POST", body: JSON.stringify({}) });
      appState.boot.profile = res.profile;
      return res.profile;
    },
    updateHeaderStatuses: ({ agentRunning, operatorRunning }) => {
      const ab = document.getElementById("hdr-agent-badge");
      if (ab && agentRunning !== undefined) {
        ab.innerHTML = `<span class="dot ${agentRunning ? "dot-green" : "dot-gray"}"></span> Агент`;
      }
      const ob = document.getElementById("hdr-op-badge");
      if (ob && operatorRunning !== undefined) {
        ob.innerHTML = `<span class="dot ${operatorRunning ? "dot-green" : "dot-gray"}"></span> Оператор`;
      }
    },
    switchToOperatorTab: () => {
      if (operatorAllowed) switchTab("operator");
    },
  };

  appState.tabsApi = {};
  appState.tabsApi.chat = mountChatTab(document.getElementById("panel-chat"), ctx);
  appState.tabsApi.team = mountTeamTab(document.getElementById("panel-team"), ctx);
  if (agentAllowed) {
    appState.tabsApi.agent = mountAgentTab(document.getElementById("panel-agent"), ctx);
  }
  if (operatorAllowed) {
    appState.tabsApi.operator = mountOperatorTab(document.getElementById("panel-operator"), ctx);
  }
  appState.tabsApi.limits = mountLimitsTab(document.getElementById("panel-limits"), ctx);

  startDesktopMessageNotifications();
  appState.notificationCenterCleanup = mountNotificationCenter({
    hosts: [document.getElementById("notification-center")],
    userId: Number(user.id),
    request: apiJson,
    subscribe: (refresh) => subscribeAppEvents((event) => {
      if (event?.scope === "tasks" || event?.scope === "chat") refresh();
    }),
    navigate: (item) => {
      if (item.taskId) openTaskInCrm(item.taskId);
      else openTeamConversationFromNotification(item);
    },
  });
  startEventsStream();

  // Автообновление контента при возврате фокуса, смене видимости и мягком фоновом тике
  if (appState.autoPollTimer) clearInterval(appState.autoPollTimer);
  if (appState.focusHandler) window.removeEventListener("focus", appState.focusHandler);
  if (appState.visHandler) document.removeEventListener("visibilitychange", appState.visHandler);

  let lastFocusRefresh = 0;
  const triggerSoftRefresh = (reason) => {
    const now = Date.now();
    if (now - lastFocusRefresh < 1200) return;
    lastFocusRefresh = now;
    if (document.hidden) return;
    const modalOpen = Boolean(document.querySelector(".modal-backdrop"));
    if (modalOpen) return;
    refreshActiveTab({ reason, background: true });
  };
  appState.focusHandler = () => triggerSoftRefresh("focus");
  appState.visHandler = () => { if (!document.hidden) triggerSoftRefresh("visibility"); };
  window.addEventListener("focus", appState.focusHandler);
  document.addEventListener("visibilitychange", appState.visHandler);
  appState.autoPollTimer = setInterval(() => {
    if (!document.hidden && appState.boot?.authenticated) {
      refreshActiveTab({ reason: "poll", background: true });
    }
  }, 6000);
}

async function boot(opts = {}) {
  const state = await apiJson("/api/app/state");
  appState.boot = state;
  if (state.harnessState?.activeTab) {
    appState.activeTab = state.harnessState.activeTab;
  }
  if (state.authenticated && !opts.skipRefresh) {
    try {
      const refRes = await apiFetch("/api/app/crm/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (refRes.status === 401) {
        state.authenticated = false;
        state.profile = null;
        authBannerNotice = "Сессия CRM истекла или была сброшена — войдите снова.";
      } else if (refRes.ok) {
        const refData = await refRes.json().catch(() => null);
        if (refData?.profile) state.profile = refData.profile;
      }
    } catch {
      /* сервер временно недоступен — используем сохранённый профиль */
    }
  }
  if (!state.authenticated) {
    renderLogin(state);
    return;
  }
  authBannerNotice = "";
  renderMain(state);
}

boot().catch((err) => {
  const root = document.getElementById("app-root");
  if (root) {
    root.innerHTML = `<div class="login-wrap"><div class="card login-card"><div class="alert-box alert-error">Ошибка запуска: ${esc(err.message)}</div></div></div>`;
  }
});
