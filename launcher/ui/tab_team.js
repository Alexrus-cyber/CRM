import {
  apiFetch,
  apiJson,
  confirmDialog,
  esc,
  formatBytes,
  promptDialog,
  saveHarnessStatePatch,
  showToast,
  subscribeAppEvents,
  withHtQuery,
} from "/app.js";

const ROLES = [
  ["admin", "Администратор"],
  ["developer", "Разработчик"],
  ["manager", "Менеджер"],
  ["consultant", "Консультант"],
  ["user", "Сотрудник"],
];

function timeLabel(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
}

function imageMime(mime) {
  return /^image\/(png|jpe?g|gif|webp|avif|bmp)$/i.test(String(mime || ""));
}

function initials(name) {
  return String(name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]?.toUpperCase() || "").join("");
}

function avatar(user, size = 34) {
  const rawUrl = String(user?.avatarUrl || "");
  const url = rawUrl.startsWith("/api/avatars/")
    ? withHtQuery(rawUrl)
    : (/^https?:\/\//i.test(rawUrl) || /^data:image\/(png|jpe?g|webp);base64,/i.test(rawUrl) ? rawUrl : "");
  return url
    ? `<img class="team-avatar" src="${esc(url)}" alt="" width="${size}" height="${size}" loading="lazy" />`
    : `<span class="team-avatar team-avatar-fallback" style="--avatar-color:${esc(user?.avatarColor || "#7c5cff")};width:${size}px;height:${size}px">${esc(initials(user?.name))}</span>`;
}

function modal(markup, bind) {
  const host = document.getElementById("modal-container") || document.body;
  const wrapper = document.createElement("div");
  wrapper.className = "team-modal-host";
  wrapper.innerHTML = markup;
  const backdrop = wrapper.querySelector(".modal-backdrop") || wrapper;
  const close = () => wrapper.remove();
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) close();
  });
  wrapper.querySelectorAll("[data-close-modal]").forEach((button) => button.addEventListener("click", close));
  host.appendChild(wrapper);
  bind?.(wrapper, close);
  return { element: wrapper, close };
}

function desktopNotificationUi(ctx) {
  const runtimeState = ctx.getState?.() || {};
  const nativeAvailable = Boolean(runtimeState.nativeNotificationsAvailable);
  const nativeEnabled = Boolean(runtimeState.harnessState?.desktopNotificationsEnabled);
  if (nativeAvailable) {
    return {
      permission: nativeEnabled ? "granted" : "default",
      label: nativeEnabled ? "✓ Системные уведомления включены" : "♧ Включить системные уведомления",
      title: nativeEnabled
        ? "Нажмите, чтобы отключить системные уведомления Windows"
        : "Нажмите, чтобы разрешить CRM показывать системные уведомления Windows",
      native: true,
      enabled: nativeEnabled,
    };
  }

  const runtimeUnsupported = Boolean(ctx.isDesktopNotificationsUnsupported?.());
  const supported = !runtimeUnsupported && typeof Notification !== "undefined" && typeof Notification.requestPermission === "function";
  const permission = supported ? Notification.permission : "unavailable";
  const label = permission === "granted"
    ? "✓ Уведомления включены"
    : permission === "denied"
      ? "↗ Как включить уведомления"
      : permission === "unavailable"
        ? "Только уведомления в приложении"
        : "♧ Запросить разрешение";
  const title = permission === "unavailable"
    ? "Эта оконная оболочка не поддерживает системные уведомления. Непрочитанные сообщения отмечаются счётчиками, а при открытом окне показываются всплывающие уведомления."
    : permission === "denied"
      ? "Уведомления заблокированы. Нажмите, чтобы увидеть, как разрешить их вручную."
      : "Нажмите, чтобы запросить разрешение на системные уведомления о сообщениях и задачах";
  return { permission, label, title, native: false, enabled: permission === "granted" };
}

