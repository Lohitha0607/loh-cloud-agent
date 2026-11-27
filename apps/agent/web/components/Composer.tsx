import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import { createTask, listRepos, type Repo } from '../api';
import { Icon } from './Icon';

export function Composer({ onCreated }: { onCreated: (taskId: string) => void }) {
  const [repos, setRepos] = useState<Repo[] | null>(null);
  // "owner/name" of the chosen repo
  const [repo, setRepo] = useState('');
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    listRepos()
      .then((list) => {
        setRepos(list);
        const first = list[0];
        if (first) setRepo(`${first.owner}/${first.name}`);
      })
      .catch(() => setError('Could not load your repositories'));
  }, []);

  const canSend = repo !== '' && prompt.trim() !== '' && !sending;

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (!canSend) return;

    const [repoOwner = '', repoName = ''] = repo.split('/');
    setSending(true);
    setError(null);
    try {
      const { taskId } = await createTask({ repoOwner, repoName, prompt: prompt.trim() });
      onCreated(taskId);
    } catch (err) {
      // e.g. 429 "You already have 3 tasks queued or running"
      setError(err instanceof Error ? err.message : 'Something went wrong');
      setSending(false);
    }
  }

  // Enter sends, Shift+Enter adds a new line
  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }

  return (
    <form className="composer" onSubmit={submit}>
      <textarea
        className="composer-input"
        placeholder="Fix a bug, add a feature, explain the code…"
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={onKeyDown}
        rows={3}
        autoFocus
      />
      <div className="composer-bar">
        <div className="composer-tools">
          <label className="repo-picker">
            <Icon name="repo" size={14} />
            <select value={repo} onChange={(e) => setRepo(e.target.value)} disabled={!repos?.length}>
              {repos === null && <option>Loading repos…</option>}
              {repos?.length === 0 && <option>No repos available</option>}
              {repos?.map((r) => (
                <option key={`${r.owner}/${r.name}`} value={`${r.owner}/${r.name}`}>
                  {r.owner}/{r.name}
                </option>
              ))}
            </select>
            <Icon name="chevron" size={14} />
          </label>
          {/* GitHub's install page also lets you change which repos the app can see */}
          <a className="add-repos" href="/github/install">
            <Icon name="plus" size={14} /> Add repos
          </a>
        </div>
        <button className="send-button" type="submit" disabled={!canSend} aria-label="Start task">
          <Icon name="arrowUp" />
        </button>
      </div>
      {error && <div className="composer-error">{error}</div>}
    </form>
  );
}
