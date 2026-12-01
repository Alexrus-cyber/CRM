export type PersistedChatMessage = {
  role?: string;
  text?: string;
  reasoning?: string;
  attachments?: unknown;
  usage?: unknown;
};

export type PersistedAgentMessage = {
  role?: string;
  content?: string;
  reasoning?: string;
  error?: boolean;
  attachments?: unknown;
  actions?: unknown;
  subagents?: unknown;
  files?: unknown;
};

export function samePersistedChatMessage(
  a: PersistedChatMessage | null | undefined,
  b: PersistedChatMessage | null | undefined,
): boolean;

export function samePersistedAgentMessage(
  a: PersistedAgentMessage | null | undefined,
  b: PersistedAgentMessage | null | undefined,
): boolean;

export function shouldPreserveTrailingAssistantDraft<T extends { role?: string }>(
  previous: T[] | null | undefined,
  incoming: T[] | null | undefined,
  enabled: boolean,
): boolean;
