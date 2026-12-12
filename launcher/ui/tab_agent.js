import {
  apiFetch,
  apiJson,
  bindAndRestoreReasoningScroll,
  captureReasoningScroll,
  confirmDialog,
  consumeSseStream,
  esc,
  formatBytes,
  formatDateTime,
  formatTokens,
  importFolderToRagNative,
  openExternalUrl,
  openImageModal,
  promptDialog,
  readBrowserFileToAttachment,
  readClipboardImages,
  renderMarkdown,
  saveHarnessStatePatch,
  showToast,
  subscribeAppEvents,
  syncReasoningBodyScroll,
  triggerFileDownload,
  uploadFilesToRag,
  withHtQuery,
} from "/app.js";
import { samePersistedAgentMessage, shouldPreserveTrailingAssistantDraft } from "./history_sync.js";

const TOOL_PROFILES = [
  ["full", "Полный профиль (код, bash, файлы, браузер)"],
  ["restricted", "Ограниченный профиль (без браузера)"],
];

const RUN_STATUS_LABELS = {
  running: "выполняется",
  completed: "готово",
  handoff: "передача",
  blocked: "заблокирован",
  error: "ошибка",
  rotated: "перенос в новый чат",
  cancelled: "отменён",
};

const SUBAGENT_PROVIDERS = [
  ["local", "Локальная (vLLM / llama.cpp / LM Studio)", "http://127.0.0.1:8888/v1", ""],
  ["openai", "OpenAI API", "https://api.openai.com/v1", "gpt-4o-mini"],
  ["openrouter", "OpenRouter", "https://openrouter.ai/api/v1", "qwen/qwen2.5-vl-72b-instruct"],
  ["groq", "Groq", "https://api.groq.com/openai/v1", "llama-3.3-70b-versatile"],
  ["deepseek", "DeepSeek", "https://api.deepseek.com/v1", "deepseek-chat"],
  ["together", "Together", "https://api.together.xyz/v1", "Qwen/Qwen2.5-72B-Instruct-Turbo"],
  ["mistral", "Mistral", "https://api.mistral.ai/v1", "mistral-large-latest"],
  ["custom", "Свой адрес…", "", ""],
];

