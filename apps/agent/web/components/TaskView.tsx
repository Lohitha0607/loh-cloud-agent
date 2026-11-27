import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import { formatDuration, getTask, taskTitle, type Task, type TaskEvent, type TaskStatus } from '../api';
import { useTaskEvents } from '../useTaskEvents';
import { Icon, type IconName } from './Icon';
import { StatusDot, statusLabel } from './StatusDot';

const COST_PREFIX = 'Task cost $';
const FINISHED: TaskStatus[] = ['COMPLETED', 'FAILED'];

// re-renders every second while `active`, so the "Working for 14s" timer ticks
function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function stepIcon(event: TaskEvent): IconName {
  if (event.message.startsWith('bash $')) return 'terminal';
  if (event.message.startsWith('read_file')) return 'file';
  if (event.message.startsWith('sub_agent')) return 'agents';
  if (event.message.startsWith('Checkpoint')) return 'save';
  return 'dot';
}

// "bash $ ls -la" -> "ls -la": the icon already says it's a command
function stepText(event: TaskEvent) {
  return event.message.replace(/^bash \$ /, '').replace(/^read_file /, '');
}

export function TaskView({ taskId }: { taskId: string }) {
  const [task, setTask] = useState<Task | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [stepsOpen, setStepsOpen] = useState(true);
  const events = useTaskEvents(taskId);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    getTask(taskId).then(setTask).catch(() => setNotFound(true));
  }, [taskId]);

  // everything on screen is derived from the events (falling back to the task row for old tasks)
  const statusEvents = events.filter((e) => e.type === 'status');
  const status = (statusEvents.at(-1)?.message as TaskStatus | undefined) ?? task?.status;
  const steps = events.filter((e) => (e.type === 'log' || e.type === 'tool') && !e.message.startsWith(COST_PREFIX));
  const cost = events.find((e) => e.message.startsWith(COST_PREFIX))?.message.slice(COST_PREFIX.length);
  const answer = events.findLast((e) => e.type === 'answer')?.message ?? task?.result ?? null;
  const error = events.findLast((e) => e.type === 'error')?.message ?? (status === 'FAILED' ? task?.error : null);

  const finished = status !== undefined && FINISHED.includes(status);
  const now = useNow(status === 'RUNNING');
  const startedAt = statusEvents.find((e) => e.message === 'RUNNING')?.createdAt ?? task?.startedAt;
  const endedAt = finished ? (statusEvents.at(-1)?.createdAt ?? task?.finishedAt) : null;
  const duration = startedAt ? new Date(endedAt ?? now).getTime() - new Date(startedAt).getTime() : null;

  // keep the newest line in view while the task streams
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [events.length]);

  if (notFound) {
    return <div className="task-empty">This task doesn't exist, or it isn't yours.</div>;
  }

  if (!task) {
    return <div className="task-empty">Loading…</div>;
  }

  return (
    <div className="task">
      <header className="task-header">
        <div className="task-header-title">
          <h2>{taskTitle(task.prompt)}</h2>
          <span className="chip">
            <Icon name="repo" size={12} />
            {task.repoOwner}/{task.repoName}
          </span>
        </div>
        <div className="task-header-meta">
          {cost && <span className="muted">${cost}</span>}
          {status && (
            <span className={`badge status-${status.toLowerCase()}`}>
              <StatusDot status={status} />
              {statusLabel(status)}
            </span>
          )}
        </div>
      </header>

      <div className="task-scroll">
        <div className="task-thread">
          <div className="prompt-bubble">{task.prompt}</div>

          {(steps.length > 0 || status === 'RUNNING' || status === 'QUEUED') && (
            <section className="steps">
              <button className="steps-toggle" onClick={() => setStepsOpen((open) => !open)}>
                <span className={`chevron${stepsOpen ? ' is-open' : ''}`}>
                  <Icon name="chevron" size={14} />
                </span>
                {status === 'QUEUED' && 'Waiting for a worker…'}
                {status === 'RUNNING' && `Working for ${formatDuration(duration ?? 0)}`}
                {finished && `Worked for ${formatDuration(duration ?? 0)}`}
              </button>
              {stepsOpen && (
                <ol className="steps-list">
                  {steps.map((step) => (
                    <li key={step.id} className={`step step-${step.type}`}>
                      <span className="step-icon">
                        <Icon name={stepIcon(step)} size={13} />
                      </span>
                      <span className="step-text">{stepText(step)}</span>
                    </li>
                  ))}
                  {status === 'RUNNING' && (
                    <li className="step step-thinking">
                      <span className="thinking-dots"><span /><span /><span /></span>
                    </li>
                  )}
                </ol>
              )}
            </section>
          )}

          {answer && (
            <section className="answer">
              {/* react-markdown never renders raw HTML, so a malicious repo can't inject scripts */}
              <ReactMarkdown
                components={{
                  a: ({ node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
                }}
              >
                {answer}
              </ReactMarkdown>
            </section>
          )}

          {error && (
            <section className="error-box">
              <Icon name="x" size={14} />
              <span>{error}</span>
            </section>
          )}

          {finished && (
            <div className={`finish-line status-${status.toLowerCase()}`}>
              <Icon name={status === 'COMPLETED' ? 'check' : 'x'} size={14} />
              {status === 'COMPLETED' ? 'Completed' : 'Failed'}
              {duration !== null && ` in ${formatDuration(duration)}`}
            </div>
          )}

          <div ref={bottomRef} />
        </div>
      </div>
    </div>
  );
}
