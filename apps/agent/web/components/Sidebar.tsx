import { useEffect, useState } from 'react';
import { listTasks, signOut, taskTitle, timeAgo, type Me, type TaskSummary } from '../api';
import { Icon, Logo } from './Icon';
import { StatusDot } from './StatusDot';

// how often the task list refreshes, so statuses update without reloading
const REFRESH_MS = 4000;

type Props = {
  me: Me;
  activeTaskId: string | undefined;
  navigate: (to: string) => void;
  tasksVersion: number;
  onSignedOut: () => void;
};

export function Sidebar({ me, activeTaskId, navigate, tasksVersion, onSignedOut }: Props) {
  const [tasks, setTasks] = useState<TaskSummary[] | null>(null);

  useEffect(() => {
    const load = () => listTasks().then(setTasks).catch(() => {});
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => clearInterval(timer);
  }, [tasksVersion]);

  async function handleSignOut() {
    await signOut().catch(() => {});
    onSignedOut();
  }

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <Logo />
        <span>loh</span>
      </div>

      <button className="sidebar-new" onClick={() => navigate('/')}>
        <Icon name="plus" />
        New task
      </button>

      <div className="sidebar-label">Tasks</div>
      <nav className="sidebar-tasks">
        {tasks === null && <div className="sidebar-empty">Loading…</div>}
        {tasks?.length === 0 && <div className="sidebar-empty">No tasks yet</div>}
        {tasks?.map((task) => (
          <button
            key={task.id}
            className={`sidebar-task${task.id === activeTaskId ? ' is-active' : ''}`}
            onClick={() => navigate(`/t/${task.id}`)}
          >
            <StatusDot status={task.status} />
            <span className="sidebar-task-text">
              <span className="sidebar-task-title">{taskTitle(task.prompt)}</span>
              <span className="sidebar-task-meta">
                {task.repoName} · {task.status === 'RUNNING' ? 'Working' : timeAgo(task.createdAt)}
              </span>
            </span>
          </button>
        ))}
      </nav>

      <div className="sidebar-user">
        <span className="avatar">{me.login[0]?.toUpperCase()}</span>
        <span className="sidebar-user-name">{me.login}</span>
        <button className="icon-button" onClick={handleSignOut} title="Sign out" aria-label="Sign out">
          <Icon name="logout" />
        </button>
      </div>
    </aside>
  );
}
