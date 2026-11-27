// small helpers for talking to our API; same origin, so the session cookie is sent automatically

export type TaskStatus = 'CREATED' | 'QUEUED' | 'RUNNING' | 'WAITING_FOR_USER' | 'COMPLETED' | 'FAILED';

export type TaskSummary = {
  id: string;
  repoOwner: string;
  repoName: string;
  prompt: string;
  status: TaskStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type Task = TaskSummary & {
  result: string | null;
  error: string | null;
};

export type TaskEvent = {
  id: number;
  taskId: string;
  type: 'status' | 'log' | 'tool' | 'answer' | 'error';
  message: string;
  createdAt: string;
};

export type Me = {
  id: string;
  login: string;
  installations: { id: string; accountLogin: string }[];
};

export type Repo = {
  owner: string;
  name: string;
};

// carries the API's own error message (e.g. "You already have 3 tasks queued or running")
export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  const body = await res.json().catch(() => null);

  if (!res.ok) {
    throw new ApiError(body?.error ?? `Request failed (${res.status})`, res.status);
  }

  return body as T;
}

export const getMe = () => request<Me>('/me');
export const listTasks = () => request<TaskSummary[]>('/tasks');
export const getTask = (id: string) => request<Task>(`/tasks/${id}`);
export const listRepos = () => request<Repo[]>('/repos');
export const signOut = () => request<{ ok: true }>('/auth/logout', { method: 'POST' });

export const createTask = (input: { repoOwner: string; repoName: string; prompt: string }) =>
  request<{ taskId: string; status: TaskStatus }>('/tasks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });

// the sidebar and the task header show the prompt's first line as the title
export function taskTitle(prompt: string) {
  const firstLine = prompt.split('\n')[0]?.trim() ?? '';
  return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
}

export function timeAgo(iso: string) {
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function formatDuration(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
