type NotificationTarget = {
  taskId?: number;
  roomId?: number | null;
  recipientId?: number | null;
  senderId?: number;
};
export function mountNotificationCenter(options: {
  hosts: HTMLElement[];
  userId: number;
  request: (url: string, options?: RequestInit) => Promise<unknown>;
  subscribe: (refresh: () => void) => () => void;
  navigate: (target: NotificationTarget) => void;
}): () => void;
