export function samePersistedChatMessage(a, b) {
  if (!a || !b || a.role !== b.role || a.text !== b.text || a.reasoning !== b.reasoning) return false;
  return JSON.stringify(a.attachments || []) === JSON.stringify(b.attachments || []) &&
    JSON.stringify(a.usage || null) === JSON.stringify(b.usage || null);
}

function normalizePersistedAgentValue(value) {
  if (typeof value === "string") return value.startsWith("data:image/") ? undefined : value;
  if (Array.isArray(value)) {
    return value.map(normalizePersistedAgentValue).filter((item) => item !== undefined);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (["preview", "data", "_image", "_images"].includes(key)) continue;
      const cleaned = normalizePersistedAgentValue(value[key]);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  }
  return value;
}

export function samePersistedAgentMessage(a, b) {
  if (!a || !b || a.role !== b.role || a.content !== b.content || a.reasoning !== b.reasoning || Boolean(a.error) !== Boolean(b.error)) {
    return false;
  }
  return JSON.stringify(normalizePersistedAgentValue(a.attachments || [])) === JSON.stringify(normalizePersistedAgentValue(b.attachments || [])) &&
    JSON.stringify(normalizePersistedAgentValue(a.actions || [])) === JSON.stringify(normalizePersistedAgentValue(b.actions || [])) &&
    JSON.stringify(normalizePersistedAgentValue(a.subagents || [])) === JSON.stringify(normalizePersistedAgentValue(b.subagents || [])) &&
    JSON.stringify(normalizePersistedAgentValue(a.files || [])) === JSON.stringify(normalizePersistedAgentValue(b.files || []));
}

export function shouldPreserveTrailingAssistantDraft(previous, incoming, enabled) {
  return Boolean(
    enabled &&
    Array.isArray(previous) &&
    Array.isArray(incoming) &&
    incoming.length < previous.length &&
    previous[previous.length - 1]?.role === "assistant" &&
    incoming.every((message, index) => previous[index]?.role === message.role),
  );
}
