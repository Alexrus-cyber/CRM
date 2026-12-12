const endpoint = "/api/notifications";
const stamp = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "Europe/Moscow", day: "2-digit", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit",
});

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function mountNotificationCenter({ hosts, userId, request, subscribe, navigate }) {
  const dialog = document.createElement("dialog");
  dialog.className = "nc-panel";
  dialog.setAttribute("aria-label", "Уведомления");
  dialog.innerHTML = `
    <div class="nc-header">
      <h2>Уведомления</h2>
      <button type="button" class="nc-close" aria-label="Закрыть уведомления">×</button>
    </div>
    <div class="nc-tools">
      <button type="button" data-view="all">Все</button>
      <button type="button" data-view="unread">Непрочитанные</button>
      <button type="button" data-view="tasks">Задачи</button>
      <button type="button" data-view="chat">Чаты</button>
    </div>
    <div class="nc-summary"><span role="status"></span><button type="button">Прочитать все</button></div>
    <button type="button" class="nc-error" hidden></button>
    <div class="nc-list"></div>`;
  document.body.append(dialog);
  const list = dialog.querySelector(".nc-list");
  const error = dialog.querySelector(".nc-error");
  const markAll = dialog.querySelector(".nc-summary button");
  const filters = dialog.querySelectorAll("[data-view]");
  let items = [];
  let view = "all";
  let stopped = false;
  let busy = false;
  let version = 0;
  let ready = false;

  const buttons = hosts.map((host) => {
    const button = element("button", "nc-bell", "");
    button.type = "button";
    button.title = "Уведомления";
    button.setAttribute("aria-haspopup", "dialog");
    button.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21a3 3 0 0 0 4 0"/></svg><span hidden></span>`;
    button.onclick = () => {
      dialog.showModal();
      render();
      list.scrollTop = 0;
      void refresh();
    };
    host.append(button);
    return button;
  });

  function render() {
    const unread = items.filter((item) => !item.read).length;
    for (const button of buttons) {
      const badge = button.querySelector("span");
      badge.hidden = !unread;
      badge.textContent = unread > 99 ? "99+" : String(unread);
      button.setAttribute("aria-label", `Уведомления, непрочитанных: ${unread}`);
    }
    dialog.querySelector("[role=status]").textContent = ready ? `Непрочитанных: ${unread}` : error.hidden ? "Загрузка…" : "Нет данных";
    markAll.disabled = !unread || busy;
    filters.forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.view === view)));
    if (!dialog.open) return;
    const visible = items.filter((item) => view === "all" || (view === "unread" && !item.read)
      || (view === "tasks" && item.taskId) || (view === "chat" && !item.taskId));
    const rows = visible.map((item) => {
      const row = element("button", item.read ? "nc-item" : "nc-item nc-unread", "");
      row.type = "button";
      const heading = element("span", "nc-heading", "");
      heading.append(element("strong", "", item.title), element("time", "", stamp.format(new Date(item.at))));
      row.append(heading, element("span", "nc-preview", item.preview),
        element("span", "nc-detail", item.taskId ? "Срок · " + item.detail : item.detail));
      row.onclick = () => void markRead([item], item);
      return row;
    });
    if (ready && error.hidden && !rows.length) rows.push(element("p", "nc-empty",
      view === "unread" ? "Все уведомления прочитаны" : "Здесь пока нет уведомлений"));
    list.replaceChildren(...rows);
  }

  async function refresh() {
    if (stopped || busy) return;
    const current = ++version;
    try {
      const data = await request(endpoint);
      if (current !== version || stopped) return;
      if (data.userId !== userId || !Array.isArray(data.items)) throw new Error();
      error.hidden = true;
      if (ready && JSON.stringify(items) === JSON.stringify(data.items)) return;
      ready = true;
      items = data.items;
      render();
    } catch {
      if (stopped || current !== version) return;
      items = [];
      ready = false;
      error.textContent = "Не удалось загрузить историю. Повторить";
      error.hidden = false;
      render();
    }
  }

  async function markRead(selection, target) {
    if (busy) return;
    busy = true;
    version++;
    markAll.disabled = true;
    try {
      const keys = selection.filter((item) => !item.read).map((item) => item.key);
      if (keys.length) await request(endpoint, { method: "POST", body: JSON.stringify({ keys }) });
      if (stopped) return;
      for (const item of selection) item.read = true;
      error.hidden = true;
      if (target) {
        dialog.close();
        navigate(target);
      }
    } catch {
      error.textContent = "Не удалось сохранить отметку. Обновить историю";
      error.hidden = false;
    } finally {
      busy = false;
      if (!stopped) render();
    }
  }

  filters.forEach((button) => {
    button.onclick = () => {
      view = button.dataset.view;
      render();
      list.scrollTop = 0;
    };
  });
  markAll.onclick = () => void markRead(items);
  dialog.querySelector(".nc-close").onclick = () => dialog.close();
  dialog.onclick = (event) => { if (event.target === dialog) dialog.close(); };
  error.onclick = refresh;
  let delay;
  const unsubscribe = subscribe(() => {
    clearTimeout(delay);
    delay = setTimeout(refresh, 300);
  });
  const timer = setInterval(refresh, 20000);
  window.addEventListener("focus", refresh);
  render();
  void refresh();
  return () => {
    stopped = true;
    clearInterval(timer);
    clearTimeout(delay);
    window.removeEventListener("focus", refresh);
    unsubscribe();
    dialog.remove();
    buttons.forEach((button) => button.remove());
  };
}
