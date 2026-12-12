// Both clients use the same authenticated snapshot. SSE only signals a refresh.
export function watchTaskAssignments({ userId, server, load, notify, subscribe, canDisplay = () => true }) {
  const storageKey = `crm:assignments:${server}:${userId}`;
  let seen = null;
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || "null");
    if (Array.isArray(saved)) seen = new Set(saved);
  } catch { /* Storage can be disabled in WebView. */ }
  let stopped = false;
  let loading = false;
  let pending = false;

  async function refresh() {
    if (stopped || (seen && !canDisplay())) return;
    if (loading) {
      pending = true;
      return;
    }
    loading = true;
    try {
      const data = await load();
      if (stopped || data.userId !== userId || !Array.isArray(data.assignments)) return;
      if (seen && !canDisplay()) return;
      const current = new Set();
      for (const task of data.assignments) {
        if (!task.key || current.has(task.key)) continue;
        current.add(task.key);
        if (seen && !seen.has(task.key)) notify(task);
      }
      // Keep recent keys so reopening the same assignment does not alert again.
      const history = [...(seen || [])].filter((key) => !current.has(key)).slice(-250);
      seen = new Set([...history, ...current]);
      try { localStorage.setItem(storageKey, JSON.stringify([...seen])); } catch { /* memory only */ }
    } catch { /* Retry on the next event or poll. */ }
    finally {
      loading = false;
      if (pending && !stopped) {
        pending = false;
        void refresh();
      }
    }
  }

  const unsubscribe = subscribe(refresh);
  const timer = setInterval(refresh, 20000);
  window.addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", refresh);
  void refresh();
  return () => {
    stopped = true;
    unsubscribe();
    clearInterval(timer);
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", refresh);
  };
}

export function taskNotificationText(task) {
  const date = task.deadline.split("-").reverse().join(".");
  return `${date}${task.time ? " в " + task.time : ""} · ${task.title}`;
}
