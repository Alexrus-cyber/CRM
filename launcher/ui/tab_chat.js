import {
  apiFetch,
  apiJson,
  bindAndRestoreReasoningScroll,
  captureReasoningScroll,
  confirmDialog,
  consumeSseStream,
  esc,
  formatBytes,
  formatTokens,
  importFolderToRagNative,
  openImageModal,
  promptDialog,
  readBrowserFileToAttachment,
  readClipboardImages,
  renderMarkdown,
  showToast,
  subscribeAppEvents,
  syncReasoningBodyScroll,
  uploadFilesToRag,
} from "/app.js";
import { samePersistedChatMessage, shouldPreserveTrailingAssistantDraft } from "./history_sync.js";

export function mountChatTab(root, ctx) {
  const bootState = ctx.getState();
  const profile = bootState.profile || {};
  const limits = profile.limits || {};
  const presets = bootState.presets || {};
  const reasoningModes = bootState.reasoningModes || [];

  const st = {
    chats: [],
    chatSearch: "",
    activeChatId: 0,
    messages: [],
    openDetails: new Set(),
    reasoningScroll: new Map(),
    chatScroll: { sticky: true, scrollTop: 0 },
    sessionImagesExpanded: false,
    ragFolders: [],
    selectedRagId: 0,
    ragQuery: "",
    ragSearchHits: [],
    models: [],
    capabilitiesByModel: {},
    pendingFiles: [],
    streaming: false,
    abortCtrl: null,
    showSettings: false,
    settings: {
      baseUrl: bootState.localSettings?.baseUrl || "http://127.0.0.1:1234/v1",
      apiKey: "",
      model: bootState.localSettings?.model || "",
      hasSavedKey: false,
      apiKeyHint: "",
    },
    params: {
      system: "Ты — ассистент внутри CRM. Отвечай кратко и по делу, на русском языке.",
      temperature: null,
      topP: null,
      maxTokens: null,
      seed: null,
      reasoning: "default",
      thinkingBudget: null,
      sendThinkingFlag: true,
      ragChunks: 8,
      ragFull: false,
      contextLimit: 0,
      streamUsage: true,
    },
    monthlyUsed: limits.monthlyUsed || 0,
    monthlyLimit: limits.monthlyTokens,
  };

  root.innerHTML = `
    <div class="split-layout">
      <aside class="sidebar-col">
        <div class="card">
          <div class="row-between mb-2">
            <div>
              <div style="font-weight:600;">Диалоги</div>
              <div class="muted" style="font-size:11px;">Синхронизировано с БД сайта</div>
            </div>
            <button type="button" id="chat-new-btn" class="btn btn-sm btn-primary">+ Новый</button>
          </div>
          <div class="search-wrap">
            <input id="chat-search-input" class="input input-sm" placeholder="🔍 Поиск по чатам…" />
            <button type="button" id="chat-search-clear" class="search-clear" title="Очистить" style="display:none;">✕</button>
          </div>
          <div id="chat-list" class="item-list"></div>
        </div>

        <div class="card rag-drop-zone" id="chat-rag-card" ${limits.rag === false ? 'style="opacity:0.6"' : ""}>
          <div class="row-between mb-2">
            <div>
              <div style="font-weight:600;">База знаний (RAG)</div>
              <div class="muted" style="font-size:11px;">${limits.rag === false ? "Недоступно для вашей роли" : "Папки и файлы прямо в приложении"}</div>
            </div>
            <button type="button" id="rag-refresh-btn" class="btn btn-xs">↻</button>
          </div>
          <div class="row mb-2">
            <input id="rag-new-name" class="input input-sm" style="flex:1" placeholder="Новая папка RAG" ${limits.rag === false ? "disabled" : ""} />
            <button type="button" id="rag-create-btn" class="btn btn-sm" ${limits.rag === false ? "disabled" : ""}>+</button>
          </div>
          <div id="rag-folder-list" class="item-list" style="max-height:170px;"></div>
          <div class="row mt-2" ${limits.rag === false ? 'style="display:none"' : ""}>
            <label class="btn btn-sm" style="flex:1; cursor:pointer;">
              📄 Файлы
              <input id="rag-files-input" type="file" multiple hidden />
            </label>
            <button type="button" id="rag-dir-btn" class="btn btn-sm" style="flex:1;">📁 Папка ПК</button>
          </div>
          <div id="rag-upload-status" class="muted mt-1" style="font-size:11px;"></div>

          <div class="mt-2" ${limits.rag === false ? 'style="display:none"' : ""}>
            <div class="row">
              <input id="rag-search-q" class="input input-sm" style="flex:1" placeholder="Проверить поиск в папке…" />
              <button type="button" id="rag-search-btn" class="btn btn-xs">Найти</button>
            </div>
            <div id="rag-search-results" class="col mt-1" style="max-height:140px; overflow-y:auto;"></div>
          </div>
        </div>
      </aside>

      <div class="main-col">
        <div class="card-sm">
          <div class="row-between">
            <div class="row">
              <span id="chat-active-title" style="font-weight:600; font-size:13.5px;">Новый чат</span>
              <button type="button" id="chat-rename-btn" class="btn btn-xs btn-ghost" title="Переименовать чат" style="display:none;">✎</button>
              <span id="chat-tokens-badge" class="badge">токены: 0</span>
              <span id="chat-monthly-badge" class="badge badge-emerald">месяц: ${esc(formatTokens(st.monthlyUsed))} / ${esc(formatTokens(st.monthlyLimit))}</span>
            </div>
            <div class="row">
              <span id="chat-model-pill" class="badge badge-accent">${esc(st.settings.model || "модель из CRM или локальная")}</span>
              <button type="button" id="chat-toggle-settings" class="btn btn-sm">⚙ Модель и параметры</button>
            </div>
          </div>

          <div id="chat-settings-panel" class="mt-3 pt-2" style="display:none; border-top:1px solid var(--border);">
            <div class="grid-3">
              <div>
                <label class="field-label">Пресет провайдера</label>
                <select id="chat-preset" class="select select-sm">
                  <option value="">— выбрать пресет —</option>
                  ${Object.entries(presets).map(([k, p]) => `<option value="${esc(k)}">${esc(p.label)}</option>`).join("")}
                </select>
              </div>
              <div>
                <label class="field-label">Base URL (/v1)</label>
                <input id="chat-base-url" class="input input-sm" value="${esc(st.settings.baseUrl)}" placeholder="http://127.0.0.1:1234/v1" />
              </div>
              <div>
                <label class="field-label">API ключ <span id="chat-key-hint" class="muted"></span></label>
                <input id="chat-api-key" type="password" class="input input-sm" placeholder="Оставьте пустым, если сохранён в CRM или локальный" />
              </div>
            </div>

            <div class="grid-3 mt-2">
              <div>
                <label class="field-label">Модель</label>
                <div class="row">
                  <input id="chat-model-input" class="input input-sm" style="flex:1" list="chat-models-datalist" value="${esc(st.settings.model)}" placeholder="например qwen3-8b или gpt-4o-mini" />
                  <datalist id="chat-models-datalist"></datalist>
                  <button type="button" id="chat-fetch-models" class="btn btn-xs">Список</button>
                </div>
                <div id="chat-model-caps" class="muted mt-1" style="font-size:10.5px;"></div>
              </div>
              <div>
                <label class="field-label">Тип раздумий (Thinking)</label>
                <select id="chat-reasoning" class="select select-sm">
                  ${reasoningModes.map(([val, lbl]) => `<option value="${esc(val)}">${esc(lbl)}</option>`).join("")}
                </select>
                <div id="chat-reasoning-status" class="muted mt-1" style="font-size:9.5px;line-height:1.4;"></div>
              </div>
              <div>
                <label class="field-label">Бюджет / Контекст (токенов)</label>
                <div class="row">
                  <input id="chat-thinking-budget" type="number" class="input input-sm" placeholder="Budget" title="thinking_budget" />
                  <input id="chat-context-limit" type="number" class="input input-sm" placeholder="Контекст (0=авто)" title="Лимит контекста модели" />
                </div>
              </div>
            </div>

            <div class="grid-4 mt-2">
              <div>
                <label class="field-label">Temperature</label>
                <input id="chat-temp" type="number" step="0.05" min="0" max="2" class="input input-sm" placeholder="по умолчанию" />
              </div>
              <div>
                <label class="field-label">Top-P</label>
                <input id="chat-top-p" type="number" step="0.05" min="0" max="1" class="input input-sm" placeholder="по умолчанию" />
              </div>
              <div>
                <label class="field-label">Max tokens</label>
                <input id="chat-max-tokens" type="number" min="64" class="input input-sm" placeholder="по умолчанию" />
              </div>
              <div>
                <label class="field-label">RAG фрагментов / Режим</label>
                <div class="row">
                  <input id="chat-rag-chunks" type="number" min="0" max="200" class="input input-sm" style="width:72px" value="8" />
                  <label class="row" style="font-size:11px; cursor:pointer;">
                    <input id="chat-rag-full" type="checkbox" /> Вся база
                  </label>
                </div>
              </div>
            </div>

            <div class="mt-2">
              <label class="field-label">Системный промпт</label>
              <textarea id="chat-system" class="textarea" rows="2">${esc(st.params.system)}</textarea>
            </div>

            <div class="row-between mt-2">
              <label class="row" style="font-size:11px; cursor:pointer;">
                <input id="chat-send-thinking-flag" type="checkbox" checked />
                <span>Передавать enable_thinking (Qwen3 / Unsloth)</span>
              </label>
              <div class="row">
                <button type="button" id="chat-save-crm-settings" class="btn btn-sm btn-primary">💾 Сохранить настройки модели в БД CRM</button>
              </div>
            </div>
          </div>
        </div>

        <div class="chat-box">
          <div id="chat-messages" class="chat-messages">
            <div class="card-2" style="padding:18px; text-align:center; margin:auto;">
              <div style="font-weight:600; font-size:14px;">Чат с моделью</div>
              <p class="muted mt-1" style="max-width:460px;">
                Поддерживаются локальные серверы (LM Studio, Ollama, llama.cpp) и облачные API через CRM.
                Перетащите файлы, картинки (Ctrl+V) или выберите папку RAG слева.
              </p>
            </div>
          </div>

          <div id="chat-session-images-bar" class="session-images-bar" hidden></div>
          <div id="chat-composer" class="composer">
            <div id="chat-att-chips" class="att-chips"></div>
            <div class="row" style="align-items:flex-end;">
              <label class="btn btn-sm" title="Прикрепить файлы или картинки (DOCX, XLSX, PPTX, текст, код, PNG/JPG)" style="cursor:pointer;">
                📎
                <input id="chat-file-input" type="file" multiple hidden />
              </label>
              <textarea id="chat-input" class="textarea" style="flex:1 1 320px; min-width:220px; min-height:46px; max-height:180px;" placeholder="Напишите сообщение модели… (Enter — отправить, Shift+Enter — перенос, Ctrl+V — вставить картинку)"></textarea>
              <button type="button" id="chat-send-btn" class="btn btn-primary" style="height:42px;">Отправить</button>
              <button type="button" id="chat-stop-btn" class="btn btn-danger" style="height:42px; display:none;">Стоп</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  const elChats = root.querySelector("#chat-list");
  const elMsgs = root.querySelector("#chat-messages");
  const elSessionImages = root.querySelector("#chat-session-images-bar");
  const elInput = root.querySelector("#chat-input");
  const elComposer = root.querySelector("#chat-composer");
  const elChips = root.querySelector("#chat-att-chips");
  const elSend = root.querySelector("#chat-send-btn");
  const elStop = root.querySelector("#chat-stop-btn");

  if (elMsgs) {
    elMsgs.onscroll = () => {
      const maxScroll = Math.max(0, elMsgs.scrollHeight - elMsgs.clientHeight);
      const atBottom = maxScroll <= 2 || (maxScroll - elMsgs.scrollTop) <= 32;
      st.chatScroll = { sticky: atBottom, scrollTop: elMsgs.scrollTop };
    };
  }

  const elSearchInput = root.querySelector("#chat-search-input");
  const elSearchClear = root.querySelector("#chat-search-clear");
  const elRenameBtn = root.querySelector("#chat-rename-btn");

  async function renameChat(chatId, currentTitle) {
    const nextTitle = await promptDialog({
      title: "Переименовать чат",
      defaultValue: currentTitle || "Новый чат",
      placeholder: "Название чата",
      confirmLabel: "Сохранить",
    });
    if (nextTitle === null) return;
    const clean = nextTitle.trim();
    if (!clean) {
      showToast("Название чата не может быть пустым", "error");
      return;
    }
    try {
      await apiJson(`/api/ai/chats/${chatId}`, {
        method: "PATCH",
        body: JSON.stringify({ title: clean }),
      });
      const target = st.chats.find((c) => c.id === chatId);
      if (target) target.title = clean;
      if (st.activeChatId === chatId) {
        root.querySelector("#chat-active-title").textContent = clean;
      }
      renderChatList();
      showToast("Название чата обновлено", "ok");
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  const renderChatList = () => {
    const q = (st.chatSearch || "").trim().toLowerCase();
    const visible = q
      ? st.chats.filter((c) => String(c.title || "Новый чат").toLowerCase().includes(q))
      : st.chats;
    if (!visible.length) {
      elChats.innerHTML = `<div class="muted" style="font-size:11.5px; padding:6px;">${q ? "По запросу ничего не найдено" : "Чатов пока нет"}</div>`;
      return;
    }
    elChats.innerHTML = visible.map((c) => `
      <div class="list-item ${c.id === st.activeChatId ? "active" : ""}" data-chat-id="${c.id}">
        <div style="min-width:0; flex:1;">
          <div style="font-weight:500; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(c.title || "Новый чат")}</div>
          <div class="muted" style="font-size:10.5px;">${esc(formatTokens(c.tokensTotal || 0))} ток.${c.tokensLeft !== null && c.tokensLeft !== undefined ? ` · ост. ${esc(formatTokens(c.tokensLeft))}` : ""}</div>
        </div>
        <div class="list-item-actions">
          <button type="button" class="btn btn-xs btn-ghost" data-rename-chat="${c.id}" title="Переименовать чат">✎</button>
          <button type="button" class="btn btn-xs btn-ghost text-red" data-del-chat="${c.id}" title="Удалить чат">✕</button>
        </div>
      </div>
    `).join("");

    elChats.querySelectorAll("[data-chat-id]").forEach((row) => {
      row.onclick = (ev) => {
        if (ev.target.closest("[data-del-chat], [data-rename-chat]")) return;
        loadChat(Number(row.getAttribute("data-chat-id")));
      };
    });
    elChats.querySelectorAll("[data-rename-chat]").forEach((btn) => {
      btn.onclick = async (ev) => {
        ev.stopPropagation();
        const id = Number(btn.getAttribute("data-rename-chat"));
        const c = st.chats.find((x) => x.id === id);
        await renameChat(id, c?.title || "");
      };
    });
    elChats.querySelectorAll("[data-del-chat]").forEach((btn) => {
      btn.onclick = async (ev) => {
        ev.stopPropagation();
        const id = Number(btn.getAttribute("data-del-chat"));
        const c = st.chats.find((x) => x.id === id);
        const ok = await confirmDialog({
          title: "Удалить чат?",
          message: `Удалить диалог «${c?.title || `#${id}`}» и всю историю сообщений?`,
          confirmLabel: "Удалить",
        });
        if (!ok) return;
        try {
          await apiJson(`/api/ai/chats?id=${id}`, { method: "DELETE" });
          if (st.activeChatId === id) {
            st.activeChatId = 0;
            st.messages = [];
            st.reasoningScroll.clear();
            st.chatScroll.sticky = true;
          }
          await refreshChats();
          renderMessages();
          showToast("Чат удалён", "ok");
        } catch (err) {
          showToast(err.message, "error");
        }
      };
    });
  };

  elSearchInput.oninput = () => {
    st.chatSearch = elSearchInput.value;
    elSearchClear.style.display = st.chatSearch ? "" : "none";
    renderChatList();
  };
  elSearchClear.onclick = () => {
    st.chatSearch = "";
    elSearchInput.value = "";
    elSearchClear.style.display = "none";
    renderChatList();
  };
  elRenameBtn.onclick = () => {
    if (!st.activeChatId) return;
    const active = st.chats.find((c) => c.id === st.activeChatId);
    renameChat(st.activeChatId, active?.title || "");
  };

  const renderRagFolders = () => {
    const host = root.querySelector("#rag-folder-list");
    const items = [
      `<div class="list-item ${st.selectedRagId === 0 ? "active" : ""}" data-rag-id="0"><div>Без папки (RAG выкл.)</div></div>`,
      ...st.ragFolders.map((f) => `
        <div class="list-item ${st.selectedRagId === f.id ? "active" : ""}" data-rag-id="${f.id}">
          <div style="min-width:0; flex:1;">
            <div style="font-weight:500; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">📁 ${esc(f.name)}</div>
            <div class="muted" style="font-size:10px;">${f.filesCount} файл. · ${f.chunksCount} фрагм.</div>
          </div>
          <button type="button" class="btn btn-xs btn-ghost text-red" data-del-rag="${f.id}">✕</button>
        </div>
      `),
    ];
    host.innerHTML = items.join("");
    host.querySelectorAll("[data-rag-id]").forEach((el) => {
      el.onclick = (ev) => {
        if (ev.target.closest("[data-del-rag]")) return;
        st.selectedRagId = Number(el.getAttribute("data-rag-id"));
        renderRagFolders();
      };
    });
    host.querySelectorAll("[data-del-rag]").forEach((btn) => {
      btn.onclick = async (ev) => {
        ev.stopPropagation();
        const id = Number(btn.getAttribute("data-del-rag"));
        const folder = st.ragFolders.find((f) => f.id === id);
        const ok = await confirmDialog({
          title: "Удалить папку RAG?",
          message: `Удалить папку базы знаний «${folder?.name || `#${id}`}» и все её фрагменты?`,
          confirmLabel: "Удалить",
        });
        if (!ok) return;
        try {
          await apiJson(`/api/ai/rag?id=${id}`, { method: "DELETE" });
          if (st.selectedRagId === id) st.selectedRagId = 0;
          await refreshRag();
          showToast("Папка RAG удалена", "ok");
        } catch (err) {
          showToast(err.message, "error");
        }
      };
    });
  };

  const renderChatSessionImagesBar = () => {
    if (!elSessionImages) return;
    const draftImages = st.pendingFiles
      .map((f, idx) => ({ f, idx }))
      .filter(({ f }) => f.kind === "image" && f.preview)
      .map(({ f, idx }) => ({
        key: `draft-${idx}`,
        draftIdx: idx,
        status: "draft",
        label: f.name || "Картинка",
        source: "Черновик (будет отправлена)",
        preview: f.preview,
      }));
    const activeHistory = [];
    const mutedHistory = [];
    st.messages.forEach((m, msgIdx) => {
      if (!Array.isArray(m.images)) return;
      m.images.forEach((im, imIdx) => {
        if (!im?.preview) return;
        const entry = {
          key: `hist-${msgIdx}-${imIdx}`,
          msgIdx,
          imIdx,
          status: im.activeInContext !== false ? "active" : "evicted",
          label: im.name || `Картинка #${imIdx + 1}`,
          source: im.activeInContext !== false ? `Ход ${msgIdx + 1} (передаётся модели)` : `Ход ${msgIdx + 1} (убрана из контекста)`,
          preview: im.preview,
        };
        if (entry.status === "active") activeHistory.push(entry);
        else mutedHistory.push(entry);
      });
    });

    const totalCount = draftImages.length + activeHistory.length + mutedHistory.length;
    if (totalCount === 0) {
      elSessionImages.hidden = true;
      elSessionImages.innerHTML = "";
      return;
    }
    elSessionImages.hidden = false;
    const allItems = [...draftImages, ...activeHistory, ...mutedHistory];
    const stripSource = (draftImages.length || activeHistory.length) ? [...draftImages, ...activeHistory] : mutedHistory;

    elSessionImages.innerHTML = `
      <div class="session-images-head">
        <div class="row" style="gap:6px;">
          <span>🖼 <b>Картинки в диалоге:</b></span>
          <span class="badge ${(activeHistory.length + draftImages.length) > 0 ? "badge-emerald" : ""}">В контексте: ${activeHistory.length}${draftImages.length ? ` + ${draftImages.length} к отправке` : ""}</span>
          ${mutedHistory.length ? `<span class="badge">Скрыто: ${mutedHistory.length}</span>` : ""}
        </div>
        <button type="button" class="btn btn-xs btn-ghost" data-chat-si-toggle>
          ${st.sessionImagesExpanded ? "Свернуть ▴" : `Все (${totalCount}) ▾`}
        </button>
      </div>
      ${!st.sessionImagesExpanded && stripSource.length ? `
        <div class="session-images-strip">
          ${stripSource.map((it) => `
            <div class="session-img-mini ${it.status === "draft" ? "is-draft" : (it.status === "evicted" ? "is-evicted" : "")}" data-chat-si-open="${esc(it.key)}" title="${esc(`${it.label} — ${it.source}`)}">
              <img src="${esc(it.preview)}" alt="" />
              <span class="session-img-mini-name">${esc(it.label)}</span>
              <span class="session-img-badge ${it.status === "draft" ? "session-img-badge-draft" : (it.status === "active" ? "session-img-badge-active" : "session-img-badge-evicted")}">
                ${it.status === "draft" ? "черновик" : (it.status === "active" ? "в контексте" : "скрыта")}
              </span>
            </div>
          `).join("")}
        </div>
      ` : ""}
      ${st.sessionImagesExpanded ? `
        <div class="session-img-grid">
          ${allItems.map((it) => `
            <div class="session-img-card ${it.status === "active" ? "is-active" : (it.status === "draft" ? "is-draft" : "is-evicted")}">
              <img class="session-img-card-preview" src="${esc(it.preview)}" alt="${esc(it.label)}" data-chat-si-open="${esc(it.key)}" />
              <div class="row-between" style="gap:4px;">
                <span class="session-img-badge ${it.status === "active" ? "session-img-badge-active" : (it.status === "draft" ? "session-img-badge-draft" : "session-img-badge-evicted")}">
                  ${it.status === "active" ? "● В контексте" : (it.status === "draft" ? "К отправке" : "Скрыта")}
                </span>
                <div class="row" style="gap:2px;">
                  ${it.status !== "draft" ? `<button type="button" class="btn btn-xs btn-ghost" data-chat-si-ctx="${it.msgIdx}:${it.imIdx}" title="${it.status === "active" ? "Убрать из контекста модели" : "Вернуть в контекст модели"}">${it.status === "active" ? "🙈" : "👁"}</button>` : ""}
                  ${it.status === "draft" ? `<button type="button" class="btn btn-xs btn-ghost text-red" data-chat-si-rm-draft="${it.draftIdx}" title="Убрать">✕</button>` : ""}
                </div>
              </div>
              <div style="font-size:11px; font-weight:500; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(it.label)}</div>
              <div class="muted" style="font-size:10px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(it.source)}</div>
            </div>
          `).join("")}
        </div>
      ` : ""}
    `;

    const byKey = new Map(allItems.map((x) => [x.key, x]));
    const toggleBtn = elSessionImages.querySelector("[data-chat-si-toggle]");
    if (toggleBtn) {
      toggleBtn.onclick = () => {
        st.sessionImagesExpanded = !st.sessionImagesExpanded;
        renderChatSessionImagesBar();
      };
    }
    elSessionImages.querySelectorAll("[data-chat-si-open]").forEach((el) => {
      el.onclick = () => {
        const it = byKey.get(el.getAttribute("data-chat-si-open"));
        if (!it?.preview) return;
        openImageModal({
          src: it.preview,
          title: it.label,
          subtitle: it.source,
          fileName: it.label,
        });
      };
    });
    elSessionImages.querySelectorAll("[data-chat-si-ctx]").forEach((btn) => {
      btn.onclick = () => {
        const [mIdx, imIdx] = btn.getAttribute("data-chat-si-ctx").split(":").map(Number);
        const im = st.messages[mIdx]?.images?.[imIdx];
        if (!im) return;
        im.activeInContext = im.activeInContext === false;
        renderChatSessionImagesBar();
      };
    });
    elSessionImages.querySelectorAll("[data-chat-si-rm-draft]").forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.getAttribute("data-chat-si-rm-draft"));
        if (Number.isFinite(idx) && idx >= 0 && idx < st.pendingFiles.length) {
          st.pendingFiles.splice(idx, 1);
          renderPendingChips();
        }
      };
    });
  };

  const renderPendingChips = () => {
    elChips.innerHTML = st.pendingFiles.map((f, idx) => `
      <span class="att-chip">
        ${f.preview ? `<img src="${esc(f.preview)}" class="att-thumb" data-chat-chip-view="${idx}" style="cursor:zoom-in;" alt="" />` : "<span>📄</span>"}
        <span>${esc(f.name)}</span>
        <span class="muted">(${esc(formatBytes(f.size))})</span>
        <button type="button" class="btn btn-xs btn-ghost" data-rm-att="${idx}">✕</button>
      </span>
    `).join("");
    elChips.querySelectorAll("[data-chat-chip-view]").forEach((img) => {
      img.onclick = () => {
        const f = st.pendingFiles[Number(img.getAttribute("data-chat-chip-view"))];
        if (!f?.preview) return;
        openImageModal({ src: f.preview, title: f.name || "Вложение", subtitle: "Будет отправлено в запросе", fileName: f.name });
      };
    });
    elChips.querySelectorAll("[data-rm-att]").forEach((b) => {
      b.onclick = () => {
        st.pendingFiles.splice(Number(b.getAttribute("data-rm-att")), 1);
        renderPendingChips();
      };
    });
    renderChatSessionImagesBar();
  };

  const renderMessages = () => {
    const active = st.chats.find((c) => c.id === st.activeChatId);
    root.querySelector("#chat-active-title").textContent = active ? active.title : "Новый чат";
    elRenameBtn.style.display = active ? "" : "none";
    root.querySelector("#chat-tokens-badge").textContent = `токены: ${formatTokens(active?.tokensTotal || 0)}`;
    root.querySelector("#chat-monthly-badge").textContent = `месяц: ${formatTokens(st.monthlyUsed)} / ${formatTokens(st.monthlyLimit)}`;

    if (!st.messages.length) {
      elMsgs.innerHTML = `
        <div class="card-2" style="padding:18px; text-align:center; margin:auto;">
          <div style="font-weight:600; font-size:14px;">Диалог пуст</div>
          <p class="muted mt-1">Отправьте первый вопрос — история автоматически сохранится в базе CRM.</p>
        </div>
      `;
      renderChatSessionImagesBar();
      return;
    }

    captureReasoningScroll(elMsgs, st.reasoningScroll, "data-reason-key");

    elMsgs.innerHTML = st.messages.map((m, idx) => {
      const isUser = m.role === "user";
      const atts = Array.isArray(m.attachments) ? m.attachments : [];
      const uImgs = Array.isArray(m.images) && m.images.length
        ? `<div class="msg-images">${m.images.map((im, imIdx) => `
            <div class="msg-img-thumb-wrap" data-chat-view-img="${idx}:${imIdx}" title="${esc(im.name || "Открыть изображение")}">
              <img class="msg-img-thumb" src="${esc(im.preview)}" alt="${esc(im.name || "Изображение")}" />
              <div class="msg-img-caption">${esc(im.name || "Изображение")}</div>
            </div>
          `).join("")}</div>`
        : "";
      const rKey = `chat-r-${idx}`;
      const isOpen = st.openDetails.has(rKey) || (m.streaming && !m.text);
      const reasoningHtml = !isUser && m.reasoning
        ? `<details class="reasoning-box" data-reason-key="${rKey}" ${isOpen ? "open" : ""}>
             <summary class="reasoning-toggle">
               <span>🧠 Раздумья модели (${m.reasoning.length} симв.)</span>
               ${m.streaming ? '<span class="dot dot-amber dot-pulse"></span>' : ""}
             </summary>
             <div class="reasoning-body">${esc(m.reasoning)}</div>
           </details>`
        : "";
      const attHtml = atts.length
        ? `<div class="att-chips mt-1">${atts.map((a) => `<span class="att-chip">📎 ${esc(a.name)}</span>`).join("")}</div>`
        : "";
      const usageLine = !isUser && m.usage
        ? `<span>${formatTokens(m.usage.total)} ток.${m.ragHits ? ` · RAG: ${m.ragHits}` : ""}</span>`
        : "";
      const errorHtml = !isUser && m.error && m.errorMessage
        ? `<div class="chat-stream-error" role="alert">⚠ ${esc(m.errorMessage)}</div>`
        : "";
      return `
        <div class="bubble ${isUser ? "bubble-user" : "bubble-assistant"} ${m.error ? "bubble-error" : ""}" data-msg-idx="${idx}">
          <div class="bubble-meta">
            <span>${isUser ? "Вы" : "ИИ"}</span>
            <span>${usageLine}</span>
          </div>
          ${reasoningHtml}
          ${errorHtml}
          <div class="md-content" data-chat-content>${isUser ? esc(m.text).replace(/\n/g, "<br/>") : renderMarkdown(m.text || (m.streaming ? "…" : ""))}</div>
          ${uImgs}
          ${attHtml}
        </div>
      `;
    }).join("");
    bindAndRestoreReasoningScroll(elMsgs, st.reasoningScroll, "data-reason-key", (k, isOpen) => {
      if (isOpen) st.openDetails.add(k);
      else st.openDetails.delete(k);
    });
    elMsgs.querySelectorAll("[data-chat-view-img]").forEach((el) => {
      el.onclick = () => {
        const [mIdx, imIdx] = el.getAttribute("data-chat-view-img").split(":").map(Number);
        const im = st.messages[mIdx]?.images?.[imIdx];
        if (!im?.preview) return;
        openImageModal({ src: im.preview, title: im.name || "Изображение", subtitle: `Ход ${mIdx + 1}`, fileName: im.name || "image.png" });
      };
    });
    if (st.chatScroll.sticky) {
      elMsgs.scrollTop = elMsgs.scrollHeight;
    }
    renderChatSessionImagesBar();
  };

  function updateChatStreamingInPlace(msgIdx, assistantMsg, { hasReasoning, hasDelta }) {
    const bubble = elMsgs.querySelector(`[data-msg-idx="${msgIdx}"]`);
    if (!bubble) return false;
    if (hasReasoning) {
      const rKey = `chat-r-${msgIdx}`;
      const det = bubble.querySelector(`details[data-reason-key="${rKey}"]`);
      const body = det?.querySelector(".reasoning-body");
      const label = det?.querySelector("summary > span");
      if (!det || !body) return false;
      if (label) label.textContent = `🧠 Раздумья модели (${assistantMsg.reasoning.length} симв.)`;
      body.textContent = assistantMsg.reasoning;
      if (det.open) syncReasoningBodyScroll(body, st.reasoningScroll, rKey);
    }
    if (hasDelta) {
      const contentEl = bubble.querySelector("[data-chat-content]");
      if (!contentEl) return false;
      contentEl.innerHTML = renderMarkdown(assistantMsg.text || (assistantMsg.streaming ? "…" : ""));
    }
    if (st.chatScroll.sticky) {
      elMsgs.scrollTop = elMsgs.scrollHeight;
    }
    return true;
  }

  async function refreshChats(opts = {}) {
    try {
      const res = await apiJson("/api/ai/chats");
      const nextChats = res.chats || [];
      const prevActive = st.chats.find((c) => c.id === st.activeChatId);
      const nextActive = nextChats.find((c) => c.id === st.activeChatId);
      st.chats = nextChats;
      renderChatList();
      if (nextActive) {
        root.querySelector("#chat-active-title").textContent = nextActive.title || "Новый чат";
        root.querySelector("#chat-tokens-badge").textContent = `токены: ${formatTokens(nextActive.tokensTotal || 0)}`;
        if (
          opts.syncActive &&
          !st.streaming &&
          st.activeChatId &&
          prevActive &&
          (prevActive.tokensTotal !== nextActive.tokensTotal || prevActive.updatedAt !== nextActive.updatedAt)
        ) {
          await loadChat(st.activeChatId, {
            quiet: true,
            preserveAssistantDraft: Boolean(opts.preserveAssistantDraft),
          });
        }
      }
    } catch (err) {
      if (!opts.background) showToast(err.message, "error");
    }
  }

  async function loadChat(id, opts = {}) {
    try {
      const res = await apiJson(`/api/ai/chats/${id}`);
      const previous = st.messages;
      let incoming = (res.messages || []).map((m) => {
        let atts = [];
        try { atts = typeof m.attachments === "string" ? JSON.parse(m.attachments || "[]") : (m.attachments || []); } catch {}
        return {
          id: Number(m.id || 0),
          role: m.role,
          text: m.content || "",
          reasoning: m.reasoning || "",
          attachments: atts,
          usage: m.tokens ? { total: m.tokens, prompt: m.promptTokens || 0, completion: m.completionTokens || 0 } : null,
        };
      });
      if (shouldPreserveTrailingAssistantDraft(
        previous,
        incoming,
        Boolean(opts.preserveAssistantDraft && st.activeChatId === id),
      )) {
        // При оборванном SSE сохраняем локальный ход, если сервер ещё не успел
        // зафиксировать ответ. Следующая сверка заменит его, когда запись появится в БД.
        incoming = [...incoming, ...previous.slice(incoming.length)];
      }
      if (
        opts.quiet &&
        st.activeChatId === id &&
        previous.length === incoming.length &&
        incoming.every((message, index) => samePersistedChatMessage(previous[index], message))
      ) {
        return;
      }
      st.activeChatId = id;
      st.messages = incoming.map((message, index) => {
        const old = previous[index];
        if (!old || old.role !== message.role || old.text !== message.text) return message;
        // Превью картинок и исходное мультимодальное содержимое живут только в клиенте.
        return {
          ...old,
          ...message,
          ...(old.images ? { images: old.images } : {}),
          ...(old.rawContent !== undefined ? { rawContent: old.rawContent } : {}),
          ...(old.baseText !== undefined ? { baseText: old.baseText } : {}),
        };
      });
      if (!opts.quiet) {
        st.reasoningScroll.clear();
        st.chatScroll.sticky = true;
      }
      renderChatList();
      renderMessages();
    } catch (err) {
      if (!opts.quiet) showToast(err.message, "error");
    }
  }

  async function refreshRag() {
    if (limits.rag === false) return;
    try {
      const res = await apiJson("/api/ai/rag");
      st.ragFolders = res.folders || [];
      renderRagFolders();
    } catch {
      /* ignore */
    }
  }

  async function loadSavedAiSettings() {
    try {
      const res = await apiJson("/api/ai/settings");
      const s = res.settings || {};
      if (s.baseUrl) {
        st.settings.baseUrl = s.baseUrl;
        root.querySelector("#chat-base-url").value = s.baseUrl;
      }
      if (s.model) {
        st.settings.model = s.model;
        root.querySelector("#chat-model-input").value = s.model;
        root.querySelector("#chat-model-pill").textContent = s.model;
      }
      st.settings.hasSavedKey = Boolean(s.hasApiKey);
      st.settings.apiKeyHint = s.apiKeyHint || "";
      root.querySelector("#chat-key-hint").textContent = s.hasApiKey ? `(в БД: ${s.apiKeyHint})` : "";
    } catch {
      /* ignore */
    }
  }

  function syncSettingsFromDom() {
    st.settings.baseUrl = root.querySelector("#chat-base-url").value.trim();
    st.settings.apiKey = root.querySelector("#chat-api-key").value.trim();
    st.settings.model = root.querySelector("#chat-model-input").value.trim();
    root.querySelector("#chat-model-pill").textContent = st.settings.model || "модель";
    const numOrNull = (id) => {
      const v = root.querySelector(id).value.trim();
      return v === "" ? null : Number(v);
    };
    st.params.system = root.querySelector("#chat-system").value;
    st.params.temperature = numOrNull("#chat-temp");
    st.params.topP = numOrNull("#chat-top-p");
    st.params.maxTokens = numOrNull("#chat-max-tokens");
    st.params.reasoning = root.querySelector("#chat-reasoning").value || "default";
    st.params.thinkingBudget = numOrNull("#chat-thinking-budget");
    st.params.contextLimit = Number(root.querySelector("#chat-context-limit").value || 0) || 0;
    st.params.ragChunks = Number(root.querySelector("#chat-rag-chunks").value || 8) || 0;
    st.params.ragFull = Boolean(root.querySelector("#chat-rag-full").checked);
    st.params.sendThinkingFlag = Boolean(root.querySelector("#chat-send-thinking-flag").checked);
  }

  function renderSelectedReasoningStatus(serverDowngraded = false) {
    const status = root.querySelector("#chat-reasoning-status");
    const modelInput = root.querySelector("#chat-model-input");
    const reasoningSelect = root.querySelector("#chat-reasoning");
    if (!status || !reasoningSelect) return;
    const model = String(modelInput?.value || st.settings.model || "").trim();
    const selected = reasoningSelect.value || "default";
    const label = reasoningModes.find(([value]) => value === selected)?.[1] || selected;
    const allowed = Array.isArray(limits.reasoning) ? limits.reasoning : [];
    const effective = allowed.length && !allowed.includes(selected)
      ? (allowed.includes("low") ? "low" : allowed[0])
      : selected;
    const effectiveLabel = reasoningModes.find(([value]) => value === effective)?.[1] || effective;
    const cap = model ? st.capabilitiesByModel[model] : null;
    const capabilityNote = cap
      ? cap.supportsReasoning
        ? `Модель сообщает о поддержке reasoning${Array.isArray(cap.reasoningModes) && cap.reasoningModes.length ? ` (${cap.reasoningModes.join(", ")})` : ""}.`
        : "Модель не объявила поддержку reasoning; совместимость режима не подтверждена."
      : model
        ? "Возможности модели ещё не проверены — нажмите «Список» в поле модели."
        : "Сначала выберите модель, чтобы проверить её возможности.";
    const roleNote = effective !== selected
      ? `Права роли понизят запрос: «${label}» → «${effectiveLabel}».`
      : `Текущий уровень запроса: «${label}».`;
    status.textContent = `${model ? `Модель ${model} · ` : ""}${serverDowngraded ? `Сервер применил уровень «${effectiveLabel}».` : roleNote} ${capabilityNote}`;
    status.classList.toggle("text-amber", Boolean(serverDowngraded || effective !== selected || (cap && !cap.supportsReasoning)));
  }

  async function sendMessage() {
    if (st.streaming) return;
    syncSettingsFromDom();
    const text = elInput.value.trim();
    if (!text && st.pendingFiles.length === 0) return;

    const textFiles = st.pendingFiles.filter((f) => f.kind === "text" && f.text);
    const images = st.pendingFiles.filter((f) => f.kind === "image" && f.preview);
    const metaOnly = st.pendingFiles.filter((f) => f.kind === "unreadable");
    let combined = text;
    if (textFiles.length) {
      combined += "\n\n" + textFiles.map((f) => `--- Файл ${f.name} ---\n${f.text}`).join("\n\n");
    }
    if (metaOnly.length) {
      combined += "\n\n" + metaOnly.map((f) => `[Вложение ${f.name}: ${f.note}]`).join("\n");
    }
    const outgoingContent = images.length
      ? [
          { type: "text", text: combined || "Посмотри на приложенные изображения" },
          ...images.map((img) => ({ type: "image_url", image_url: { url: img.preview } })),
        ]
      : combined;

    const buildMessageContent = (m) => {
      if (m.role !== "user") return m.rawContent || m.text;
      if (Array.isArray(m.images) && m.images.length) {
        const activeImgs = m.images.filter((im) => im.activeInContext !== false && im.preview);
        const base = m.baseText ?? m.text;
        return activeImgs.length
          ? [{ type: "text", text: base || "Посмотри на приложенные изображения" }, ...activeImgs.map((im) => ({ type: "image_url", image_url: { url: im.preview } }))]
          : base;
      }
      return m.rawContent || m.text;
    };

    const attMeta = st.pendingFiles.map((f) => ({ name: f.name, kind: f.kind, size: f.size, note: f.note }));
    const userImages = images.map((img) => ({ name: img.name || "Изображение", preview: img.preview, activeInContext: true }));
    const historyToSend = [
      ...st.messages.map((m) => ({ role: m.role, content: buildMessageContent(m) })),
      { role: "user", content: outgoingContent },
    ];

    st.chatScroll.sticky = true;
    st.messages.push({
      role: "user",
      text: text || "[Файлы]",
      baseText: combined,
      rawContent: outgoingContent,
      attachments: attMeta,
      ...(userImages.length ? { images: userImages } : {}),
    });
    const assistantMsg = { role: "assistant", text: "", reasoning: "", streaming: true };
    const assistantIdx = st.messages.length;
    st.messages.push(assistantMsg);
    elInput.value = "";
    st.pendingFiles = [];
    renderPendingChips();
    renderMessages();

    st.streaming = true;
    st.abortCtrl = new AbortController();
    elSend.style.display = "none";
    elStop.style.display = "";
    let requestChatId = st.activeChatId || 0;
    let receivedDone = false;
    let assistantPersisted = false;
    let streamErrorReported = false;

    try {
      // Создаём чат до запроса, чтобы после обрыва SSE можно было перечитать его ответ из CRM
      // даже если финальный кадр с chat.id не дошёл до приложения.
      if (!requestChatId) {
        const created = await apiJson("/api/ai/chats", { method: "POST", body: "{}" });
        requestChatId = Number(created.chat?.id || 0);
        if (!requestChatId) throw new Error("CRM не вернула ID нового чата");
        st.activeChatId = requestChatId;
        if (created.chat) {
          st.chats = [created.chat, ...st.chats.filter((chat) => chat.id !== requestChatId)];
          renderChatList();
        }
        renderMessages();
      }

      const res = await apiFetch("/api/ai/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: st.abortCtrl.signal,
        body: JSON.stringify({
          chatId: requestChatId,
          messages: historyToSend,
          params: st.params,
          ragFolderId: st.selectedRagId || 0,
          ragQuery: text,
          attachments: attMeta,
          settings: {
            baseUrl: st.settings.baseUrl,
            apiKey: st.settings.apiKey,
            model: st.settings.model,
          },
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${res.status}`);
      }
      await consumeSseStream(res, (event, data) => {
        if (!data || typeof data !== "object") return;
        if (event === "error" || data.error) {
          const errorMessage = String(data.error || data.message || "поток завершился с ошибкой");
          assistantMsg.error = true;
          assistantMsg.errorMessage = errorMessage;
          streamErrorReported = true;
          showToast(errorMessage, "error");
          renderMessages();
          return;
        }
        const hasDelta = Boolean(data.delta);
        const hasReasoning = Boolean(data.reasoning);
        if (hasDelta) assistantMsg.text += String(data.delta);
        if (hasReasoning) assistantMsg.reasoning += String(data.reasoning);
        if (data.usage) assistantMsg.usage = data.usage;
        if (data.ragHits) assistantMsg.ragHits = data.ragHits;
        if (data.done) {
          receivedDone = true;
          assistantPersisted = Boolean(data.assistantPersisted);
          if (data.chat?.id) st.activeChatId = data.chat.id;
          if (data.monthly) {
            st.monthlyUsed = data.monthly.used;
            st.monthlyLimit = data.monthly.limit;
          }
          st.lastReasoningServerDowngraded = Boolean(data.reasoningDowngraded);
          renderSelectedReasoningStatus(st.lastReasoningServerDowngraded);
          if (data.reasoningDowngraded) {
            showToast("CRM применила более низкий уровень раздумий согласно правам вашей роли", "info");
          }
        }
        const onlyStream = (hasDelta || hasReasoning) && !data.usage && !data.done && !data.ragHits;
        if (onlyStream && updateChatStreamingInPlace(assistantIdx, assistantMsg, { hasReasoning, hasDelta })) {
          return;
        }
        renderMessages();
      });
      if (!receivedDone && !st.abortCtrl.signal.aborted) {
        const errorMessage = "Поток ответа завершился без финального события. Ответ может быть неполным.";
        assistantMsg.error = true;
        assistantMsg.errorMessage = errorMessage;
        if (!streamErrorReported) showToast(errorMessage, "error");
        streamErrorReported = true;
        renderMessages();
      } else if (receivedDone && !assistantPersisted && !assistantMsg.error && !st.abortCtrl.signal.aborted) {
        const errorMessage = assistantMsg.text.trim()
          ? "Ответ получен, но CRM не подтвердила его сохранение. Он пока оставлен в этом чате."
          : "Модель завершила поток без текстового ответа.";
        assistantMsg.error = true;
        assistantMsg.errorMessage = errorMessage;
        showToast(errorMessage, "error");
        streamErrorReported = true;
        renderMessages();
      }
    } catch (err) {
      if (err.name !== "AbortError") {
        assistantMsg.error = true;
        assistantMsg.errorMessage = String(err?.message || err || "Ошибка ответа агента");
        streamErrorReported = true;
        showToast(assistantMsg.errorMessage, "error");
      }
    } finally {
      assistantMsg.streaming = false;
      st.streaming = false;
      st.abortCtrl = null;
      elSend.style.display = "";
      elStop.style.display = "none";
      renderMessages();

      const syncChatId = requestChatId || st.activeChatId;
      const preserveAssistantDraft = !assistantPersisted;
      await refreshChats({
        background: true,
        syncActive: true,
        preserveAssistantDraft,
      });
      if (syncChatId > 0 && st.activeChatId === syncChatId) {
        const retries = assistantPersisted ? [0] : [0, 500, 1500];
        for (const delayMs of retries) {
          if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
          if (st.activeChatId !== syncChatId) break;
          await loadChat(syncChatId, {
            quiet: true,
            preserveAssistantDraft,
          });
        }
      }
    }
  }

  root.querySelector("#chat-model-input").addEventListener("input", () => {
    st.lastReasoningServerDowngraded = false;
    renderSelectedReasoningStatus();
  });
  root.querySelector("#chat-reasoning").onchange = () => {
    syncSettingsFromDom();
    st.lastReasoningServerDowngraded = false;
    renderSelectedReasoningStatus();
  };
  renderSelectedReasoningStatus();

  root.querySelector("#chat-toggle-settings").onclick = () => {
    const p = root.querySelector("#chat-settings-panel");
    st.showSettings = !st.showSettings;
    p.style.display = st.showSettings ? "block" : "none";
  };

  root.querySelector("#chat-preset").onchange = (ev) => {
    const preset = presets[ev.target.value];
    if (!preset) return;
    if (preset.base_url) root.querySelector("#chat-base-url").value = preset.base_url;
    if (preset.model) root.querySelector("#chat-model-input").value = preset.model;
    syncSettingsFromDom();
    renderSelectedReasoningStatus();
  };

  root.querySelector("#chat-fetch-models").onclick = async () => {
    syncSettingsFromDom();
    try {
      const res = await apiJson("/api/ai/models", {
        method: "POST",
        body: JSON.stringify({
          baseUrl: st.settings.baseUrl,
          apiKey: st.settings.apiKey,
          model: st.settings.model,
        }),
      });
      st.models = res.models || [];
      st.capabilitiesByModel = res.capabilitiesByModel || {};
      root.querySelector("#chat-models-datalist").innerHTML = st.models
        .map((m) => `<option value="${esc(m)}"></option>`)
        .join("");
      if (!st.settings.model && st.models.length) {
        root.querySelector("#chat-model-input").value = st.models[0];
      }
      const cap = res.capabilities || st.capabilitiesByModel[root.querySelector("#chat-model-input").value];
      if (cap) {
        const badges = [
          cap.supportsVision ? "Vision" : "",
          cap.supportsReasoning ? "Reasoning поддерживается" : "Reasoning не подтверждён",
          cap.contextLength ? `ctx: ${formatTokens(cap.contextLength)}` : "",
        ].filter(Boolean).join(" · ");
        root.querySelector("#chat-model-caps").textContent = badges || "Стандартные возможности";
      }
      renderSelectedReasoningStatus();
      showToast(`Найдено моделей: ${st.models.length}`, "ok");
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  root.querySelector("#chat-save-crm-settings").onclick = async () => {
    syncSettingsFromDom();
    await apiJson("/api/app/prefs", {
      method: "POST",
      body: JSON.stringify({
        localModel: { baseUrl: st.settings.baseUrl, model: st.settings.model, apiKey: st.settings.apiKey },
      }),
    }).catch(() => {});
    try {
      const res = await apiJson("/api/ai/settings", {
        method: "PUT",
        body: JSON.stringify({
          baseUrl: st.settings.baseUrl,
          model: st.settings.model,
          ...(st.settings.apiKey ? { apiKey: st.settings.apiKey } : {}),
        }),
      });
      root.querySelector("#chat-key-hint").textContent = res.settings?.hasApiKey ? `(в БД: ${res.settings.apiKeyHint})` : "";
      showToast("Настройки модели сохранены в БД CRM", "ok");
    } catch (err) {
      if (err.status === 400 && /127\.0\.0\.1|localhost|запрещ/i.test(err.message || "")) {
        showToast("Локальные настройки модели сохранены в приложении", "ok");
      } else {
        showToast(err.message, "error");
      }
    }
  };

  root.querySelector("#chat-new-btn").onclick = async () => {
    const chosenTitle = await promptDialog({
      title: "Новый чат",
      defaultValue: "",
      placeholder: "Название чата (можно оставить пустым)",
      confirmLabel: "Создать",
    });
    if (chosenTitle === null) return;
    try {
      const payload = chosenTitle.trim() ? { title: chosenTitle.trim() } : {};
      const res = await apiJson("/api/ai/chats", { method: "POST", body: JSON.stringify(payload) });
      if (res.chat?.id) {
        st.activeChatId = res.chat.id;
        st.messages = [];
        st.reasoningScroll.clear();
        st.chatScroll.sticky = true;
        await refreshChats();
        renderMessages();
      }
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  root.querySelector("#rag-refresh-btn").onclick = refreshRag;
  const createRagFolder = async () => {
    const inp = root.querySelector("#rag-new-name");
    const name = inp.value.trim();
    if (!name) return;
    try {
      const res = await apiJson("/api/ai/rag", { method: "POST", body: JSON.stringify({ name }) });
      inp.value = "";
      if (res.folder?.id) st.selectedRagId = res.folder.id;
      await refreshRag();
      showToast(`Папка «${name}» создана`, "ok");
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  root.querySelector("#rag-create-btn").onclick = createRagFolder;
  root.querySelector("#rag-new-name").onkeydown = (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); createRagFolder(); }
  };

  async function uploadRagFiles(fileList) {
    if (!fileList || !fileList.length) return;
    const statusEl = root.querySelector("#rag-upload-status");
    try {
      const res = await uploadFilesToRag({
        files: fileList,
        folderId: st.selectedRagId,
        onStatus: (msg) => { statusEl.textContent = msg; },
      });
      if (res?.cancelled) {
        statusEl.textContent = "";
        return;
      }
      if (res?.folderId) st.selectedRagId = res.folderId;
      await refreshRag();
      showToast(`Загружено в RAG: ${res.added || 0} фрагм.`, "ok");
    } catch (err) {
      statusEl.textContent = `Ошибка: ${err.message}`;
      showToast(err.message, "error");
    }
  }

  root.querySelector("#rag-files-input").onchange = async (ev) => {
    await uploadRagFiles(ev.target.files);
    ev.target.value = "";
  };
  const elRagDirBtn = root.querySelector("#rag-dir-btn");
  if (elRagDirBtn) {
    elRagDirBtn.onclick = async () => {
      const statusEl = root.querySelector("#rag-upload-status");
      elRagDirBtn.disabled = true;
      try {
        const res = await importFolderToRagNative({
          folderId: st.selectedRagId,
          onStatus: (msg) => { statusEl.textContent = msg; },
        });
        if (res?.ok && res.folder?.id) {
          st.selectedRagId = res.folder.id;
          await refreshRag();
          showToast(`Папка загружена в RAG (${res.filesIndexed} файлов)`, "ok");
        }
      } catch (err) {
        statusEl.textContent = `Ошибка: ${err.message}`;
        showToast(err.message, "error");
      } finally {
        elRagDirBtn.disabled = false;
      }
    };
  }
  const elRagCard = root.querySelector("#chat-rag-card");
  if (elRagCard && limits.rag !== false) {
    elRagCard.ondragover = (ev) => {
      ev.preventDefault();
      elRagCard.classList.add("drag-over");
    };
    elRagCard.ondragleave = () => elRagCard.classList.remove("drag-over");
    elRagCard.ondrop = async (ev) => {
      ev.preventDefault();
      elRagCard.classList.remove("drag-over");
      if (ev.dataTransfer?.files?.length) await uploadRagFiles(ev.dataTransfer.files);
    };
  }

  const runRagSearch = async () => {
    if (!st.selectedRagId) {
      showToast("Выберите папку RAG", "error");
      return;
    }
    const q = root.querySelector("#rag-search-q").value.trim();
    if (!q) return;
    try {
      const res = await apiJson("/api/ai/rag/search", {
        method: "POST",
        body: JSON.stringify({ folderId: st.selectedRagId, query: q, limit: 5 }),
      });
      const hits = res.hits || [];
      const host = root.querySelector("#rag-search-results");
      host.innerHTML = hits.length
        ? hits.map((h) => `<div class="card-sm" style="padding:6px 8px;"><div style="font-weight:600; font-size:10.5px;">${esc(h.path)}</div><div class="muted" style="font-size:10.5px;">${esc((h.text || "").slice(0, 140))}…</div></div>`).join("")
        : `<div class="muted" style="font-size:11px;">Совпадений не найдено</div>`;
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  root.querySelector("#rag-search-btn").onclick = runRagSearch;
  root.querySelector("#rag-search-q").onkeydown = (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); runRagSearch(); }
  };

  async function addFiles(files) {
    for (const f of files) {
      try {
        const parsed = await readBrowserFileToAttachment(f);
        st.pendingFiles.push(parsed);
      } catch (err) {
        showToast(`${f.name}: ${err.message}`, "error");
      }
    }
    renderPendingChips();
  }

  root.querySelector("#chat-file-input").onchange = (ev) => {
    addFiles(ev.target.files);
    ev.target.value = "";
  };
  elInput.onpaste = async (ev) => {
    const files = await readClipboardImages(ev.clipboardData);
    if (files.length) {
      ev.preventDefault();
      await addFiles(files);
    }
  };
  elComposer.ondragover = (ev) => {
    ev.preventDefault();
    elComposer.classList.add("drag-over");
  };
  elComposer.ondragleave = () => elComposer.classList.remove("drag-over");
  elComposer.ondrop = async (ev) => {
    ev.preventDefault();
    elComposer.classList.remove("drag-over");
    if (ev.dataTransfer?.files?.length) await addFiles(ev.dataTransfer.files);
  };

  elInput.onkeydown = (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      sendMessage();
    }
  };
  elSend.onclick = sendMessage;
  elStop.onclick = () => {
    if (st.abortCtrl) st.abortCtrl.abort();
  };

  const refreshAll = async (opts = {}) => {
    if (st.streaming) return;
    await Promise.all([
      refreshChats({ background: Boolean(opts.background), syncActive: true }),
      refreshRag(),
    ]);
  };

  subscribeAppEvents(() => {
    if (!st.streaming) refreshAll({ background: true });
  });

  refreshChats();
  refreshRag();
  loadSavedAiSettings();

  return { refresh: refreshAll };
}
