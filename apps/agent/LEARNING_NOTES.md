# loh-cloud-agent: learning notes

My notes from building a Devin-like cloud coding agent, step by step.
Stack: Bun + TypeScript, OpenRouter (Gemini), E2B sandboxes, GitHub App, Postgres on Neon (Prisma), Redis Cloud (BullMQ + pub/sub).

---

## The big picture

```
Browser ──POST──► API ──► Postgres + Redis queue ──► Worker ──► sandbox + LLM + GitHub
   ▲               ▲                                   │
   └══WebSocket════┘ ◄──── Redis pub/sub ◄─────────────┤   (live events)
                   ▲                                   │
                   └──── Postgres (event history) ◄────┘   (history)
```

| File | Job |
|---|---|
| `runTask.ts` | the agent itself: token → sandbox → clone → agent loop → cleanup |
| `github.ts` | GitHub App: app JWT → installation token, bot identity, revoke |
| `server.ts` | API: `POST /tasks`, `GET /tasks/:id`, WebSocket `/tasks/:id/events` |
| `queue.ts` | BullMQ queue + `enqueueTask` |
| `worker.ts` | picks jobs, runs `runTask`, updates status, emits events, checkpoints |
| `events.ts` | `emitTaskEvent`: Postgres first, then Redis publish |
| `sweeper.ts` | fixes stuck tasks in both directions |
| `db.ts` | Prisma client (Postgres) |
| `index.ts` | manual test: runs one task without the API/queue |

Run it: `bun run api` and `bun run worker` (both from `apps/agent`).

---

## Part 1: The agent loop

**An agent = model + tools + loop.**

- The **messages array** is the agent's memory. It starts with `system` (rules) + `user` (the task).
- Loop: send messages to the LLM → if it asks for tool calls, **we** run them and push the results back as `tool` messages → repeat.
- When the LLM replies with **no tool calls**, that reply is the final answer.
- `maxIterations` stops a loop that never ends.
- The LLM never runs anything itself. It only *asks*. Our code runs the command and sends the result back.
- **Bash / shell**: a program that runs text commands (`ls`, `git`, `cat`). The `bash` tool lets the model use one.

## Part 2: The sandbox (E2B)

- Commands run in a **cloud sandbox** (a throwaway Linux machine), never on my laptop.
- `Sandbox.create()`, `sandbox.commands.run(cmd, { cwd })`, `sandbox.files.read(path)`.
- `commands.run` **throws** `CommandExitError` on a non-zero exit code. We catch it and give the result back to the model as normal output.
- 30s tool timeout with `Promise.race` (run vs timer).
- `try { ... } finally { sandbox.kill() }`: cleanup always runs, even on errors.

## Part 3: Context engineering

- **Compaction:** when context > 100k tokens, summarize the history. The first 2 messages (system + task) are always kept as they are ("pinned").
- **Sub-agents:** a fresh agent with its own clean context for a big self-contained subtask. It returns only a report. Limits: depth 3 levels, 5 per task.
- **Truncate tool output** to 10k chars (one `ls -R` on node_modules can flood the context).

## Part 4: GitHub App → real PRs

- App ID `5392411`, installation ID `173302592` (found with `GET /app/installations`, **not** the webhook ID).
- Flow: private key → **app JWT** (RS256, 10 min) → **installation token** (1 hour, scoped to one repo) → revoke at the end.
- Git auth via a **credential helper** that reads `$GITHUB_TOKEN` at use time, so the token is never written to `.git/config`.
- Commits appear as the bot (`getAppBotIdentity`).
- The agent opens PRs with `curl` to the GitHub API.
- Production later: install flow (setup URL), webhook signature checks, OAuth.

---

## Step 1: `runTask(task)`

- Everything for one task goes into a **TaskContext** (`sandbox`, `repoPath`, `subAgentCount`, `emit`, `checkpointing`) that is passed down, so two tasks running at once never share a sandbox.
- **Dependency injection:** pass things *in* instead of using globals.

## Step 2: Postgres + Prisma

- Neon: **pooled** `DATABASE_URL` for the app, **direct** `DIRECT_URL` for migrations.
- Prisma 7: `prisma.config.ts`, generator `prisma-client` → `generated/prisma`, adapter `@prisma/adapter-pg`.
- Migration = a versioned SQL change. `bun run db:migrate --name <name>`, then `bun run db:generate`.
- Task **state machine**: `CREATED → QUEUED → RUNNING → WAITING_FOR_USER | COMPLETED | FAILED`.