export function mountAgentTab(root, ctx) {
  const bootState = ctx.getState();
  const profile = bootState.profile || {};
  const presets = bootState.presets || {};
  const reasoningModes = bootState.reasoningModes || [];
  const limits = profile.limits || {};
  const savedAg = bootState.harnessState?.agentSettings || {};
  const savedLocalModel = bootState.harnessState?.localModel || bootState.localSettings || {};
  const initMaxSteps = savedAg.maxSteps !== undefined && savedAg.maxSteps !== null && savedAg.maxSteps !== ""
    ? Math.max(0, Math.trunc(Number(savedAg.maxSteps)))
    : 60;
  const initTemp = savedAg.temperature !== undefined && savedAg.temperature !== null && savedAg.temperature !== ""
    ? Number(savedAg.temperature)
    : null;
  const initRagChunks = savedAg.ragChunks !== undefined && savedAg.ragChunks !== null && savedAg.ragChunks !== ""
    ? Math.max(1, Math.trunc(Number(savedAg.ragChunks)))
    : 8;

  const st = {
    subtab: "chat",
    agentHealth: bootState.agentHealth || { available: false, running: false, port: 8899, workspace: "" },
    conversations: [],
    convSearch: "",
    activeConvId: 0,
    messages: [],
    openDetails: new Set(),
    reasoningScroll: new Map(),
    directReasoningScroll: new Map(),
    chatScroll: { sticky: true, scrollTop: 0 },
    pendingFiles: [],
    streaming: false,
    abortCtrl: null,
    approvals: [],
    captcha: null,
    captchaBusy: false,
    captchaMessage: "",
    sessionImages: newSessionImages(),

    sandbox: { available: false, files: [], items: [], rootFiles: [], projects: [], processes: [], totalProjects: 0, totalFiles: 0, totalSize: 0, root: "" },
    sandboxProject: String(savedAg.sandboxProject || ""),
    contextSource: savedAg.contextSource === "github" ? "github" : "rag",
    ragFolders: [],
    selectedRagId: Number(savedAg.ragFolderId || 0) || 0,
    ragChunks: Number.isFinite(initRagChunks) ? initRagChunks : 8,
    ragFull: Boolean(savedAg.ragFull),
    transcripts: [],
    github: {
      connected: false,
      oauthAvailable: false,
      login: "",
      repos: [],
      branches: [],
      owner: String(savedAg.githubOwner || ""),
      repo: String(savedAg.githubRepo || ""),
      branch: String(savedAg.githubBranch || "main"),
      enabled: Boolean(savedAg.githubEnabled),
    },

    settings: {
      baseUrl: String(savedAg.baseUrl || savedLocalModel.baseUrl || "http://127.0.0.1:1234/v1"),
      apiKey: "",
      model: String(savedAg.model || savedLocalModel.model || ""),
      maxSteps: Number.isFinite(initMaxSteps) ? initMaxSteps : 60,
      temperature: Number.isFinite(initTemp) ? initTemp : null,
      topP: null,
      maxTokens: null,
      reasoning: String(savedAg.reasoning || "default"),
      contextLimit: 0,
      trustLevel: ["verified", "full", "none"].includes(savedAg.trustLevel) ? savedAg.trustLevel : "verified",
      systemPrompt: String(savedAg.systemPrompt || ""),
    },

    // Субагенты и Надсмотрщик
    subagentsData: {
      subagents: [],
      runs: [],
      conversations: [],
      routingMode: "linear",
      overseer: { enabled: true, mode: "strict", systemPrompt: "", unlockApi: false, provider: "local", baseUrl: "", model: "", hasApiKey: false, apiKeyHint: "" },
    },
    editingSubagentId: 0,
    treeDraftPositions: {},
    treeDraftOrchestratorPos: null,
    treeDraftBaseVersion: null,
    treeDrag: null,
    treeSuppressClickUntil: 0,
    treeConflict: null,
    treeSaving: false,
    selectedSubId: 0,
    activeSubConvId: 0,
    subMessages: [],
    subStreaming: false,
  };

  root.innerHTML = `
    <div class="col">
      <!-- Панель встроенного локального Агента -->
      <div class="card-sm">
        <div class="row-between">
          <div class="row">
            <span id="ag-status-badge" class="badge">
              <span class="dot ${st.agentHealth.available ? "dot-green" : "dot-gray"}"></span>
              Агент: ${st.agentHealth.available ? `готов (порт ${st.agentHealth.port})` : "остановлен (автозапуск при первом запросе)"}
            </span>
            <span class="muted mono" id="ag-workspace-label" style="font-size:11px;">Папка: ${esc(st.agentHealth.workspace || "по умолчанию")}</span>
          </div>
          <div class="row">
            <button type="button" id="ag-pick-ws-btn" class="btn btn-xs">📁 Папка ПК</button>
            <button type="button" id="ag-start-btn" class="btn btn-xs btn-emerald">▶ Запустить</button>
            <button type="button" id="ag-stop-btn" class="btn btn-xs btn-danger">⏹ Остановить</button>
          </div>
        </div>
      </div>

      <!-- Подвкладки Агента -->
      <div class="subtabs-bar" role="tablist">
        <button type="button" class="subtab-btn active" data-ag-subtab="chat">💬 Чат с Агентом</button>
        <button type="button" class="subtab-btn" data-ag-subtab="config">⚙ Модель, Доверие, RAG и GitHub</button>
        <button type="button" class="subtab-btn" data-ag-subtab="sandbox">📦 Рабочий стол (Sandbox) и стенограммы</button>
        <button type="button" class="subtab-btn" data-ag-subtab="subagents">🕸 Субагенты и Надсмотрщик</button>
      </div>

      <!-- Подвкладка 1: Чат с Агентом -->
      <div id="ag-panel-chat" class="ag-subpanel">
        <div class="split-layout">
          <aside class="sidebar-col">
            <div class="card">
              <div class="row-between mb-2">
                <div style="font-weight:600;">Сессии Агента</div>
                <button type="button" id="ag-new-conv" class="btn btn-xs btn-primary">+ Новый</button>
              </div>
              <div class="search-wrap">
                <input id="ag-conv-search" class="input input-sm" placeholder="🔍 Поиск по чатам…" />
                <button type="button" id="ag-conv-search-clear" class="search-clear" title="Очистить" style="display:none;">✕</button>
              </div>
              <div id="ag-conv-list" class="item-list"></div>
              <button type="button" id="ag-summarize-btn" class="btn btn-sm mt-2" style="width:100%;">📑 Summary → Новый чат</button>
            </div>

            <div class="card">
              <div style="font-weight:600;" class="mb-2">Быстрый контекст</div>
              <label class="field-label">Проект Sandbox</label>
              <input id="ag-quick-project" class="input input-sm mb-2" value="${esc(st.sandboxProject)}" placeholder="например my-site" />
              <label class="field-label">Доверие</label>
              <select id="ag-quick-trust" class="select select-sm mb-2">
                <option value="verified" ${st.settings.trustLevel === "verified" ? "selected" : ""}>Проверенные (запрос опасных)</option>
                <option value="full" ${st.settings.trustLevel === "full" ? "selected" : ""}>Полное (без пауз в Sandbox)</option>
                <option value="none" ${st.settings.trustLevel === "none" ? "selected" : ""}>Минимальное (спрашивать всё)</option>
              </select>
              <label class="field-label">Источник контекста</label>
              <div class="ctx-mode-tabs" role="group">
                <button type="button" class="ctx-mode-tab ${st.contextSource === "rag" ? "active" : ""}" data-ctx-src="rag">📚 RAG окружение</button>
                <button type="button" class="ctx-mode-tab ${st.contextSource === "github" ? "active" : ""}" data-ctx-src="github">🐙 GitHub ветка</button>
              </div>
              <div id="ag-quick-rag-wrap" ${st.contextSource === "rag" ? "" : "hidden"}>
                <div class="row mb-1">
                  <select id="ag-quick-rag" class="select select-sm" style="flex:1"></select>
                  <button type="button" id="ag-quick-rag-new" class="btn btn-xs" title="Новая папка RAG">+</button>
                </div>
                <div class="row" ${limits.rag === false ? 'style="display:none"' : ""}>
                  <label class="btn btn-xs" style="flex:1; cursor:pointer; text-align:center;">
                    📄 Файлы
                    <input id="ag-quick-rag-files" type="file" multiple hidden />
                  </label>
                  <button type="button" id="ag-quick-rag-dir" class="btn btn-xs" style="flex:1;">📁 Папка ПК</button>
                </div>
              </div>
              <div id="ag-quick-gh-wrap" ${st.contextSource === "github" ? "" : "hidden"}>
                <div id="ag-quick-gh-body" class="muted" style="font-size:11.5px;">Загрузка GitHub…</div>
              </div>
            </div>
          </aside>

          <div class="main-col">
            <div class="card-sm row-between" style="margin-bottom:8px;">
              <div class="row">
                <span id="ag-conv-title" style="font-weight:600; font-size:13px;">Новый чат Агента</span>
                <button type="button" id="ag-rename-conv" class="btn btn-xs btn-ghost" title="Переименовать чат" style="display:none;">✎</button>
              </div>
              <span id="ag-sb-quick-badge" class="muted" style="font-size:11px;">Sandbox: —</span>
            </div>
            <div class="chat-box">
              <div id="ag-messages" class="chat-messages"></div>
              <div id="ag-captcha-host" style="padding:0 12px;"></div>
              <div id="ag-approvals-host" style="padding:0 12px;"></div>
              <div id="ag-session-images-bar" class="session-images-bar" hidden></div>
              <div id="ag-composer" class="composer">
                <div id="ag-att-chips" class="att-chips"></div>
                <div class="row" style="align-items:flex-end;">
                  <label class="btn btn-sm" style="cursor:pointer;" title="Прикрепить файлы / картинки">
                    📎
                    <input id="ag-file-input" type="file" multiple hidden />
                  </label>
                  <textarea id="ag-input" class="textarea" style="flex:1 1 320px; min-width:220px; min-height:46px; max-height:180px;" placeholder="Поставьте задачу Агенту… (можно просить создать сайт/скрипт, запустить проверки, делегировать субагентам)"></textarea>
                  <button type="button" id="ag-to-operator-btn" class="btn btn-sm" title="Сформулировать и отправить задачу Оператору рабочего стола">🖥 В Оператор</button>
                  <button type="button" id="ag-send-btn" class="btn btn-primary" style="height:42px;">Запустить</button>
                  <button type="button" id="ag-stop-stream-btn" class="btn btn-danger" style="height:42px; display:none;">Стоп</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Подвкладка 2: Модель, Доверие, RAG, GitHub -->
      <div id="ag-panel-config" class="ag-subpanel" hidden>
        <div class="grid-2">
          <div class="card">
            <div style="font-weight:600; font-size:14px;" class="mb-2">⚙ Модель и параметры Агента</div>
            <div class="grid-2">
              <div>
                <label class="field-label">Пресет</label>
                <select id="ag-preset" class="select select-sm">
                  <option value="">— выбрать —</option>
                  ${Object.entries(presets).map(([k, p]) => `<option value="${esc(k)}">${esc(p.label)}</option>`).join("")}
                </select>
              </div>
              <div>
                <label class="field-label">Base URL (/v1)</label>
                <input id="ag-base-url" class="input input-sm" value="${esc(st.settings.baseUrl)}" />
              </div>
            </div>
            <div class="grid-2 mt-2">
              <div>
                <label class="field-label">API Key</label>
                <input id="ag-api-key" type="password" class="input input-sm" placeholder="Пусто — из БД CRM или без ключа" />
              </div>
              <div>
                <label class="field-label">Модель</label>
                <div class="row">
                  <input id="ag-model" class="input input-sm" style="flex:1" list="ag-models-list" value="${esc(st.settings.model)}" />
                  <datalist id="ag-models-list"></datalist>
                  <button type="button" id="ag-fetch-models" class="btn btn-xs">Список</button>
                </div>
              </div>
            </div>
            <div class="grid-3 mt-2">
              <div>
                <label class="field-label">Раздумья</label>
                <select id="ag-reasoning" class="select select-sm">
                  ${reasoningModes.map(([v, l]) => `<option value="${esc(v)}" ${st.settings.reasoning === v ? "selected" : ""}>${esc(l)}</option>`).join("")}
                </select>
              </div>
              <div>
                <label class="field-label">Макс. шагов (0 = безлимит)</label>
                <input id="ag-max-steps" type="number" min="0" class="input input-sm" value="${esc(String(st.settings.maxSteps))}" />
              </div>
              <div>
                <label class="field-label">Temperature</label>
                <input id="ag-temp" type="number" step="0.05" class="input input-sm" value="${st.settings.temperature !== null ? esc(String(st.settings.temperature)) : ""}" placeholder="авто" />
              </div>
            </div>
            <div class="mt-2">
              <label class="field-label">Системная инструкция (добавляется к Агенту)</label>
              <textarea id="ag-system-prompt" class="textarea" rows="3" placeholder="Дополнительные правила работы Агента…">${esc(st.settings.systemPrompt)}</textarea>
            </div>
            <div class="row mt-2">
              <button type="button" id="ag-save-cfg-btn" class="btn btn-sm btn-primary">💾 Сохранить настройки Агента</button>
              <span id="ag-cfg-save-status" class="muted" style="font-size:11px;"></span>
            </div>
          </div>

          <div class="col">
            <div class="card rag-drop-zone" id="ag-rag-card" ${limits.rag === false ? 'style="opacity:0.6"' : ""}>
              <div class="row-between mb-2">
                <div style="font-weight:600; font-size:14px;">📚 База знаний (RAG)</div>
                <div class="row">
                  <button type="button" id="ag-rag-refresh" class="btn btn-xs" title="Обновить список папок">↻</button>
                  <button type="button" id="ag-rag-del-btn" class="btn btn-xs btn-danger" title="Удалить выбранную папку" ${limits.rag === false ? "disabled" : ""}>🗑</button>
                </div>
              </div>
              <div class="row mb-2" ${limits.rag === false ? 'style="display:none"' : ""}>
                <input id="ag-rag-new-name" class="input input-sm" style="flex:1" placeholder="Новая папка RAG" />
                <button type="button" id="ag-rag-create-btn" class="btn btn-sm">+</button>
              </div>
              <div class="grid-2">
                <div>
                  <label class="field-label">RAG-папка</label>
                  <select id="ag-cfg-rag" class="select select-sm"></select>
                </div>
                <div>
                  <label class="field-label">Фрагментов (или Вся база)</label>
                  <div class="row">
                    <input id="ag-cfg-rag-chunks" type="number" min="1" class="input input-sm" style="width:70px" value="${esc(String(st.ragChunks))}" />
                    <label class="row" style="font-size:11px; cursor:pointer;"><input id="ag-cfg-rag-full" type="checkbox" ${st.ragFull ? "checked" : ""} /> Вся база</label>
                  </div>
                </div>
              </div>
              <div class="row mt-2" ${limits.rag === false ? 'style="display:none"' : ""}>
                <label class="btn btn-sm" style="flex:1; cursor:pointer; text-align:center;">
                  📄 Загрузить файлы
                  <input id="ag-rag-files-input" type="file" multiple hidden />
                </label>
                <button type="button" id="ag-rag-dir-btn" class="btn btn-sm" style="flex:1;">📁 Загрузить папку ПК</button>
              </div>
              <div id="ag-rag-upload-status" class="muted mt-1" style="font-size:11px;"></div>
              <div class="mt-2" ${limits.rag === false ? 'style="display:none"' : ""}>
                <div class="row">
                  <input id="ag-rag-search-q" class="input input-sm" style="flex:1" placeholder="Проверить поиск в выбранной папке…" />
                  <button type="button" id="ag-rag-search-btn" class="btn btn-xs">Найти</button>
                </div>
                <div id="ag-rag-search-results" class="col mt-1" style="max-height:110px; overflow-y:auto;"></div>
              </div>
            </div>

            <div class="card">
              <div class="row-between mb-2">
                <div style="font-weight:600; font-size:14px;">🐙 GitHub контекст</div>
                <button type="button" id="ag-gh-refresh" class="btn btn-xs">↻</button>
              </div>
              <div id="ag-gh-box" class="muted" style="font-size:12px;">Загрузка статуса GitHub…</div>
            </div>
          </div>
        </div>
      </div>

      <!-- Подвкладка 3: Sandbox и стенограммы -->
      <div id="ag-panel-sandbox" class="ag-subpanel" hidden>
        <div class="grid-2">
          <div class="card">
            <div class="row-between mb-2">
              <div>
                <div style="font-weight:600; font-size:14px;">📦 Проекты и файлы в Sandbox</div>
                <div id="ag-sb-stats" class="muted" style="font-size:11px;">Изолированная рабочая папка локального Агента</div>
                <div id="ag-sb-root-path" class="muted mono" style="font-size:10.5px;"></div>
              </div>
              <div class="row">
                <a id="ag-sb-dl-all" class="btn btn-xs" href="#" data-app-download data-dl-name="sandbox.zip">⬇ Всё (ZIP)</a>
                <button type="button" id="ag-sb-refresh" class="btn btn-xs">↻ Обновить</button>
              </div>
            </div>
            <div id="ag-sb-projects" class="col"></div>
            <div id="ag-sb-files-wrap" class="mt-3"></div>
            <div class="mt-3">
              <div style="font-weight:600; font-size:12.5px;" class="mb-1">Запущенные процессы Sandbox</div>
              <div id="ag-sb-processes" class="col"></div>
            </div>
          </div>

          <div class="card">
            <div class="row-between mb-2">
              <div style="font-weight:600; font-size:14px;">📜 Стенограммы чатов (Summary)</div>
              <button type="button" id="ag-tr-refresh" class="btn btn-xs">↻</button>
            </div>
            <div id="ag-transcripts-list" class="col"></div>
          </div>
        </div>
      </div>

      <!-- Подвкладка 4: Субагенты и Надсмотрщик -->
      <div id="ag-panel-subagents" class="ag-subpanel" hidden>
        <div class="col" id="ag-subagents-host"></div>
      </div>
    </div>
  `;

  // Переключение подвкладок Агента
  root.querySelectorAll("[data-ag-subtab]").forEach((btn) => {
    btn.onclick = () => {
      const id = btn.getAttribute("data-ag-subtab");
      st.subtab = id;
      root.querySelectorAll("[data-ag-subtab]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-ag-subtab") === id));
      root.querySelectorAll(".ag-subpanel").forEach((p) => { p.hidden = p.id !== `ag-panel-${id}`; });
      if (id === "chat") { refreshConvs({ background: true, syncActive: true }); refreshRagList(); }
      if (id === "config") { loadRagAndGithub(); }
      if (id === "sandbox") { refreshSandbox(); refreshTranscripts(); }
      if (id === "subagents") { refreshSubagents(); }
    };
  });

  function renderAgentHealth(h) {
    st.agentHealth = h;
    ctx.updateHeaderStatuses({ agentRunning: Boolean(h?.available) });
    const badge = root.querySelector("#ag-status-badge");
    const ws = root.querySelector("#ag-workspace-label");
    if (badge) {
      badge.innerHTML = `<span class="dot ${h?.available ? "dot-green" : "dot-gray"}"></span> Агент: ${h?.available ? `готов (порт ${h.port})` : "остановлен (автозапуск при запросе)"}`;
    }
    if (ws && h?.workspace) {
      ws.textContent = `Папка: ${h.workspace}`;
    }
  }

  root.querySelector("#ag-start-btn").onclick = async () => {
    try {
      const h = await apiJson("/api/app/agent/start", { method: "POST", body: "{}" });
      renderAgentHealth(h);
      showToast(h.available ? `Локальный Агент запущен (порт ${h.port})` : "Запускается…", "ok");
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  root.querySelector("#ag-stop-btn").onclick = async () => {
    try {
      const h = await apiJson("/api/app/agent/stop", { method: "POST", body: "{}" });
      renderAgentHealth(h);
      showToast("Агент остановлен", "info");
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  root.querySelector("#ag-pick-ws-btn").onclick = async () => {
    try {
      const res = await apiJson("/api/app/pick-folder", { method: "POST", body: "{}" });
      if (res.ok && res.path) {
        await apiJson("/api/app/agent/stop", { method: "POST", body: "{}" }).catch(() => {});
        const h = await apiJson("/api/app/agent/start", {
          method: "POST",
          body: JSON.stringify({ workspace: res.path }),
        });
        renderAgentHealth(h);
        await refreshSandbox();
        showToast(`Рабочая папка: ${res.path}`, "ok");
      }
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  // ---- Чаты Агента ----
  const elMsgs = root.querySelector("#ag-messages");
  const elApprovals = root.querySelector("#ag-approvals-host");
  const elCaptcha = root.querySelector("#ag-captcha-host");
  const elSessionImages = root.querySelector("#ag-session-images-bar");

  if (elMsgs) {
    elMsgs.onscroll = () => {
      const maxScroll = Math.max(0, elMsgs.scrollHeight - elMsgs.clientHeight);
      const atBottom = maxScroll <= 2 || (maxScroll - elMsgs.scrollTop) <= 32;
      st.chatScroll = { sticky: atBottom, scrollTop: elMsgs.scrollTop };
    };
  }

  function newSessionImages() {
    return {
      expanded: true,
      hasServerReport: false,
      visionEnabled: true,
      maxImagesPerStep: 3,
      scope: "orchestrator",
      actorName: "Агент",
      step: 0,
      previews: new Map(),
      active: [],
      evicted: [],
      evictedCount: 0,
    };
  }

  // The stream owns its messages and previews even while another chat is visible.
  let liveRun = null;
  let selection = 0;
  let starting = false;
  const drafts = new Map();
  const readingFiles = new WeakMap();
  const recentRuns = new Map();

  function switchConversation(id) {
    if (id === st.activeConvId) return;
    const input = root.querySelector("#ag-input");
    if (input.value || st.pendingFiles.length || readingFiles.has(st.pendingFiles)) {
      drafts.set(st.activeConvId, { text: input.value, files: st.pendingFiles });
    }
    const draft = drafts.get(id);
    input.value = draft?.text || "";
    st.pendingFiles = draft?.files || [];
    drafts.delete(id);
    st.activeConvId = id;
    st.messages = [];
    st.sessionImages = recentRuns.get(id)?.images || newSessionImages();
    st.reasoningScroll.clear();
    st.openDetails.clear();
    st.chatScroll.sticky = true;
    elMsgs.replaceChildren();
    renderPendingAtts();
    renderRunControls();
  }

  function renderRunControls() {
    const here = liveRun && liveRun.id === st.activeConvId;
    const send = root.querySelector("#ag-send-btn");
    send.style.display = here ? "none" : "";
    send.disabled = Boolean(liveRun);
    send.title = liveRun && !here ? "Агент работает в другом чате" : "";
    root.querySelector("#ag-stop-stream-btn").style.display = here ? "" : "none";
    renderApprovals();
    renderCaptcha();
  }

  function applyActiveImagesEvent(data, si) {
    if (!data || typeof data !== "object") return;
    si.hasServerReport = true;
    if (typeof data.visionEnabled === "boolean") si.visionEnabled = data.visionEnabled;
    if (Number.isFinite(Number(data.maxImagesPerStep))) si.maxImagesPerStep = Number(data.maxImagesPerStep);
    if (data.scope) si.scope = String(data.scope);
    if (data.actorName) si.actorName = String(data.actorName);
    if (Number.isFinite(Number(data.step))) si.step = Number(data.step);

    const mapItem = (it) => {
      const id = String(it?.id || "");
      const preview = typeof it?.preview === "string" && it.preview.startsWith("data:image/")
        ? it.preview
        : (id ? (si.previews.get(id) || "") : "");
      if (id && preview) si.previews.set(id, preview);
      return {
        id,
        label: String(it?.label || "Изображение"),
        source: String(it?.source || ""),
        role: String(it?.role || "user"),
        step: Number(it?.step || 0),
        reason: String(it?.reason || ""),
        preview,
      };
    };

    si.active = Array.isArray(data.images) ? data.images.map(mapItem) : [];
    si.evicted = Array.isArray(data.evicted) ? data.evicted.map(mapItem) : [];
    si.evictedCount = Number(data.evictedCount ?? si.evicted.length) || 0;
    if (si === st.sessionImages) renderSessionImagesBar();
  }

  function collectFallbackMessageImages() {
    const items = [];
    const seen = new Set();
    for (let mIdx = 0; mIdx < st.messages.length; mIdx += 1) {
      const m = st.messages[mIdx];
      if (Array.isArray(m.images)) {
        for (const im of m.images) {
          if (!im?.preview || seen.has(im.preview)) continue;
          seen.add(im.preview);
          items.push({
            id: `msg-${mIdx}-${items.length}`,
            label: im.name || "Вложение",
            source: "Сообщение пользователя",
            step: mIdx + 1,
            preview: im.preview,
            fromMsgIdx: mIdx,
          });
        }
      }
      if (Array.isArray(m.actions)) {
        for (const a of m.actions) {
          if (typeof a?.preview === "string" && a.preview.startsWith("data:image/") && !seen.has(a.preview)) {
            seen.add(a.preview);
            items.push({
              id: `act-${mIdx}-${items.length}`,
              label: a.label || a.tool || a.type || "Скриншот",
              source: "Действие агента",
              step: Number(a.step || mIdx + 1),
              preview: a.preview,
              fromMsgIdx: mIdx,
            });
          }
        }
      }
    }
    return items;
  }

  function reattachSessionImage(item) {
    if (!item?.preview) return showToast("Превью картинки недоступно для повторного вложения", "error");
    const exists = st.pendingFiles.some((f) => f.kind === "image" && f.preview === item.preview);
    if (exists) return showToast("Эта картинка уже прикреплена к запросу", "info");
    const rawName = String(item.label || "image.png").replace(/[<>:"/\\|?*]+/g, "_");
    const name = /\.(png|jpe?g|webp|gif)$/i.test(rawName) ? rawName : `${rawName}.png`;
    st.pendingFiles.push({
      name,
      kind: "image",
      preview: item.preview,
      text: "",
      note: `[Повторно вложено из сеанса: ${name}]`,
    });
    renderPendingAtts();
    showToast(`Картинка «${name}» добавлена к запросу`, "ok");
  }

  function renderSessionImagesBar() {
    if (!elSessionImages) return;
    const si = st.sessionImages;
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

    const fallbackItems = collectFallbackMessageImages();
    let activeImages = [];
    let evictedImages = [];

    if (si.hasServerReport) {
      activeImages = si.active.map((it, idx) => ({
        key: `act-${it.id || idx}`,
        status: "active",
        label: it.label,
        source: it.source ? `${it.source}${it.step ? ` · шаг ${it.step}` : ""}` : `Шаг ${it.step || 0}`,
        preview: it.preview || (it.id ? si.previews.get(it.id) || "" : ""),
      }));
      const activeSrcs = new Set(activeImages.map((x) => x.preview).filter(Boolean));
      const seenEv = new Set();
      for (const it of si.evicted) {
        const src = it.preview || (it.id ? si.previews.get(it.id) || "" : "");
        if (src) seenEv.add(src);
        evictedImages.push({
          key: `ev-${it.id || evictedImages.length}`,
          status: "evicted",
          label: it.label,
          source: it.reason || it.source || "Вытеснена из контекста",
          preview: src,
        });
      }
      for (const fb of fallbackItems) {
        if (activeSrcs.has(fb.preview) || seenEv.has(fb.preview)) continue;
        seenEv.add(fb.preview);
        evictedImages.push({
          key: `hist-${fb.id}`,
          status: "evicted",
          label: fb.label,
          source: "История переписки",
          preview: fb.preview,
        });
      }
    } else {
      const lastUserWithImgIdx = (() => {
        for (let i = st.messages.length - 1; i >= 0; i -= 1) {
          if (st.messages[i].role === "user" && Array.isArray(st.messages[i].images) && st.messages[i].images.length) return i;
        }
        return -1;
      })();
      const latestTurnFloor = Math.max(0, st.messages.length - 2);
      for (const fb of fallbackItems) {
        if (fb.fromMsgIdx >= latestTurnFloor || (lastUserWithImgIdx >= 0 && fb.fromMsgIdx === lastUserWithImgIdx)) {
          activeImages.push({
            key: `fb-act-${fb.id}`,
            status: "active",
            label: fb.label,
            source: fb.source,
            preview: fb.preview,
          });
        } else {
          evictedImages.push({
            key: `fb-ev-${fb.id}`,
            status: "evicted",
            label: fb.label,
            source: "Предыдущий ход",
            preview: fb.preview,
          });
        }
      }
    }

    const totalCount = draftImages.length + activeImages.length + evictedImages.length;
    if (totalCount === 0 && !si.hasServerReport) {
      elSessionImages.hidden = true;
      elSessionImages.innerHTML = "";
      return;
    }
    elSessionImages.hidden = false;

    const allPreviewItems = [...draftImages, ...activeImages, ...evictedImages];
    const activeTotal = activeImages.length + draftImages.length;
    const omitted = si.hasServerReport ? Math.max(0, si.evictedCount - si.evicted.length) : 0;
    const hiddenCount = evictedImages.length + omitted;
    elSessionImages.innerHTML = `
      <div class="session-images-head">
        <div class="row" style="gap:6px; flex-wrap:wrap;">
          ${si.expanded ? "<b>Картинки в сеансе</b>" : ""}
          <span class="badge ${activeTotal ? "badge-emerald" : ""}">Активных: ${activeImages.length}</span>
          <span class="badge">Скрытых: ${hiddenCount}</span>
          ${si.expanded && draftImages.length ? `<span class="badge">К отправке: ${draftImages.length}</span>` : ""}
          ${si.expanded && !si.visionEnabled ? '<span class="badge badge-red">Модель не принимает изображения</span>' : ""}
          ${si.expanded && si.hasServerReport ? `<span class="muted">${esc(si.actorName)} · шаг ${si.step} · макс. ${si.maxImagesPerStep}/шаг</span>` : ""}
        </div>
        <button type="button" class="btn btn-xs btn-ghost" data-toggle-si-grid aria-expanded="${si.expanded}">
          ${si.expanded ? "Свернуть ▴" : "Развернуть ▾"}
        </button>
      </div>
      ${si.expanded ? `
        <div class="session-img-grid">
          ${allPreviewItems.length ? allPreviewItems.map((it) => `
            <div class="session-img-card ${it.status === "active" ? "is-active" : (it.status === "draft" ? "is-draft" : "is-evicted")}">
              ${it.preview
                ? `<img class="session-img-card-preview" src="${esc(it.preview)}" alt="${esc(it.label)}" data-si-open="${esc(it.key)}" />`
                : `<div class="session-img-card-preview row" style="justify-content:center; color:var(--muted); font-size:11px;">Без превью</div>`}
              <div class="row-between" style="gap:4px;">
                <span class="session-img-badge ${it.status === "active" ? "session-img-badge-active" : (it.status === "draft" ? "session-img-badge-draft" : "session-img-badge-evicted")}">
                  ${it.status === "active" ? "● Активна" : (it.status === "draft" ? "К отправке" : "Скрыта")}
                </span>
                <div class="row" style="gap:2px;">
                  ${it.status !== "draft" && it.preview ? `<button type="button" class="btn btn-xs btn-ghost" data-si-reattach="${esc(it.key)}" title="Прикрепить к следующему запросу">↩</button>` : ""}
                  ${it.status === "draft" ? `<button type="button" class="btn btn-xs btn-ghost text-red" data-si-rm-draft="${it.draftIdx}" title="Убрать из запроса">✕</button>` : ""}
                </div>
              </div>
              <div style="font-size:11px; font-weight:500; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${esc(it.label)}">${esc(it.label)}</div>
              <div class="muted" style="font-size:10px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${esc(it.source)}">${esc(it.source)}</div>
            </div>
          `).join("") : `<div class="muted" style="font-size:11px;">Нет картинок в этом сеансе</div>`}
        </div>
      ` : ""}
    `;

    const byKey = new Map(allPreviewItems.map((x) => [x.key, x]));
    const toggleBtn = elSessionImages.querySelector("[data-toggle-si-grid]");
    if (toggleBtn) {
      toggleBtn.onclick = () => {
        si.expanded = !si.expanded;
        renderSessionImagesBar();
      };
    }
    elSessionImages.querySelectorAll("[data-si-open]").forEach((el) => {
      el.onclick = () => {
        const item = byKey.get(el.getAttribute("data-si-open"));
        if (!item?.preview) return;
        openImageModal({
          src: item.preview,
          title: item.label,
          subtitle: item.source,
          fileName: item.label,
          onReattach: item.status !== "draft" ? () => reattachSessionImage(item) : null,
        });
      };
    });
    elSessionImages.querySelectorAll("[data-si-reattach]").forEach((btn) => {
      btn.onclick = () => {
        const item = byKey.get(btn.getAttribute("data-si-reattach"));
        if (item) reattachSessionImage(item);
      };
    });
    elSessionImages.querySelectorAll("[data-si-rm-draft]").forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.getAttribute("data-si-rm-draft"));
        if (Number.isFinite(idx) && idx >= 0 && idx < st.pendingFiles.length) {
          st.pendingFiles.splice(idx, 1);
          renderPendingAtts();
        }
      };
    });
  }

  function renderApprovals() {
    if (!st.approvals.length || liveRun?.id !== st.activeConvId) {
      elApprovals.innerHTML = "";
      return;
    }
    elApprovals.innerHTML = st.approvals.map((ap, i) => `
      <div class="approval-card" data-ap-idx="${i}">
        <div class="row-between">
          <strong class="text-amber">⚠ Требуется подтверждение: ${esc(ap.title || ap.kind || "Действие")}</strong>
          <span class="badge">${esc(ap.kind || "action")}</span>
        </div>
        <div class="mt-1 mono" style="font-size:11.5px; white-space:pre-wrap;">${esc(ap.summary || ap.command || ap.description || JSON.stringify(ap.details || {}))}</div>
        ${ap.kind === "sandbox_export" ? `<input class="input input-sm mt-2" id="ap-dest-${i}" placeholder="Папка назначения на ПК" value="${esc(ap.destination || "")}" />` : ""}
        <input class="input input-sm mt-2" id="ap-note-${i}" placeholder="Комментарий (необязательно)" />
        <div class="row mt-2">
          <button type="button" class="btn btn-sm btn-emerald" data-ap-yes="${i}">✓ Подтвердить</button>
          <button type="button" class="btn btn-sm btn-danger" data-ap-no="${i}">✕ Отклонить</button>
        </div>
      </div>
    `).join("");

    elApprovals.querySelectorAll("[data-ap-yes], [data-ap-no]").forEach((btn) => {
      btn.onclick = async () => {
        const isYes = btn.hasAttribute("data-ap-yes");
        const idx = Number(btn.getAttribute(isYes ? "data-ap-yes" : "data-ap-no"));
        const ap = st.approvals[idx];
        if (!ap) return;
        const note = elApprovals.querySelector(`#ap-note-${idx}`)?.value || "";
        const destination = elApprovals.querySelector(`#ap-dest-${idx}`)?.value || ap.destination || "";
        try {
          await apiJson("/api/ai/agent/approve", {
            method: "POST",
            body: JSON.stringify({
              approvalId: ap.approvalId,
              approved: isYes,
              note,
              destination,
            }),
          });
          st.approvals.splice(idx, 1);
          renderApprovals();
        } catch (err) {
          showToast(err.message, "error");
        }
      };
    });
  }

  function renderCaptcha() {
    const challenge = liveRun?.id === st.activeConvId ? st.captcha : null;
    if (!challenge) {
      elCaptcha.innerHTML = "";
      return;
    }
    const shot = String(challenge.screenshot || "");
    const vp = challenge.viewport || { width: 1440, height: 900 };
    elCaptcha.innerHTML = `
      <div class="card-sm" style="margin:8px 0;border:1px solid rgba(245,158,11,.45);background:rgba(120,53,15,.14);">
        <div class="row-between" style="gap:8px;align-items:flex-start;">
          <div style="min-width:0;">
            <div class="row" style="font-weight:600;color:#fbbf24;">🛡 Агент ждёт: пройдите CAPTCHA вручную</div>
            <div class="muted" style="font-size:11px;margin-top:4px;">${esc(challenge.provider || "Проверка безопасности сайта")}. Агент не решает CAPTCHA автоматически и не обходит проверку.</div>
            <div class="muted mono" style="font-size:10px;margin-top:3px;overflow-wrap:anywhere;">${esc(challenge.url || "")}</div>
          </div>
          <button type="button" class="btn btn-xs" data-captcha-refresh ${st.captchaBusy ? "disabled" : ""}>↻ Обновить экран</button>
        </div>
        ${shot.startsWith("data:image/")
          ? `<img data-captcha-image src="${esc(shot)}" alt="Снимок CAPTCHA" draggable="false" style="display:block;width:auto;max-width:100%;height:auto;max-height:55vh;object-fit:contain;margin:10px auto 0;border-radius:8px;background:#111;cursor:crosshair;" />`
          : `<div class="muted" style="padding:20px;text-align:center;">Снимок страницы недоступен. Обновите экран или отмените ожидание.</div>`}
        <div class="muted" style="font-size:10px;margin-top:4px;">Нажмите на снимок в нужной точке: клик будет отправлен в ту же вкладку браузера.</div>
        <div class="row" style="margin-top:8px;flex-wrap:wrap;">
          <input class="input input-sm" data-captcha-text maxlength="1000" placeholder="Текст для ручного ввода на странице" style="min-width:180px;flex:1;" />
          <button type="button" class="btn btn-xs" data-captcha-type ${st.captchaBusy ? "disabled" : ""}>⌨ Ввести</button>
          <select class="select select-sm" data-captcha-key style="max-width:130px;">
            ${["Enter", "Tab", "Escape", "Space", "Backspace", "Delete", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End", "PageDown", "PageUp"].map((key) => `<option value="${esc(key)}">${esc(key)}</option>`).join("")}
          </select>
          <button type="button" class="btn btn-xs" data-captcha-press ${st.captchaBusy ? "disabled" : ""}>Нажать</button>
          <button type="button" class="btn btn-xs" data-captcha-scroll="-600" ${st.captchaBusy ? "disabled" : ""}>↑</button>
          <button type="button" class="btn btn-xs" data-captcha-scroll="600" ${st.captchaBusy ? "disabled" : ""}>↓</button>
        </div>
        ${st.captchaMessage ? `<div class="muted" role="status" style="font-size:11px;margin-top:8px;color:#fcd34d;">${esc(st.captchaMessage)}</div>` : ""}
        <div class="row" style="margin-top:8px;flex-wrap:wrap;">
          <button type="button" class="btn btn-sm btn-emerald" data-captcha-complete ${st.captchaBusy ? "disabled" : ""}>✓ Проверить и продолжить</button>
          <button type="button" class="btn btn-sm btn-danger" data-captcha-cancel ${st.captchaBusy ? "disabled" : ""}>✕ Отменить ожидание</button>
          <span class="muted" style="font-size:10px;margin-left:auto;">CAPTCHA выполняется человеком</span>
        </div>
      </div>
    `;

    const send = async (action, extra = {}) => {
      if (st.captchaBusy || !st.captcha?.challengeId) return;
      st.captchaBusy = true;
      st.captchaMessage = "";
      renderCaptcha();
      try {
        const result = await apiJson("/api/ai/agent/captcha", {
          method: "POST",
          body: JSON.stringify({ challengeId: challenge.challengeId, action, ...extra }),
        });
        if (result.completed || result.cancelled) {
          st.captcha = null;
          st.captchaMessage = "";
          showToast(result.cancelled ? "Ожидание CAPTCHA отменено" : "Проверка пройдена вручную — Агент продолжает", result.cancelled ? "info" : "ok");
          renderCaptcha();
          return;
        }
        if (result.screenshot) st.captcha.screenshot = result.screenshot;
        if (result.viewport) st.captcha.viewport = result.viewport;
        if (result.url) st.captcha.url = result.url;
        st.captchaMessage = result.message || "Экран обновлён.";
      } catch (err) {
        st.captchaMessage = err.message || "Не удалось связаться с CAPTCHA-сессией";
      } finally {
        st.captchaBusy = false;
        renderCaptcha();
      }
    };

    const img = elCaptcha.querySelector("[data-captcha-image]");
    if (img) {
      img.onclick = (event) => {
        const bounds = img.getBoundingClientRect();
        if (bounds.width <= 0 || bounds.height <= 0) return;
        const x = Math.round(((event.clientX - bounds.left) / bounds.width) * Number(vp.width || 1440));
        const y = Math.round(((event.clientY - bounds.top) / bounds.height) * Number(vp.height || 900));
        send("click", { x, y });
      };
    }
    elCaptcha.querySelector("[data-captcha-refresh]").onclick = () => send("refresh");
    elCaptcha.querySelector("[data-captcha-type]").onclick = () => {
      const input = elCaptcha.querySelector("[data-captcha-text]");
      const text = input?.value || "";
      if (!text.trim()) return;
      send("type", { text });
    };
    elCaptcha.querySelector("[data-captcha-text]").onkeydown = (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        elCaptcha.querySelector("[data-captcha-type]").click();
      }
    };
    elCaptcha.querySelector("[data-captcha-press]").onclick = () => send("key", { key: elCaptcha.querySelector("[data-captcha-key]").value });
    elCaptcha.querySelectorAll("[data-captcha-scroll]").forEach((button) => {
      button.onclick = () => send("scroll", { deltaY: Number(button.getAttribute("data-captcha-scroll")) });
    });
    elCaptcha.querySelector("[data-captcha-complete]").onclick = () => send("complete");
    elCaptcha.querySelector("[data-captcha-cancel]").onclick = () => send("cancel");
  }

  function resolveSandboxPathForFile(f) {
    if (!f) return "";
    if (f.sandboxPath || f.path) return String(f.sandboxPath || f.path);
    const items = st.sandbox?.items || st.sandbox?.files || [];
    const fname = String(f.name || "").trim();
    if (!fname) return "";
    const exactDl = items.find((it) => it.type === "file" && it.path === `downloads/${fname}`);
    if (exactDl) return exactDl.path;
    const byName = items.find((it) => it.type === "file" && (it.name === fname || String(it.path || "").endsWith(`/${fname}`) || it.path === fname));
    return byName ? String(byName.path) : "";
  }

  function upsertFileEntry(targetArr, rawFile) {
    if (!rawFile || !rawFile.name) return;
    const norm = {
      name: String(rawFile.name),
      mime: String(rawFile.mime || "application/octet-stream"),
      size: Number(rawFile.size || 0) || 0,
      ...(rawFile.data ? { data: String(rawFile.data) } : {}),
      ...(rawFile.sandboxPath ? { sandboxPath: String(rawFile.sandboxPath) } : {}),
      ...(rawFile.path ? { path: String(rawFile.path) } : {}),
    };
    const idx = targetArr.findIndex((x) => x.name === norm.name);
    if (idx >= 0) targetArr[idx] = { ...targetArr[idx], ...norm };
    else targetArr.push(norm);
  }

  let sbRefreshTimer = null;
  function scheduleRefreshSandbox() {
    if (sbRefreshTimer) return;
    sbRefreshTimer = setTimeout(() => {
      sbRefreshTimer = null;
      refreshSandbox();
    }, 300);
  }

  function renderAgentMessages() {
    const activeConv = st.conversations.find((c) => c.id === st.activeConvId);
    const titleEl = root.querySelector("#ag-conv-title");
    const renBtn = root.querySelector("#ag-rename-conv");
    if (titleEl) titleEl.textContent = activeConv ? activeConv.title : "Новый чат Агента";
    if (renBtn) renBtn.style.display = activeConv ? "" : "none";

    if (!st.messages.length) {
      elMsgs.innerHTML = `
        <div class="card-2" style="padding:18px; text-align:center; margin:auto;">
          <div style="font-weight:600; font-size:14px;">ИИ-Агент CRM с инструментами</div>
          <p class="muted mt-1" style="max-width:500px;">
            Умеет создавать и запускать проекты в изолированной песочнице, работать с файлами, GitHub, браузером,
            вызывать команду Субагентов (и проверяться Надсмотрщиком, если он включён) и передавать задачи Оператору экрана.
          </p>
        </div>
      `;
      renderSessionImagesBar();
      return;
    }

    captureReasoningScroll(elMsgs, st.reasoningScroll, "data-detail-key");
    const detailOpen = (key, autoOpen) => (st.openDetails.has(key) ? "open" : (autoOpen ? "open" : ""));

    elMsgs.innerHTML = st.messages.map((m, msgIdx) => {
      if (m.role === "user") {
        const uImgs = Array.isArray(m.images) && m.images.length
          ? `<div class="msg-images">${m.images.map((im, imIdx) => `
              <div class="msg-img-thumb-wrap" data-ag-view-user-img="${msgIdx}:${imIdx}" title="${esc(im.name || "Открыть изображение")}">
                <img class="msg-img-thumb" src="${esc(im.preview)}" alt="${esc(im.name || "Вложение")}" />
                <div class="msg-img-caption">${esc(im.name || "Изображение")}</div>
              </div>
            `).join("")}</div>`
          : "";
        return `
          <div class="bubble bubble-user" data-ag-msg="${msgIdx}">
            <div class="bubble-meta"><span>Вы</span></div>
            <div class="md-content">${esc(m.content).replace(/\n/g, "<br/>")}</div>
            ${uImgs}
          </div>
        `;
      }
      const rKey = `ag-r-${msgIdx}`;
      const reasoningHtml = m.reasoning
        ? `<details class="reasoning-box" data-detail-key="${rKey}" ${detailOpen(rKey, m.streaming && !m.content)}>
             <summary class="reasoning-toggle"><span>🧠 Раздумья (${m.reasoning.length} симв.)</span>${m.streaming ? '<span class="dot dot-amber dot-pulse"></span>' : ""}</summary>
             <div class="reasoning-body">${esc(m.reasoning)}</div>
           </details>`
        : "";
      const subCards = (m.subagents || []).map((s, subIdx) => {
        const srKey = `ag-sub-r-${msgIdx}-${subIdx}`;
        const saKey = `ag-sub-a-${msgIdx}-${subIdx}`;
        const isRunning = s.status === "running";
        const badgeCls = s.status === "completed" ? "badge-emerald" : (s.status === "error" || s.status === "blocked" ? "badge-red" : "badge-accent");
        const subReason = s.reasoning
          ? `<details class="reasoning-box mt-2" data-detail-key="${srKey}" ${detailOpen(srKey, isRunning && !s.text)}>
               <summary class="reasoning-toggle"><span>🧠 Рассуждения субагента (${s.reasoning.length} симв.)</span>${isRunning ? '<span class="dot dot-amber dot-pulse"></span>' : ""}</summary>
               <div class="reasoning-body">${esc(s.reasoning)}</div>
             </details>`
          : "";
        const subSteps = (s.actions || []).length
          ? `<details class="mt-2" data-detail-key="${saKey}" ${detailOpen(saKey, false)}>
               <summary class="muted" style="cursor:pointer; font-size:11px;">🔧 Шаги субагента (${s.actions.length})</summary>
               <div class="subagent-steps">
                 ${s.actions.slice(-20).map((act) => `<div>• <b>${esc(act.label || act.tool || act.type || "шаг")}</b>${act.summary ? `: <span class="muted">${esc(act.summary)}</span>` : ""}</div>`).join("")}
               </div>
             </details>`
          : "";
        const subFiles = (s.files || []).length
          ? `<div class="file-dl-list">${s.files.map((sf, sfIdx) => {
              const canDl = Boolean(sf.data || resolveSandboxPathForFile(sf) || sf.name);
              return `<button type="button" class="file-dl-btn" data-dl-subfile="${msgIdx}:${subIdx}:${sfIdx}" ${canDl ? "" : "disabled"}>⬇ ${esc(sf.name || sf.path)} ${sf.size ? `<span class="muted">(${esc(formatBytes(sf.size))})</span>` : ""}</button>`;
            }).join("")}</div>`
          : "";
        return `
          <div class="subagent-card" data-ag-sub="${subIdx}">
            <div class="row-between">
              <div class="row">
                ${s.color ? `<span class="dot" style="background:${esc(s.color)}"></span>` : ""}
                <strong>🕸 ${esc(s.subagentName || s.subagentSlug || "Субагент")}</strong>
                <span class="badge ${badgeCls}">${esc(s.status || "running")}</span>
                ${isRunning ? '<span class="dot dot-amber dot-pulse"></span>' : ""}
              </div>
              <span class="muted" data-ag-sub-status style="font-size:11px;">${s.statusText ? esc(s.statusText) : ""}</span>
            </div>
            ${subReason}
            ${subSteps}
            <div class="mt-2 md-content" data-ag-sub-text ${s.text ? "" : 'style="display:none;"'}>${s.text ? renderMarkdown(s.text) : ""}</div>
            ${s.outputSummary && !s.text ? `<div class="mt-2 muted" style="font-size:11.5px;">${esc(s.outputSummary)}</div>` : ""}
            ${s.error ? `<div class="mt-2 text-red" style="font-size:11.5px;">Ошибка: ${esc(s.error)}</div>` : ""}
            ${subFiles}
          </div>
        `;
      }).join("");
      const ovCards = (m.overseer || []).map((ov, ovIdx) => {
        const ovKey = `ag-ov-r-${msgIdx}-${ovIdx}`;
        const ovReason = ov.reasoning
          ? `<details class="reasoning-box mt-1" data-detail-key="${ovKey}" ${detailOpen(ovKey, ov.status === "проверка")}>
               <summary class="reasoning-toggle"><span>🧠 Раздумья Надсмотрщика (${ov.reasoning.length} симв.)</span></summary>
               <div class="reasoning-body">${esc(ov.reasoning)}</div>
             </details>`
          : "";
        return `
          <div class="overseer-card" data-ag-ov="${ovIdx}">
            <div class="row-between">
              <strong>👁 Надсмотрщик</strong>
              <span class="badge badge-amber" data-ag-ov-status>${esc(ov.status || "проверка")}</span>
            </div>
            ${ovReason}
            <div class="mt-1" data-ag-ov-text ${ov.text || ov.summary ? "" : 'style="display:none;"'}>${esc(ov.text || ov.summary || "")}</div>
          </div>
        `;
      }).join("");
      const actCards = (m.actions || []).map((a, actIdx) => `
        <div class="action-card">
          <div class="row-between">
            <span>🔧 <b>${esc(a.label || a.type || "действие")}</b></span>
            <span class="badge ${a.ok === false ? "badge-red" : "badge-emerald"}">${a.ok === false ? "ошибка" : "ок"}</span>
          </div>
          ${a.summary ? `<div class="muted mt-1">${esc(a.summary)}</div>` : ""}
          ${typeof a.preview === "string" && a.preview.startsWith("data:image/") ? `<img class="action-preview-img" src="${esc(a.preview)}" data-ag-view-act-img="${msgIdx}:${actIdx}" alt="${esc(a.label || "Скриншот")}" title="Нажмите, чтобы увеличить" />` : ""}
          ${a.previewUrl ? `<div class="mt-1"><a class="btn btn-xs" target="_blank" href="${esc(withHtQuery(a.previewUrl))}">Открыть превью</a></div>` : ""}
        </div>
      `).join("");
      const filesHtml = (m.files || []).length
        ? `<div class="file-dl-list">${m.files.map((f, fIdx) => {
            const resolvedPath = resolveSandboxPathForFile(f);
            const canDl = Boolean(f.data || resolvedPath || f.name);
            return `<button type="button" class="file-dl-btn" data-dl-msgfile="${msgIdx}:${fIdx}" title="${canDl ? "Скачать файл" : "Файл не найден"}" ${canDl ? "" : "disabled"}>⬇ ${esc(f.name || f.path)} ${f.size ? `<span class="muted">(${esc(formatBytes(f.size))})</span>` : ""}</button>`;
          }).join("")}</div>`
        : "";
      return `
        <div class="bubble bubble-assistant ${m.error ? "bubble-error" : ""}" data-ag-msg="${msgIdx}">
          <div class="bubble-meta">
            <span>🤖 Агент <span data-ag-status>${m.status ? `· ${esc(m.status)}` : ""}</span></span>
            <span>${m.usage ? `${formatTokens(m.usage.total || m.usage.total_tokens || 0)} ток.` : ""}</span>
          </div>
          ${reasoningHtml}
          ${ovCards}
          ${subCards}
          ${actCards}
          <div class="md-content mt-1" data-ag-content>${renderMarkdown(m.content || (m.streaming ? "Выполняю…" : ""))}</div>
          ${filesHtml}
        </div>
      `;
    }).join("");

    bindAndRestoreReasoningScroll(elMsgs, st.reasoningScroll, "data-detail-key", (key, isOpen) => {
      if (isOpen) st.openDetails.add(key);
      else st.openDetails.delete(key);
    });
    elMsgs.querySelectorAll("[data-ag-view-user-img]").forEach((el) => {
      el.onclick = () => {
        const [mIdx, imIdx] = el.getAttribute("data-ag-view-user-img").split(":").map(Number);
        const im = st.messages[mIdx]?.images?.[imIdx];
        if (!im?.preview) return;
        openImageModal({
          src: im.preview,
          title: im.name || "Вложение пользователя",
          subtitle: "Изображение из сообщения",
          fileName: im.name || "image.png",
          onReattach: () => reattachSessionImage({ label: im.name || "Вложение", preview: im.preview }),
        });
      };
    });
    elMsgs.querySelectorAll("[data-ag-view-act-img]").forEach((el) => {
      el.onclick = () => {
        const [mIdx, actIdx] = el.getAttribute("data-ag-view-act-img").split(":").map(Number);
        const a = st.messages[mIdx]?.actions?.[actIdx];
        if (!a?.preview) return;
        openImageModal({
          src: a.preview,
          title: a.label || a.tool || "Скриншот действия",
          subtitle: a.summary || "",
          fileName: `${a.tool || "screenshot"}.png`,
          onReattach: () => reattachSessionImage({ label: a.label || a.tool || "screenshot", preview: a.preview }),
        });
      };
    });
    elMsgs.querySelectorAll("[data-dl-msgfile]").forEach((btn) => {
      btn.onclick = () => {
        const [mIdx, fIdx] = btn.getAttribute("data-dl-msgfile").split(":").map(Number);
        const f = st.messages[mIdx]?.files?.[fIdx];
        if (!f) return;
        const resolved = resolveSandboxPathForFile(f) || String(f.name || "").trim();
        if (!f.data && !resolved) {
          showToast("Файл отсутствует на диске Sandbox (возможно, был удалён)", "error");
          return;
        }
        triggerFileDownload(resolved ? { ...f, sandboxPath: resolved } : f);
      };
    });
    elMsgs.querySelectorAll("[data-dl-subfile]").forEach((btn) => {
      btn.onclick = () => {
        const [mIdx, sIdx, fIdx] = btn.getAttribute("data-dl-subfile").split(":").map(Number);
        const f = st.messages[mIdx]?.subagents?.[sIdx]?.files?.[fIdx];
        if (!f) return;
        const resolved = resolveSandboxPathForFile(f) || String(f.name || "").trim();
        if (!f.data && !resolved) {
          showToast("Файл отсутствует на диске Sandbox", "error");
          return;
        }
        triggerFileDownload(resolved ? { ...f, sandboxPath: resolved } : f);
      };
    });
    if (st.chatScroll.sticky) {
      elMsgs.scrollTop = elMsgs.scrollHeight;
    }
    renderSessionImagesBar();
  }

  function updateAgentStreamingInPlace(ev, msgIdx, aMsg, extraIdx = -1) {
    if (st.messages[msgIdx] !== aMsg) return false;
    const bubble = elMsgs.querySelector(`[data-ag-msg="${msgIdx}"]`);
    if (!bubble) return false;
    let handled = false;
    if (ev === "status") {
      const el = bubble.querySelector("[data-ag-status]");
      if (!el) return false;
      el.textContent = aMsg.status ? `· ${aMsg.status}` : "";
      handled = true;
    } else if (ev === "reasoning") {
      const rKey = `ag-r-${msgIdx}`;
      const det = bubble.querySelector(`details[data-detail-key="${rKey}"]`);
      const body = det?.querySelector(".reasoning-body");
      const label = det?.querySelector("summary > span");
      if (!det || !body) return false;
      if (label) label.textContent = `🧠 Раздумья (${aMsg.reasoning.length} симв.)`;
      body.textContent = aMsg.reasoning;
      if (det.open) syncReasoningBodyScroll(body, st.reasoningScroll, rKey);
      handled = true;
    } else if (ev === "text") {
      const el = bubble.querySelector("[data-ag-content]");
      if (!el) return false;
      el.innerHTML = renderMarkdown(aMsg.content || (aMsg.streaming ? "Выполняю…" : ""));
      handled = true;
    } else if (ev === "subagent_status" && extraIdx >= 0) {
      const subEl = bubble.querySelector(`[data-ag-sub="${extraIdx}"]`);
      const el = subEl?.querySelector("[data-ag-sub-status]");
      if (!el) return false;
      el.textContent = aMsg.subagents[extraIdx]?.statusText || "";
      handled = true;
    } else if (ev === "subagent_reasoning" && extraIdx >= 0) {
      const srKey = `ag-sub-r-${msgIdx}-${extraIdx}`;
      const det = bubble.querySelector(`details[data-detail-key="${srKey}"]`);
      const body = det?.querySelector(".reasoning-body");
      const label = det?.querySelector("summary > span");
      const txt = aMsg.subagents[extraIdx]?.reasoning || "";
      if (!det || !body) return false;
      if (label) label.textContent = `🧠 Рассуждения субагента (${txt.length} симв.)`;
      body.textContent = txt;
      if (det.open) syncReasoningBodyScroll(body, st.reasoningScroll, srKey);
      handled = true;
    } else if (ev === "subagent_text" && extraIdx >= 0) {
      const subEl = bubble.querySelector(`[data-ag-sub="${extraIdx}"]`);
      const el = subEl?.querySelector("[data-ag-sub-text]");
      const txt = aMsg.subagents[extraIdx]?.text || "";
      if (!el) return false;
      el.style.display = txt ? "" : "none";
      el.innerHTML = txt ? renderMarkdown(txt) : "";
      handled = true;
    } else if (ev === "overseer_reasoning" && extraIdx >= 0) {
      const ovKey = `ag-ov-r-${msgIdx}-${extraIdx}`;
      const det = bubble.querySelector(`details[data-detail-key="${ovKey}"]`);
      const body = det?.querySelector(".reasoning-body");
      const label = det?.querySelector("summary > span");
      const txt = aMsg.overseer[extraIdx]?.reasoning || "";
      if (!det || !body) return false;
      if (label) label.textContent = `🧠 Раздумья Надсмотрщика (${txt.length} симв.)`;
      body.textContent = txt;
      if (det.open) syncReasoningBodyScroll(body, st.reasoningScroll, ovKey);
      handled = true;
    } else if (ev === "overseer_status" && extraIdx >= 0) {
      const ovEl = bubble.querySelector(`[data-ag-ov="${extraIdx}"]`);
      const stEl = ovEl?.querySelector("[data-ag-ov-status]");
      const txtEl = ovEl?.querySelector("[data-ag-ov-text]");
      const ov = aMsg.overseer[extraIdx];
      if (!ovEl || !stEl || !ov) return false;
      stEl.textContent = ov.status || "проверка";
      if (txtEl) {
        const msg = ov.text || ov.summary || "";
        txtEl.style.display = msg ? "" : "none";
        txtEl.textContent = msg;
      }
      handled = true;
    }
    if (handled && st.chatScroll.sticky) {
      elMsgs.scrollTop = elMsgs.scrollHeight;
    }
    return handled;
  }

  function renderConvList() {
    const host = root.querySelector("#ag-conv-list");
    if (!host) return;
    const q = (st.convSearch || "").trim().toLowerCase();
    const visible = q
      ? st.conversations.filter((c) => String(c.title || "Чат агента").toLowerCase().includes(q))
      : st.conversations;
    host.innerHTML = visible.length
      ? visible.map((c) => `
          <div class="list-item ${c.id === st.activeConvId ? "active" : ""}" data-ag-conv="${c.id}">
            <div style="min-width:0; flex:1;">
              <div style="font-weight:500; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(c.title)}</div>
              <div class="muted" style="font-size:10px;">${liveRun?.id === c.id ? "● Агент работает" : (c.messagesCount || 0) + " сообщ."}</div>
            </div>
            <div class="list-item-actions">
              <button type="button" class="btn btn-xs btn-ghost" data-rename-ag-conv="${c.id}" title="Переименовать чат">✎</button>
              <button type="button" class="btn btn-xs btn-ghost text-red" data-del-ag-conv="${c.id}" title="Удалить чат">✕</button>
            </div>
          </div>
        `).join("")
      : `<div class="muted" style="font-size:11px;">${q ? "По запросу ничего не найдено" : "Чатов агента нет"}</div>`;

    host.querySelectorAll("[data-ag-conv]").forEach((row) => {
      row.onclick = (ev) => {
        if (ev.target.closest("[data-del-ag-conv], [data-rename-ag-conv]")) return;
        loadConv(Number(row.getAttribute("data-ag-conv")));
      };
    });
    host.querySelectorAll("[data-rename-ag-conv]").forEach((b) => {
      b.onclick = async (ev) => {
        ev.stopPropagation();
        const id = Number(b.getAttribute("data-rename-ag-conv"));
        const c = st.conversations.find((x) => x.id === id);
        await renameAgentConv(id, c?.title || "");
      };
    });
    host.querySelectorAll("[data-del-ag-conv]").forEach((b) => {
      b.onclick = async (ev) => {
        ev.stopPropagation();
        const id = Number(b.getAttribute("data-del-ag-conv"));
        const c = st.conversations.find((x) => x.id === id);
        if (liveRun?.id === id) return showToast("Сначала остановите агента в этом чате", "error");
        const ok = await confirmDialog({
          title: "Удалить чат Агента?",
          message: `Удалить сессию «${c?.title || `#${id}`}» и всю историю сообщений?`,
          confirmLabel: "Удалить",
        });
        if (!ok) return;
        try {
          await apiJson(`/api/agent/conversations/${id}`, { method: "DELETE" });
          selection++;
          if (st.activeConvId === id) {
            switchConversation(0);
            renderAgentMessages();
          }
          drafts.delete(id);
          recentRuns.delete(id);
          await refreshConvs();
          showToast("Чат Агента удалён", "ok");
        } catch (err) {
          showToast(err.message, "error");
        }
      };
    });
  }

  async function renameAgentConv(convId, currentTitle) {
    const nextTitle = await promptDialog({
      title: "Переименовать чат Агента",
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
      await apiJson(`/api/agent/conversations/${convId}`, {
        method: "PATCH",
        body: JSON.stringify({ title: clean }),
      });
      const target = st.conversations.find((c) => c.id === convId);
      if (target) target.title = clean;
      renderConvList();
      renderAgentMessages();
      showToast("Название чата обновлено", "ok");
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  async function refreshConvs(opts = {}) {
    try {
      const res = await apiJson("/api/agent/conversations?kind=agent");
      const nextConvs = res.conversations || [];
      const prevActive = st.conversations.find((c) => c.id === st.activeConvId);
      const nextActive = nextConvs.find((c) => c.id === st.activeConvId);
      st.conversations = nextConvs;
      renderConvList();
      if (
        opts.syncActive &&
        !st.streaming &&
        st.activeConvId &&
        nextActive &&
        prevActive &&
        (prevActive.messagesCount !== nextActive.messagesCount || prevActive.updatedAt !== nextActive.updatedAt)
      ) {
        await loadConv(st.activeConvId, {
          quiet: true,
          preserveAssistantDraft: Boolean(opts.preserveAssistantDraft),
        });
      }
    } catch {
      /* ignore */
    }
  }

  async function loadConv(id, opts = {}) {
    const ticket = opts.quiet ? selection : ++selection;
    if (liveRun?.id === id) {
      if (opts.quiet) return;
      switchConversation(id);
      st.messages = liveRun.messages;
      st.sessionImages = liveRun.images;
      renderConvList();
      renderAgentMessages();
      return;
    }
    try {
      const res = await apiJson(`/api/agent/conversations/${id}`);
      if (ticket !== selection || liveRun?.id === id || (opts.quiet && st.activeConvId !== id)) return;
      const previous = st.activeConvId === id ? st.messages : recentRuns.get(id)?.messages || [];
      let incoming = (res.messages || []).map((m) => {
        let acts = [];
        try { acts = typeof m.actions === "string" ? JSON.parse(m.actions || "[]") : (Array.isArray(m.actions) ? m.actions : []); } catch {}
        let fls = [];
        try { fls = typeof m.files === "string" ? JSON.parse(m.files || "[]") : (Array.isArray(m.files) ? m.files : []); } catch {}
        let atts = [];
        try { atts = typeof m.attachments === "string" ? JSON.parse(m.attachments || "[]") : (Array.isArray(m.attachments) ? m.attachments : []); } catch {}
        const subagents = [];
        const visibleActs = [];
        for (const a of acts) {
          if (!a || typeof a !== "object") continue;
          if (a.type === "subagent_report") {
            subagents.push({
              runKey: a.runKey || String(a.runId || subagents.length),
              subagentName: a.subagentName || a.subagentSlug || "Субагент",
              status: a.status || "completed",
              statusText: a.statusText || "",
              reasoning: a.reasoning || "",
              text: a.text || a.fullResponse || "",
              outputSummary: a.outputSummary || a.summary || "",
              actions: Array.isArray(a.actions) ? a.actions : [],
              files: Array.isArray(a.files) ? a.files : [],
            });
          } else {
            visibleActs.push(a);
          }
        }
        return {
          id: Number(m.id || 0),
          role: m.role,
          content: m.content || "",
          reasoning: m.reasoning || "",
          attachments: atts,
          actions: visibleActs,
          subagents,
          files: fls,
          error: Boolean(m.error),
        };
      });
      if (shouldPreserveTrailingAssistantDraft(
        previous,
        incoming,
        Boolean(opts.preserveAssistantDraft || recentRuns.get(id)?.unsaved),
      )) {
        // Если поток оборвался раньше сохранения, не стираем локальный ответ/действия;
        // следующая сверка подменит их финальной записью из CRM.
        incoming = [...incoming, ...previous.slice(incoming.length)];
      }
      if (
        opts.quiet &&
        st.activeConvId === id &&
        previous.length === incoming.length &&
        incoming.every((message, index) => samePersistedAgentMessage(previous[index], message))
      ) {
        return;
      }
      switchConversation(id);
      st.messages = incoming.map((message, index) => {
        const old = previous[index];
        if (!old || old.role !== message.role || old.content !== message.content) return message;
        const mergedActions = message.actions.map((action, actionIndex) => {
          const oldAction = old.actions?.[actionIndex];
          return oldAction && action && typeof action === "object"
            ? { ...oldAction, ...action, ...(oldAction.preview ? { preview: oldAction.preview } : {}) }
            : action;
        });
        return {
          ...old,
          ...message,
          actions: mergedActions,
          ...(old.images ? { images: old.images } : {}),
          ...(old.pendingImages ? { pendingImages: old.pendingImages } : {}),
        };
      });
      if (!opts.quiet) {
        st.reasoningScroll.clear();
        st.chatScroll.sticky = true;
      }
      renderConvList();
      renderAgentMessages();
    } catch (err) {
      if (!opts.quiet) showToast(err.message, "error");
    }
  }

  async function ensureConvId(titleHint = "Новый чат") {
    if (st.activeConvId > 0) return st.activeConvId;
    const res = await apiJson("/api/agent/conversations", {
      method: "POST",
      body: JSON.stringify({ kind: "agent", title: titleHint.slice(0, 80) }),
    });
    const id = res.conversation.id;
    if (!st.activeConvId) st.activeConvId = id;
    await refreshConvs();
    return id;
  }

  function syncAgentSettingsFromDom() {
    st.settings.baseUrl = root.querySelector("#ag-base-url").value.trim();
    st.settings.apiKey = root.querySelector("#ag-api-key").value.trim();
    st.settings.model = root.querySelector("#ag-model").value.trim();
    st.settings.reasoning = root.querySelector("#ag-reasoning").value || "default";
    const rawSteps = root.querySelector("#ag-max-steps").value.trim();
    const parsedSteps = rawSteps === "" ? 60 : Number(rawSteps);
    st.settings.maxSteps = Number.isFinite(parsedSteps) && parsedSteps >= 0 ? Math.trunc(parsedSteps) : 60;
    const t = root.querySelector("#ag-temp").value.trim();
    const parsedTemp = t === "" ? null : Number(t);
    st.settings.temperature = Number.isFinite(parsedTemp) ? parsedTemp : null;
    st.settings.systemPrompt = root.querySelector("#ag-system-prompt").value;
    st.settings.trustLevel = root.querySelector("#ag-quick-trust").value || "verified";
    st.sandboxProject = root.querySelector("#ag-quick-project").value.trim();
    const quickRagEl = root.querySelector("#ag-quick-rag");
    const cfgRagEl = root.querySelector("#ag-cfg-rag");
    const ragVal = st.subtab === "config" && cfgRagEl ? cfgRagEl.value : (quickRagEl ? quickRagEl.value : cfgRagEl?.value);
    st.selectedRagId = Number(ragVal || st.selectedRagId || 0) || 0;
    const rawRc = root.querySelector("#ag-cfg-rag-chunks").value.trim();
    const parsedRc = rawRc === "" ? 8 : Number(rawRc);
    st.ragChunks = Number.isFinite(parsedRc) && parsedRc >= 1 ? Math.trunc(parsedRc) : 8;
    st.ragFull = Boolean(root.querySelector("#ag-cfg-rag-full").checked);
  }

  let _persistTimer = null;
  function buildAgentSettingsPatch() {
    syncAgentSettingsFromDom();
    return {
      localModel: {
        baseUrl: st.settings.baseUrl,
        model: st.settings.model,
        ...(st.settings.apiKey ? { apiKey: st.settings.apiKey } : {}),
      },
      agentSettings: {
        baseUrl: st.settings.baseUrl,
        model: st.settings.model,
        reasoning: st.settings.reasoning,
        maxSteps: st.settings.maxSteps,
        temperature: st.settings.temperature,
        systemPrompt: st.settings.systemPrompt,
        trustLevel: st.settings.trustLevel,
        sandboxProject: st.sandboxProject,
        contextSource: st.contextSource,
        ragFolderId: st.selectedRagId,
        ragChunks: st.ragChunks,
        ragFull: st.ragFull,
        githubEnabled: st.contextSource === "github" && Boolean(st.github.connected),
        githubOwner: st.github.owner,
        githubRepo: st.github.repo,
        githubBranch: st.github.branch,
      },
    };
  }

  function persistAgentPrefs(immediate = false) {
    const run = () => saveHarnessStatePatch(buildAgentSettingsPatch()).catch(() => {});
    if (_persistTimer) {
      clearTimeout(_persistTimer);
      _persistTimer = null;
    }
    if (immediate) return run();
    _persistTimer = setTimeout(run, 260);
    return Promise.resolve();
  }

  function sanitizeActionForDb(a) {
    if (!a || typeof a !== "object") return null;
    const out = {};
    for (const [k, v] of Object.entries(a)) {
      if (k === "data" || k === "preview" || k === "_image" || k === "_images") continue;
      if (typeof v === "string" && v.startsWith("data:image/")) continue;
      out[k] = v;
    }
    return out;
  }

  async function sendAgentMessage() {
    if (starting || liveRun) return;
    if (readingFiles.has(st.pendingFiles)) return showToast("Дождитесь загрузки вложений", "error");
    syncAgentSettingsFromDom();
    const inp = root.querySelector("#ag-input");
    const text = inp.value.trim();
    if (!text && !st.pendingFiles.length) return;

    starting = true;
    let convId;
    try {
      convId = await ensureConvId(text || "Запуск с файлами");
    } catch (err) {
      return showToast(err.message, "error");
    } finally {
      starting = false;
    }
    if (st.activeConvId !== convId) return;
    selection++;
    const attachments = st.pendingFiles.map((f) => ({
      name: f.name,
      text: f.text || "",
      note: f.note || "",
      ...(f.preview ? { image: f.preview } : {}),
    }));
    const userImages = st.pendingFiles
      .filter((f) => f.kind === "image" && f.preview)
      .map((f) => ({ name: f.name || "Изображение", preview: f.preview }));

    st.chatScroll.sticky = true;
    st.sessionImages.hasServerReport = false;
    st.messages.push({ role: "user", content: text || "[Вложения]", ...(userImages.length ? { images: userImages } : {}) });
    const historyToSend = st.messages.map((m) => ({ role: m.role, content: m.content }));
    const aMsg = { role: "assistant", content: "", reasoning: "", actions: [], subagents: [], overseer: [], files: [], streaming: true, status: "запуск…" };
    const aMsgIdx = st.messages.length;
    st.messages.push(aMsg);
    const run = { id: convId, messages: st.messages, images: st.sessionImages };
    liveRun = run;
    recentRuns.delete(convId);
    recentRuns.set(convId, run);
    // Keep only a few completed sessions with potentially large image previews.
    if (recentRuns.size > 3) recentRuns.delete(recentRuns.keys().next().value);
    renderConvList();
    inp.value = "";
    st.pendingFiles = [];
    renderPendingAtts();
    renderAgentMessages();

    // Сохраняем сообщение пользователя в БД
    apiJson(`/api/agent/conversations/${convId}/messages`, {
      method: "POST",
      body: JSON.stringify({ role: "user", content: text || "[Вложения]" }),
    }).catch(() => {});

    st.streaming = true;
    st.abortCtrl = new AbortController();
    renderRunControls();

    try {
      const res = await apiFetch("/api/ai/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: st.abortCtrl.signal,
        body: JSON.stringify({
          agentRole: "agent",
          agentConversationId: convId,
          messages: historyToSend,
          attachments,
          settings: {
            baseUrl: st.settings.baseUrl,
            apiKey: st.settings.apiKey,
            model: st.settings.model,
          },
          params: {
            temperature: st.settings.temperature,
            reasoning: st.settings.reasoning,
          },
          systemPrompt: st.settings.systemPrompt,
          maxSteps: st.settings.maxSteps,
          trustLevel: st.settings.trustLevel,
          sandboxProject: st.sandboxProject,
          ragFolderId: st.contextSource === "rag" ? st.selectedRagId : 0,
          ragChunks: st.ragChunks,
          ragFull: st.ragFull,
          githubEnabled: st.contextSource === "github" && Boolean(st.github.connected && st.github.owner && st.github.repo),
          githubOwner: st.github.owner,
          githubRepo: st.github.repo,
          githubBranch: st.github.branch,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }

      const findSubCard = (d) => {
        const rk = d.runKey || d.subagentRunKey;
        if (rk) {
          const byRk = aMsg.subagents.find((s) => s.runKey === rk);
          if (byRk) return byRk;
        }
        if (d.runId) {
          const byId = aMsg.subagents.find((s) => s.runId && s.runId === d.runId);
          if (byId) return byId;
        }
        return aMsg.subagents.length ? aMsg.subagents[aMsg.subagents.length - 1] : null;
      };

      await consumeSseStream(res, (ev, data) => {
        if (ev === "__keepalive__" || !data) return;
        let inPlaceOk = false;
        if (ev === "active_images") {
          applyActiveImagesEvent(data, run.images);
          return;
        } else if (ev === "status") {
          aMsg.status = data.message || data.stage || data.text || "";
          inPlaceOk = updateAgentStreamingInPlace("status", aMsgIdx, aMsg);
        } else if (ev === "reasoning") {
          aMsg.reasoning = typeof data.text === "string" ? data.text : aMsg.reasoning + String(data.delta || "");
          inPlaceOk = updateAgentStreamingInPlace("reasoning", aMsgIdx, aMsg);
        } else if (ev === "text") {
          aMsg.content = typeof data.text === "string" ? data.text : aMsg.content + String(data.delta || "");
          inPlaceOk = updateAgentStreamingInPlace("text", aMsgIdx, aMsg);
        } else if (ev === "action") {
          if (data.type === "file") {
            upsertFileEntry(aMsg.files, data);
            scheduleRefreshSandbox();
          } else {
            aMsg.actions.push(data);
            if (data.type === "sandbox_update" || data.type === "sandbox_write_file" || data.type === "sandbox_create_project") {
              if (data.path && data.kind !== "dir") {
                upsertFileEntry(aMsg.files, {
                  name: data.name || String(data.path).split("/").pop(),
                  size: data.size || 0,
                  sandboxPath: data.path,
                });
              }
              scheduleRefreshSandbox();
            }
          }
        } else if (ev === "captcha_required") {
          const vp = data.viewport && typeof data.viewport === "object" ? data.viewport : {};
          st.captcha = {
            challengeId: String(data.challengeId || ""),
            provider: String(data.provider || "Проверка безопасности сайта"),
            title: String(data.title || "Сайту нужна ручная проверка"),
            url: String(data.url || ""),
            screenshot: String(data.screenshot || ""),
            viewport: {
              width: Math.max(320, Number(vp.width || 1440) || 1440),
              height: Math.max(320, Number(vp.height || 900) || 900),
            },
            expiresInSeconds: Number(data.expiresInSeconds || 0) || 0,
          };
          st.captchaMessage = "";
          renderCaptcha();
        } else if (ev === "approval_required") {
          st.approvals.push(data);
          renderApprovals();
        } else if (ev === "subagent_run") {
          const existing = findSubCard(data);
          if (existing) {
            if (data.runId) existing.runId = data.runId;
            if (data.subagentName) existing.subagentName = data.subagentName;
            if (data.color) existing.color = data.color;
          } else {
            aMsg.subagents.push({
              runKey: data.runKey || String(data.runId || Date.now()),
              runId: data.runId || null,
              subagentId: data.subagentId || null,
              subagentName: data.subagentName || data.subagentSlug || "Субагент",
              subagentSlug: data.subagentSlug || "",
              color: data.color || "#7c5cff",
              status: "running",
              statusText: "запуск…",
              reasoning: "",
              actions: [],
              files: [],
              text: "",
              outputSummary: "",
            });
          }
        } else if (ev === "subagent_status") {
          const card = findSubCard(data);
          if (card) {
            card.statusText = data.text || data.message || data.stage || "";
            inPlaceOk = updateAgentStreamingInPlace("subagent_status", aMsgIdx, aMsg, aMsg.subagents.indexOf(card));
          }
        } else if (ev === "subagent_reasoning") {
          const card = findSubCard(data);
          if (card) {
            card.reasoning = typeof data.text === "string"
              ? data.text
              : (card.reasoning || "") + String(data.delta || "");
            inPlaceOk = updateAgentStreamingInPlace("subagent_reasoning", aMsgIdx, aMsg, aMsg.subagents.indexOf(card));
          }
        } else if (ev === "subagent_text") {
          const card = findSubCard(data);
          if (card) {
            card.text = typeof data.text === "string"
              ? data.text
              : (card.text || "") + String(data.delta || "");
            inPlaceOk = updateAgentStreamingInPlace("subagent_text", aMsgIdx, aMsg, aMsg.subagents.indexOf(card));
          }
        } else if (ev === "subagent_action") {
          const card = findSubCard(data);
          const act = data.action || data;
          if (card && act) {
            if (act.type === "file") {
              upsertFileEntry(card.files, act);
              upsertFileEntry(aMsg.files, act);
              scheduleRefreshSandbox();
            } else {
              card.actions.push(act);
              if (act.type === "sandbox_update") {
                if (act.path && act.kind !== "dir") {
                  const fObj = { name: act.name || String(act.path).split("/").pop(), size: act.size || 0, sandboxPath: act.path };
                  upsertFileEntry(card.files, fObj);
                  upsertFileEntry(aMsg.files, fObj);
                }
                scheduleRefreshSandbox();
              }
            }
          }
        } else if (ev === "subagent_handoff" || ev === "subagent_chat_rotated" || ev === "subagent_handoff_new_chat") {
          const card = findSubCard(data);
          if (card) {
            card.statusText = data.message || data.reason || "передача задачи";
            inPlaceOk = updateAgentStreamingInPlace("subagent_status", aMsgIdx, aMsg, aMsg.subagents.indexOf(card));
          }
        } else if (ev === "subagent_done") {
          const card = findSubCard(data);
          if (card) {
            card.status = data.status || "completed";
            card.statusText = card.status === "completed" ? "готово" : card.status;
            card.outputSummary = data.outputSummary || data.reportSummary || card.outputSummary || "";
            if (data.fullResponse) card.text = data.fullResponse;
            if (data.reasoning && !card.reasoning) card.reasoning = data.reasoning;
            if (Array.isArray(data.actions) && !card.actions.length) card.actions = data.actions;
            if (Array.isArray(data.files)) {
              for (const sf of data.files) {
                upsertFileEntry(card.files, sf);
                upsertFileEntry(aMsg.files, sf);
              }
            }
            if (data.error) card.error = data.error;
          }
        } else if (ev === "subagent_error") {
          const card = findSubCard(data);
          if (card) {
            card.status = "error";
            card.error = data.message || data.error || "Ошибка субагента";
          }
        } else if (ev === "overseer_start" || ev === "overseer_status" || ev === "overseer_reasoning" || ev === "overseer_done") {
          let ov = aMsg.overseer.find((o) => o.subagentRunKey && data.subagentRunKey && o.subagentRunKey === data.subagentRunKey);
          if (!ov && aMsg.overseer.length && ev !== "overseer_start") {
            ov = aMsg.overseer[aMsg.overseer.length - 1];
          }
          let ovCreated = false;
          if (!ov) {
            ov = { subagentRunKey: data.subagentRunKey || "", status: "проверка", reasoning: "", text: "", summary: "" };
            aMsg.overseer.push(ov);
            ovCreated = true;
          }
          const ovIdx = aMsg.overseer.indexOf(ov);
          if (ev === "overseer_reasoning") {
            ov.reasoning = typeof data.text === "string" ? data.text : (ov.reasoning || "") + String(data.delta || "");
            if (!ovCreated) inPlaceOk = updateAgentStreamingInPlace("overseer_reasoning", aMsgIdx, aMsg, ovIdx);
          } else {
            ov.status = ev === "overseer_done" ? (data.verdict || "проверено") : (data.status || "проверка");
            const msgTxt = data.text || data.message || data.reason || data.summary;
            if (msgTxt) ov.text = msgTxt;
            if (!ovCreated) inPlaceOk = updateAgentStreamingInPlace("overseer_status", aMsgIdx, aMsg, ovIdx);
          }
        } else if (ev === "done") {
          aMsg.status = "готово";
          if (data.text && !aMsg.content) aMsg.content = data.text;
          if (Array.isArray(data.files)) {
            for (const df of data.files) upsertFileEntry(aMsg.files, df);
          }
          if (data.usage) aMsg.usage = data.usage;
        } else if (ev === "error") {
          aMsg.error = true;
          aMsg.content += `\n\nОшибка: ${data.error || data.message || "сбой"}`;
        }
        if (!inPlaceOk && st.messages === run.messages) renderAgentMessages();
      });
    } catch (err) {
      if (err.name !== "AbortError") {
        aMsg.error = true;
        aMsg.content = aMsg.content || `Ошибка: ${err.message}`;
        showToast(err.message, "error");
      }
    } finally {
      aMsg.streaming = false;
      st.abortCtrl = null;
      if (st.captcha) {
        st.captcha = null;
        st.captchaBusy = false;
        st.captchaMessage = "";
        renderCaptcha();
      }
      if (st.messages === run.messages) renderAgentMessages();
      void refreshSandbox();
      const subReportsForDb = (aMsg.subagents || []).map((s) => ({
        type: "subagent_report",
        runKey: s.runKey,
        subagentName: s.subagentName,
        subagentSlug: s.subagentSlug,
        status: s.status,
        outputSummary: s.outputSummary || "",
        text: (s.text || "").slice(0, 8000),
        reasoning: (s.reasoning || "").slice(0, 8000),
      }));
      const cleanActsForDb = [
        ...aMsg.actions.map(sanitizeActionForDb).filter(Boolean),
        ...subReportsForDb,
      ];
      const cleanFilesForDb = (aMsg.files || []).map((f) => ({
        name: f.name || "file",
        mime: f.mime || "application/octet-stream",
        size: Number(f.size || 0) || 0,
        ...(f.sandboxPath ? { sandboxPath: f.sandboxPath } : {}),
      }));
      let assistantSaved = false;
      if (aMsg.content || aMsg.reasoning || cleanActsForDb.length || cleanFilesForDb.length) {
        try {
          await apiJson(`/api/agent/conversations/${convId}/messages`, {
            method: "POST",
            body: JSON.stringify({
              role: "assistant",
              content: aMsg.content || "[Выполнено]",
              reasoning: aMsg.reasoning,
              actions: cleanActsForDb,
              files: cleanFilesForDb,
              error: aMsg.error ? aMsg.content : undefined,
            }),
          });
          assistantSaved = true;
        } catch {
          /* оставляем живой ответ в интерфейсе и повторим чтение истории фоном */
        }
      }
      run.unsaved = !assistantSaved;
      liveRun = null;
      st.streaming = false;
      st.approvals = [];
      renderRunControls();
      renderConvList();
      await refreshConvs({ background: true });
      if (st.activeConvId === convId) {
        await loadConv(convId, { quiet: true, preserveAssistantDraft: !assistantSaved });
      }
      if (aMsg.subagents.length) refreshSubagents();
      apiJson("/api/ai/agent").then(renderAgentHealth).catch(() => {});
    }
  }

  function renderPendingAtts() {
    const host = root.querySelector("#ag-att-chips");
    host.innerHTML = st.pendingFiles.map((f, i) => `
      <span class="att-chip">
        ${f.preview ? `<img src="${esc(f.preview)}" class="att-thumb" data-ag-chip-view="${i}" style="cursor:zoom-in;" alt="" />` : "📄"}
        <span>${esc(f.name)}</span>
        <button type="button" class="btn btn-xs btn-ghost" data-ag-rm-att="${i}">✕</button>
      </span>
    `).join("");
    host.querySelectorAll("[data-ag-chip-view]").forEach((img) => {
      img.onclick = () => {
        const f = st.pendingFiles[Number(img.getAttribute("data-ag-chip-view"))];
        if (!f?.preview) return;
        openImageModal({ src: f.preview, title: f.name || "Вложение", subtitle: "Будет отправлено в запросе", fileName: f.name });
      };
    });
    host.querySelectorAll("[data-ag-rm-att]").forEach((b) => {
      b.onclick = () => {
        st.pendingFiles.splice(Number(b.getAttribute("data-ag-rm-att")), 1);
        renderPendingAtts();
      };
    });
    renderSessionImagesBar();
  }

  async function addAgentFiles(files) {
    const pending = st.pendingFiles;
    readingFiles.set(pending, (readingFiles.get(pending) || 0) + 1);
    for (const f of Array.from(files)) {
      try {
        pending.push(await readBrowserFileToAttachment(f));
      } catch (err) {
        showToast(err.message, "error");
      }
    }
    const remaining = readingFiles.get(pending) - 1;
    if (remaining) readingFiles.set(pending, remaining);
    else readingFiles.delete(pending);
    if (st.pendingFiles === pending) renderPendingAtts();
  }

  root.querySelector("#ag-file-input").onchange = (ev) => { addAgentFiles(ev.target.files); ev.target.value = ""; };
  root.querySelector("#ag-input").onpaste = async (ev) => {
    const files = await readClipboardImages(ev.clipboardData);
    if (files.length) { ev.preventDefault(); await addAgentFiles(files); }
  };
  root.querySelector("#ag-input").onkeydown = (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); sendAgentMessage(); }
  };
  root.querySelector("#ag-send-btn").onclick = sendAgentMessage;
  root.querySelector("#ag-stop-stream-btn").onclick = () => st.abortCtrl?.abort();

  const elAgSearch = root.querySelector("#ag-conv-search");
  const elAgSearchClear = root.querySelector("#ag-conv-search-clear");
  elAgSearch.oninput = () => {
    st.convSearch = elAgSearch.value;
    elAgSearchClear.style.display = st.convSearch ? "" : "none";
    renderConvList();
  };
  elAgSearchClear.onclick = () => {
    st.convSearch = "";
    elAgSearch.value = "";
    elAgSearchClear.style.display = "none";
    renderConvList();
  };
  root.querySelector("#ag-rename-conv").onclick = () => {
    if (!st.activeConvId) return;
    const active = st.conversations.find((c) => c.id === st.activeConvId);
    renameAgentConv(st.activeConvId, active?.title || "");
  };

  root.querySelector("#ag-new-conv").onclick = async () => {
    const chosen = await promptDialog({
      title: "Новый чат Агента",
      defaultValue: "",
      placeholder: "Название чата (можно оставить пустым)",
      confirmLabel: "Создать",
    });
    if (chosen === null) return;
    selection++;
    switchConversation(0);
    renderAgentMessages();
    await ensureConvId(chosen.trim() || "Новый чат");
    renderAgentMessages();
  };

  root.querySelector("#ag-summarize-btn").onclick = async () => {
    if (!st.messages.length) return showToast("Переписка пуста", "error");
    syncAgentSettingsFromDom();
    try {
      const activeTitle = st.conversations.find((c) => c.id === st.activeConvId)?.title || "Чат агента";
      const res = await apiJson("/api/ai/agent/summarize", {
        method: "POST",
        body: JSON.stringify({
          title: activeTitle,
          turns: st.messages.map((m) => ({ role: m.role, content: m.content, actions: m.actions, files: m.files })),
          settings: { baseUrl: st.settings.baseUrl, apiKey: st.settings.apiKey, model: st.settings.model },
        }),
      });
      const fullDialog = st.messages
        .map((m) => `### ${m.role === "user" ? "Пользователь" : "Агент"}\n\n${m.content || ""}`)
        .join("\n\n---\n\n");
      await apiJson("/api/agent/transcripts", {
        method: "POST",
        body: JSON.stringify({
          conversationId: st.activeConvId || undefined,
          title: `Summary: ${activeTitle}`,
          summary: res.summary || "",
          content: `${res.summary || ""}\n\n---\n\n## Полная переписка\n\n${fullDialog}`,
        }),
      }).catch(() => {});
      const convRes = await apiJson("/api/agent/conversations", {
        method: "POST",
        body: JSON.stringify({ kind: "agent", title: `Продолжение: ${activeTitle}`.slice(0, 80) }),
      });
      selection++;
      switchConversation(convRes.conversation.id);
      st.messages = [{ role: "assistant", content: `### Конспект прошлого чата\n\n${res.summary}` }];
      await refreshConvs();
      renderAgentMessages();
      showToast("Summary сохранён и перенесён в новый чат", "ok");
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  root.querySelector("#ag-to-operator-btn").onclick = async () => {
    const goal = root.querySelector("#ag-input").value.trim() || st.messages.slice(-1)[0]?.content || "";
    if (!goal) return showToast("Опишите задачу для Оператора", "error");
    syncAgentSettingsFromDom();
    try {
      const form = await apiJson("/api/ai/agent/operator", {
        method: "POST",
        body: JSON.stringify({
          action: "formulate",
          goal,
          settings: { baseUrl: st.settings.baseUrl, apiKey: st.settings.apiKey, model: st.settings.model },
        }),
      });
      await apiJson("/api/ai/agent/operator", {
        method: "POST",
        body: JSON.stringify({
          action: "launch",
          prompt: form.prompt || goal,
          taskMode: form.taskMode || "copilot",
          coachMode: form.coachMode || "agent",
          maxSteps: form.maxSteps || 30,
          trustLevel: st.settings.trustLevel,
        }),
      });
      showToast("Задача поставлена в очередь Оператора!", "ok");
      ctx.switchToOperatorTab();
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  // ---- Конфиг / RAG / GitHub ----
  root.querySelector("#ag-preset").onchange = (ev) => {
    const p = presets[ev.target.value];
    if (!p) return;
    if (p.base_url) root.querySelector("#ag-base-url").value = p.base_url;
    if (p.model) root.querySelector("#ag-model").value = p.model;
    persistAgentPrefs(true);
  };
  root.querySelector("#ag-fetch-models").onclick = async () => {
    syncAgentSettingsFromDom();
    try {
      const res = await apiJson("/api/ai/models", {
        method: "POST",
        body: JSON.stringify({ baseUrl: st.settings.baseUrl, apiKey: st.settings.apiKey, model: st.settings.model }),
      });
      root.querySelector("#ag-models-list").innerHTML = (res.models || []).map((m) => `<option value="${esc(m)}"></option>`).join("");
      showToast(`Найдено моделей: ${(res.models || []).length}`, "ok");
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  // Автосохранение всех настроек Агента, чтобы они никогда не сбрасывались
  [
    "#ag-reasoning",
    "#ag-quick-trust",
    "#ag-cfg-rag-full",
  ].forEach((sel) => {
    const el = root.querySelector(sel);
    if (el) el.onchange = () => persistAgentPrefs(true);
  });
  [
    "#ag-base-url",
    "#ag-model",
    "#ag-max-steps",
    "#ag-temp",
    "#ag-system-prompt",
    "#ag-quick-project",
    "#ag-cfg-rag-chunks",
  ].forEach((sel) => {
    const el = root.querySelector(sel);
    if (el) {
      el.oninput = () => persistAgentPrefs(false);
      el.onchange = () => persistAgentPrefs(true);
    }
  });

  root.querySelector("#ag-save-cfg-btn").onclick = async () => {
    const statusEl = root.querySelector("#ag-cfg-save-status");
    try {
      await saveHarnessStatePatch(buildAgentSettingsPatch());
      let crmSavedMsg = "Настройки Агента сохранены в приложении";
      try {
        const saved = await apiJson("/api/ai/settings", {
          method: "PUT",
          body: JSON.stringify({
            baseUrl: st.settings.baseUrl,
            model: st.settings.model,
            ...(st.settings.apiKey ? { apiKey: st.settings.apiKey } : {}),
          }),
        });
        const s = saved?.settings || {};
        const keyInp = root.querySelector("#ag-api-key");
        if (keyInp) {
          keyInp.placeholder = s.hasApiKey ? `В БД CRM: ${s.apiKeyHint || "сохранён"} (оставьте пустым чтобы использовать)` : "Пусто — из БД CRM или без ключа";
        }
        crmSavedMsg = "Настройки Агента сохранены (в приложении и БД CRM)";
      } catch (err) {
        if (!(err.status === 400 && /127\.0\.0\.1|localhost|запрещ/i.test(err.message || ""))) {
          /* локальные настройки уже сохранены — предупреждаем мягко */
          crmSavedMsg = `Сохранено в приложении (БД CRM: ${err.message})`;
        }
      }
      if (statusEl) statusEl.textContent = "✓ Сохранено";
      showToast(crmSavedMsg, "ok");
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  async function loadSavedAgentSettings() {
    try {
      const res = await apiJson("/api/ai/settings");
      const s = res?.settings || {};
      if (!st.settings.baseUrl && s.baseUrl) {
        st.settings.baseUrl = s.baseUrl;
        const el = root.querySelector("#ag-base-url");
        if (el) el.value = s.baseUrl;
      }
      if (!st.settings.model && s.model) {
        st.settings.model = s.model;
        const el = root.querySelector("#ag-model");
        if (el) el.value = s.model;
      }
      const keyInp = root.querySelector("#ag-api-key");
      if (keyInp && s.hasApiKey) {
        keyInp.placeholder = `В БД CRM: ${s.apiKeyHint || "сохранён"} (оставьте пустым чтобы использовать)`;
      }
    } catch {
      /* ignore */
    }
  }

  function renderRagSelects() {
    const opts = `<option value="0">Без папки (RAG выкл.)</option>` +
      st.ragFolders.map((f) => `<option value="${f.id}">${esc(f.name)} (${f.filesCount || 0})</option>`).join("");
    const quickSel = root.querySelector("#ag-quick-rag");
    const cfgSel = root.querySelector("#ag-cfg-rag");
    const validId = st.ragFolders.some((f) => Number(f.id) === Number(st.selectedRagId)) ? Number(st.selectedRagId) : 0;
    st.selectedRagId = validId;
    if (quickSel) {
      quickSel.innerHTML = opts;
      quickSel.value = String(validId);
    }
    if (cfgSel) {
      cfgSel.innerHTML = opts;
      cfgSel.value = String(validId);
    }
  }

  async function refreshRagList() {
    if (limits.rag === false) return;
    try {
      const r = await apiJson("/api/ai/rag");
      st.ragFolders = r.folders || [];
      renderRagSelects();
    } catch {
      /* ignore */
    }
  }

  const onRagFolderSelected = (val) => {
    st.selectedRagId = Number(val || 0) || 0;
    renderRagSelects();
    persistAgentPrefs(true);
  };
  root.querySelector("#ag-quick-rag").onchange = (ev) => onRagFolderSelected(ev.target.value);
  root.querySelector("#ag-cfg-rag").onchange = (ev) => onRagFolderSelected(ev.target.value);

  async function createRagFolderDialog(defaultName = "") {
    const name = defaultName || await promptDialog({
      title: "Создать папку RAG",
      defaultValue: "",
      placeholder: "Например: Документация проекта",
      confirmLabel: "Создать",
    });
    if (!name || !String(name).trim()) return;
    try {
      const res = await apiJson("/api/ai/rag", {
        method: "POST",
        body: JSON.stringify({ name: String(name).trim() }),
      });
      if (res?.folder?.id) st.selectedRagId = Number(res.folder.id);
      await refreshRagList();
      persistAgentPrefs(true);
      showToast(`Папка RAG «${String(name).trim()}» создана`, "ok");
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  async function handleAgentRagFiles(fileList, statusTarget) {
    if (!fileList || !fileList.length) return;
    const stEl = statusTarget || root.querySelector("#ag-rag-upload-status");
    try {
      const res = await uploadFilesToRag({
        files: fileList,
        folderId: st.selectedRagId,
        onStatus: (msg) => { if (stEl) stEl.textContent = msg; },
      });
      if (res?.cancelled) {
        if (stEl) stEl.textContent = "";
        return;
      }
      if (res?.folderId) st.selectedRagId = Number(res.folderId);
      await refreshRagList();
      persistAgentPrefs(true);
      showToast(`Загружено в RAG: ${res.added || 0} фрагм.`, "ok");
    } catch (err) {
      if (stEl) stEl.textContent = `Ошибка: ${err.message}`;
      showToast(err.message, "error");
    }
  }

  async function handleAgentRagFolderNative(btn, statusTarget) {
    const stEl = statusTarget || root.querySelector("#ag-rag-upload-status");
    if (btn) btn.disabled = true;
    try {
      const res = await importFolderToRagNative({
        folderId: st.selectedRagId,
        onStatus: (msg) => { if (stEl) stEl.textContent = msg; },
      });
      if (res?.ok && res.folder?.id) {
        st.selectedRagId = Number(res.folder.id);
        await refreshRagList();
        persistAgentPrefs(true);
        showToast(`Папка загружена в RAG (${res.filesIndexed || 0} файлов)`, "ok");
      }
    } catch (err) {
      if (stEl) stEl.textContent = `Ошибка: ${err.message}`;
      showToast(err.message, "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // Обработчики RAG в "Быстром контексте"
  root.querySelector("#ag-quick-rag-new").onclick = () => createRagFolderDialog();
  root.querySelector("#ag-quick-rag-files").onchange = async (ev) => {
    await handleAgentRagFiles(ev.target.files);
    ev.target.value = "";
  };
  root.querySelector("#ag-quick-rag-dir").onclick = (ev) => handleAgentRagFolderNative(ev.currentTarget);

  // Обработчики RAG на подвкладке "Модель, Доверие, RAG и GitHub"
  root.querySelector("#ag-rag-refresh").onclick = refreshRagList;
  const doCreateCfgRag = async () => {
    const inp = root.querySelector("#ag-rag-new-name");
    const val = inp.value.trim();
    if (!val) return;
    inp.value = "";
    await createRagFolderDialog(val);
  };
  root.querySelector("#ag-rag-create-btn").onclick = doCreateCfgRag;
  root.querySelector("#ag-rag-new-name").onkeydown = (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); doCreateCfgRag(); }
  };
  root.querySelector("#ag-rag-del-btn").onclick = async () => {
    if (!st.selectedRagId) return showToast("Выберите папку RAG для удаления", "error");
    const folder = st.ragFolders.find((f) => Number(f.id) === Number(st.selectedRagId));
    const ok = await confirmDialog({
      title: "Удалить папку RAG?",
      message: `Удалить папку «${folder?.name || `#${st.selectedRagId}`}» и все её фрагменты?`,
      confirmLabel: "Удалить",
    });
    if (!ok) return;
    try {
      await apiJson(`/api/ai/rag?id=${st.selectedRagId}`, { method: "DELETE" });
      st.selectedRagId = 0;
      await refreshRagList();
      persistAgentPrefs(true);
      showToast("Папка RAG удалена", "ok");
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  root.querySelector("#ag-rag-files-input").onchange = async (ev) => {
    await handleAgentRagFiles(ev.target.files);
    ev.target.value = "";
  };
  root.querySelector("#ag-rag-dir-btn").onclick = (ev) => handleAgentRagFolderNative(ev.currentTarget);

  const elAgRagCard = root.querySelector("#ag-rag-card");
  if (elAgRagCard && limits.rag !== false) {
    elAgRagCard.ondragover = (ev) => { ev.preventDefault(); elAgRagCard.classList.add("drag-over"); };
    elAgRagCard.ondragleave = () => elAgRagCard.classList.remove("drag-over");
    elAgRagCard.ondrop = async (ev) => {
      ev.preventDefault();
      elAgRagCard.classList.remove("drag-over");
      if (ev.dataTransfer?.files?.length) await handleAgentRagFiles(ev.dataTransfer.files);
    };
  }

  const runAgRagSearch = async () => {
    if (!st.selectedRagId) return showToast("Выберите папку RAG", "error");
    const q = root.querySelector("#ag-rag-search-q").value.trim();
    if (!q) return;
    try {
      const res = await apiJson("/api/ai/rag/search", {
        method: "POST",
        body: JSON.stringify({ folderId: st.selectedRagId, query: q, limit: 5 }),
      });
      const hits = res.hits || [];
      const host = root.querySelector("#ag-rag-search-results");
      host.innerHTML = hits.length
        ? hits.map((h) => `<div class="card-sm" style="padding:5px 8px;"><div style="font-weight:600; font-size:10.5px;">${esc(h.path)}</div><div class="muted" style="font-size:10.5px;">${esc((h.text || "").slice(0, 120))}…</div></div>`).join("")
        : `<div class="muted" style="font-size:11px;">Совпадений не найдено</div>`;
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  root.querySelector("#ag-rag-search-btn").onclick = runAgRagSearch;
  root.querySelector("#ag-rag-search-q").onkeydown = (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); runAgRagSearch(); }
  };

  // ---- Переключатель источника в "Быстром контексте" ----
  function updateContextSourceUi() {
    root.querySelectorAll(".ctx-mode-tab[data-ctx-src]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-ctx-src") === st.contextSource);
    });
    const ragWrap = root.querySelector("#ag-quick-rag-wrap");
    const ghWrap = root.querySelector("#ag-quick-gh-wrap");
    if (ragWrap) ragWrap.hidden = st.contextSource !== "rag";
    if (ghWrap) ghWrap.hidden = st.contextSource !== "github";
  }

  root.querySelectorAll(".ctx-mode-tab[data-ctx-src]").forEach((btn) => {
    btn.onclick = () => {
      const next = btn.getAttribute("data-ctx-src") === "github" ? "github" : "rag";
      st.contextSource = next;
      st.github.enabled = next === "github" && st.github.connected;
      updateContextSourceUi();
      renderGithubWidgets();
      if (st.github.connected) {
        apiJson("/api/github/connection", {
          method: "PATCH",
          body: JSON.stringify({ enabled: st.github.enabled }),
        }).catch(() => {});
      }
      persistAgentPrefs(true);
    };
  });

  async function loadGithubBranches(owner, repo) {
    if (!owner || !repo) {
      st.github.branches = [];
      return;
    }
    try {
      const res = await apiJson(`/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`);
      st.github.branches = res.branches || [];
      if (st.github.branches.length && !st.github.branches.some((b) => b.name === st.github.branch)) {
        const repoObj = st.github.repos.find((r) => r.fullName === `${owner}/${repo}`);
        st.github.branch = (repoObj?.defaultBranch && st.github.branches.some((b) => b.name === repoObj.defaultBranch))
          ? repoObj.defaultBranch
          : st.github.branches[0].name;
      }
    } catch {
      st.github.branches = [];
    }
  }

  async function saveGithubSelectionPatch(patch = {}) {
    if (patch.owner !== undefined) st.github.owner = patch.owner;
    if (patch.repo !== undefined) st.github.repo = patch.repo;
    if (patch.branch !== undefined) st.github.branch = patch.branch;
    if (patch.enabled !== undefined) st.github.enabled = Boolean(patch.enabled);
    if (st.github.connected) {
      await apiJson("/api/github/connection", {
        method: "PATCH",
        body: JSON.stringify({
          selectedOwner: st.github.owner,
          selectedRepo: st.github.repo,
          selectedBranch: st.github.branch,
          enabled: st.contextSource === "github" || st.github.enabled,
        }),
      }).catch(() => {});
    }
    await persistAgentPrefs(true);
  }

  async function connectGithubWithToken(token) {
    const clean = String(token || "").trim();
    if (!clean) {
      showToast("Вставьте GitHub Personal Access Token", "error");
      return false;
    }
    const res = await apiJson("/api/github/connection", {
      method: "POST",
      body: JSON.stringify({ token: clean }),
    });
    if (res?.connected) {
      showToast(`GitHub подключён: @${res.account?.login || ""}`, "ok");
      await loadRagAndGithub();
      await persistAgentPrefs(true);
      return true;
    }
    return false;
  }

  async function disconnectGithubAccount() {
    const ok = await confirmDialog({
      title: "Отключить GitHub?",
      message: `Отвязать аккаунт @${st.github.login || "GitHub"} от приложения?`,
      confirmLabel: "Отключить",
    });
    if (!ok) return;
    await apiJson("/api/github/connection", { method: "DELETE" });
    st.github.connected = false;
    st.github.login = "";
    st.github.repos = [];
    st.github.branches = [];
    st.github.owner = "";
    st.github.repo = "";
    st.github.branch = "main";
    st.github.enabled = false;
    renderGithubWidgets();
    await persistAgentPrefs(true);
    showToast("GitHub отключён", "info");
  }

  async function syncGithubBranchNow(statusEl) {
    if (!st.github.owner || !st.github.repo) {
      showToast("Выберите репозиторий и ветку GitHub", "error");
      return;
    }
    if (statusEl) statusEl.textContent = "Синхронизация ветки…";
    try {
      const res = await apiJson("/api/github/sync", {
        method: "POST",
        body: JSON.stringify({
          owner: st.github.owner,
          repo: st.github.repo,
          branch: st.github.branch || "main",
        }),
      });
      const msg = `✓ Синхронизировано файлов: ${res.fileCount || 0} (${st.github.owner}/${st.github.repo}@${st.github.branch})`;
      if (statusEl) statusEl.textContent = msg;
      showToast(msg, "ok");
      refreshSandbox();
    } catch (err) {
      if (statusEl) statusEl.textContent = `Ошибка: ${err.message}`;
      showToast(err.message, "error");
    }
  }

  function renderBranchOptionsHtml() {
    const branches = st.github.branches || [];
    const cur = st.github.branch || "main";
    const hasCur = branches.some((b) => b.name === cur);
    const list = hasCur ? branches : (cur ? [{ name: cur }, ...branches] : branches);
    return list.map((b) => `<option value="${esc(b.name)}" ${b.name === cur ? "selected" : ""}>${esc(b.name)}</option>`).join("");
  }

  function bindGithubWidgetHandlers(container, ids) {
    if (!container) return;
    if (!st.github.connected) {
      const btnConnect = container.querySelector(ids.connectBtn);
      const inpToken = container.querySelector(ids.tokenInp);
      const btnNewToken = container.querySelector(ids.newTokenBtn);
      if (btnConnect && inpToken) {
        const doConnect = async () => {
          btnConnect.disabled = true;
          try {
            await connectGithubWithToken(inpToken.value);
          } catch (err) {
            showToast(err.message, "error");
          } finally {
            btnConnect.disabled = false;
          }
        };
        btnConnect.onclick = doConnect;
        inpToken.onkeydown = (ev) => {
          if (ev.key === "Enter") { ev.preventDefault(); doConnect(); }
        };
      }
      if (btnNewToken) {
        btnNewToken.onclick = () => openExternalUrl("https://github.com/settings/tokens/new?scopes=repo,read:user&description=Nova+CRM+Agent");
      }
      return;
    }

    const chkEn = ids.enChk ? container.querySelector(ids.enChk) : null;
    const selRepo = container.querySelector(ids.repoSel);
    const selBranch = container.querySelector(ids.branchSel);
    const btnBranches = container.querySelector(ids.branchesBtn);
    const btnSync = container.querySelector(ids.syncBtn);
    const btnDisconnect = ids.disconnectBtn ? container.querySelector(ids.disconnectBtn) : null;
    const statusEl = container.querySelector(ids.statusEl);

    if (chkEn) {
      chkEn.onchange = async (ev) => {
        const nextEn = Boolean(ev.target.checked);
        st.github.enabled = nextEn;
        st.contextSource = nextEn ? "github" : "rag";
        updateContextSourceUi();
        await saveGithubSelectionPatch({ enabled: nextEn });
        renderGithubWidgets();
      };
    }
    if (selRepo) {
      selRepo.onchange = async (ev) => {
        const [o, r] = String(ev.target.value || "").split("/");
        st.github.owner = o || "";
        st.github.repo = r || "";
        const repoObj = st.github.repos.find((x) => x.fullName === ev.target.value);
        if (repoObj?.defaultBranch) st.github.branch = repoObj.defaultBranch;
        if (o && r) await loadGithubBranches(o, r);
        else st.github.branches = [];
        await saveGithubSelectionPatch({ owner: st.github.owner, repo: st.github.repo, branch: st.github.branch });
        renderGithubWidgets();
      };
    }
    if (selBranch) {
      selBranch.onchange = async (ev) => {
        st.github.branch = ev.target.value || "main";
        await saveGithubSelectionPatch({ branch: st.github.branch });
        renderGithubWidgets();
      };
    }
    if (btnBranches) {
      btnBranches.onclick = async () => {
        if (!st.github.owner || !st.github.repo) return;
        await loadGithubBranches(st.github.owner, st.github.repo);
        renderGithubWidgets();
        showToast(`Веток: ${st.github.branches.length}`, "info");
      };
    }
    if (btnSync) {
      btnSync.onclick = () => syncGithubBranchNow(statusEl);
    }
    if (btnDisconnect) {
      btnDisconnect.onclick = disconnectGithubAccount;
    }
  }

  function renderGithubWidgets() {
    const cfgBox = root.querySelector("#ag-gh-box");
    const quickBox = root.querySelector("#ag-quick-gh-body");

    if (!st.github.connected) {
      if (cfgBox) {
        cfgBox.innerHTML = `
          <div class="muted mb-2" style="font-size:11.5px;">
            Подключите GitHub прямо здесь (токен надёжно сохраняется локально или в профиле CRM):
          </div>
          <div class="row mb-2">
            <input id="ag-gh-token-inp" type="password" class="input input-sm" style="flex:1" placeholder="ghp_… или github_pat_… (можно вставить ПКМ)" />
            <button type="button" id="ag-gh-connect-btn" class="btn btn-sm btn-primary">Подключить</button>
          </div>
          <div class="row">
            <button type="button" id="ag-gh-new-token-btn" class="btn btn-xs">🌐 Создать токен на GitHub</button>
          </div>
        `;
        bindGithubWidgetHandlers(cfgBox, {
          tokenInp: "#ag-gh-token-inp",
          connectBtn: "#ag-gh-connect-btn",
          newTokenBtn: "#ag-gh-new-token-btn",
        });
      }
      if (quickBox) {
        quickBox.innerHTML = `
          <div class="muted mb-1" style="font-size:11px;">GitHub не подключён — вставьте PAT-токен:</div>
          <div class="row mb-1">
            <input id="ag-qgh-token-inp" type="password" class="input input-sm" style="flex:1" placeholder="ghp_… (ПКМ → Вставить)" />
            <button type="button" id="ag-qgh-connect-btn" class="btn btn-xs btn-primary">OK</button>
          </div>
          <button type="button" id="ag-qgh-new-token-btn" class="btn btn-xs" style="width:100%;">🌐 Получить токен GitHub</button>
        `;
        bindGithubWidgetHandlers(quickBox, {
          tokenInp: "#ag-qgh-token-inp",
          connectBtn: "#ag-qgh-connect-btn",
          newTokenBtn: "#ag-qgh-new-token-btn",
        });
      }
      return;
    }

    const repoOptsHtml = `<option value="">— выберите репозиторий —</option>` +
      st.github.repos.map((r) => `<option value="${esc(r.fullName)}" ${r.fullName === `${st.github.owner}/${st.github.repo}` ? "selected" : ""}>${esc(r.fullName)}</option>`).join("");
    const branchOptsHtml = renderBranchOptionsHtml();

    if (cfgBox) {
      cfgBox.innerHTML = `
        <div class="row-between mb-2">
          <div class="row">
            <span class="badge badge-emerald">✓ @${esc(st.github.login || "")}</span>
            <label class="row" style="font-size:11.5px; cursor:pointer;">
              <input id="ag-gh-en" type="checkbox" ${st.contextSource === "github" ? "checked" : ""} /> Использовать в чате
            </label>
          </div>
          <button type="button" id="ag-gh-disconnect-btn" class="btn btn-xs btn-danger">Отключить</button>
        </div>
        <select id="ag-gh-repo" class="select select-sm mb-2">${repoOptsHtml}</select>
        <div class="row mb-2">
          <select id="ag-gh-branch" class="select select-sm" style="flex:1" ${st.github.owner && st.github.repo ? "" : "disabled"}>
            ${branchOptsHtml}
          </select>
          <button type="button" id="ag-gh-branches-btn" class="btn btn-xs" title="Обновить ветки" ${st.github.owner && st.github.repo ? "" : "disabled"}>↻</button>
          <button type="button" id="ag-gh-sync-btn" class="btn btn-xs btn-primary" ${st.github.owner && st.github.repo ? "" : "disabled"}>⬇ Синхр.</button>
        </div>
        <div id="ag-gh-sync-status" class="muted" style="font-size:11px;"></div>
      `;
      bindGithubWidgetHandlers(cfgBox, {
        enChk: "#ag-gh-en",
        repoSel: "#ag-gh-repo",
        branchSel: "#ag-gh-branch",
        branchesBtn: "#ag-gh-branches-btn",
        syncBtn: "#ag-gh-sync-btn",
        disconnectBtn: "#ag-gh-disconnect-btn",
        statusEl: "#ag-gh-sync-status",
      });
    }

    if (quickBox) {
      quickBox.innerHTML = `
        <div class="row-between mb-1">
          <span class="badge badge-emerald">✓ @${esc(st.github.login || "")}</span>
          <button type="button" id="ag-qgh-branches-btn" class="btn btn-xs" title="Обновить ветки" ${st.github.owner && st.github.repo ? "" : "disabled"}>↻</button>
        </div>
        <select id="ag-qgh-repo" class="select select-sm mb-1">${repoOptsHtml}</select>
        <div class="row">
          <select id="ag-qgh-branch" class="select select-sm" style="flex:1" ${st.github.owner && st.github.repo ? "" : "disabled"}>
            ${branchOptsHtml}
          </select>
          <button type="button" id="ag-qgh-sync-btn" class="btn btn-xs btn-primary" title="Синхронизировать ветку" ${st.github.owner && st.github.repo ? "" : "disabled"}>⬇</button>
        </div>
        <div id="ag-qgh-sync-status" class="muted mt-1" style="font-size:10.5px;"></div>
      `;
      bindGithubWidgetHandlers(quickBox, {
        repoSel: "#ag-qgh-repo",
        branchSel: "#ag-qgh-branch",
        branchesBtn: "#ag-qgh-branches-btn",
        syncBtn: "#ag-qgh-sync-btn",
        statusEl: "#ag-qgh-sync-status",
      });
    }
  }

  async function loadRagAndGithub() {
    updateContextSourceUi();
    await refreshRagList();
    try {
      const gh = await apiJson("/api/github/connection");
      st.github.connected = Boolean(gh.connected);
      st.github.oauthAvailable = Boolean(gh.oauthAvailable);
      if (gh.connected) {
        const acc = gh.account || gh.connection || {};
        st.github.login = acc.login || "";
        if (acc.selectedOwner) st.github.owner = acc.selectedOwner;
        if (acc.selectedRepo) st.github.repo = acc.selectedRepo;
        if (acc.selectedBranch) st.github.branch = acc.selectedBranch;
        if (savedAg.contextSource === undefined && acc.enabled) {
          st.contextSource = "github";
          st.github.enabled = true;
          updateContextSourceUi();
        }
        const reposRes = await apiJson("/api/github/repos").catch(() => ({ repos: [] }));
        st.github.repos = reposRes.repos || [];
        if (st.github.owner && st.github.repo) {
          await loadGithubBranches(st.github.owner, st.github.repo);
        }
      } else {
        st.github.login = "";
        st.github.repos = [];
        st.github.branches = [];
      }
    } catch {
      /* ignore */
    }
    renderGithubWidgets();
  }
  root.querySelector("#ag-gh-refresh").onclick = loadRagAndGithub;

  // ---- Sandbox и стенограммы ----
  async function refreshSandbox() {
    try {
      const sb = await apiJson("/api/ai/agent/sandbox");
      st.sandbox = sb;
      root.querySelector("#ag-sb-dl-all").href = withHtQuery("/api/ai/agent/sandbox?download=.");

      const projects = sb.projects || [];
      const allItems = (sb.items || sb.files || []).filter((it) => it && it.path);
      const fileItems = allItems.filter((it) => it.type === "file" || (!it.type && !projects.some((p) => p.name === it.path)));
      const totalProjects = sb.totalProjects ?? projects.length;
      const totalFiles = sb.totalFiles ?? (fileItems.length || projects.reduce((sum, p) => sum + Number(p.files ?? p.filesCount ?? 0), 0));
      const totalSize = sb.totalSize ?? (fileItems.reduce((sum, f) => sum + Number(f.size || 0), 0) || projects.reduce((sum, p) => sum + Number(p.size || 0), 0));

      const statsEl = root.querySelector("#ag-sb-stats");
      if (statsEl) {
        statsEl.textContent = `Проектов: ${totalProjects} · Файлов: ${totalFiles} · Размер: ${formatBytes(totalSize)}${sb.agentRunning ? "" : " (чтение с диска)"}`;
      }
      const rootEl = root.querySelector("#ag-sb-root-path");
      if (rootEl) rootEl.textContent = sb.root ? `📁 ${sb.root}` : "";
      const quickBadge = root.querySelector("#ag-sb-quick-badge");
      if (quickBadge) quickBadge.textContent = `Sandbox: ${totalProjects} проект. · ${totalFiles} файл.`;

      const projHost = root.querySelector("#ag-sb-projects");
      projHost.innerHTML = projects.length
        ? projects.map((p) => {
            const pUrl = withHtQuery(`/api/ai/agent/sandbox/preview/${encodeURIComponent(p.name)}`);
            const dUrl = withHtQuery(`/api/ai/agent/sandbox?download=${encodeURIComponent(p.name)}`);
            const cnt = Number(p.files ?? p.filesCount ?? 0) || 0;
            return `
              <div class="card-sm row-between">
                <div>
                  <b>📁 ${esc(p.name)}</b>
                  <div class="muted" style="font-size:10.5px;">${cnt} файл. · ${esc(formatBytes(p.size || 0))}${p.hasIndex ? " · HTML" : ""}</div>
                </div>
                <div class="row">
                  ${p.hasIndex ? `<a class="btn btn-xs btn-primary" href="${esc(pUrl)}" target="_blank">🌐 Превью</a>` : ""}
                  <a class="btn btn-xs" href="${esc(dUrl)}" data-app-download data-dl-name="${esc(`${p.name}.zip`)}">⬇ ZIP</a>
                  <button type="button" class="btn btn-xs" data-sb-export="${esc(p.name)}">📤 На ПК</button>
                  <button type="button" class="btn btn-xs btn-danger" data-sb-del="${esc(p.name)}" title="Удалить проект">✕</button>
                </div>
              </div>
            `;
          }).join("")
        : `<div class="muted" style="font-size:11.5px;">Папок проектов пока нет</div>`;

      const filesWrap = root.querySelector("#ag-sb-files-wrap");
      const rootFiles = sb.rootFiles?.length
        ? sb.rootFiles
        : fileItems.filter((f) => !String(f.path).includes("/") || String(f.path).startsWith("downloads/"));
      const treeOpen = st.openDetails.has("sb-all-files") ? "open" : "";
      filesWrap.innerHTML = `
        ${rootFiles.length ? `
          <div style="font-weight:600; font-size:12.5px;" class="mb-1">Файлы (${rootFiles.length})</div>
          <div class="col mb-2" style="max-height:190px; overflow-y:auto;">
            ${rootFiles.map((f) => `
              <div class="card-sm row-between">
                <div style="min-width:0; flex:1;">
                  <div class="mono" style="font-size:11px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">📄 ${esc(f.path || f.name)}</div>
                  <div class="muted" style="font-size:10px;">${esc(formatBytes(f.size || 0))}</div>
                </div>
                <div class="row">
                  <a class="btn btn-xs btn-primary" href="${esc(withHtQuery(`/api/ai/agent/sandbox?download=${encodeURIComponent(f.path || f.name)}`))}" data-app-download data-dl-name="${esc(f.name || String(f.path || "").split("/").pop() || "file")}">⬇ Скачать</a>
                  <button type="button" class="btn btn-xs" data-sb-export="${esc(f.path || f.name)}" title="Сохранить на ПК">📤</button>
                  <button type="button" class="btn btn-xs btn-danger" data-sb-del="${esc(f.path || f.name)}" title="Удалить файл">✕</button>
                </div>
              </div>
            `).join("")}
          </div>
        ` : ""}
        ${fileItems.length ? `
          <details data-sb-detail="sb-all-files" ${treeOpen}>
            <summary class="muted" style="cursor:pointer; font-size:11.5px;">📂 Все файлы в Sandbox (${fileItems.length})</summary>
            <div class="col mt-1" style="max-height:220px; overflow-y:auto;">
              ${fileItems.slice(0, 200).map((f) => `
                <div class="card-sm row-between" style="padding:4px 8px;">
                  <span class="mono" style="font-size:10.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(f.path)} <span class="muted">(${esc(formatBytes(f.size || 0))})</span></span>
                  <div class="row">
                    <a class="btn btn-xs btn-ghost" href="${esc(withHtQuery(`/api/ai/agent/sandbox?download=${encodeURIComponent(f.path)}`))}" data-app-download data-dl-name="${esc(String(f.path || "").split("/").pop() || "file")}">⬇</a>
                    <button type="button" class="btn btn-xs btn-ghost text-red" data-sb-del="${esc(f.path)}">✕</button>
                  </div>
                </div>
              `).join("")}
            </div>
          </details>
        ` : (!projects.length ? `<div class="muted" style="font-size:11.5px;">Файлов в Sandbox пока нет</div>` : "")}
      `;

      const treeDet = filesWrap.querySelector("details[data-sb-detail='sb-all-files']");
      if (treeDet) {
        treeDet.ontoggle = () => {
          if (treeDet.open) st.openDetails.add("sb-all-files");
          else st.openDetails.delete("sb-all-files");
        };
      }

      const bindSbActions = (scope) => {
        scope.querySelectorAll("[data-sb-export]").forEach((b) => {
          b.onclick = async () => {
            const src = b.getAttribute("data-sb-export");
            const pick = await apiJson("/api/app/pick-folder", { method: "POST", body: "{}" });
            if (!pick.ok || !pick.path) return;
            try {
              await apiJson("/api/ai/agent/sandbox", {
                method: "POST",
                body: JSON.stringify({ action: "export", path: src, source: src, destination: pick.path, mode: "copy", confirmed: true }),
              });
              showToast(`Скопировано в ${pick.path}`, "ok");
            } catch (err) { showToast(err.message, "error"); }
          };
        });
        scope.querySelectorAll("[data-sb-del]").forEach((b) => {
          b.onclick = async () => {
            const p = b.getAttribute("data-sb-del");
            const ok = await confirmDialog({
              title: "Удалить из Sandbox?",
              message: `Удалить «${p}» из песочницы? Это действие необратимо.`,
              confirmLabel: "Удалить",
            });
            if (!ok) return;
            try {
              await apiJson("/api/ai/agent/sandbox", { method: "POST", body: JSON.stringify({ action: "delete", path: p, confirmed: true }) });
              await refreshSandbox();
              showToast(`Удалено: ${p}`, "ok");
            } catch (err) { showToast(err.message, "error"); }
          };
        });
      };
      bindSbActions(projHost);
      bindSbActions(filesWrap);

      const procHost = root.querySelector("#ag-sb-processes");
      const procs = sb.processes || [];
      procHost.innerHTML = procs.length
        ? procs.map((pr) => `
            <div class="card-sm row-between">
              <span class="mono" style="font-size:11px;">PID ${pr.pid}: ${esc(pr.command || pr.title || "")}</span>
              <button type="button" class="btn btn-xs btn-danger" data-sb-stop-pid="${pr.pid}">Стоп</button>
            </div>
          `).join("")
        : `<div class="muted" style="font-size:11px;">Активных фоновых серверов нет</div>`;
      procHost.querySelectorAll("[data-sb-stop-pid]").forEach((b) => {
        b.onclick = async () => {
          const pid = Number(b.getAttribute("data-sb-stop-pid"));
          const ok = await confirmDialog({
            title: "Остановить процесс Sandbox?",
            message: `Завершить фоновый процесс PID ${pid}?`,
            confirmLabel: "Остановить",
          });
          if (!ok) return;
          try {
            await apiJson("/api/ai/agent/sandbox", { method: "POST", body: JSON.stringify({ action: "stop_process", pid }) });
            await refreshSandbox();
          } catch (err) { showToast(err.message, "error"); }
        };
      });
    } catch {}
  }

  async function refreshTranscripts() {
    try {
      const res = await apiJson("/api/agent/transcripts");
      st.transcripts = res.transcripts || res.items || [];
      const host = root.querySelector("#ag-transcripts-list");
      host.innerHTML = st.transcripts.length
        ? st.transcripts.map((t) => `
            <div class="card-sm row-between">
              <div style="min-width:0; flex:1;">
                <div style="font-weight:500;">${esc(t.title)}</div>
                <div class="muted" style="font-size:10.5px;">${esc(formatDateTime(t.createdAt))}</div>
              </div>
              <div class="row">
                <a class="btn btn-xs" href="${esc(withHtQuery(`/api/agent/transcripts/${t.id}`))}" data-app-download data-dl-name="${esc(t.fileName || `transcript-${t.id}.md`)}">⬇ .md</a>
                <button type="button" class="btn btn-xs btn-danger" data-tr-del="${t.id}" title="Удалить стенограмму">✕</button>
              </div>
            </div>
          `).join("")
        : `<div class="muted">Стенограмм пока нет</div>`;
      host.querySelectorAll("[data-tr-del]").forEach((b) => {
        b.onclick = async () => {
          const id = Number(b.getAttribute("data-tr-del"));
          const tr = st.transcripts.find((x) => x.id === id);
          const ok = await confirmDialog({
            title: "Удалить стенограмму?",
            message: `Удалить стенограмму «${tr?.title || `#${id}`}»?`,
            confirmLabel: "Удалить",
          });
          if (!ok) return;
          try {
            await apiJson(`/api/agent/transcripts/${id}`, { method: "DELETE" });
            await refreshTranscripts();
            showToast("Стенограмма удалена", "ok");
          } catch (err) { showToast(err.message, "error"); }
        };
      });
    } catch {}
  }

  root.querySelector("#ag-sb-refresh").onclick = refreshSandbox;
  root.querySelector("#ag-tr-refresh").onclick = refreshTranscripts;

  // ---- Субагенты и Надсмотрщик ----
  async function refreshSubagents() {
    const host = root.querySelector("#ag-subagents-host");
    try {
      const qs = st.selectedSubId ? `?subagentId=${st.selectedSubId}${st.activeSubConvId ? `&conversationId=${st.activeSubConvId}` : ""}` : "";
      const data = await apiJson(`/api/agent/subagents${qs}`);
      st.subagentsData = data;
      if (data.selectedConversation?.messages) {
        st.subMessages = data.selectedConversation.messages;
      }
      renderSubagentsPanel();
    } catch (err) {
      if (host) {
        host.innerHTML = `
          <div class="card">
            <div class="alert-box alert-error" style="display:block;">
              <b>Не удалось загрузить субагентов и Надсмотрщика:</b> ${esc(err.message || "Неизвестная ошибка")}
              <div class="muted mt-1" style="font-size:11.5px;">
                Если вы подключены к локальному серверу CRM (<code>${esc(bootState.crmUrl || "")}</code>), убедитесь, что сервер обновлён и запущен с актуальной веткой/сборкой.
              </div>
            </div>
            <div class="row mt-2">
              <button type="button" id="sa-retry-load" class="btn btn-sm btn-primary">↻ Повторить</button>
            </div>
          </div>
        `;
        const btn = host.querySelector("#sa-retry-load");
        if (btn) btn.onclick = refreshSubagents;
      }
      showToast(err.message, "error");
    }
  }

  function treeHasDraft() {
    const subagents = st.subagentsData.subagents || [];
    const serverOrch = st.subagentsData.orchestratorPos || { x: null, y: null };
    const draftOrch = st.treeDraftOrchestratorPos;
    if (draftOrch && ((draftOrch.x ?? null) !== (serverOrch.x ?? null) || (draftOrch.y ?? null) !== (serverOrch.y ?? null))) return true;
    for (const sub of subagents) {
      const draft = st.treeDraftPositions[Number(sub.id)];
      if (!draft) continue;
      if ((draft.posX ?? null) !== (sub.posX ?? null) || (draft.posY ?? null) !== (sub.posY ?? null)) return true;
    }
    return false;
  }

  function renderTreeSvg(subagents) {
    if (!subagents.length) return `<div class="muted">Нет субагентов. Создайте первого помощника, чтобы начать строить дерево.</div>`;
    const byId = new Map(subagents.map((sub) => [Number(sub.id), sub]));
    const depthOf = (sub) => {
      let depth = 0;
      let parentId = Number(sub.parentSubagentId) || 0;
      const seen = new Set([Number(sub.id)]);
      while (parentId && byId.has(parentId) && !seen.has(parentId) && depth < 12) {
        seen.add(parentId);
        depth += 1;
        parentId = Number(byId.get(parentId)?.parentSubagentId) || 0;
      }
      return depth;
    };
    const tiers = new Map();
    const rows = subagents.map((sub) => ({ ...sub, _depth: depthOf(sub) }));
    for (const node of rows) {
      if (!tiers.has(node._depth)) tiers.set(node._depth, []);
      tiers.get(node._depth).push(node);
    }
    const maxDepth = Math.max(0, ...rows.map((node) => node._depth));
    const maxRows = Math.max(1, ...[...tiers.values()].map((tier) => tier.length));
    const baseWidth = Math.max(700, 220 + (maxDepth + 1) * 205);
    const baseHeight = Math.max(230, 86 + maxRows * 82);
    const serverOrch = st.subagentsData.orchestratorPos || { x: null, y: null };
    const draftOrch = st.treeDraftOrchestratorPos;
    const orch = draftOrch || serverOrch;
    const rootX = typeof orch?.x === "number" && Number.isFinite(orch.x) ? orch.x : 96;
    const rootY = typeof orch?.y === "number" && Number.isFinite(orch.y) ? orch.y : baseHeight / 2;
    const positions = new Map();
    for (const [depth, tier] of tiers) {
      tier.forEach((node, index) => {
        const draft = st.treeDraftPositions[Number(node.id)];
        const storedX = draft ? draft.posX : node.posX;
        const storedY = draft ? draft.posY : node.posY;
        positions.set(Number(node.id), {
          x: typeof storedX === "number" && Number.isFinite(storedX) ? storedX : 205 + depth * 205,
          y: typeof storedY === "number" && Number.isFinite(storedY) ? storedY : ((index + 1) * baseHeight) / (tier.length + 1),
        });
      });
    }
    const allX = [rootX, ...[...positions.values()].map((pos) => pos.x)];
    const allY = [rootY, ...[...positions.values()].map((pos) => pos.y)];
    const viewMinX = Math.min(0, ...allX.map((x) => x - 105));
    const viewMinY = Math.min(0, ...allY.map((y) => y - 75));
    const viewMaxX = Math.max(baseWidth, ...allX.map((x) => x + 135));
    const viewMaxY = Math.max(baseHeight, ...allY.map((y) => y + 100));
    const width = Math.max(1, viewMaxX - viewMinX);
    const height = Math.max(1, viewMaxY - viewMinY);
    const lines = rows.map((node) => {
      const pos = positions.get(Number(node.id));
      const parent = byId.get(Number(node.parentSubagentId) || 0);
      const parentPos = parent ? positions.get(Number(parent.id)) : null;
      const edges = [];
      if (parentPos) {
        edges.push(`<path d="M ${parentPos.x + 78} ${parentPos.y} C ${parentPos.x + 130} ${parentPos.y}, ${pos.x - 120} ${pos.y}, ${pos.x - 78} ${pos.y}" fill="none" stroke="${esc(parent.isActive === false || node.isActive === false ? "rgba(148,163,184,.3)" : "rgba(124,92,255,.55)")}" stroke-width="2" />`);
      }
      if (!parentPos && node.orchestratorCanCall !== false) {
        edges.push(`<path d="M ${rootX + 68} ${rootY} C ${rootX + 110} ${rootY}, ${pos.x - 118} ${pos.y}, ${pos.x - 78} ${pos.y}" fill="none" stroke="${esc(node.isActive === false ? "rgba(148,163,184,.3)" : "rgba(124,92,255,.55)")}" stroke-width="2" />`);
      } else if (parentPos && node.orchestratorCanCall) {
        edges.push(`<path d="M ${rootX + 68} ${rootY - 3} C ${rootX + 150} ${rootY - 65}, ${pos.x - 120} ${pos.y - 42}, ${pos.x - 78} ${pos.y}" fill="none" stroke="rgba(6,182,212,.28)" stroke-width="1.4" stroke-dasharray="5 5" />`);
      }
      return edges.join("");
    }).join("");
    const boxes = rows.map((node) => {
      const pos = positions.get(Number(node.id));
      const color = /^#[0-9a-f]{6}$/i.test(node.color || "") ? node.color : "#7c5cff";
      const label = String(node.name || "Субагент").slice(0, 22);
      const role = String(node.roleTitle || node.slug || "Специализация не задана").slice(0, 27);
      return `<g class="sa-tree-node" data-tree-edit="${Number(node.id)}" data-tree-drag="${Number(node.id)}" data-x="${pos.x}" data-y="${pos.y}" role="button" tabindex="0" style="cursor:grab;touch-action:none;opacity:${node.isActive === false ? ".58" : "1"}" aria-label="Переместить или редактировать ${esc(node.name)}">
        <rect x="${pos.x - 78}" y="${pos.y - 29}" width="156" height="58" rx="13" fill="var(--card)" stroke="${esc(color)}" stroke-width="1.7" />
        <circle cx="${pos.x - 62}" cy="${pos.y - 11}" r="4" fill="${esc(color)}" />
        <text x="${pos.x - 52}" y="${pos.y - 7}" fill="var(--text)" font-size="11" font-weight="650" font-family="Inter,sans-serif">${esc(label)}</text>
        <text x="${pos.x - 65}" y="${pos.y + 11}" fill="var(--muted)" font-size="9" font-family="Inter,sans-serif">${esc(role)}</text>
        <text x="${pos.x + 66}" y="${pos.y + 21}" text-anchor="end" fill="${node.isActive === false ? "#9ca3af" : "#34d399"}" font-size="8" font-family="Inter,sans-serif">${node.isActive === false ? "ВЫКЛ" : node.unlockApi ? "СВОЙ API" : "API ОРК."}</text>
      </g>`;
    }).join("");
    return `<svg id="sa-tree-svg" class="sa-tree-svg" width="${width}" height="${height}" viewBox="${viewMinX} ${viewMinY} ${width} ${height}" role="img" aria-label="Дерево субагентов и Оркестратора">
      <defs><linearGradient id="sa-orchestrator-gradient" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7c5cff"/><stop offset="1" stop-color="#6041c7"/></linearGradient></defs>
      ${lines}
      <g data-tree-drag="orchestrator" data-x="${rootX}" data-y="${rootY}" role="button" tabindex="0" style="cursor:grab;touch-action:none" aria-label="Переместить Оркестратор">
        <rect x="${rootX - 68}" y="${rootY - 26}" width="136" height="52" rx="14" fill="url(#sa-orchestrator-gradient)" stroke="rgba(255,255,255,.28)" />
        <text x="${rootX}" y="${rootY - 2}" text-anchor="middle" fill="#fff" font-size="11" font-weight="700" font-family="Inter,sans-serif">Оркестратор</text>
        <text x="${rootX}" y="${rootY + 13}" text-anchor="middle" fill="rgba(255,255,255,.78)" font-size="8.5" font-family="Inter,sans-serif">главный Агент</text>
      </g>
      ${boxes}
    </svg>`;
  }

  function updateTreeSvgOnly() {
    const current = root.querySelector("#sa-tree-svg");
    if (!current) return;
    const template = document.createElement("template");
    template.innerHTML = renderTreeSvg(st.subagentsData.subagents || []);
    const next = template.content.querySelector("svg");
    if (!next) return;
    for (const attr of ["width", "height", "viewBox", "aria-label"]) {
      current.setAttribute(attr, next.getAttribute(attr) || "");
    }
    current.innerHTML = next.innerHTML;
  }

  function updateTreeStatus() {
    const changed = treeHasDraft();
    const saveButton = root.querySelector("#sa-tree-save");
    const resetButton = root.querySelector("#sa-tree-reset");
    if (saveButton) {
      saveButton.disabled = !changed || st.treeSaving;
      saveButton.textContent = st.treeSaving ? "Сохраняем…" : "Сохранить дерево";
    }
    if (resetButton) resetButton.disabled = !changed || st.treeSaving;
    const status = root.querySelector("#sa-tree-status");
    if (!status) return;
    if (st.treeConflict) {
      const conflicts = Array.isArray(st.treeConflict.conflicts) ? st.treeConflict.conflicts : [];
      const names = conflicts.map((item) => `${item.name || `#${item.id}`}: ${item.field}`).join(" · ");
      status.innerHTML = `<div class="alert-box alert-error" style="display:block"><b>Конфликт дерева.</b> ${esc(st.treeConflict.message || "Дерево изменено в другой вкладке.")}${names ? `<div class="muted mt-1">Изменено: ${esc(names)}</div>` : ""}<div class="row mt-1"><button type="button" id="sa-tree-force" class="btn btn-xs btn-danger">Сохранить принудительно</button><button type="button" id="sa-tree-discard" class="btn btn-xs">Отменить мои правки</button></div></div>`;
      status.querySelector("#sa-tree-force").onclick = () => { void saveSubagentsTree(true); };
      status.querySelector("#sa-tree-discard").onclick = () => {
        st.treeDraftPositions = {};
        st.treeDraftOrchestratorPos = null;
        st.treeDraftBaseVersion = null;
        st.treeConflict = null;
        updateTreeSvgOnly();
        updateTreeStatus();
      };
    } else if (changed) {
      status.innerHTML = `<span class="muted">Есть несохранённые позиции. Перетащите узлы мышью или касанием, затем сохраните дерево.</span>`;
    } else {
      status.innerHTML = `<span class="muted">Перетащите узлы, чтобы настроить схему; позиции будут сохранены отдельно от топологии.</span>`;
    }
  }

  async function saveSubagentsTree(force = false) {
    if (st.treeSaving || !treeHasDraft()) return;
    const subagents = st.subagentsData.subagents || [];
    const nodes = subagents.map((sub) => {
      const draft = st.treeDraftPositions[Number(sub.id)];
      return {
        id: Number(sub.id),
        isActive: sub.isActive !== false,
        parentSubagentId: sub.parentSubagentId ?? null,
        orchestratorCanCall: sub.orchestratorCanCall !== false,
        allowedCallees: sub.allowedCallees?.length ? sub.allowedCallees : ["*"],
        posX: draft ? (draft.posX ?? null) : (sub.posX ?? null),
        posY: draft ? (draft.posY ?? null) : (sub.posY ?? null),
      };
    });
    const serverOrch = st.subagentsData.orchestratorPos || { x: null, y: null };
    const orchestratorPos = st.treeDraftOrchestratorPos || serverOrch;
    const expectedVersion = st.treeDraftBaseVersion ?? st.subagentsData.treeVersion;
    const body = {
      nodes,
      routingMode: st.subagentsData.routingMode === "layered" ? "layered" : "linear",
      orchestratorPos,
      ...(expectedVersion && !force ? { expectedVersion } : {}),
      ...(force ? { force: true } : {}),
    };
    st.treeSaving = true;
    updateTreeStatus();
    try {
      const response = await apiFetch("/api/agent/subagents", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (response.status === 409) {
        const labels = { isActive: "активность", parentSubagentId: "родитель", orchestratorCanCall: "прямой вызов Оркестратором", allowedCallees: "разрешённые handoff" };
        const conflicts = Array.isArray(data.conflicts) ? data.conflicts : [];
        const details = conflicts.map((item) => `«${item.name || `#${item.id}`}»: ${labels[item.field] || item.field}`).join("; ");
        const message = `${data.error || "Дерево зависимостей изменено в другой вкладке"}${details ? ` — ${details}` : ""}`;
        st.treeConflict = { message, conflicts, currentVersion: data.currentVersion || "" };
        showToast(message, "error");
        return;
      }
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      st.treeDraftPositions = {};
      st.treeDraftOrchestratorPos = null;
      st.treeDraftBaseVersion = null;
      st.treeConflict = null;
      await refreshSubagents();
      showToast("Позиции и дерево субагентов сохранены", "ok");
    } catch (err) {
      showToast(err.message || "Не удалось сохранить дерево", "error");
    } finally {
      st.treeSaving = false;
      updateTreeStatus();
    }
  }

  function resetSubagentsTreeLayout() {
    if (st.treeDraftBaseVersion === null) st.treeDraftBaseVersion = st.subagentsData.treeVersion ?? null;
    st.treeDraftPositions = Object.fromEntries((st.subagentsData.subagents || []).map((sub) => [Number(sub.id), { posX: null, posY: null }]));
    st.treeDraftOrchestratorPos = { x: null, y: null };
    st.treeConflict = null;
    updateTreeSvgOnly();
    updateTreeStatus();
  }

  function renderSubagentsPanel() {
    const host = root.querySelector("#ag-subagents-host");
    const subagents = st.subagentsData.subagents || [];
    const runs = st.subagentsData.runs || [];
    const ov = st.subagentsData.overseer || {};
    const routingMode = st.subagentsData.routingMode === "layered" ? "layered" : "linear";
    const limits = st.subagentsData.limits || {};
    const activeSubagentsCount = subagents.filter((s) => s.isActive !== false).length;
    const totalRunTokens = runs.reduce((sum, run) => sum + Math.max(0, Number(run.totalTokens) || 0), 0);
    const editing = st.editingSubagentId ? subagents.find((s) => s.id === st.editingSubagentId) : null;
    const fallbackBanner = st.subagentsData?.localFallback
      ? `<div class="alert-box mb-2" style="display:block; border-color:rgba(245,158,11,0.45); background:rgba(245,158,11,0.08); color:var(--text);">
           <b>Автономный локальный режим:</b> ${esc(st.subagentsData.fallbackNotice || "Сервер CRM не поддерживает /api/agent/subagents (HTTP 404). Субагенты и Надсмотрщик сохраняются локально и работают со встроенным Агентом.")}
         </div>`
      : "";

    host.innerHTML = `
      ${fallbackBanner}
      <div class="card sa-summary-card">
        <div class="row-between">
          <div>
            <div style="font-weight:650;font-size:14px;">🕸 Субагенты и Оркестратор</div>
            <div class="muted mt-1" style="font-size:10.5px;">Делегирование задач по дереву зависимостей, прямые чаты и контроль действий Агентом-Надсмотрщиком.</div>
          </div>
          <div class="row">
            <span class="badge badge-accent">Активно: ${activeSubagentsCount}/${Number(limits.maxActive) || 10}</span>
            <span class="badge">В базе: ${subagents.length}/${Number(limits.maxStored) || 50}</span>
            <span class="badge badge-emerald">Запусков: ${runs.length} · ${esc(formatTokens(totalRunTokens))} ток.</span>
            <span class="badge ${ov.enabled ? "badge-emerald" : "badge-amber"}">Надсмотрщик: ${ov.enabled ? (ov.mode === "rules_only" ? "правила" : "строгий") : "выкл"}</span>
          </div>
        </div>
      </div>
      <div class="grid-2">
        <!-- Карточка режима маршрутизации и Надсмотрщика -->
        <div class="card">
          <div class="row-between mb-2">
            <div>
              <div style="font-weight:600; font-size:14px;">🛡 Агент-Надсмотрщик (Guard безопасности)</div>
              <div class="muted" style="font-size:11px;">Проверяет опасные действия Оркестратора и субагентов; при включении может запросить решение человека.</div>
            </div>
            <span id="ov-badge" class="badge ${ov.enabled ? "badge-amber" : ""}">${ov.enabled ? "Надсмотрщик: вкл" : "Надсмотрщик: выкл"}</span>
          </div>

          <div class="grid-2 mb-2">
            <div>
              <label class="field-label">Маршрутизация субагентов</label>
              <select id="sa-routing-mode" class="select select-sm">
                <option value="linear" ${routingMode === "linear" ? "selected" : ""}>Линейный — прямой вызов от Оркестратора</option>
                <option value="layered" ${routingMode === "layered" ? "selected" : ""}>Иерархический — делегирование по уровням дерева</option>
              </select>
            </div>
            <div>
              <label class="field-label">Режим Надсмотрщика</label>
              <select id="ov-mode" class="select select-sm">
                <option value="strict" ${ov.mode === "strict" ? "selected" : ""}>Строгий — правила + ИИ-аудит опасных действий</option>
                <option value="rules_only" ${ov.mode === "rules_only" ? "selected" : ""}>Только статические правила — без дополнительного запроса к LLM</option>
              </select>
            </div>
          </div>

          <label class="row mb-2" style="cursor:pointer; font-size:12px;">
            <input id="ov-enabled-chk" type="checkbox" ${ov.enabled ? "checked" : ""} />
            <b>Включить Надсмотрщика</b> (мгновенное сохранение)
          </label>

          <label class="field-label">Системный промпт Надсмотрщика</label>
          <textarea id="ov-system-prompt" class="textarea" rows="2" placeholder="Дополнительные правила проверки…">${esc(ov.systemPrompt || "")}</textarea>

          <label class="row mt-2" style="cursor:pointer; font-size:11.5px;">
            <input id="ov-unlock-api" type="checkbox" ${ov.unlockApi ? "checked" : ""} />
            <span>Отдельный API для Надсмотрщика</span>
          </label>
          <div id="ov-custom-api" class="grid-2 mt-1" style="${ov.unlockApi ? "" : "display:none;"}">
            <select id="ov-provider" class="select select-sm">
              ${SUBAGENT_PROVIDERS.map(([id, label]) => `<option value="${id}" ${(ov.provider || "local") === id ? "selected" : ""}>${esc(label)}</option>`).join("")}
            </select>
            <input id="ov-model" class="input input-sm" value="${esc(ov.model || "")}" placeholder="Модель Надсмотрщика" />
            <input id="ov-base-url" class="input input-sm" value="${esc(ov.baseUrl || "")}" placeholder="Base URL" />
            <input id="ov-api-key" type="password" class="input input-sm" placeholder="${ov.hasApiKey ? `Ключ сохранён (${esc(ov.apiKeyHint || "есть")})` : "API-ключ"}" />
            ${ov.hasApiKey ? `<label class="row" style="font-size:10.5px;"><input id="ov-clear-api-key" type="checkbox" /> Удалить сохранённый ключ</label>` : ""}
          </div>

          <button type="button" id="ov-save-btn" class="btn btn-sm btn-primary mt-2">Сохранить Надсмотрщика</button>
        </div>

        <!-- Схема дерева -->
        <div class="card">
          <div class="row-between mb-2">
            <div style="font-weight:600; font-size:14px;">🕸 Дерево подчинённости</div>
            <div class="row">
              <button type="button" id="sa-tree-reset" class="btn btn-xs">⤢ Автораскладка</button>
              <button type="button" id="sa-tree-save" class="btn btn-xs btn-primary" disabled>Сохранить дерево</button>
              <button type="button" id="sa-refresh-btn" class="btn btn-xs">↻ Обновить</button>
            </div>
          </div>
          <div class="tree-canvas-wrap">${renderTreeSvg(subagents)}</div>
          <div id="sa-tree-status" class="mt-1" style="font-size:10.5px;"></div>
        </div>
      </div>

      <div class="grid-2 mt-2">
        <!-- Список + Редактор субагентов -->
        <div class="card">
          <div class="row-between mb-2">
            <div style="font-weight:600; font-size:14px;">Субагенты (${subagents.length})</div>
            <button type="button" id="sa-new-btn" class="btn btn-xs btn-primary">+ Новый субагент</button>
          </div>
          <div class="col mb-3" style="max-height:240px; overflow-y:auto;">
            ${subagents.map((s) => `
              <div class="card-sm row-between">
                <div style="min-width:0; flex:1;">
                  <div class="row">
                    <span class="dot" style="background:${esc(s.color || "#7c5cff")}"></span>
                    <b>${esc(s.name)}</b>
                    <span class="badge">${esc(s.slug)}</span>
                    <span class="badge ${s.isActive !== false ? "badge-emerald" : ""}">${s.isActive !== false ? "активен" : "выкл"}</span>
                  </div>
                  <div class="muted" style="font-size:10.5px;">${esc(s.roleTitle || "Специализация не задана")}${s.description ? ` · ${esc(String(s.description).slice(0, 100))}` : ""}</div>
                  <div class="row mt-1"><span class="badge">${s.toolProfile === "full" ? "Полный профиль" : "Ограниченный профиль"}</span><span class="badge">${s.unlockApi ? `API: ${esc(s.model || "свой")}` : "API Оркестратора"}</span>${s.parentSubagentId ? `<span class="badge">↑ ${esc(subagents.find((p) => p.id === s.parentSubagentId)?.name || "Родитель")}</span>` : ""}<span class="muted" style="font-size:9px;">${Number(s.runsCount) || 0} запусков</span></div>
                </div>
                <div class="row">
                  <button type="button" class="btn btn-xs" data-sa-chat="${s.id}">💬 Чат</button>
                  <button type="button" class="btn btn-xs" data-sa-edit="${s.id}">✎</button>
                  <button type="button" class="btn btn-xs btn-danger" data-sa-del="${s.id}">✕</button>
                </div>
              </div>
            `).join("") || `<div class="muted">Субагентов пока нет</div>`}
          </div>

          <div class="sa-editor-form" style="border-top:1px solid var(--border); padding-top:10px;">
            <div style="font-weight:600; font-size:12.5px;" class="mb-2">${editing ? `Редактирование: ${esc(editing.name)}` : "Создать субагента"}</div>
            <div class="grid-2">
              <div><label class="field-label">Имя *</label><input id="sa-f-name" class="input input-sm" maxlength="120" placeholder="Например: Кодер" value="${esc(editing?.name || "")}" /></div>
              <div><label class="field-label">Роль / специализация</label><input id="sa-f-role" class="input input-sm" maxlength="160" placeholder="Например: Frontend-разработчик" value="${esc(editing?.roleTitle || "")}" /></div>
            </div>
            <div class="grid-2 mt-1">
              <div><label class="field-label">Slug (для handoff)</label><input id="sa-f-slug" class="input input-sm" placeholder="автоматически из имени" value="${esc(editing?.slug || "")}" /></div>
              <div><label class="field-label">Профиль инструментов</label><select id="sa-f-profile" class="select select-sm">${TOOL_PROFILES.map(([v, l]) => `<option value="${v}" ${(editing?.toolProfile || "restricted") === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></div>
            </div>
            <label class="field-label mt-1">Описание</label>
            <textarea id="sa-f-description" class="textarea" rows="2" maxlength="600" placeholder="Что именно делает этот специалист?">${esc(editing?.description || "")}</textarea>
            <div class="grid-2 mt-1">
              <div class="row">
                <input id="sa-f-color" type="color" value="${esc(editing?.color || "#7c5cff")}" style="width:42px;height:30px;border:0;background:transparent;" />
                <label class="row" style="font-size:11px;"><input id="sa-f-enabled" type="checkbox" ${editing?.isActive !== false ? "checked" : ""} /> Активен в дереве</label>
              </div>
              <label class="row" style="font-size:11px;cursor:pointer;"><input id="sa-f-orchestrator-call" type="checkbox" ${editing?.orchestratorCanCall !== false ? "checked" : ""} /> Оркестратор вызывает напрямую</label>
            </div>
            <div class="grid-2 mt-1">
              <div><label class="field-label">Родительский субагент</label><select id="sa-f-parent" class="select select-sm"><option value="">— нет (узел Оркестратора) —</option>${subagents.filter((s) => s.id !== editing?.id).map((s) => {
                  let cursor = s;
                  const seenParents = new Set();
                  let createsCycle = false;
                  while (cursor && !seenParents.has(Number(cursor.id))) {
                    if (Number(cursor.id) === Number(editing?.id)) { createsCycle = true; break; }
                    seenParents.add(Number(cursor.id));
                    const parentId = Number(cursor.parentSubagentId) || 0;
                    cursor = parentId ? subagents.find((parent) => Number(parent.id) === parentId) : null;
                  }
                  if (Number(s.id) === Number(editing?.id)) createsCycle = true;
                  return `<option value="${s.id}" ${createsCycle ? "disabled" : ""} ${Number(editing?.parentSubagentId) === Number(s.id) ? "selected" : ""}>${esc(s.name)}${createsCycle ? " (нельзя: цикл)" : ""}</option>`;
                }).join("")}</select></div>
              <div><label class="field-label">Разрешённые вызываемые субагенты (handoff)</label><input id="sa-f-callees" class="input input-sm" value="${esc((editing?.allowedCallees?.length ? editing.allowedCallees : ["*"]).join(", "))}" placeholder="* или slug через запятую" /></div>
            </div>
            <label class="field-label mt-1">Системный промпт субагента</label>
            <textarea id="sa-f-sys" class="textarea" rows="3" maxlength="16000" placeholder="Инструкции и ограничения для специалиста…">${esc(editing?.systemPrompt || "")}</textarea>

            <div class="sa-api-editor mt-2">
              <label class="row" style="font-size:11px;cursor:pointer;"><input id="sa-f-unlock-api" type="checkbox" ${editing?.unlockApi ? "checked" : ""} /> <b>Разблокировать собственное подключение к API</b></label>
              <div id="sa-f-api-fields" class="grid-2 mt-1" style="${editing?.unlockApi ? "" : "display:none;"}">
                <div><label class="field-label">Провайдер</label><select id="sa-f-provider" class="select select-sm">${SUBAGENT_PROVIDERS.map(([id, label]) => `<option value="${id}" ${(editing?.provider || "local") === id ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></div>
                <div><label class="field-label">Режим раздумий</label><select id="sa-f-reasoning" class="select select-sm">${reasoningModes.map(([val, label]) => `<option value="${esc(val)}" ${(editing?.reasoningMode || "default") === val ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></div>
                <div><label class="field-label">Base URL</label><input id="sa-f-base-url" class="input input-sm" value="${esc(editing?.baseUrl || "")}" placeholder="http://127.0.0.1:8888/v1" /></div>
                <div><label class="field-label">Модель</label><input id="sa-f-model" class="input input-sm" value="${esc(editing?.model || "")}" placeholder="ID модели" /></div>
                <input id="sa-f-api-key" type="password" class="input input-sm" placeholder="${editing?.hasApiKey ? `Ключ сохранён (${esc(editing.apiKeyHint || "есть")}); пусто — без изменений` : "API-ключ (необязательно для локального сервера)"}" />
                ${editing?.hasApiKey ? `<label class="row" style="font-size:10px;"><input id="sa-f-clear-api-key" type="checkbox" /> Удалить сохранённый ключ</label>` : ""}
              </div>
              <div class="muted mt-1" style="font-size:9.5px;">По умолчанию используется API и модель Оркестратора. Ключ передаётся только CRM и хранится зашифрованно.</div>
            </div>
            <div class="row mt-2">
              <button type="button" id="sa-save-form" class="btn btn-sm btn-primary">${editing ? "Сохранить субагента" : "Создать субагента"}</button>
              ${editing ? `<button type="button" id="sa-cancel-edit" class="btn btn-sm">Отмена</button>` : ""}
            </div>
          </div>
        </div>

        <!-- Прямой чат с субагентом и журнал запусков -->
        <div class="card col">
          <div class="row-between">
            <div style="font-weight:600; font-size:14px;">Журнал запусков (${runs.length}) и прямой чат</div>
            <div class="row">
              <select id="sa-chat-select" class="select select-sm" style="width:170px;">
                <option value="0">— выберите субагента —</option>
                ${subagents.map((s) => `<option value="${s.id}" ${s.id === st.selectedSubId ? "selected" : ""}>${esc(s.name)}</option>`).join("")}
              </select>
              <select id="sa-conversation-select" class="select select-sm" style="width:190px;" ${st.selectedSubId ? "" : "disabled"}>
                <option value="0">+ Новый диалог</option>
                ${(st.subagentsData.conversations || []).map((conv) => `<option value="${conv.id}" ${Number(conv.id) === Number(st.activeSubConvId) ? "selected" : ""}>${esc(conv.title || `Диалог #${conv.id}`)}</option>`).join("")}
              </select>
            </div>
          </div>
          <div class="row" style="justify-content:flex-end;">
            <button type="button" id="sa-conversation-new" class="btn btn-xs" ${st.selectedSubId ? "" : "disabled"}>＋ Новый диалог</button>
            ${st.activeSubConvId ? `<button type="button" id="sa-conversation-rename" class="btn btn-xs">Переименовать</button><button type="button" id="sa-conversation-delete" class="btn btn-xs btn-danger">Удалить диалог</button>` : ""}
          </div>
          <div class="col" style="max-height:170px; overflow-y:auto;">
            ${runs.slice(0, 15).map((r) => `
              <div class="card-sm row-between">
                <div style="min-width:0; flex:1;">
                  <div><b>${esc(r.subagentName || r.subagentSlug || `#${r.id}`)}</b> <span class="badge ${r.status === "error" || r.status === "blocked" ? "badge-red" : r.status === "completed" ? "badge-emerald" : r.status === "running" ? "badge-amber" : ""}">${esc(RUN_STATUS_LABELS[r.status] || r.status)}</span></div>
                  <div class="muted" style="font-size:10px;">${esc((r.outputSummary || r.inputSummary || "").slice(0, 90))}</div>
                  <div class="muted" style="font-size:9px;">${esc(r.model || "Модель Оркестратора")} · ${esc(formatTokens(Number(r.totalTokens) || 0))} токенов${r.status === "running" && r.updatedAt ? ` · с ${esc(formatDateTime(r.updatedAt))}` : ""}</div>
                </div>
                <div class="row">
                  ${r.status === "running" ? `<button type="button" class="btn btn-xs btn-danger" data-run-cancel="${r.id}">Стоп</button>` : `<button type="button" class="btn btn-xs" data-run-retry="${r.id}">Повторить</button>`}
                </div>
              </div>
            `).join("") || `<div class="muted" style="font-size:11px;">Запусков ещё не было</div>`}
          </div>

          <div style="border-top:1px solid var(--border); padding-top:8px;">
            <div id="sa-direct-msgs" class="col" style="max-height:200px; overflow-y:auto; margin-bottom:8px;">
              ${st.subMessages.map((m, idx) => `<div class="card-sm"><b>${m.role === "user" ? "Вы" : "Субагент"}:</b>${m.reasoning ? `<details class="reasoning-box mt-1" data-sa-dir-key="sa-dir-r-${idx}"><summary class="reasoning-toggle">🧠 Раздумья модели (${String(m.reasoning).length} симв.)</summary><div class="reasoning-body">${esc(m.reasoning)}</div></details>` : ""}<div class="mt-1">${renderMarkdown(m.content || "")}</div>${Array.isArray(m.files) && m.files.length ? `<div class="muted mt-1" style="font-size:9px;">Файлы: ${m.files.map((file) => esc(file)).join(", ")}</div>` : ""}</div>`).join("") || `<div class="muted" style="font-size:11px;">Выберите субагента для прямого чата или создайте новый диалог</div>`}
            </div>
            <div class="row">
              <input id="sa-direct-input" class="input input-sm" style="flex:1" placeholder="Написать выбранному субагенту…" ${st.selectedSubId ? "" : "disabled"} />
              <button type="button" id="sa-direct-send" class="btn btn-sm btn-primary" ${st.selectedSubId ? "" : "disabled"}>Отправить</button>
            </div>
          </div>
        </div>
      </div>
    `;

    host.querySelector("#sa-refresh-btn").onclick = async () => {
      if (treeHasDraft()) {
        const ok = await confirmDialog({
          title: "Отбросить изменения дерева?",
          message: "Несохранённые позиции узлов будут отменены и заменены данными с сервера.",
          confirmLabel: "Обновить",
        });
        if (!ok) return;
      }
      st.treeDraftPositions = {};
      st.treeDraftOrchestratorPos = null;
      st.treeDraftBaseVersion = null;
      st.treeConflict = null;
      await refreshSubagents();
    };
    host.querySelector("#sa-tree-save").onclick = () => { void saveSubagentsTree(false); };
    host.querySelector("#sa-tree-reset").onclick = resetSubagentsTreeLayout;
    updateTreeStatus();

    const treeSvg = host.querySelector("#sa-tree-svg");
    if (treeSvg) {
      treeSvg.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0) return;
        const target = ev.target?.closest?.("[data-tree-drag]");
        if (!target) return;
        const ctm = treeSvg.getScreenCTM?.();
        if (!ctm) return;
        const dragId = target.getAttribute("data-tree-drag");
        const x = Number(target.getAttribute("data-x"));
        const y = Number(target.getAttribute("data-y"));
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        st.treeDrag = {
          type: dragId === "orchestrator" ? "orchestrator" : "subagent",
          id: dragId === "orchestrator" ? 0 : Number(dragId),
          editId: target.getAttribute("data-tree-edit"),
          originX: x,
          originY: y,
          startClientX: ev.clientX,
          startClientY: ev.clientY,
          scaleX: Math.hypot(ctm.a, ctm.b) || 1,
          scaleY: Math.hypot(ctm.c, ctm.d) || 1,
          pointerId: ev.pointerId,
          moved: false,
        };
        try { treeSvg.setPointerCapture(ev.pointerId); } catch {}
        ev.preventDefault();
      });
      treeSvg.addEventListener("pointermove", (ev) => {
        const drag = st.treeDrag;
        if (!drag) return;
        const dxClient = ev.clientX - drag.startClientX;
        const dyClient = ev.clientY - drag.startClientY;
        if (!drag.moved && Math.hypot(dxClient, dyClient) < 4) return;
        drag.moved = true;
        if (st.treeDraftBaseVersion === null) st.treeDraftBaseVersion = st.subagentsData.treeVersion ?? null;
        st.treeSuppressClickUntil = Date.now() + 350;
        const x = Math.round(Math.max(-2000, Math.min(8000, drag.originX + dxClient / drag.scaleX)) * 10) / 10;
        const y = Math.round(Math.max(-2000, Math.min(8000, drag.originY + dyClient / drag.scaleY)) * 10) / 10;
        if (drag.type === "orchestrator") {
          st.treeDraftOrchestratorPos = { x, y };
        } else {
          st.treeDraftPositions = { ...st.treeDraftPositions, [drag.id]: { posX: x, posY: y } };
        }
        updateTreeSvgOnly();
        updateTreeStatus();
        ev.preventDefault();
      });
      const finishTreeDrag = (ev) => {
        const drag = st.treeDrag;
        if (!drag || (ev.pointerId !== undefined && ev.pointerId !== drag.pointerId)) return;
        st.treeDrag = null;
        try { if (treeSvg.hasPointerCapture?.(drag.pointerId)) treeSvg.releasePointerCapture(drag.pointerId); } catch {}
        if (drag.moved) {
          st.treeSuppressClickUntil = Date.now() + 350;
          updateTreeStatus();
          return;
        }
        if (drag.type === "subagent" && drag.editId && Date.now() >= st.treeSuppressClickUntil) {
          st.editingSubagentId = Number(drag.editId);
          renderSubagentsPanel();
        }
      };
      treeSvg.addEventListener("pointerup", finishTreeDrag);
      treeSvg.addEventListener("pointercancel", finishTreeDrag);
      treeSvg.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        const target = ev.target?.closest?.("[data-tree-edit]");
        if (!target) return;
        ev.preventDefault();
        st.editingSubagentId = Number(target.getAttribute("data-tree-edit"));
        renderSubagentsPanel();
      });
    }
    host.querySelector("#sa-routing-mode").onchange = async (ev) => {
      try {
        await apiJson("/api/agent/subagents", { method: "PATCH", body: JSON.stringify({ routingMode: ev.target.value }) });
        st.subagentsData.routingMode = ev.target.value;
        showToast("Режим маршрутизации обновлён", "ok");
        await refreshSubagents();
      } catch (err) { showToast(err.message, "error"); }
    };
    host.querySelector("#ov-unlock-api").onchange = (ev) => {
      host.querySelector("#ov-custom-api").style.display = ev.target.checked ? "grid" : "none";
    };
    host.querySelector("#ov-provider").onchange = (ev) => {
      const preset = SUBAGENT_PROVIDERS.find(([id]) => id === ev.target.value);
      if (!preset || preset[0] === "custom") return;
      host.querySelector("#ov-base-url").value = preset[2];
      if (preset[3]) host.querySelector("#ov-model").value = preset[3];
    };
    // Мгновенное переключение Надсмотрщика
    host.querySelector("#ov-enabled-chk").onchange = async (ev) => {
      const next = Boolean(ev.target.checked);
      try {
        await apiJson("/api/agent/subagents", {
          method: "PATCH",
          body: JSON.stringify({ overseer: { enabled: next } }),
        });
        ov.enabled = next;
        const badge = host.querySelector("#ov-badge");
        badge.textContent = next ? "Надсмотрщик: вкл" : "Надсмотрщик: выкл";
        badge.className = `badge ${next ? "badge-amber" : ""}`;
        showToast(next ? "Надсмотрщик включён" : "Надсмотрщик полностью отключён", "ok");
      } catch (err) {
        ev.target.checked = !next;
        showToast(err.message, "error");
      }
    };
    host.querySelector("#ov-save-btn").onclick = async () => {
      try {
        const keyVal = host.querySelector("#ov-api-key").value.trim();
        await apiJson("/api/agent/subagents", {
          method: "PATCH",
          body: JSON.stringify({
            overseer: {
              enabled: host.querySelector("#ov-enabled-chk").checked,
              mode: host.querySelector("#ov-mode").value,
              systemPrompt: host.querySelector("#ov-system-prompt").value,
              unlockApi: host.querySelector("#ov-unlock-api").checked,
              provider: host.querySelector("#ov-provider").value,
              baseUrl: host.querySelector("#ov-base-url").value.trim(),
              model: host.querySelector("#ov-model").value.trim(),
              ...(keyVal ? { apiKey: keyVal } : {}),
              ...(host.querySelector("#ov-clear-api-key")?.checked ? { clearApiKey: true } : {}),
            },
          }),
        });
        showToast("Настройки Надсмотрщика сохранены", "ok");
        await refreshSubagents();
      } catch (err) { showToast(err.message, "error"); }
    };

    host.querySelector("#sa-f-unlock-api").onchange = (ev) => {
      host.querySelector("#sa-f-api-fields").style.display = ev.target.checked ? "grid" : "none";
    };
    host.querySelector("#sa-f-provider").onchange = (ev) => {
      const preset = SUBAGENT_PROVIDERS.find(([id]) => id === ev.target.value);
      if (!preset || preset[0] === "custom") return;
      host.querySelector("#sa-f-base-url").value = preset[2];
      if (preset[3]) host.querySelector("#sa-f-model").value = preset[3];
    };
    host.querySelector("#sa-new-btn").onclick = () => { st.editingSubagentId = 0; renderSubagentsPanel(); };
    if (host.querySelector("#sa-cancel-edit")) {
      host.querySelector("#sa-cancel-edit").onclick = () => { st.editingSubagentId = 0; renderSubagentsPanel(); };
    }
    host.querySelectorAll("[data-sa-edit]").forEach((b) => {
      b.onclick = () => { st.editingSubagentId = Number(b.getAttribute("data-sa-edit")); renderSubagentsPanel(); };
    });
    host.querySelectorAll("[data-sa-del]").forEach((b) => {
      b.onclick = async () => {
        const id = Number(b.getAttribute("data-sa-del"));
        const sa = subagents.find((x) => x.id === id);
        const ok = await confirmDialog({
          title: "Удалить субагента?",
          message: `Удалить субагента «${sa?.name || `#${id}`}»?`,
          confirmLabel: "Удалить",
        });
        if (!ok) return;
        try {
          await apiJson(`/api/agent/subagents/${id}`, { method: "DELETE" });
          if (st.editingSubagentId === id) st.editingSubagentId = 0;
          if (st.selectedSubId === id) { st.selectedSubId = 0; st.activeSubConvId = 0; st.subMessages = []; }
          await refreshSubagents();
          showToast("Субагент удалён", "ok");
        } catch (err) { showToast(err.message, "error"); }
      };
    });
    host.querySelector("#sa-save-form").onclick = async () => {
      const name = host.querySelector("#sa-f-name").value.trim();
      const systemPrompt = host.querySelector("#sa-f-sys").value.trim();
      const callees = host.querySelector("#sa-f-callees").value.split(/[\n,]/).map((value) => value.trim()).filter(Boolean);
      const knownSlugs = new Set(subagents.filter((item) => Number(item.id) !== Number(st.editingSubagentId)).map((item) => String(item.slug)));
      const unknownCallees = callees.filter((slug) => slug !== "*" && !knownSlugs.has(slug));
      const nextActive = host.querySelector("#sa-f-enabled").checked;
      const wasActive = editing ? editing.isActive !== false : false;
      const activating = nextActive && !wasActive;
      if (!name) { showToast("Укажите название субагента", "error"); return; }
      if (!systemPrompt) { showToast("Системный промпт обязателен: опишите правила работы субагента", "error"); return; }
      if (unknownCallees.length) { showToast(`Неизвестные slug: ${unknownCallees.join(", ")}`, "error"); return; }
      if (activating && activeSubagentsCount >= (Number(limits.maxActive) || 10)) {
        showToast(`Одновременно может быть активно не более ${Number(limits.maxActive) || 10} субагентов`, "error");
        return;
      }
      const apiKey = host.querySelector("#sa-f-api-key").value.trim();
      const payload = {
        name,
        slug: host.querySelector("#sa-f-slug").value.trim(),
        roleTitle: host.querySelector("#sa-f-role").value.trim(),
        description: host.querySelector("#sa-f-description").value.trim(),
        toolProfile: host.querySelector("#sa-f-profile").value,
        color: host.querySelector("#sa-f-color").value,
        isActive: host.querySelector("#sa-f-enabled").checked,
        parentSubagentId: Number(host.querySelector("#sa-f-parent").value) || null,
        orchestratorCanCall: host.querySelector("#sa-f-orchestrator-call").checked,
        allowedCallees: host.querySelector("#sa-f-callees").value.split(/[\n,]/).map((value) => value.trim()).filter(Boolean),
        systemPrompt: host.querySelector("#sa-f-sys").value,
        unlockApi: host.querySelector("#sa-f-unlock-api").checked,
        provider: host.querySelector("#sa-f-provider").value,
        baseUrl: host.querySelector("#sa-f-base-url").value.trim(),
        model: host.querySelector("#sa-f-model").value.trim(),
        reasoningMode: host.querySelector("#sa-f-reasoning").value || "default",
        ...(apiKey ? { apiKey } : {}),
        ...(host.querySelector("#sa-f-clear-api-key")?.checked ? { clearApiKey: true } : {}),
      };
      try {
        if (st.editingSubagentId) {
          await apiJson(`/api/agent/subagents/${st.editingSubagentId}`, { method: "PATCH", body: JSON.stringify(payload) });
        } else {
          await apiJson("/api/agent/subagents", { method: "POST", body: JSON.stringify(payload) });
        }
        st.editingSubagentId = 0;
        await refreshSubagents();
        showToast("Субагент сохранён", "ok");
      } catch (err) { showToast(err.message, "error"); }
    };

    host.querySelectorAll("[data-sa-chat]").forEach((b) => {
      b.onclick = () => {
        st.selectedSubId = Number(b.getAttribute("data-sa-chat"));
        st.activeSubConvId = 0;
        st.subMessages = [];
        refreshSubagents();
      };
    });
    host.querySelector("#sa-chat-select").onchange = (ev) => {
      st.selectedSubId = Number(ev.target.value || 0);
      st.activeSubConvId = 0;
      st.subMessages = [];
      refreshSubagents();
    };
    host.querySelector("#sa-conversation-select").onchange = (ev) => {
      st.activeSubConvId = Number(ev.target.value || 0);
      st.subMessages = [];
      refreshSubagents();
    };
    host.querySelector("#sa-conversation-new").onclick = () => {
      st.activeSubConvId = 0;
      st.subMessages = [];
      renderSubagentsPanel();
      host.querySelector("#sa-direct-input")?.focus();
    };
    host.querySelector("#sa-conversation-rename")?.addEventListener("click", async () => {
      const current = (st.subagentsData.conversations || []).find((conversation) => Number(conversation.id) === Number(st.activeSubConvId));
      const nextTitle = await promptDialog({ title: "Переименовать диалог", defaultValue: current?.title || "", placeholder: "Название диалога" });
      if (!nextTitle) return;
      try {
        await apiJson(`/api/agent/conversations/${st.activeSubConvId}`, { method: "PATCH", body: JSON.stringify({ title: nextTitle }) });
        await refreshSubagents();
      } catch (err) { showToast(err.message, "error"); }
    });
    host.querySelector("#sa-conversation-delete")?.addEventListener("click", async () => {
      const current = (st.subagentsData.conversations || []).find((conversation) => Number(conversation.id) === Number(st.activeSubConvId));
      const ok = await confirmDialog({ title: "Удалить диалог субагента?", message: `Удалить «${current?.title || "Диалог"}» вместе с историей?`, confirmLabel: "Удалить" });
      if (!ok) return;
      try {
        await apiJson(`/api/agent/conversations/${st.activeSubConvId}`, { method: "DELETE" });
        st.activeSubConvId = 0;
        st.subMessages = [];
        await refreshSubagents();
      } catch (err) { showToast(err.message, "error"); }
    });
    host.querySelectorAll("[data-run-cancel]").forEach((b) => {
      b.onclick = async () => {
        try {
          await apiJson(`/api/agent/subagents/runs/${b.getAttribute("data-run-cancel")}/cancel`, { method: "POST", body: "{}" });
          await refreshSubagents();
        } catch (err) { showToast(err.message, "error"); }
      };
    });
    host.querySelectorAll("[data-run-retry]").forEach((b) => {
      b.onclick = async () => {
        try {
          const res = await apiJson(`/api/agent/subagents/runs/${b.getAttribute("data-run-retry")}/retry`, { method: "POST", body: "{}" });
          showToast("Запуск подготовлен к повтору", "ok");
          const subId = res.run?.subagentId || res.subagentId;
          if (subId) { st.selectedSubId = subId; }
          if (res.conversation?.id) { st.activeSubConvId = res.conversation.id; }
          await refreshSubagents();
        } catch (err) { showToast(err.message, "error"); }
      };
    });

    host.querySelector("#sa-direct-send").onclick = async () => {
      const inp = host.querySelector("#sa-direct-input");
      const text = inp.value.trim();
      if (!text || !st.selectedSubId || st.subStreaming) return;
      syncAgentSettingsFromDom();
      inp.value = "";
      st.subStreaming = true;
      try {
        if (!st.activeSubConvId) {
          const conv = await apiJson("/api/agent/conversations", {
            method: "POST",
            body: JSON.stringify({ kind: "subagent", subagentId: st.selectedSubId, title: text.slice(0, 60) }),
          });
          st.activeSubConvId = conv.conversation.id;
        }
        st.subMessages.push({ role: "user", content: text });
        const reply = { role: "assistant", content: "…" };
        st.subMessages.push(reply);
        renderSubagentsPanel();

        const res = await apiFetch("/api/ai/agent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agentRole: "subagent",
            subagentId: st.selectedSubId,
            subagentConversationId: st.activeSubConvId,
            messages: st.subMessages.slice(0, -1).map((m) => ({ role: m.role, content: m.content })),
            settings: { baseUrl: st.settings.baseUrl, apiKey: st.settings.apiKey, model: st.settings.model },
            trustLevel: st.settings.trustLevel,
            sandboxProject: st.sandboxProject,
          }),
        });
        await consumeSseStream(res, (ev, d) => {
          if (!d) return;
          const isReasonEv = (ev === "reasoning" || ev === "subagent_reasoning") && (typeof d.text === "string" || d.delta);
          const isTextEv = (ev === "text" || ev === "subagent_text") && (typeof d.text === "string" || d.delta);
          if (isReasonEv) {
            reply.reasoning = typeof d.text === "string" ? d.text : (reply.reasoning || "") + String(d.delta || "");
          }
          if (isTextEv) {
            reply.content = typeof d.text === "string" ? d.text : (reply.content === "…" ? "" : reply.content) + String(d.delta || "");
          }
          if (ev === "done" && d.text && reply.content === "…") reply.content = d.text;
          const dm = host.querySelector("#sa-direct-msgs");
          if (!dm) return;
          const lastIdx = st.subMessages.length - 1;
          const rKey = `sa-dir-r-${lastIdx}`;
          if (isReasonEv && !isTextEv) {
            const det = dm.querySelector(`details[data-sa-dir-key="${rKey}"]`);
            const body = det?.querySelector(".reasoning-body");
            const label = det?.querySelector("summary > span");
            if (det && body) {
              if (label) label.textContent = `🧠 Раздумья (${reply.reasoning.length})`;
              body.textContent = reply.reasoning;
              if (det.open) syncReasoningBodyScroll(body, st.directReasoningScroll, rKey);
              return;
            }
          }
          if (isTextEv && !isReasonEv) {
            const contentEl = dm.querySelector(`[data-sa-dir-content="${lastIdx}"]`);
            if (contentEl) {
              contentEl.innerHTML = renderMarkdown(reply.content || "");
              return;
            }
          }
          captureReasoningScroll(dm, st.directReasoningScroll, "data-sa-dir-key");
          const wasAtBottom = (dm.scrollHeight - dm.scrollTop - dm.clientHeight) <= 28;
          dm.innerHTML = st.subMessages.map((m, idx) => `
            <div class="card-sm">
              <b>${m.role === "user" ? "Вы" : "Субагент"}:</b>
              ${m.reasoning ? `<details class="reasoning-box mt-1" data-sa-dir-key="sa-dir-r-${idx}" ${idx === lastIdx && m.content === "…" ? "open" : ""}><summary class="reasoning-toggle"><span>🧠 Раздумья (${m.reasoning.length})</span></summary><div class="reasoning-body">${esc(m.reasoning)}</div></details>` : ""}
              <div class="mt-1" data-sa-dir-content="${idx}">${renderMarkdown(m.content || "")}</div>
            </div>
          `).join("");
          bindAndRestoreReasoningScroll(dm, st.directReasoningScroll, "data-sa-dir-key");
          if (wasAtBottom) dm.scrollTop = dm.scrollHeight;
        });
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        st.subStreaming = false;
        await refreshSubagents();
      }
    };
  }

  async function refreshAll(opts = {}) {
    apiJson("/api/ai/agent").then(renderAgentHealth).catch(() => {});
    if (st.streaming || st.subStreaming) return;
    if (st.subtab === "chat") {
      await refreshConvs({ background: Boolean(opts.background), syncActive: true });
      await refreshSandbox();
      if (!opts.background) await refreshRagList();
    } else if (st.subtab === "sandbox") {
      await Promise.all([refreshSandbox(), refreshTranscripts()]);
    } else if (st.subtab === "subagents") {
      const saPanel = root.querySelector("#ag-panel-subagents");
      const activeEl = document.activeElement;
      const userTyping = Boolean(
        opts.background &&
        saPanel &&
        activeEl &&
        saPanel.contains(activeEl) &&
        ["INPUT", "TEXTAREA", "SELECT"].includes(activeEl.tagName)
      );
      if (!userTyping) {
        await refreshSubagents();
      }
    } else if (st.subtab === "config" && !opts.background) {
      await loadRagAndGithub();
    }
  }

  subscribeAppEvents(() => {
    refreshAll({ background: true });
  });

  refreshConvs();
  refreshSandbox();
  renderAgentMessages();
  loadSavedAgentSettings();
  loadRagAndGithub();
  apiJson("/api/ai/agent").then(renderAgentHealth).catch(() => {});

  return { refresh: refreshAll, addFiles: addAgentFiles };
}
