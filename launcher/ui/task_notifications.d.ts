export type Assignment = {
  id: number;
  key: string;
  title: string;
  deadline: string;
  time: string | null;
};

export function watchTaskAssignments(options: {
  userId: number;
  server: string;
  canDisplay?: () => boolean;
  load: () => Promise<{ userId: number; assignments: Assignment[] }>;
  notify: (task: Assignment) => void;
  subscribe: (refresh: () => void) => () => void;
}): () => void;

export function taskNotificationText(task: Assignment): string;