export function mountTeamTab(root, ctx) {
  const boot = ctx.getState();
  const bootUser = boot.profile?.user || {};
  const state = {
    me: { id: Number(bootUser.id) || 0, role: bootUser.role || "user" },
    users: [],
    canCreate: false,
    metadataWarnings: [],
    rooms: [],
    bots: [],
    generalBotIds: [],
    unread: {},
    roomUnread: {},
    replyingBots: new Map(),
    target: { type: "general", id: 0 },
    messages: [],
    lastId: 0,
    hasOlder: false,
    context: null,
    peerReadId: 0,
    generalReaders: [],
    roomReaders: [],
    loading: false,
    loadingOlder: false,
    loadingKey: "",
    messageLoadSeq: 0,
    messageLoadAbort: null,
    pendingMessageLoad: null,
    aroundRequestSeq: 0,
    loadingAround: false,
    sending: false,
    query: "",
    results: [],
    searching: false,
    searchTimer: null,
    filter: "",
    draft: "",
    draftRevision: 0,
    pendingFile: null,
    pendingFilePreviewUrl: "",
    deletingMessageIds: new Set(),
    messageScrollTop: 0,
    messageStickToBottom: true,
    navScrollTops: { people: 0, bots: 0 },
    eventCleanup: null,
    destroyed: false,
  };

  const targetKey = (target = state.target) => `${target.type}:${target.id}`;

  function releasePendingFilePreview() {
    if (state.pendingFilePreviewUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try { URL.revokeObjectURL(state.pendingFilePreviewUrl); } catch { /* старый WebView */ }
    }
    state.pendingFilePreviewUrl = "";
  }

  function setPendingFile(file) {
    const nextFile = file || null;
    if (state.pendingFile === nextFile) return;
    releasePendingFilePreview();
    state.pendingFile = nextFile;
    if (nextFile && imageMime(nextFile.type) && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      try { state.pendingFilePreviewUrl = URL.createObjectURL(nextFile); } catch { /* показываем значок файла без миниатюры */ }
    }
  }

  function pendingFileMarkup() {
    const file = state.pendingFile;
    if (!file) return "";
    const preview = imageMime(file.type) && state.pendingFilePreviewUrl
      ? `<img class="team-pending-file-thumb" src="${esc(state.pendingFilePreviewUrl)}" alt="" />`
      : `<span class="team-pending-file-icon" aria-hidden="true">📎</span>`;
    return `<div class="team-pending-file-card" role="group" aria-label="Файл для отправки">
      ${preview}
      <span class="team-pending-file-info"><b title="${esc(file.name || "файл")}">${esc(file.name || "файл")}</b><small>${esc(formatBytes(file.size))} · готов к отправке</small></span>
      <button type="button" class="team-pending-file-remove" data-remove-pending-file title="Убрать вложение" aria-label="Убрать вложение">×</button>
    </div>`;
  }

  function renderPendingFilePreview() {
    const host = root.querySelector("#team-file-preview");
    if (!host) return;
    host.innerHTML = pendingFileMarkup();
    host.hidden = !state.pendingFile;
    const remove = host.querySelector("[data-remove-pending-file]");
    if (remove) remove.onclick = () => {
      const fileInput = root.querySelector("#team-file-input");
      if (fileInput) fileInput.value = "";
      setPendingFile(null);
      renderPendingFilePreview();
    };
  }

  const metadataViewSignature = () => JSON.stringify({
    me: state.me,
    users: state.users,
    canCreate: state.canCreate,
    rooms: state.rooms,
    bots: state.bots,
    generalBotIds: state.generalBotIds,
    canConfigureBots: state.canConfigureBots,
    metadataWarnings: state.metadataWarnings,
  });
  const currentRoom = () => state.rooms.find((room) => room.id === state.target.id) || null;
  const currentPeer = () => [...state.users, ...state.bots.map((bot) => ({
    id: bot.userId, name: bot.name, position: bot.position, role: "bot", isBot: true,
    avatarColor: bot.avatarColor, avatarUrl: bot.avatarUrl, email: "", bio: bot.bio,
  }))].find((user) => user.id === state.target.id) || null;
  const currentBot = () => state.bots.find((bot) => bot.userId === state.target.id) || null;
  const activeChatBots = () => {
    if (state.target.type === "general") {
      return state.bots.filter((bot) => bot.isActive && state.generalBotIds.includes(bot.userId));
    }
    if (state.target.type === "room") {
      const members = new Set((currentRoom()?.members || []).map((member) => Number(member.userId) || 0));
      return state.bots.filter((bot) => bot.isActive && members.has(bot.userId));
    }
    return [];
  };

  function title() {
    if (state.target.type === "room") return currentRoom()?.name || "Групповой чат";
    if (state.target.type === "peer") return currentPeer()?.name || "Личная переписка";
    return "Общий чат";
  }

  function targetQuery(extra = {}) {
    const params = new URLSearchParams();
    if (state.target.type === "room") params.set("room", String(state.target.id));
    else params.set("peer", state.target.type === "peer" ? String(state.target.id) : "0");
    for (const [key, value] of Object.entries(extra)) params.set(key, String(value));
    return `/api/chat?${params.toString()}`;
  }

  function clearComposerForConversationSwitch() {
    state.aroundRequestSeq += 1;
    const input = root.querySelector("#team-message-input");
    const fileInput = root.querySelector("#team-file-input");
    if (input) input.value = "";
    if (fileInput) fileInput.value = "";
    state.draft = "";
    state.draftRevision += 1;
    setPendingFile(null);
  }

  function selectConversation(next) {
    if (targetKey(next) === targetKey()) return Promise.resolve();
    clearComposerForConversationSwitch();
    state.target = next;
    state.messages = [];
    state.lastId = 0;
    state.hasOlder = false;
    state.context = null;
    state.peerReadId = 0;
    state.generalReaders = [];
    state.roomReaders = [];
    state.query = "";
    state.results = [];
    state.searching = false;
    state.loadingAround = false;
    state.loadingOlder = false;
    state.pendingMessageLoad = null;
    const request = loadMessages({ full: true });
    render();
    return request;
  }

  async function refreshMetadata() {
    const beforeRenderSignature = metadataViewSignature();
    let targetReset = false;
    try {
      const results = await Promise.allSettled([
        apiJson("/api/launcher/team"),
        apiJson("/api/chat/rooms"),
        apiJson("/api/chat/bots"),
        apiJson("/api/chat/state"),
      ]);
      const [teamResult, roomsResult, botsResult, chatStateResult] = results;
      const warnings = [];
      const warningFor = (result, missingRoute, unavailable) => {
        if (result.status === "fulfilled") return false;
        warnings.push(result.reason?.status === 404 ? missingRoute : unavailable);
        return true;
      };
      const teamUnavailable = warningFor(
        teamResult,
        "Каталог сотрудников не найден на сервере CRM — отображается только ваш профиль.",
        "Каталог сотрудников временно недоступен — отображается только ваш профиль.",
      );
      const roomsUnavailable = warningFor(
        roomsResult,
        "Список групповых чатов не найден на сервере CRM.",
        "Не удалось обновить список групповых чатов.",
      );
      const botsUnavailable = warningFor(
        botsResult,
        "Список ИИ-ботов не найден на сервере CRM.",
        "Не удалось обновить список ИИ-ботов.",
      );
      warningFor(
        chatStateResult,
        "Состояние и счётчики непрочитанных сообщений не найдены на сервере CRM.",
        "Не удалось обновить состояние чатов и счётчики непрочитанных сообщений.",
      );

      if (!teamUnavailable) {
        const team = teamResult.value || {};
        state.users = Array.isArray(team.users) ? team.users : [];
        state.me = team.me || state.me;
        state.canCreate = Boolean(team.canCreate);
      } else {
        const me = boot.profile?.user;
        state.users = me?.id ? [me] : [];
        if (me?.id) state.me = { ...state.me, ...me };
        state.canCreate = false;
      }
      if (!roomsUnavailable) {
        const rooms = roomsResult.value || {};
        state.rooms = Array.isArray(rooms.rooms) ? rooms.rooms : [];
        state.generalBotIds = Array.isArray(rooms.generalBotIds) ? rooms.generalBotIds : [];
      }
      if (!botsUnavailable) {
        const bots = botsResult.value || {};
        state.bots = Array.isArray(bots.bots) ? bots.bots : [];
        state.canConfigureBots = Boolean(bots.canConfigure);
      } else {
        state.canConfigureBots = false;
      }
      if (chatStateResult.status === "fulfilled") {
        const chatState = chatStateResult.value || {};
        state.unread = chatState.unread || {};
        state.roomUnread = chatState.roomUnread || {};
      }
      state.metadataWarnings = warnings;

      if (state.target.type === "room" && !state.rooms.some((room) => room.id === state.target.id)) {
        clearComposerForConversationSwitch();
        state.target = { type: "general", id: 0 };
        state.messages = [];
        state.lastId = 0;
        state.hasOlder = false;
        state.context = null;
        state.peerReadId = 0;
        state.generalReaders = [];
        state.roomReaders = [];
        targetReset = true;
      }
      if (targetReset || beforeRenderSignature !== metadataViewSignature()) render();
      else updateUnreadBadges();
      if (targetReset) void loadMessages({ full: true });
    } catch (err) {
      showToast(err.message || "Не удалось загрузить команду и чаты", "error");
      if (!state.users.length && boot.profile?.user?.id) state.users = [boot.profile.user];
      state.metadataWarnings = ["Не удалось обновить данные команды и чатов. Можно повторить загрузку."];
      render();
    }
  }

  async function markRead(id = state.lastId, target = { ...state.target }) {
    if (!id) return;
    const key = targetKey(target);
    const payload = target.type === "room"
      ? { room: target.id, id }
      : { peer: target.type === "peer" ? target.id : 0, id };
    try {
      await apiJson("/api/chat/read", { method: "POST", body: JSON.stringify(payload) });
      if (targetKey() !== key) return;
      if (target.type === "room") delete state.roomUnread[String(target.id)];
      else delete state.unread[String(target.type === "peer" ? target.id : 0)];
      updateUnreadBadges();
    } catch {
      /* следующая загрузка повторит отметку */
    }
  }

  async function loadMessages({ full = true, before = 0, preserveScroll = false } = {}) {
    if (state.destroyed) return;
    if (state.loadingAround) {
      state.aroundRequestSeq += 1;
      state.loadingAround = false;
    }
    const key = targetKey();
    const options = { full, before, preserveScroll };
    if (state.loading && state.loadingKey === key) {
      // SSE/poll updates can arrive while a fetch is in flight. Coalesce one refresh
      // instead of dropping the only event that could have delivered a new message.
      if (!before) {
        const pending = state.pendingMessageLoad;
        state.pendingMessageLoad = {
          key,
          options: {
            full: Boolean(full || pending?.options.full),
            before: 0,
            preserveScroll: Boolean(preserveScroll && (pending?.options.preserveScroll ?? true)),
          },
        };
      }
      return;
    }
    if (state.loading && state.loadingKey !== key) {
      // A conversation switch supersedes the old request; its finally block must not
      // clear the loading state or overwrite messages for the new target.
      state.messageLoadAbort?.abort();
      state.pendingMessageLoad = null;
    }
    const requestId = ++state.messageLoadSeq;
    const controller = new AbortController();
    state.messageLoadAbort = controller;
    state.loadingKey = key;
    state.loading = true;
    state.loadingOlder = Boolean(before);
    try {
      const after = full ? 0 : state.lastId;
      const params = before ? { before, limit: 30 } : { after, limit: 30 };
      const data = await apiJson(targetQuery(params), { signal: controller.signal });
      if (requestId !== state.messageLoadSeq || key !== targetKey()) return;
      state.peerReadId = Number(data.peerReadId) || 0;
      state.generalReaders = Array.isArray(data.generalReaders) ? data.generalReaders : [];
      state.roomReaders = Array.isArray(data.roomReaders) ? data.roomReaders : [];
      if (before) {
        const rows = Array.isArray(data.messages) ? data.messages : [];
        state.messages = [...rows, ...state.messages];
        state.hasOlder = Boolean(data.hasOlder);
      } else if (full) {
        state.messages = Array.isArray(data.messages) ? data.messages : [];
        state.hasOlder = Boolean(data.hasOlder);
        state.context = null;
      } else if (Array.isArray(data.messages) && data.messages.length) {
        const known = new Set(state.messages.map((message) => message.id));
        state.messages = [...state.messages, ...data.messages.filter((message) => !known.has(message.id))];
      }
      state.lastId = state.messages.reduce((max, message) => Math.max(max, Number(message.id) || 0), 0);
      // Capture scroll immediately before the DOM update, not before the network request:
      // users may scroll while a poll/SSE refresh is in flight.
      const previousContainer = root.querySelector("#team-messages");
      const oldHeight = previousContainer?.scrollHeight || 0;
      const oldTop = previousContainer?.scrollTop || 0;
      const oldClientHeight = previousContainer?.clientHeight || 0;
      renderMessages();
      const nextContainer = root.querySelector("#team-messages");
      if (nextContainer) {
        if (before) nextContainer.scrollTop = nextContainer.scrollHeight - oldHeight + oldTop;
        else if (!preserveScroll || oldHeight - oldTop - oldClientHeight < 80) nextContainer.scrollTop = nextContainer.scrollHeight;
        else nextContainer.scrollTop = oldTop;
      }
      if (state.lastId) void markRead(state.lastId);
    } catch (err) {
      if (err?.name !== "AbortError" && key === targetKey() && !preserveScroll) {
        showToast(err.message || "Не удалось загрузить сообщения", "error");
      }
    } finally {
      if (requestId !== state.messageLoadSeq) return;
      state.loading = false;
      state.loadingOlder = false;
      state.loadingKey = "";
      state.messageLoadAbort = null;
      const older = root.querySelector("#team-load-older");
      if (older) older.disabled = false;
      renderMessages();
      const pending = state.pendingMessageLoad;
      state.pendingMessageLoad = null;
      if (pending?.key === targetKey() && !state.destroyed) {
        void loadMessages(pending.options);
      }
    }
  }

  function renderMessages() {
    const host = root.querySelector("#team-messages");
    if (!host) return;
    const isMember = currentRoom()?.isMember !== false;
    const room = currentRoom();
    const joinNotice = room?.kind === "shared" && !isMember
      ? `<div class="team-room-notice"><span>Это открытый общий чат команды — можно читать и сразу писать или присоединиться.</span><button type="button" class="btn btn-xs btn-primary" id="team-join-room">Присоединиться</button></div>`
      : "";
    const contextNotice = state.context
      ? `<div class="team-context-notice"><span>Показан фрагмент переписки${state.context.hasNewer ? " — есть более новые сообщения" : ""}</span><button type="button" class="btn btn-xs" id="team-back-latest">К последним</button></div>`
      : "";
    const messages = state.messages.map((message) => {
      const mine = Number(message.senderId) === state.me.id;
      const deleting = state.deletingMessageIds.has(Number(message.id));
      const file = message.attachment;
      const attachment = file
        ? imageMime(file.mime)
          ? `<a class="team-attachment-image" href="${esc(withHtQuery(`/api/chat/attachment/${file.id}`))}" target="_blank" rel="noreferrer"><img src="${esc(withHtQuery(`/api/chat/attachment/${file.id}`))}" alt="${esc(file.name)}" loading="lazy" /></a>`
          : `<a class="team-attachment" href="${esc(withHtQuery(`/api/chat/attachment/${file.id}`))}" target="_blank" rel="noreferrer"><span>📎</span><span class="team-attachment-name">${esc(file.name)}</span><small>${esc(formatBytes(file.size))}</small></a>`
        : "";
      const sender = state.target.type === "peer" ? "" : `<div class="team-message-sender">${esc(message.senderName || "Участник")}${message.senderIsBot ? " · бот" : ""}</div>`;
      const readers = state.target.type === "room" ? state.roomReaders : state.target.type === "general" ? state.generalReaders : [];
      const readCount = readers.filter((reader) => Number(reader.lastReadId) >= Number(message.id)).length;
      const receipt = mine
        ? state.target.type === "peer"
          ? `<span title="${Number(message.id) <= state.peerReadId ? "Прочитано" : "Отправлено"}">${Number(message.id) <= state.peerReadId ? "✓✓" : "✓"}</span>`
          : readCount > 0 ? `<span title="Прочитали: ${readCount}">✓✓ ${readCount}</span>` : ""
        : "";
      return `<article class="team-message ${mine ? "mine" : ""}" data-message-id="${Number(message.id) || 0}">
        ${!mine ? avatar({ name: message.senderName, avatarColor: message.senderColor, avatarUrl: message.senderAvatar }, 30) : ""}
        <div class="team-bubble">${sender}${message.content ? `<div class="team-message-text">${esc(message.content)}</div>` : ""}${attachment}<div class="team-message-meta"><span>${esc(timeLabel(message.createdAt))}</span>${receipt}${mine ? `<button type="button" class="team-message-delete" data-delete-team-message="${Number(message.id) || 0}" title="Удалить сообщение" aria-label="Удалить сообщение" ${deleting ? "disabled" : ""}>${deleting ? "Удаляем…" : "Удалить"}</button>` : ""}</div></div>
      </article>`;
    }).join("");
    const emptyState = state.loading
      ? `<div class="team-empty-messages"><span class="spinner"></span> Загружаем сообщения…</div>`
      : `<div class="team-empty-messages">Сообщений пока нет. Напишите первым!</div>`;
    host.innerHTML = `${joinNotice}${contextNotice}${state.hasOlder && !state.context ? `<div class="team-load-older"><button id="team-load-older" class="btn btn-xs" ${state.loadingOlder ? "disabled" : ""}>${state.loadingOlder ? "Загружаем…" : "↑ Более ранние сообщения"}</button></div>` : ""}${messages || emptyState}`;
    host.querySelectorAll("[data-delete-team-message]").forEach((button) => {
      button.onclick = () => {
        const messageId = Number(button.getAttribute("data-delete-team-message")) || 0;
        void deleteMessage(messageId, button);
      };
    });
    const olderButton = host.querySelector("#team-load-older");
    if (olderButton) olderButton.onclick = () => {
      const firstId = Number(state.messages[0]?.id || 0);
      if (firstId) void loadMessages({ before: firstId, preserveScroll: true });
    };
    const backLatest = host.querySelector("#team-back-latest");
    if (backLatest) backLatest.onclick = () => {
      state.context = null;
      state.hasOlder = false;
      void loadMessages({ full: true });
    };
    const joinButton = host.querySelector("#team-join-room");
    if (joinButton) joinButton.onclick = async () => {
      try {
        await apiJson(`/api/chat/rooms/${state.target.id}`, { method: "PATCH", body: JSON.stringify({ action: "join" }) });
        await refreshMetadata();
        await loadMessages({ full: true });
      } catch (err) { showToast(err.message, "error"); }
    };
  }

  function updateUnreadBadges() {
    root.querySelectorAll("[data-unread-key]").forEach((badge) => {
      const key = badge.getAttribute("data-unread-key") || "";
      const value = key.startsWith("room:") ? state.roomUnread[key.slice(5)] : state.unread[key.slice(5)];
      badge.textContent = Number(value) > 0 ? String(value) : "";
      badge.hidden = !(Number(value) > 0);
    });
  }

  function updateNotificationButton() {
    const button = root.querySelector("#team-notification-permission");
    if (!button) return;
    const ui = desktopNotificationUi(ctx);
    button.textContent = ui.label;
    button.title = ui.title;
  }

  function updateBotTypingIndicator() {
    const indicator = root.querySelector("#team-bot-typing");
    if (!indicator) return;
    const currentConversation = targetKey();
    const names = [...new Set(
      [...state.replyingBots.values()]
        .filter((request) => request.conversationKey === currentConversation)
        .map((request) => state.bots.find((bot) => bot.userId === request.botUserId)?.name || "Модель-бот"),
    )];
    indicator.hidden = names.length === 0;
    indicator.innerHTML = names.length
      ? `<span class="team-bot-typing-dot"></span><span>${esc(names.join(", "))} печатает…</span>`
      : "";
  }

  function render() {
    const oldMessages = root.querySelector("#team-messages");
    const oldInput = root.querySelector("#team-message-input");
    const focusedElement = document.activeElement;
    let focusSnapshot = null;
    if (
      focusedElement &&
      root.contains(focusedElement) &&
      focusedElement.id &&
      (focusedElement.tagName === "TEXTAREA" || (focusedElement.tagName === "INPUT" && focusedElement.type !== "file"))
    ) {
      let selectionStart = null;
      let selectionEnd = null;
      let selectionDirection = "none";
      try {
        selectionStart = focusedElement.selectionStart;
        selectionEnd = focusedElement.selectionEnd;
        selectionDirection = focusedElement.selectionDirection || "none";
      } catch { /* некоторые типы input не поддерживают выделение текста */ }
      focusSnapshot = {
        id: focusedElement.id,
        selectionStart,
        selectionEnd,
        selectionDirection,
        scrollTop: focusedElement.scrollTop,
      };
    }
    root.querySelectorAll("[data-team-scroll-key]").forEach((element) => {
      const key = element.getAttribute("data-team-scroll-key");
      if (key) state.navScrollTops[key] = element.scrollTop;
    });
    if (oldInput) state.draft = oldInput.value;
    if (oldMessages) {
      state.messageScrollTop = oldMessages.scrollTop;
      state.messageStickToBottom = oldMessages.scrollHeight - oldMessages.scrollTop - oldMessages.clientHeight < 80;
    }
    const oldFile = root.querySelector("#team-file-input")?.files?.[0];
    if (oldFile) setPendingFile(oldFile);
    const filter = state.filter.trim().toLowerCase();
    const members = state.users.filter((user) => user.id !== state.me.id && (!filter || [user.name, user.email, user.position].some((v) => String(v || "").toLowerCase().includes(filter))));
    const bots = state.bots.filter((bot) => !filter || [bot.name, bot.model, bot.position].some((v) => String(v || "").toLowerCase().includes(filter)));
    const filteredRooms = state.rooms.filter((item) => !filter || [item.name, item.description].some((value) => String(value || "").toLowerCase().includes(filter)));
    const room = currentRoom();
    const peer = currentPeer();
    const bot = currentBot();
    const canDeleteCurrentRoom = state.target.type === "room" && (room?.createdBy === state.me.id || state.me.role === "super_admin");
    const selectedLabel = state.target.type === "room"
      ? `${room?.members?.length || 0} участников${room?.kind === "shared" ? " · общий чат" : " · группа"}`
      : state.target.type === "peer"
        ? (bot ? `${bot.position || "ИИ-модель"}${bot.model ? ` · ${bot.model}` : ""}` : `${peer?.position || peer?.email || "Сотрудник"}`)
        : `${state.users.length} участников${state.generalBotIds.length ? ` · ботов: ${state.generalBotIds.length}` : ""}`;
    const activeGeneral = state.target.type === "general";
    const chats = filteredRooms.map((item) => `
      <button type="button" class="team-nav-item ${state.target.type === "room" && state.target.id === item.id ? "active" : ""}" data-select-type="room" data-select-id="${item.id}">
        <span class="team-nav-icon">${item.kind === "shared" ? "#" : "◈"}</span><span class="team-nav-text"><b>${esc(item.name)}</b><small>${esc(item.kind === "shared" ? "Общий чат" : "Группа")}</small></span>
        <span class="team-unread" data-unread-key="room:${item.id}" hidden></span>
      </button>`).join("");
    const memberRows = members.map((user) => `
      <button type="button" class="team-nav-item ${state.target.type === "peer" && state.target.id === user.id ? "active" : ""}" data-select-type="peer" data-select-id="${user.id}">
        ${avatar(user, 32)}<span class="team-nav-text"><b>${esc(user.name)}</b><small>${esc(user.position || user.email)}</small></span>
        <span class="team-unread" data-unread-key="peer:${user.id}" hidden></span>
      </button>`).join("");
    const botRows = bots.map((item) => `
      <button type="button" class="team-nav-item ${state.target.type === "peer" && state.target.id === item.userId ? "active" : ""}" data-select-type="peer" data-select-id="${item.userId}">
        <span class="team-avatar team-avatar-bot">✦</span><span class="team-nav-text"><b>${esc(item.name)}</b><small>${esc(item.model || item.position || "ИИ-модель")}</small></span>
        <span class="team-unread" data-unread-key="peer:${item.userId}" hidden></span>
      </button>`).join("");
    const canManageCurrent = activeGeneral || (state.target.type === "room" && Boolean(room));
    const isSharedNotMember = room?.kind === "shared" && !room.isMember;
    const composerDisabled = Boolean(room && !room.isMember && room.kind !== "shared");
    const sendDisabled = composerDisabled || state.sending;
    const notificationUi = desktopNotificationUi(ctx);
    const inChatBots = activeChatBots();

    root.innerHTML = `
      <section class="team-app">
        <header class="team-topbar">
          <div><div class="team-eyebrow">КОМАНДА CRM</div><h2>Команда и чат</h2><p>Личные сообщения, открытый общий чат, группы и ИИ-боты</p></div>
          <div class="team-top-actions">
            <button type="button" id="team-notification-permission" class="btn btn-sm" title="${esc(notificationUi.title)}">${esc(notificationUi.label)}</button>
            <button type="button" id="team-create-room" class="btn btn-sm btn-primary">＋ Новый чат</button>
            ${state.canCreate ? `<button type="button" id="team-create-user" class="btn btn-sm">＋ Участник</button>` : ""}
            ${state.canConfigureBots ? `<button type="button" id="team-create-bot" class="btn btn-sm">＋ ИИ-бот</button>` : ""}
          </div>
        </header>
        ${state.metadataWarnings.length ? `<div class="team-data-warning" role="status"><b>Часть данных недоступна:</b><ul>${state.metadataWarnings.map((warning) => `<li>${esc(warning)}</li>`).join("")}</ul><button type="button" id="team-retry" class="btn btn-xs">↻ Повторить</button></div>` : ""}
        <div class="team-workspace">
          <aside class="team-sidebar">
            <div class="team-search"><span>⌕</span><input id="team-filter" class="input input-sm" placeholder="Поиск людей и чатов…" value="${esc(state.filter)}" /><button id="team-filter-clear" type="button" title="Очистить">×</button></div>
            <div class="team-nav-section">
              <div class="team-section-title"><span>ЧАТЫ</span><span>${filteredRooms.length + 1}</span></div>
              <button type="button" class="team-nav-item ${activeGeneral ? "active" : ""}" data-select-type="general" data-select-id="0"><span class="team-nav-icon general-icon">#</span><span class="team-nav-text"><b>Общий чат</b><small>Вся команда</small></span><span class="team-unread" data-unread-key="peer:0" hidden></span></button>
              ${chats || `<div class="team-nav-empty">${filter ? "Совпадений нет" : "Групповых чатов пока нет"}</div>`}
            </div>
            <div class="team-nav-section team-nav-section-people">
              <div class="team-section-title"><span>ЛЮДИ</span><span>${members.length}</span></div>
              <div class="team-nav-list" data-team-scroll-key="people">${memberRows || `<div class="team-nav-empty">Совпадений нет</div>`}</div>
            </div>
            ${state.bots.length ? `<div class="team-nav-section team-nav-section-bots"><div class="team-section-title"><span>ИИ-БОТЫ</span><span>${bots.length}</span></div><div class="team-nav-list" data-team-scroll-key="bots">${botRows || `<div class="team-nav-empty">Совпадений нет</div>`}</div></div>` : ""}
            <div class="team-sidebar-foot">${state.me.role === "super_admin" ? "Главный администратор" : "Права чата проверяются CRM"}</div>
          </aside>
          <main class="team-chat-pane">
            <div class="team-chat-header">
              <div class="team-chat-heading"><span class="team-chat-symbol">${state.target.type === "room" ? (room?.kind === "shared" ? "#" : "◈") : state.target.type === "peer" ? "↗" : "#"}</span><div class="team-chat-title"><h3>${esc(title())}${bot ? `<span class="team-bot-label">БОТ</span>` : ""}</h3><p>${esc(selectedLabel)}</p></div></div>
              <div class="team-chat-actions">
                ${canManageCurrent ? `<button type="button" id="team-manage" class="btn btn-sm">${activeGeneral ? "Управление ботами" : "Участники и настройки"}</button>` : ""}
                ${canDeleteCurrentRoom ? `<button type="button" id="team-delete-room" class="btn btn-sm btn-danger" title="Удалить чат">Удалить чат</button>` : ""}
                ${state.target.type === "room" && room?.isMember ? `<button type="button" id="team-leave-room" class="btn btn-sm" title="Выйти из группы">Выйти</button>` : ""}
                <button type="button" id="team-search-toggle" class="btn btn-sm" title="Поиск в переписке">⌕</button>
                ${state.canConfigureBots && bot ? `<button type="button" id="team-edit-bot" class="btn btn-sm" title="Настроить бота">⚙</button>` : ""}
              </div>
            </div>
            <div id="team-search-panel" class="team-search-panel" ${state.query ? "" : "hidden"}><input id="team-search-input" class="input input-sm" value="${esc(state.query)}" placeholder="Поиск сообщений в этом чате…" /><div id="team-search-results" class="team-search-results">${state.results.map((m) => `<button type="button" data-search-message="${m.id}"><b>${esc(m.senderName || "Участник")}</b><span>${esc(m.content || m.attachment?.name || "Вложение")}</span></button>`).join("")}</div></div>
            <div id="team-messages" class="team-messages">${state.loading && !state.messages.length ? `<div class="team-empty-messages"><span class="spinner"></span> Загружаем сообщения…</div>` : ""}</div>
            <div id="team-bot-typing" class="team-bot-typing" aria-live="polite" hidden></div>
            <form id="team-compose" class="team-compose">
              <input type="file" id="team-file-input" hidden />
              <button type="button" id="team-attach" class="btn team-attach-btn" title="Прикрепить файл">＋</button>
              <div class="team-compose-main">
                ${inChatBots.length ? `<div class="team-active-bots"><span class="team-active-bots-label">✦ Боты:</span>${inChatBots.map((item) => `<button type="button" class="team-active-bot" data-call-bot="${item.userId}" ${composerDisabled || state.sending ? "disabled" : ""} title="${esc(item.replyMode === "always" ? `${item.name} отвечает на каждое сообщение (нажмите, чтобы упомянуть)` : `Упомянуть @${item.name} или отправить ему вопрос`)}">@${esc(item.name)}</button>`).join("")}</div>` : ""}
                <textarea id="team-message-input" class="textarea" rows="2" placeholder="Написать в ${esc(title())}…" ${composerDisabled ? "disabled" : ""}></textarea>
                <div id="team-file-preview" class="team-file-preview-host" ${state.pendingFile ? "" : "hidden"}>${pendingFileMarkup()}</div>
                <div class="team-compose-meta"><span>Enter — отправить · Shift+Enter — новая строка · файл до ${state.me.role === "super_admin" ? "25" : "5"} МБ</span></div>
              </div>
              <button type="submit" id="team-send" class="btn btn-primary team-send-btn" ${sendDisabled ? "disabled" : ""}>${state.sending ? "Отправляем…" : "Отправить ↗"}</button>
            </form>
            ${isSharedNotMember ? `<div class="team-shared-hint">Вы можете читать и писать в открытом чате, даже не вступая в него.</div>` : ""}
          </main>
        </div>
      </section>`;

    renderMessages();
    updateBotTypingIndicator();
    root.querySelectorAll("[data-team-scroll-key]").forEach((element) => {
      const key = element.getAttribute("data-team-scroll-key");
      const scrollTop = key ? state.navScrollTops[key] : undefined;
      if (Number.isFinite(scrollTop)) element.scrollTop = scrollTop;
    });
    updateUnreadBadges();
    const messageInput = root.querySelector("#team-message-input");
    if (messageInput) messageInput.value = state.draft;
    renderPendingFilePreview();
    const messageHost = root.querySelector("#team-messages");
    if (messageHost && state.messages.length) {
      messageHost.scrollTop = state.messageStickToBottom ? messageHost.scrollHeight : state.messageScrollTop;
    }
    bind();
    if (focusSnapshot) {
      const nextFocusedElement = root.querySelector(`#${focusSnapshot.id}`);
      if (nextFocusedElement && root.contains(nextFocusedElement)) {
        try { nextFocusedElement.focus({ preventScroll: true }); } catch { nextFocusedElement.focus(); }
        if (focusSnapshot.selectionStart !== null && focusSnapshot.selectionEnd !== null) {
          try {
            nextFocusedElement.setSelectionRange(
              focusSnapshot.selectionStart,
              focusSnapshot.selectionEnd,
              focusSnapshot.selectionDirection,
            );
          } catch { /* control no longer supports text selection */ }
        }
        nextFocusedElement.scrollTop = focusSnapshot.scrollTop;
      }
    }
  }

  async function openAroundMessage(id) {
    if (!id) return;
    const key = targetKey();
    const requestId = ++state.aroundRequestSeq;
    state.messageLoadSeq += 1;
    state.messageLoadAbort?.abort();
    state.messageLoadAbort = null;
    state.loading = false;
    state.loadingOlder = false;
    state.loadingKey = "";
    state.pendingMessageLoad = null;
    state.loadingAround = true;
    try {
      const qs = new URLSearchParams({ around: String(id) });
      if (state.target.type === "room") qs.set("room", String(state.target.id));
      else qs.set("peer", state.target.type === "peer" ? String(state.target.id) : "0");
      const data = await apiJson(`/api/chat?${qs}`);
      if (key !== targetKey() || requestId !== state.aroundRequestSeq) return;
      state.messages = data.messages || [];
      state.lastId = state.messages.reduce((max, message) => Math.max(max, Number(message.id) || 0), 0);
      state.hasOlder = Boolean(data.context?.hasOlder);
      state.context = data.context || null;
      state.peerReadId = Number(data.peerReadId) || 0;
      state.generalReaders = Array.isArray(data.generalReaders) ? data.generalReaders : [];
      state.roomReaders = Array.isArray(data.roomReaders) ? data.roomReaders : [];
      state.messageStickToBottom = false;
      renderMessages();
      root.querySelector(`#team-messages [data-message-id="${id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    } catch (err) {
      if (key === targetKey() && requestId === state.aroundRequestSeq) showToast(err.message, "error");
    } finally {
      if (key === targetKey() && requestId === state.aroundRequestSeq) state.loadingAround = false;
    }
  }

  function renderSearchResults(host) {
    if (!host) return;
    host.innerHTML = state.results.map((message) => `<button type="button" data-search-message="${message.id}"><b>${esc(message.senderName || "Участник")}</b><span>${esc(message.content || message.attachment?.name || "Вложение")}</span><small>${esc(timeLabel(message.createdAt))}</small></button>`).join("") || (state.searching ? `<span class="muted">Ищем…</span>` : `<span class="muted">Совпадений нет</span>`);
    host.querySelectorAll("[data-search-message]").forEach((button) => {
      button.onclick = () => { void openAroundMessage(Number(button.getAttribute("data-search-message")) || 0); };
    });
  }

  function bind() {
    root.querySelector("#team-retry")?.addEventListener("click", () => { void refresh({ reason: "manual" }); });
    root.querySelectorAll("[data-select-type]").forEach((button) => {
      button.onclick = () => {
        const next = { type: button.dataset.selectType, id: Number(button.dataset.selectId) || 0 };
        void selectConversation(next);
      };
    });

    const filterInput = root.querySelector("#team-filter");
    filterInput.oninput = () => { state.filter = filterInput.value; render(); };
    root.querySelector("#team-filter-clear").onclick = () => { state.filter = ""; render(); root.querySelector("#team-filter")?.focus(); };
    root.querySelector("#team-create-room").onclick = openCreateRoom;
    root.querySelector("#team-create-user")?.addEventListener("click", openCreateUser);
    root.querySelector("#team-create-bot")?.addEventListener("click", () => openBotEditor(null));
    root.querySelectorAll("[data-call-bot]").forEach((button) => {
      button.onclick = () => askBotNow(Number(button.getAttribute("data-call-bot")) || 0);
    });
    root.querySelector("#team-manage")?.addEventListener("click", openManage);
    root.querySelector("#team-edit-bot")?.addEventListener("click", () => openBotEditor(currentBot()));
    root.querySelector("#team-delete-room")?.addEventListener("click", deleteCurrentRoom);
    root.querySelector("#team-leave-room")?.addEventListener("click", leaveCurrentRoom);
    root.querySelector("#team-search-toggle").onclick = () => {
      const panel = root.querySelector("#team-search-panel");
      panel.hidden = !panel.hidden;
      if (!panel.hidden) root.querySelector("#team-search-input")?.focus();
    };
    const searchInput = root.querySelector("#team-search-input");
    if (searchInput) {
      searchInput.oninput = () => {
        state.query = searchInput.value;
        clearTimeout(state.searchTimer);
        if (state.query.trim().length < 2) { state.results = []; renderSearchResults(root.querySelector("#team-search-results")); return; }
        state.searching = true;
        state.searchTimer = setTimeout(async () => {
          const key = targetKey();
          const query = state.query.trim();
          try {
            const params = new URLSearchParams({ q: query });
            if (state.target.type === "room") params.set("room", String(state.target.id));
            else params.set("peer", state.target.type === "peer" ? String(state.target.id) : "0");
            const result = await apiJson(`/api/chat/search?${params}`);
            if (key !== targetKey() || query !== state.query.trim()) return;
            state.results = result.results || [];
          } catch (err) { showToast(err.message, "error"); }
          state.searching = false;
          renderSearchResults(root.querySelector("#team-search-results"));
        }, 280);
      };
    }
    root.querySelectorAll("[data-search-message]").forEach((button) => {
      button.onclick = async () => {
        const id = Number(button.dataset.searchMessage) || 0;
        if (!id) return;
        try {
          const qs = new URLSearchParams({ around: String(id) });
          if (state.target.type === "room") qs.set("room", String(state.target.id));
          else qs.set("peer", state.target.type === "peer" ? String(state.target.id) : "0");
          const data = await apiJson(`/api/chat?${qs}`);
          state.messages = data.messages || [];
          state.lastId = state.messages.reduce((max, message) => Math.max(max, message.id), 0);
          state.hasOlder = Boolean(data.context?.hasOlder);
          renderMessages();
          root.querySelector(`#team-messages [data-message-id="${id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
        } catch (err) { showToast(err.message, "error"); }
      };
    });
    root.querySelector("#team-attach").onclick = () => root.querySelector("#team-file-input").click();
    const fileInput = root.querySelector("#team-file-input");
    fileInput.onchange = () => {
      const file = fileInput.files?.[0] || null;
      setPendingFile(file);
      renderPendingFilePreview();
    };
    const messageInput = root.querySelector("#team-message-input");
    messageInput.oninput = () => { state.draft = messageInput.value; state.draftRevision += 1; };
    const messagesHost = root.querySelector("#team-messages");
    messagesHost.onscroll = () => {
      state.messageScrollTop = messagesHost.scrollTop;
      state.messageStickToBottom = messagesHost.scrollHeight - messagesHost.scrollTop - messagesHost.clientHeight < 80;
    };
    const compose = root.querySelector("#team-compose");
    compose.onsubmit = (event) => { event.preventDefault(); void sendMessage(); };
    root.querySelector("#team-message-input").onkeydown = (event) => {
      if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void sendMessage(); }
    };
    root.querySelector("#team-notification-permission").onclick = async () => {
      const notificationUi = desktopNotificationUi(ctx);
      if (notificationUi.native) {
        const nextEnabled = !notificationUi.enabled;
        const consent = await confirmDialog({
          title: nextEnabled ? "Включить системные уведомления?" : "Отключить системные уведомления?",
          message: nextEnabled
            ? "Разрешить приложению CRM показывать системные уведомления о новых сообщениях и назначенных задачах, когда окно не в фокусе? Настройка сохранится на этом компьютере. Если Windows блокирует уведомления для приложения, разрешите их отдельно в системных настройках."
            : "Приложение перестанет отправлять системные уведомления о сообщениях и задачах. Счётчики непрочитанного и всплывающие сообщения в открытом окне продолжат работать.",
          confirmLabel: nextEnabled ? "Включить" : "Отключить",
          cancelLabel: "Не сейчас",
          danger: false,
        });
        if (!consent) return;
        const runtimeState = ctx.getState?.();
        const previousHarnessState = { ...(runtimeState?.harnessState || {}) };
        try {
          await saveHarnessStatePatch({ desktopNotificationsEnabled: nextEnabled });
          render();
          showToast(nextEnabled ? "Системные уведомления включены" : "Системные уведомления отключены", "ok");
        } catch (err) {
          if (runtimeState) runtimeState.harnessState = previousHarnessState;
          showToast(err.message || "Не удалось сохранить настройку уведомлений", "error");
        }
        return;
      }

      const currentPermission = notificationUi.permission;
      if (currentPermission === "unavailable") {
        showToast("Эта оболочка не поддерживает системные уведомления. Новые сообщения отмечаются счётчиками непрочитанного, а во время работы в окне показываются всплывающие уведомления.", "info");
        return;
      }
      if (Notification.permission === "granted") {
        showToast("Системные уведомления уже включены", "ok");
        return;
      }
      if (Notification.permission === "denied") {
        const checkAgain = await confirmDialog({
          title: "Системные уведомления заблокированы",
          message: "Браузер или операционная система ранее запретили уведомления. CRM не может снять этот запрет сама: откройте настройки разрешений сайта или приложения, включите уведомления и вернитесь сюда. Разрешить их можно только с вашего согласия.",
          confirmLabel: "Проверить разрешение",
          cancelLabel: "Не сейчас",
          danger: false,
        });
        if (!checkAgain) return;
        if (Notification.permission === "granted") {
          render();
          showToast("Системные уведомления включены", "ok");
        } else if (Notification.permission === "default") {
          try {
            const permission = await Notification.requestPermission();
            render();
            showToast(permission === "granted"
              ? "Системные уведомления включены"
              : "Разрешение не выдано. Его можно изменить в настройках браузера/операционной системы; счётчики непрочитанного продолжают работать.", permission === "granted" ? "ok" : "info");
          } catch (err) {
            ctx.markDesktopNotificationsUnsupported?.();
            updateNotificationButton();
            const detail = String(err?.message || "").trim();
            showToast(`Не удалось запросить системные уведомления${detail ? `: ${detail}.` : "."} Используйте счётчики непрочитанного и всплывающие сообщения в открытом окне.`, "info");
          }
        } else {
          showToast("Разрешение всё ещё заблокировано. Включите уведомления для приложения в настройках браузера/операционной системы; счётчики непрочитанного и всплывающие уведомления работают без них.", "info");
        }
        return;
      }
      try {
        const permission = await Notification.requestPermission();
        render();
        if (permission === "granted") {
          showToast("Системные уведомления включены", "ok");
        } else if (permission === "denied") {
          showToast("Разрешение заблокировано. Включите уведомления для приложения в настройках браузера/операционной системы; сообщения также отмечаются счётчиками непрочитанного.", "info");
        } else {
          showToast("Разрешение не выдано. Счётчики непрочитанного и всплывающие уведомления в открытом окне доступны без него.", "info");
        }
      } catch (err) {
        ctx.markDesktopNotificationsUnsupported?.();
        updateNotificationButton();
        const detail = String(err?.message || "").trim();
        showToast(`Оболочка не смогла запросить системные уведомления${detail ? `: ${detail}.` : "."} Используйте счётчики непрочитанного и всплывающие сообщения в открытом окне.`, "info");
      }
    };
  }

  function askBotNow(botUserId) {
    const bot = state.bots.find((item) => item.userId === botUserId && item.isActive);
    if (!bot || state.sending) return;
    const input = root.querySelector("#team-message-input");
    const text = input?.value.trim() || "";
    const file = root.querySelector("#team-file-input")?.files?.[0] || state.pendingFile || null;
    if (!text && !file) {
      const mention = `@${bot.name} `;
      if (input) {
        input.value = mention;
        state.draft = mention;
        state.draftRevision += 1;
        input.focus();
        try { input.setSelectionRange(mention.length, mention.length); } catch {}
      }
      return;
    }
    const hasMention = text.toLowerCase().includes(`@${bot.name.toLowerCase()}`);
    const content = text ? (hasMention ? text : `@${bot.name} ${text}`) : `@${bot.name}`;
    void sendMessage({ triggerBotId: bot.userId, contentOverride: content });
  }

  async function triggerBotReplies(botUserIds, target) {
    const uniqueBotIds = [...new Set((Array.isArray(botUserIds) ? botUserIds : []).map((id) => Number(id) || 0).filter((id) => id > 0))];
    const conversationKey = targetKey(target);
    for (const botUserId of uniqueBotIds) {
      const requestKey = `${conversationKey}:${botUserId}`;
      const pending = state.replyingBots.get(requestKey);
      state.replyingBots.set(requestKey, {
        botUserId,
        conversationKey,
        count: (pending?.count || 0) + 1,
      });
      updateBotTypingIndicator();
      try {
        await apiJson("/api/chat/bot-reply", {
          method: "POST",
          body: JSON.stringify({
            botUserId,
            peer: target.type === "peer" ? target.id : 0,
            room: target.type === "room" ? target.id : 0,
          }),
        });
      } catch (err) {
        showToast(err.message || "Модель-бот не смогла ответить", "error");
      } finally {
        const pending = state.replyingBots.get(requestKey);
        if (!pending || pending.count <= 1) state.replyingBots.delete(requestKey);
        else state.replyingBots.set(requestKey, { ...pending, count: pending.count - 1 });
        updateBotTypingIndicator();
      }
      if (targetKey() === conversationKey && !state.context && !state.destroyed) {
        await loadMessages({ full: true, preserveScroll: true });
      }
    }
  }

  async function deleteMessage(messageId, button) {
    const message = state.messages.find((item) => Number(item.id) === messageId);
    if (!message || Number(message.senderId) !== state.me.id || state.deletingMessageIds.has(messageId)) return;

    state.deletingMessageIds.add(messageId);
    if (button) { button.disabled = true; button.textContent = "Удаляем…"; }
    try {
      const confirmed = await confirmDialog({
        title: "Удалить сообщение?",
        message: "Сообщение и прикреплённый файл будут удалены без возможности восстановления.",
        confirmLabel: "Удалить",
        cancelLabel: "Оставить",
      });
      if (!confirmed) return;

      await apiJson("/api/chat", { method: "DELETE", body: JSON.stringify({ messageId }) });
      state.messages = state.messages.filter((item) => Number(item.id) !== messageId);
      state.results = state.results.filter((item) => Number(item.id) !== messageId);
      renderMessages();
      showToast("Сообщение удалено", "ok");
    } catch (err) {
      showToast(err.message || "Не удалось удалить сообщение", "error");
    } finally {
      state.deletingMessageIds.delete(messageId);
      const currentButton = root.querySelector(`[data-delete-team-message="${messageId}"]`);
      if (currentButton) { currentButton.disabled = false; currentButton.textContent = "Удалить"; }
    }
  }

  async function sendMessage({ triggerBotId = 0, contentOverride } = {}) {
    if (state.sending) return;
    const input = root.querySelector("#team-message-input");
    const fileInput = root.querySelector("#team-file-input");
    const draftAtSend = input?.value || "";
    const draftRevisionAtSend = state.draftRevision;
    const text = typeof contentOverride === "string" ? contentOverride.trim() : draftAtSend.trim();
    const file = fileInput?.files?.[0] || state.pendingFile || null;
    if (!text && !file) return;
    const maxBytes = state.me.role === "super_admin" ? 25 * 1024 * 1024 : 5 * 1024 * 1024;
    if (file && file.size > maxBytes) {
      showToast(`Файл больше допустимых ${state.me.role === "super_admin" ? "25" : "5"} МБ`, "error");
      return;
    }
    const target = { ...state.target };
    const conversationKey = targetKey(target);
    const form = new FormData();
    form.append(target.type === "room" ? "room" : "peer", String(target.type === "room" ? target.id : target.type === "peer" ? target.id : 0));
    form.append("content", text);
    if (triggerBotId > 0) form.append("triggerBotId", String(triggerBotId));
    if (file) form.append("file", file, file.name);
    state.sending = true;
    const sendButton = root.querySelector("#team-send");
    if (sendButton) { sendButton.disabled = true; sendButton.textContent = "Отправляем…"; }
    let triggeredBotIds = [];
    try {
      const response = await apiFetch("/api/chat", { method: "POST", body: form });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      const responseBotIds = Array.isArray(data.triggeredBotIds)
        ? [...new Set(data.triggeredBotIds.map((id) => Number(id) || 0).filter((id) => id > 0))]
        : [];
      triggeredBotIds = responseBotIds.length ? responseBotIds : (triggerBotId > 0 ? [triggerBotId] : []);
      if (targetKey() === conversationKey) {
        const currentInput = root.querySelector("#team-message-input");
        if (currentInput && currentInput.value === draftAtSend && state.draftRevision === draftRevisionAtSend) {
          currentInput.value = "";
          state.draft = "";
          state.draftRevision += 1;
          currentInput.focus();
        }
        const currentFileInput = root.querySelector("#team-file-input");
        const currentFile = currentFileInput?.files?.[0] || state.pendingFile || null;
        if (file && currentFile === file) {
          setPendingFile(null);
          if (currentFileInput) currentFileInput.value = "";
          renderPendingFilePreview();
        }
        await loadMessages({ full: true });
      }
      await refreshMetadata();
      if (triggeredBotIds.length) void triggerBotReplies(triggeredBotIds, target);
    } catch (err) {
      showToast(err.message || "Не удалось отправить сообщение", "error");
    } finally {
      state.sending = false;
      const button = root.querySelector("#team-send");
      const room = currentRoom();
      const disabledForAccess = Boolean(room && !room.isMember && room.kind !== "shared");
      if (button) { button.disabled = disabledForAccess; button.textContent = "Отправить ↗"; }
    }
  }

  function openCreateRoom() {
    const nonSelf = state.users.filter((user) => user.id !== state.me.id);
    const html = `<div class="modal-card team-modal-card" role="dialog" aria-modal="true"><div class="row-between"><h3 class="modal-title">Новый чат</h3><button type="button" class="btn btn-xs" data-close-modal>×</button></div>
      <label class="field-label mt-2">Название</label><input id="room-name" class="input" maxlength="100" placeholder="Например, Проект «Север»" />
      <label class="field-label mt-2">Описание</label><input id="room-description" class="input" maxlength="300" placeholder="Необязательно" />
      <label class="field-label mt-2">Тип чата</label><select id="room-kind" class="select"><option value="group">Закрытая группа — участники добавляются вручную</option><option value="shared">Общий чат — открыт всем сотрудникам</option></select>
      <div class="team-modal-list-label">Участники</div><div class="team-modal-check-list">${nonSelf.map((user) => `<label><input type="checkbox" name="room-member" value="${user.id}" /><span>${esc(user.name)}</span><small>${esc(user.position || user.email)}</small></label>`).join("") || `<div class="muted">Других участников пока нет</div>`}</div>
      ${state.bots.length ? `<div class="team-modal-list-label">ИИ-боты</div><div class="team-modal-check-list">${state.bots.map((bot) => `<label><input type="checkbox" name="room-bot" value="${bot.userId}" /><span>${esc(bot.name)}</span><small>${esc(bot.model || "ИИ-модель")}</small></label>`).join("")}</div>` : ""}
      <div id="room-create-error" class="team-modal-error" hidden></div><div class="modal-actions"><button type="button" class="btn btn-sm" data-close-modal>Отмена</button><button type="button" class="btn btn-sm btn-primary" id="room-create-submit">Создать чат</button></div></div>`;
    modal(`<div class="modal-backdrop team-modal-backdrop">${html}</div>`, (dialog, close) => {
      dialog.querySelector("#room-create-submit").onclick = async () => {
        const name = dialog.querySelector("#room-name").value.trim();
        const errorBox = dialog.querySelector("#room-create-error");
        if (!name) { errorBox.textContent = "Укажите название чата"; errorBox.hidden = false; return; }
        const memberIds = [...dialog.querySelectorAll("input[name=room-member]:checked")].map((e) => Number(e.value));
        const botIds = [...dialog.querySelectorAll("input[name=room-bot]:checked")].map((e) => Number(e.value));
        const button = dialog.querySelector("#room-create-submit");
        button.disabled = true;
        try {
          const result = await apiJson("/api/chat/rooms", { method: "POST", body: JSON.stringify({ name, description: dialog.querySelector("#room-description").value.trim(), kind: dialog.querySelector("#room-kind").value, memberIds, botIds }) });
          close();
          await refreshMetadata();
          if (result.room?.id) {
            await selectConversation({ type: "room", id: Number(result.room.id) });
          }
        } catch (err) {
          errorBox.textContent = err.message || "Не удалось создать чат";
          errorBox.hidden = false;
          button.disabled = false;
        }
      };
    });
  }

  function openCreateUser() {
    const creatable = state.me.role === "super_admin" ? ROLES : ROLES.filter(([role]) => role === "user" || role === "consultant");
    const form = `<div class="modal-card team-modal-card" role="dialog" aria-modal="true"><div class="row-between"><h3 class="modal-title">Новый участник</h3><button type="button" class="btn btn-xs" data-close-modal>×</button></div>
      <label class="field-label mt-2">Имя и фамилия *</label><input id="create-user-name" class="input" maxlength="120" placeholder="Иван Петров" />
      <div class="grid-2 mt-2"><div><label class="field-label">Email *</label><input id="create-user-email" type="email" class="input" maxlength="160" placeholder="ivan@company.ru" /></div><div><label class="field-label">Временный пароль *</label><input id="create-user-password" type="text" class="input" placeholder="Не менее 10 символов" /></div></div>
      <div class="grid-2 mt-2"><div><label class="field-label">Роль</label><select id="create-user-role" class="select">${creatable.map(([role, label]) => `<option value="${role}" ${role === "user" ? "selected" : ""}>${label}</option>`).join("")}</select></div><div><label class="field-label">Должность</label><input id="create-user-position" class="input" placeholder="Например, аналитик" /></div></div>
      <label class="field-label mt-2">Телефон</label><input id="create-user-phone" class="input" placeholder="+7…" />
      <p class="muted mt-2" style="font-size:11px">При первом входе новый сотрудник сменит временный пароль. Роль и право создания повторно проверяются сервером.</p><div id="create-user-error" class="team-modal-error" hidden></div>
      <div class="modal-actions"><button type="button" class="btn btn-sm" data-close-modal>Отмена</button><button type="button" class="btn btn-sm btn-primary" id="create-user-submit">Создать</button></div></div>`;
    modal(`<div class="modal-backdrop team-modal-backdrop">${form}</div>`, (dialog, close) => {
      dialog.querySelector("#create-user-submit").onclick = async () => {
        const button = dialog.querySelector("#create-user-submit");
        const errorBox = dialog.querySelector("#create-user-error");
        button.disabled = true;
        try {
          await apiJson("/api/launcher/team", { method: "POST", body: JSON.stringify({
            name: dialog.querySelector("#create-user-name").value,
            email: dialog.querySelector("#create-user-email").value,
            password: dialog.querySelector("#create-user-password").value,
            role: dialog.querySelector("#create-user-role").value,
            position: dialog.querySelector("#create-user-position").value,
            phone: dialog.querySelector("#create-user-phone").value,
          }) });
          close();
          showToast("Участник команды создан", "ok");
          await refreshMetadata();
        } catch (err) {
          errorBox.textContent = err.message || "Не удалось создать пользователя";
          errorBox.hidden = false;
          button.disabled = false;
        }
      };
    });
  }

  async function openManage() {
    if (state.target.type === "general") return openGeneralBotsManager();
    const roomId = state.target.id;
    let room = currentRoom();
    try {
      const result = await apiJson(`/api/chat/rooms/${roomId}`);
      room = result.room || room;
    } catch (err) { showToast(err.message, "error"); return; }
    if (!room) return;
    const canManage = room.myRole === "owner" || room.createdBy === state.me.id || state.me.role === "super_admin";
    const members = room.members || [];
    const available = state.users.filter((user) => !members.some((member) => member.userId === user.id));
    const memberHtml = members.map((member) => `<div class="team-manage-member"><span>${avatar({ name: member.name, avatarColor: member.avatarColor, avatarUrl: member.avatarUrl }, 26)}<b>${esc(member.name)}</b>${member.role === "owner" ? `<small>владелец</small>` : ""}</span>${canManage && member.userId !== room.createdBy ? `<button type="button" class="btn btn-xs btn-danger" data-remove-member="${member.userId}">Убрать</button>` : ""}</div>`).join("");
    const botHtml = state.bots.map((bot) => {
      const isInRoom = members.some((member) => member.userId === bot.userId);
      return `<label class="team-manage-bot"><input type="checkbox" data-room-bot="${bot.userId}" ${isInRoom ? "checked" : ""} ${canManage ? "" : "disabled"} /><span>${esc(bot.name)}</span><small>${esc(bot.model || "ИИ-модель")}</small></label>`;
    }).join("");
    const content = `<div class="modal-card team-modal-card" role="dialog" aria-modal="true"><div class="row-between"><div><h3 class="modal-title">${esc(room.name)}</h3><p class="muted" style="font-size:11px">${room.kind === "shared" ? "Общий чат" : "Группа"}${canManage ? " · вы можете управлять настройками" : " · только владелец управляет участниками"}</p></div><button type="button" class="btn btn-xs" data-close-modal>×</button></div>
      ${canManage ? `<label class="field-label mt-2">Название</label><input id="manage-room-name" class="input" maxlength="100" value="${esc(room.name)}" /><label class="field-label mt-2">Описание</label><input id="manage-room-description" class="input" maxlength="300" value="${esc(room.description || "")}" />` : ""}
      <div class="team-modal-list-label">Участники · ${members.length}</div><div class="team-modal-members">${memberHtml || `<div class="muted">Участников нет</div>`}</div>
      ${canManage ? `<label class="field-label mt-2">Добавить участника</label><select id="manage-room-add-member" class="select"><option value="">— выбрать —</option>${available.map((user) => `<option value="${user.id}">${esc(user.name)} · ${esc(user.position || user.email)}</option>`).join("")}</select><button type="button" id="manage-room-add-btn" class="btn btn-xs mt-1" ${available.length ? "" : "disabled"}>Добавить участника</button>` : ""}
      <div class="team-modal-list-label mt-2">ИИ-боты</div><div class="team-modal-check-list">${botHtml || `<div class="muted">Ботов пока нет</div>`}</div>
      <div id="manage-room-error" class="team-modal-error" hidden></div><div class="modal-actions"><button type="button" class="btn btn-sm" data-close-modal>Закрыть</button>${canManage ? `<button type="button" class="btn btn-sm btn-primary" id="manage-room-save">Сохранить</button>` : ""}</div></div>`;
    modal(`<div class="modal-backdrop team-modal-backdrop">${content}</div>`, (dialog, close) => {
      dialog.querySelectorAll("[data-remove-member]").forEach((button) => {
        button.onclick = async () => {
          try {
            await apiJson(`/api/chat/rooms/${roomId}`, { method: "PATCH", body: JSON.stringify({ removeMemberId: Number(button.dataset.removeMember) }) });
            close(); await refreshMetadata(); openManage();
          } catch (err) { showToast(err.message, "error"); }
        };
      });
      dialog.querySelector("#manage-room-add-btn")?.addEventListener("click", async () => {
        const userId = Number(dialog.querySelector("#manage-room-add-member").value) || 0;
        if (!userId) return;
        try {
          await apiJson(`/api/chat/rooms/${roomId}`, { method: "PATCH", body: JSON.stringify({ addMemberIds: [userId] }) });
          close(); await refreshMetadata(); openManage();
        } catch (err) { showToast(err.message, "error"); }
      });
      dialog.querySelector("#manage-room-save")?.addEventListener("click", async () => {
        try {
          await apiJson(`/api/chat/rooms/${roomId}`, { method: "PATCH", body: JSON.stringify({ name: dialog.querySelector("#manage-room-name").value, description: dialog.querySelector("#manage-room-description").value }) });
          for (const checkbox of dialog.querySelectorAll("[data-room-bot]")) {
            const id = Number(checkbox.dataset.roomBot);
            const wasAdded = members.some((member) => member.userId === id);
            if (checkbox.checked !== wasAdded) await apiJson(`/api/chat/rooms/${roomId}`, { method: "PATCH", body: JSON.stringify(checkbox.checked ? { addBotId: id } : { removeBotId: id }) });
          }
          close(); await refreshMetadata(); showToast("Настройки чата сохранены", "ok");
        } catch (err) { const box = dialog.querySelector("#manage-room-error"); box.textContent = err.message || "Не удалось сохранить"; box.hidden = false; }
      });
    });
  }

  async function openGeneralBotsManager() {
    const content = `<div class="modal-card team-modal-card" role="dialog" aria-modal="true"><div class="row-between"><div><h3 class="modal-title">Боты общего чата</h3><p class="muted" style="font-size:11px">Подключённые боты отвечают согласно настройке «по упоминанию» или «всегда».</p></div><button type="button" class="btn btn-xs" data-close-modal>×</button></div>
      <div class="team-modal-check-list mt-2">${state.bots.map((bot) => `<label><input type="checkbox" data-general-bot="${bot.userId}" ${state.generalBotIds.includes(bot.userId) ? "checked" : ""} /><span>${esc(bot.name)}</span><small>${esc(bot.model || "ИИ-модель")}</small>${state.canConfigureBots ? `<button type="button" class="btn btn-xs" data-edit-bot="${bot.userId}">⚙</button>` : ""}</label>`).join("") || `<div class="muted">Созданных ИИ-ботов пока нет${state.canConfigureBots ? " — добавьте бота кнопкой сверху." : "."}</div>`}</div>
      <div id="general-bot-error" class="team-modal-error" hidden></div><div class="modal-actions"><button type="button" class="btn btn-sm" data-close-modal>Закрыть</button></div></div>`;
    modal(`<div class="modal-backdrop team-modal-backdrop">${content}</div>`, (dialog, close) => {
      dialog.querySelectorAll("[data-general-bot]").forEach((checkbox) => {
        checkbox.onchange = async () => {
          const id = Number(checkbox.dataset.generalBot);
          try {
            const result = checkbox.checked
              ? await apiJson("/api/chat/general-bots", { method: "POST", body: JSON.stringify({ botId: id }) })
              : await apiJson(`/api/chat/general-bots?botId=${id}`, { method: "DELETE" });
            state.generalBotIds = result.botIds || state.generalBotIds;
            close();
            render();
            openGeneralBotsManager();
          } catch (err) { checkbox.checked = !checkbox.checked; const box = dialog.querySelector("#general-bot-error"); box.textContent = err.message; box.hidden = false; }
        };
      });
      dialog.querySelectorAll("[data-edit-bot]").forEach((button) => {
        button.onclick = () => {
          const found = currentBot() || state.bots.find((item) => item.userId === Number(button.dataset.editBot));
          dialog.remove(); openBotEditor(found);
        };
      });
    });
  }

  async function deleteCurrentRoom() {
    const room = currentRoom();
    if (!room) return;
    const ok = await confirmDialog({ title: "Удалить чат?", message: `Удалить «${room.name}» вместе с историей сообщений?`, confirmLabel: "Удалить" });
    if (!ok) return;
    try {
      await apiJson(`/api/chat/rooms/${room.id}`, { method: "DELETE" });
      state.target = { type: "general", id: 0 };
      state.messages = []; state.lastId = 0;
      await refreshMetadata(); await loadMessages({ full: true });
    } catch (err) { showToast(err.message, "error"); }
  }

  async function leaveCurrentRoom() {
    const room = currentRoom();
    if (!room) return;
    try {
      await apiJson(`/api/chat/rooms/${room.id}`, { method: "PATCH", body: JSON.stringify({ action: "leave" }) });
      state.target = { type: "general", id: 0 };
      state.messages = []; state.lastId = 0;
      await refreshMetadata(); await loadMessages({ full: true });
    } catch (err) { showToast(err.message, "error"); }
  }

  function openBotEditor(bot) {
    if (!state.canConfigureBots) return;
    const data = bot || {
      name: "", position: "ИИ-помощник", bio: "", avatarColor: "#06b6d4", provider: "local",
      baseUrl: "http://127.0.0.1:11434/v1", model: "", systemPrompt: "Ты полезный ИИ-помощник команды в CRM. Отвечай чётко, дружелюбно и по делу.", replyMode: "mention", isActive: true,
    };
    const editing = Boolean(bot);
    const content = `<div class="modal-card team-modal-card" role="dialog" aria-modal="true"><div class="row-between"><div><h3 class="modal-title">${editing ? `Настроить ${esc(data.name)}` : "Новый ИИ-бот"}</h3><p class="muted" style="font-size:11px">Создание и настройки ботов доступны только главному администратору.</p></div><button type="button" class="btn btn-xs" data-close-modal>×</button></div>
      <div class="grid-2 mt-2"><div><label class="field-label">Имя *</label><input id="bot-name" class="input" value="${esc(data.name)}" maxlength="80" /></div><div><label class="field-label">Должность</label><input id="bot-position" class="input" value="${esc(data.position || "ИИ-помощник")}" maxlength="80" /></div></div>
      <div class="grid-2 mt-2"><div><label class="field-label">Провайдер</label><input id="bot-provider" class="input" value="${esc(data.provider || "local")}" maxlength="40" /></div><div><label class="field-label">Модель</label><input id="bot-model" class="input" value="${esc(data.model || "")}" maxlength="160" /></div></div>
      <label class="field-label mt-2">Base URL</label><input id="bot-base-url" class="input" value="${esc(data.baseUrl || "")}" placeholder="http://127.0.0.1:11434/v1" />
      <label class="field-label mt-2">API-ключ ${editing && data.hasApiKey ? `<span class="muted">(сохранён: ${esc(data.apiKeyHint || "да")}, пустое поле оставит без изменений)</span>` : ""}</label><input id="bot-api-key" type="password" class="input" placeholder="${editing ? "Оставьте пустым, чтобы не менять" : "API-ключ"}" />
      <label class="field-label mt-2">Режим ответа</label><select id="bot-reply-mode" class="select"><option value="mention" ${data.replyMode !== "always" ? "selected" : ""}>По упоминанию</option><option value="always" ${data.replyMode === "always" ? "selected" : ""}>На каждое сообщение в чате</option></select>
      <label class="team-inline-check mt-2"><input id="bot-active" type="checkbox" ${data.isActive !== false ? "checked" : ""} />Бот активен</label>
      <label class="field-label mt-2">Системный промпт</label><textarea id="bot-system-prompt" class="textarea" rows="4" maxlength="4000">${esc(data.systemPrompt || "")}</textarea>
      <div id="bot-error" class="team-modal-error" hidden></div><div class="modal-actions">${editing ? `<button type="button" id="bot-delete" class="btn btn-sm btn-danger">Удалить бота</button>` : ""}<button type="button" class="btn btn-sm" data-close-modal>Отмена</button><button type="button" id="bot-save" class="btn btn-sm btn-primary">${editing ? "Сохранить" : "Создать"}</button></div></div>`;
    modal(`<div class="modal-backdrop team-modal-backdrop">${content}</div>`, (dialog, close) => {
      dialog.querySelector("#bot-save").onclick = async () => {
        const button = dialog.querySelector("#bot-save");
        button.disabled = true;
        const payload = {
          name: dialog.querySelector("#bot-name").value,
          position: dialog.querySelector("#bot-position").value,
          provider: dialog.querySelector("#bot-provider").value,
          baseUrl: dialog.querySelector("#bot-base-url").value,
          model: dialog.querySelector("#bot-model").value,
          systemPrompt: dialog.querySelector("#bot-system-prompt").value,
          replyMode: dialog.querySelector("#bot-reply-mode").value,
          isActive: dialog.querySelector("#bot-active").checked,
          ...(dialog.querySelector("#bot-api-key").value ? { apiKey: dialog.querySelector("#bot-api-key").value } : {}),
        };
        try {
          await apiJson(editing ? `/api/chat/bots/${data.userId}` : "/api/chat/bots", { method: editing ? "PATCH" : "POST", body: JSON.stringify(payload) });
          close(); await refreshMetadata(); showToast("Настройки ИИ-бота сохранены", "ok");
        } catch (err) { const box = dialog.querySelector("#bot-error"); box.textContent = err.message; box.hidden = false; button.disabled = false; }
      };
      dialog.querySelector("#bot-delete")?.addEventListener("click", async () => {
        const ok = await confirmDialog({ title: "Удалить ИИ-бота?", message: `Удалить бота «${data.name}»?`, confirmLabel: "Удалить" });
        if (!ok) return;
        try { await apiJson(`/api/chat/bots/${data.userId}`, { method: "DELETE" }); close(); await refreshMetadata(); showToast("ИИ-бот удалён", "ok"); }
        catch (err) { const box = dialog.querySelector("#bot-error"); box.textContent = err.message; box.hidden = false; }
      });
    });
  }

  function handleLiveEvent(event) {
    if (event.scope === "chat") {
      const chat = event.chat;
      if (chat && Number(chat.senderId) !== state.me.id) {
        const matches = state.target.type === "room"
          ? Number(chat.roomId) === state.target.id
          : !chat.roomId && (state.target.type === "peer" ? [Number(chat.senderId), Number(chat.recipientId)].includes(state.target.id) : Number(chat.recipientId || 0) === 0);
        if (matches && !state.context && !state.loadingAround) void loadMessages({ full: true, preserveScroll: true });
        void refreshMetadata();
      } else {
        void refreshMetadata();
        if (event.chatDeleted && !state.context && !state.loadingAround) {
          void loadMessages({ full: true, preserveScroll: true });
        }
      }
    } else if (event.scope === "users") {
      void refreshMetadata();
    }
  }

  async function refresh(opts = {}) {
    if (state.destroyed) return;
    await refreshMetadata();
    if ((state.context || state.loadingAround) && opts.reason === "poll") return;
    if (!opts.background || state.target.type) await loadMessages({ full: opts.reason !== "poll", preserveScroll: Boolean(opts.background) });
  }

  root.innerHTML = `<div class="card"><div class="spinner"></div><span class="muted">Загружаем команду и чаты…</span></div>`;
  state.eventCleanup = subscribeAppEvents(handleLiveEvent);
  void refreshMetadata().then(() => loadMessages({ full: true }));

  return {
    refresh,
    updateNotificationButton,
    addFiles(files) {
      const input = root.querySelector("#team-file-input");
      if (!input || input.disabled) return showToast("Сначала откройте переписку", "error");
      if (files.length !== 1 || state.pendingFile) {
        return showToast("Можно прикрепить один файл к сообщению", "error");
      }
      setPendingFile(files[0]);
      renderPendingFilePreview();
    },
    openConversation(target) {
      if (!target) return;
      const peerId = Number(target.peerId) || 0;
      const next = target.roomId ? { type: "room", id: Number(target.roomId) } : peerId > 0 ? { type: "peer", id: peerId } : { type: "general", id: 0 };
      void selectConversation(next);
    },
    destroy() {
      state.destroyed = true;
      releasePendingFilePreview();
      if (state.eventCleanup) state.eventCleanup();
      if (state.searchTimer) clearTimeout(state.searchTimer);
    },
  };
}
