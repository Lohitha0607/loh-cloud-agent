import type { TaskStatus } from '../api';

const labels: Record<TaskStatus, string> = {
  CREATED: 'Created',
  QUEUED: 'Queued',
  RUNNING: 'Running',
  WAITING_FOR_USER: 'Waiting for you',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
};

export function statusLabel(status: TaskStatus) {
  return labels[status];
}

// running pulses; the color comes from the status (see .status-* in styles.css)
export function StatusDot({ status }: { status: TaskStatus }) {
  return <span className={`status-dot status-${status.toLowerCase()}`} title={labels[status]} />;
}
