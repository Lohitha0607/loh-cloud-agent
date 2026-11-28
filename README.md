# loh: a cloud coding agent

Give loh a task and a GitHub repo, and it opens a pull request. Each task runs in its own isolated sandbox, and you watch every step live in the browser.

**Live (invite-only):** https://13-211-246-162.sslip.io

![A task running in loh](docs/task-view.png)

## How it works

```
web app ──> API ──> Postgres (task saved)
                └─> Redis queue ──> worker
                                     │
                                     ├─ starts an E2B sandbox and clones the repo
                                     ├─ agent loop: the model reads, runs and edits code with tools
                                     ├─ commits, pushes a branch and opens the pull request
                                     └─ every step is published as an event ──> live in the browser
```

## Features

- **Sandboxed runs:** every task gets its own E2B sandbox, so the agent can run any command without touching the server.
- **Queue and workers:** tasks go through a BullMQ queue on Redis; workers run up to 2 tasks at a time.
- **Live events:** every tool call and log line is saved and streamed to the browser over WebSockets.
- **Checkpoints and resume:** the agent saves its progress every 5 steps, so a crashed or restarted task carries on where it stopped instead of starting over.
- **Stuck-task sweeper:** tasks that stop making progress are found and requeued.
- **Limits:** each task stops at $1 of model calls or after 20 minutes.
- **Long tasks:** long tool output is cut down, and old context is compacted and then summarized near 100k tokens.
- **Sub-agents:** the agent can hand a self-contained subtask to a sub-agent (up to 5, nested at most 3 deep).
- **GitHub App:** sign in with GitHub, pick from the repos you installed the app on; session tokens are stored only as hashes.
- **Invite-only:** an allow-list of GitHub users decides who can sign in and start tasks.

## Stack

Bun · TypeScript · React · Postgres (Neon, Prisma) · Redis (BullMQ) · E2B · OpenRouter (Gemini) · GitHub App · AWS EC2 + Caddy

## Run it locally

```sh
bun install
cd apps/agent
cp .env.example .env        # then fill in the values
bun run db:migrate
bun run api                 # web app + API on http://localhost:3000
bun run worker              # in a second terminal
```

Settings in `apps/agent/.env`:

| Setting | What it is |
|---|---|
| `OPENROUTER_API_KEY` | model calls |
| `E2B_API_KEY` | sandboxes |
| `DATABASE_URL`, `DIRECT_URL` | Postgres (pooled, and direct for migrations) |
| `REDIS_URL` | the task queue and live events |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_INSTALLATION_ID` | the GitHub App |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | sign in with GitHub |
| `APP_URL` | where the app is served, e.g. `http://localhost:3000` |
| `ALLOWED_GITHUB_USERS` | comma-separated GitHub logins allowed to sign in (empty = anyone) |

## Why I built it

I wrote loh by hand to learn how real backend systems work: queues, workers, sandboxes, crash recovery, auth and deployment. Each step, and what I learned from it, is in [`apps/agent/LEARNING_NOTES.md`](apps/agent/LEARNING_NOTES.md).