## Step 3: The API (`Bun.serve`)

- `routes` with `:id` params, no Express needed.
- Validate input with a type guard (never trust incoming data) → 400.
- Status codes: 201 created, 400 bad input, 404 not found, 426 upgrade required, 503 dependency down.
- `--hot` reloads on save, but **restart after bigger changes** (new imports didn't apply once).

## Step 4: Queue + worker (BullMQ on Redis)

- Why a queue: the API answers instantly; slow work happens in a separate **worker**. Workers can scale out.
- Job carries only `{ taskId }`. The real data lives in Postgres.
- `jobId = taskId` → adding the same task twice is ignored (**idempotent**).
- `concurrency: 2` = tasks per worker process.
- **Race condition fix:** set `QUEUED` **before** adding the job, so a fast worker's `RUNNING` can't be overwritten by `QUEUED`.
- **Stalled job:** a worker holds a lock and renews it; if the worker dies, the lock expires (~30s) and the job goes to another worker.

## Edge cases: the dual-write problem

Writing to **two systems** (Postgres + Redis) can't be atomic. One can succeed while the other fails.

| Case | Fix |
|---|---|
| Postgres down | request fails with an error |
| Redis down | task marked FAILED, API returns 503 |
| API crashes between the 2 writes | **sweeper**: QUEUED for 2+ min with no job → re-queue |
| Lost reply, task FAILED but the job got in | **worker guard**: skip tasks already COMPLETED/FAILED |
| BullMQ gives up on a job by itself, Postgres still RUNNING | **sweeper rule 2**: RUNNING + job failed/missing → FAILED |

Bigger-system alternative: **transactional outbox** (write the "to-do" into Postgres in the same transaction, a relay pushes it to Redis).

## Step 5a: Live events

- An **event** = a small record: `{ taskId, type, message }`. Types: `status`, `log`, `tool`, `answer`, `error`.
- Two destinations:
  - **Postgres `TaskEvent`** = the scorebook 📖 (history for late joiners)
  - **Redis pub/sub `task:<id>`** = live radio 📻 (fire-and-forget: if nobody is listening, the message is gone)
- **Postgres first, then publish.** If publishing fails, the history still has it.
- A failed event never crashes the task (logged and ignored).
- `runTask` takes `emit` as a parameter: **the agent says *what* happened; the caller decides *where* it goes.** (`index.ts` passes a console-only emit, so no DB is needed for tests.)
- Experiment: publishing with no subscriber returned `listeners: 0` → that message was lost forever.

## Step 5b: WebSocket

- HTTP = a letter ✉️ (one ask, one answer). WebSocket = a phone call 📞 (line stays open, server pushes).
- Polling (asking every second) is wasteful and always late.
- Every WebSocket starts as HTTP; `server.upgrade(req)` switches it.
- On connect: **subscribe to Redis first, then read history.** A gap can't be fixed later, but a duplicate can. Duplicates are skipped by event `id` (`lastSentId` per tab).
- Live events that arrive while history is loading go into `pending`, then get released in order.
- **One Redis subscription per task**, shared by all tabs (a `Map` of task → tabs). Unsubscribe when the last tab leaves.
- I first planned Bun topics (`server.publish`), but they broadcast the same message to everyone and can't do per-tab dedupe, so we used our own Map.
- Test in Postman: New → WebSocket → `ws://localhost:3000/tasks/<id>/events` → Connect.

## Step 6: Checkpoints + resume + retries

- Problem: messages (RAM) and edited files (sandbox) die with the worker.
- **Save point 🎮 every 5 iterations** (main agent only, at the end of an iteration when every tool call has a result):
  - Code → GitHub branch `wip/<taskId>`
  - Messages + iteration + branch name → `Task.checkpoint` (Json) in Postgres
- **Code first, then messages.** If the messages save fails, the agent just remembers less than its files show (safe). The other order could make it "remember" edits that were never saved.
- **Taking a git "photo" without moving anything:** copy git's index to a temp file (`GIT_INDEX_FILE`), `git add -A`, `git write-tree`, `git commit-tree -p HEAD`, push that commit to the wip branch. The agent's branch, commits and staging area stay untouched.
- **Resume:** `git clone --depth 2 --branch wip/<id>` → `git reset --soft HEAD~1` (undo the photo commit, edits come back staged) → `git checkout -B <agent's branch>` → load messages + add a resume note.
- **Resume note:** "check git status; before pushing/opening a PR check whether it already exists", because work after the last save **runs again** (side effects could happen twice).
- Success → delete the wip branch and clear the checkpoint.
- **Retries:** `attempts: 3`, exponential backoff (10s, 20s). A non-final failure goes back to `QUEUED` (FAILED would make the guard skip the retry).
- Two safety nets:
  - **Thrown error** (API outage) → our catch → retry (attempts)
  - **Worker dies** (crash, `kill -9`) → BullMQ stall detection → resume (`maxStalledCount: 2`)
- Experiment: a counter with a save file. Ctrl+C during step 5 → resumed from 4 → step 5 ran **twice**. That's the same reason the resume note exists.

## Step 7a: Spend less

- **Every iteration re-sends the whole conversation.** A task whose context peaked at ~12k tokens was billed ~150k tokens in total (24 iterations).
- **Compaction vs summarization** (the sawtooth graph):
  - 🗜️ Compaction: replace *old* tool outputs with a short note. Free and **reversible** (the agent can re-read the file). Runs first, at 50k tokens. Keeps the newest 10 outputs and never removes sub-agent reports (those can't be re-fetched). The tool message stays (only its content changes), because every tool call needs an answer with its `toolCallId`.
  - 📝 Summarization: an LLM writes a summary; **lossy**. Last resort, at 100k tokens.
  - Each compaction frees less (fewer old outputs left), until summarization resets the context.
- **Fewer round trips:** `read_file` takes `paths: [...]` and reads them in parallel (`Promise.all`). The prompt asks for several files/tools per turn.
- **Prompt caching, measured (Gemini 3 Flash via OpenRouter):**
  - Our code had no caching (`cachedTokens: 0`).
  - The same long prefix with an explicit cache mark → ~10x cheaper on repeat calls.
  - A *growing* conversation with a moving cache mark → each turn wrote a new cache and never reused it (worse than nothing). So we did not use caching for now. Other models (Claude, OpenAI) may cache growing conversations better; measure before switching.
- Lesson: **measure before optimizing.** My first guess (caching = biggest win) was wrong for this model.
- The log shows `context | cached | $cost` for every iteration (`usage.cost` comes back on every reply).

## Step 7b: Hard limits

- 🚕 Taxi analogy: max ride time, a meter that stops, max taxis per customer.
- **Time limit:** 20 min from the task's **first** `startedAt` (kept across retries/resumes, so crashing can't buy extra time).
- **Cost limit:** $1 per task. `ctx.spentUsd` adds up `usage.cost` from the main agent, sub-agents and summaries. Saved in the checkpoint, so a resume doesn't reset the meter.
- Checked at the start of every iteration (`checkLimits`), so sub-agents are covered too.
- A limit throws `TaskLimitError` → the worker marks FAILED immediately and throws BullMQ's `UnrecoverableError` (no retries: a retry would hit the same wall).
- **Concurrency:** max 3 QUEUED + RUNNING per installation (per user in Step 8) → `429 Too Many Requests`.
  - Race: two requests count at the same instant and both get in.
  - Fix: `prisma.$transaction` + `pg_advisory_xact_lock(hashtext(installationId))`. A "bathroom key" lock: one request per installation at a time, released when the transaction ends; different installations don't block each other.
  - Tested: 6 simultaneous POSTs → exactly 3 × 201 and 3 × 429.

## Step 8a: Sign in with GitHub

- Two different questions (🏨 hotel): **who are you?** = sign in (OAuth, user token) · **what may we touch?** = the app installation (8b) · **remembering you** = session cookie (the wristband).
- **Why cookies (not a token in a header)?** The browser sends them automatically; `HttpOnly` means page scripts can't steal them; deleting the session row logs out instantly; and **browsers can't add headers to WebSockets, but they do send cookies** on the upgrade request. (A CLI later would get API tokens.)
- OAuth flow: `/auth/login` → GitHub "Authorize?" → `/auth/callback?code=…&state=…` → our server swaps the code for a user token (needs the client secret, so a leaked code is useless) → `GET /user` → upsert `User` → create `Session` → `Set-Cookie` → redirect to `/me`.
- **`state`** = a random value in a short-lived cookie, checked on the way back. It blocks forged sign-ins (CSRF).
- Cookie flags: `HttpOnly` (no JS access), `Secure` (https only; off on localhost), `SameSite=Lax` (other sites can't make the browser send it in a POST).
- Sessions are stored as a **sha256 hash** of the cookie, so a leaked database can't be used to sign in.
- Logout is `POST`, because a `GET` could be triggered by an `<img>` on another site.
- 401 = not signed in. Someone else's task → **404** (not 403), so task ids can't be probed.
- **How localhost works with GitHub redirects:** GitHub never connects to my laptop. It only tells *my browser* "go to localhost:3000/…", and my browser is on my laptop. Webhooks are different (GitHub's servers call you), so they need a public URL.
- Dev vs prod: two GitHub Apps (dev with localhost URLs, prod with the real domain); `APP_URL` lives in `.env`, so the code never changes.

## Step 8b: Installations

- One user can use several installations (personal + org), and one org installation can serve several users → many-to-many.
- **Don't verify the URL's `installation_id`: don't use it at all.** On every sign-in, ask GitHub with the user's own token (`GET /user/installations`) and save that list (`set` replaces it, so lost access is removed).
- `/github/install` starts the install with a `state`; with "Request user authorization during installation" ticked, installing also signs in and comes back to `/auth/callback`.
- `POST /tasks` finds the installation by repo owner (case-insensitive) **and** only among the user's installations. Otherwise 400 with an install link.
- The API no longer needs `GITHUB_INSTALLATION_ID` (only the manual `index.ts` uses it).

## Step 9: Frontend (React served by Bun)

- **React, not Next.js:** the app is all behind sign-in, so Next's big strength (SEO) doesn't help. One Bun server serves the page, the API and the WebSocket on the **same origin**, so the 🍪 just works (no CORS).
- `Bun.serve` serves `web/index.html` directly and bundles the `.tsx` itself (no Vite). Pages live at `/` and `/t/:id`, because `/tasks/:id` is already an API route.
- React in one line: **component** = a function that returns UI · **state** = data that redraws the screen when it changes · **effect** = "when this opens, do X (and clean up when it closes)".
- New API routes: `GET /tasks` (my tasks, without the big checkpoint) and `GET /repos` (asked live from GitHub on every call).
- **Colors live in CSS variables** (`--bg`, `--panel`, `--muted`…). Changing the palette = editing a few lines at the top of `styles.css`. Only colors typed in directly elsewhere had to be found by hand. Palette: `#111844 · #4B5694 · #7288AE · #EAE0CF`, plus `#1B2358` mixed in between for panels.
- **The repo picker shows only the repos the GitHub App was given.** "Only 1 repo" was not a bug: the install had access to HabitQuest only. Change it in GitHub → Settings → Applications → the app → Configure, or with the **+ Add repos** link (`/github/install`).
- GitHub does **not** send you back after you only *change* the repos of an existing install (only after a new one), unless "Redirect on update" is ticked in the app settings.

## Scaling the workers

- Now: **1 worker process × `CONCURRENCY = 2`** = 2 tasks at once.
- 🍽️ **The queue is the order rail, workers are cooks.** All workers take jobs from the same Redis queue; BullMQ locks each job, so a task never runs twice. Workers don't know about each other; they only share `REDIS_URL` + `DATABASE_URL`.
- Two ways to scale: **raise `CONCURRENCY`** (one cook, more pans) or **run more worker processes** (more cooks). Max tasks at once = workers × concurrency.
- One worker can run many tasks because it mostly **waits**: the thinking happens at the model API and the code runs in E2B.
- More than one worker = no single point of failure. If one dies, another picks up its tasks and **resumes from the checkpoint** (Step 6); the sweeper rescues stuck ones.
- The real limits: 💸 money (≤ $1 per task), 📦 E2B's max sandboxes at once, 🚦 model rate limits, 🙋 our 3-active-tasks-per-user limit.
- Production: run the worker as a service with N instances; **autoscaling** = more workers when the queue is long, fewer when it's empty.
- Experiment: 2 terminals with `bun run worker`, start 3 tasks → they get split. Ctrl+C one mid-task → the other resumes it.

---

## Problems I hit (and fixes)

| Problem | Cause | Fix |
|---|---|---|
| Prisma: `Cannot resolve environment variable: DIRECT_URL` | Bun's auto `.env` loading didn't reach the prisma binary | `bun --env-file=.env run prisma ...` in package.json scripts |
| POST returned status `CREATED`, worker did nothing | the API had been started before server.ts changed; `--hot` missed the new import | restart the API after bigger changes |
| Redis: `Max reconnection attempts reached` | ran from the repo root, `.env` not loaded, `REDIS_URL` undefined → tried localhost | always run from `apps/agent` |
| Wrong installation ID | used the webhook ID (700752963) | real one from `GET /app/installations` (173302592) |
| `git ls-files` tip useless | HabitQuest had node_modules committed | `find` with excludes + output truncation |
| My sweeper test task got run by my real worker | the test used the real queue while the worker was running | test with the worker stopped, or bypass the queue |
| `zsh: command not found: -f` | typed `-f "bun worker.ts"` without `pgrep` | `pgrep -f "bun worker.ts"` |
| Resume failed: `exit status 128`, started fresh | unknown (couldn't reproduce); the message hid git's stderr | `describeError()` now shows stderr |
| After a 2nd crash, task stuck RUNNING forever | BullMQ default `maxStalledCount: 1` failed the job itself; our catch never ran | `maxStalledCount: 2` + sweeper rule 2 |
| Bun WebSocket type error: `message` missing | Bun requires a `message` handler | empty `message() {}` (our stream is server → browser only) |
| Scratchpad script couldn't import `e2b` | packages resolve from the file's folder | run temporary scripts from inside the project |
| Postman still 401 with the cookie | the cookie editor's placeholder made it `Cookie_1=session=…` (a cookie *named* Cookie_1) | the cookie text must start with `session=` |
| `Failed to start server. Is port 3000 in use?` | another API (Claude's background one) was already on port 3000 | only one program per port: stop the other one first |
| API crashed: `unsubscribe can only be called while in subscriber mode` | a tab closed (quick reload) before `subscribe()` had finished; Bun threw **immediately**, so `.catch` couldn't catch it | `close()` waits for `watch.subscribed`, then removes only its own `listener` (another tab may have subscribed meanwhile) |

## Handy commands

```bash
bun run api                     # start the API (port 3000)
bun run worker                  # start a worker
bun run db:migrate --name x     # new migration
bun run db:generate             # regenerate the Prisma client
bun run db:studio               # browse the DB in a browser
bun check                       # type check
pgrep -f "bun worker.ts"        # find the worker's PID
kill -9 <pid>                   # simulate a crash (SIGKILL, can't be caught)
```

- **PID** = a running program's number. **Ctrl+C** = SIGINT, "please stop" (our handler finishes the current task first). **kill -9** = SIGKILL, instant death (like pulling the plug).

---

## Housekeeping TODO

- [ ] Rotate keys that were pasted in chat: OpenRouter, Neon password, Redis password, **GitHub client secret** (before deploying), and sign out once to kill the session cookie that was pasted
- [ ] Redis Cloud: set the eviction policy to `noeviction` (queue jobs must never be evicted)
- [ ] Optional: `sslmode=verify-full` in `DATABASE_URL` (silences the SSL warning)
- [ ] Delete stale `CREATED` tasks (1fdfa90e, f7337d8a)
- [ ] Close test PRs #5 and #6 on HabitQuest; delete branch `wip/41cdde0d…`
- [ ] Never commit `.env` or `.pem`

## What's left

- [x] **Step 7: Spend less + limits** (7a tested by the unit check only; run a real task later)
- [x] **Step 8: Users + GitHub install flow** (sign in with GitHub, per-user installations)
- [ ] **Step 9: Frontend** (built and running in the browser; to do: "Add repos" opens a new tab + reloads repos on focus, then commit)
- [ ] **Step 10: Waiting for user** (the agent can pause and ask a question)

## Step 9b: invite-only (allow-list) before going public
- **Why:** once loh has a public URL, anyone with a GitHub account could sign in and start tasks that spend my OpenRouter and E2B money.
- **How:** `ALLOWED_GITHUB_USERS=Lohitha0607` in `.env` (comma-separated, case-insensitive). `isAllowed(login)` in `auth.ts`.
- **Two checks:** (1) at sign-in (`/auth/callback`): not on the list → 403, no user row, no session; (2) at `POST /tasks`: a session created before the list changed still can't start tasks.
- **Unset list = anyone** (fine on localhost; the server prints a warning so I notice in production).
