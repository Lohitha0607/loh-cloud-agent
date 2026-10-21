import type { ServerWebSocket } from 'bun';
import { prisma } from './db';
import { taskChannel } from './events';
import { enqueueTask } from './queue';

const { GITHUB_INSTALLATION_ID, REDIS_URL } = process.env;

if (!GITHUB_INSTALLATION_ID) {
  throw new Error('Set GITHUB_INSTALLATION_ID in apps/agent/.env');
}

if (!REDIS_URL) {
  throw new Error('Set REDIS_URL in apps/agent/.env');
}

const PORT = Number(process.env.PORT ?? 3000);

// how many QUEUED + RUNNING tasks one installation may have at once (per user once users exist)
const MAX_ACTIVE_TASKS = 3;

type CreateTaskBody = {
  repoOwner: string;
  repoName: string;
  prompt: string;
};

// never trust incoming data: check every field before it reaches the database
function isCreateTaskBody(body: unknown): body is CreateTaskBody {
  if (typeof body !== 'object' || body === null) {
    return false;
  }
  const { repoOwner, repoName, prompt } = body as Record<string, unknown>;
  return (
    typeof repoOwner === 'string' && repoOwner.length > 0 &&
    typeof repoName === 'string' && repoName.length > 0 &&
    typeof prompt === 'string' && prompt.length > 0
  );
}

// a subscribed Redis connection can only listen, so the API gets its own one just for this
const subscriber = new Bun.RedisClient(REDIS_URL);

// what the server remembers about each open tab
type WatcherData = {
  taskId: string;
  // highest event id sent to this tab, so an event that comes from both history and live is sent once
  lastSentId: number;
  // live events that arrived while this tab's history was still loading; null once history is sent
  pending: string[] | null;
};

type TaskWatch = {
  tabs: Set<ServerWebSocket<WatcherData>>;
  // resolves once Redis is listening; a second tab waits on it so it can't read history too early
  subscribed: Promise<number>;
};

// one entry per task someone is watching: one Redis subscription, shared by all its tabs
const watches = new Map<string, TaskWatch>();

// send an event to one tab, skipping anything it already has
function sendEvent(ws: ServerWebSocket<WatcherData>, raw: string) {
  const { id } = JSON.parse(raw) as { id: number };
  if (id <= ws.data.lastSentId) {
    return;
  }
  ws.data.lastSentId = id;
  ws.send(raw);
}

const server = Bun.serve({
  port: PORT,
  routes: {
    '/tasks': {
      POST: async (req) => {
        const body = await req.json().catch(() => null);

        if (!isCreateTaskBody(body)) {
          return Response.json({ error: 'repoOwner, repoName and prompt are required strings' }, { status: 400 });
        }

        // count + create as one unit, so two requests at the same instant can't both squeeze past the limit
        const task = await prisma.$transaction(async (tx) => {
          // only one request per installation gets past this line at a time; released when the transaction ends.
          // hashtext turns the id into the lock's number, so different installations don't block each other
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${GITHUB_INSTALLATION_ID}))`;

          const active = await tx.task.count({
            where: { installationId: GITHUB_INSTALLATION_ID, status: { in: ['QUEUED', 'RUNNING'] } },
          });

          if (active >= MAX_ACTIVE_TASKS) {
            return null;
          }

          return tx.task.create({
            data: {
              repoOwner: body.repoOwner,
              repoName: body.repoName,
              prompt: body.prompt,
              // until the GitHub install flow exists, every task uses the one installation from .env
              installationId: GITHUB_INSTALLATION_ID,
              // set before adding the job, so a fast worker's RUNNING can never be overwritten by QUEUED
              status: 'QUEUED',
            },
          });
        });

        if (!task) {
          return Response.json(
            { error: `You already have ${MAX_ACTIVE_TASKS} tasks queued or running. Wait for one to finish.` },
            { status: 429 },
          );
        }

        // if the API crashes right here, the task stays QUEUED with no job; the sweeper in the worker re-queues it
        try {
          await enqueueTask(task.id);
        } catch (err) {
          await prisma.task.update({
            where: { id: task.id },
            data: { status: 'FAILED', error: `Could not queue task: ${String(err)}` },
          });
          return Response.json({ error: 'Could not queue task' }, { status: 503 });
        }

        return Response.json({ taskId: task.id, status: task.status }, { status: 201 });
      },
    },

    '/tasks/:id': {
      GET: async (req) => {
        const task = await prisma.task.findUnique({ where: { id: req.params.id } });

        if (!task) {
          return Response.json({ error: 'Task not found' }, { status: 404 });
        }

        return Response.json(task);
      },
    },

    '/tasks/:id/events': async (req, server) => {
      const task = await prisma.task.findUnique({ where: { id: req.params.id }, select: { id: true } });

      if (!task) {
        return Response.json({ error: 'Task not found' }, { status: 404 });
      }

      // switch this HTTP connection to a WebSocket; data becomes ws.data
      if (server.upgrade(req, { data: { taskId: task.id, lastSentId: 0, pending: [] } })) {
        return;
      }

      return Response.json({ error: 'Expected a WebSocket connection' }, { status: 426 });
    },
  },

  websocket: {
    data: {} as WatcherData,

    async open(ws) {
      const { taskId } = ws.data;

      // 1) subscribe first (only the first tab really subscribes; later tabs reuse it)
      let watch = watches.get(taskId);
      if (!watch) {
        const tabs = new Set<ServerWebSocket<WatcherData>>();
        const subscribed = subscriber.subscribe(taskChannel(taskId), (raw) => {
          for (const tab of tabs) {
            // still loading history? hold it. Otherwise send it now.
            if (tab.data.pending) {
              tab.data.pending.push(raw);
            } else {
              sendEvent(tab, raw);
            }
          }
        });
        watch = { tabs, subscribed };
        watches.set(taskId, watch);
      }
      watch.tabs.add(ws);
      await watch.subscribed;

      // 2) then read history: no gap is possible, at worst duplicates (sendEvent skips them)
      const history = await prisma.taskEvent.findMany({ where: { taskId }, orderBy: { id: 'asc' } });
      for (const event of history) {
        sendEvent(ws, JSON.stringify(event));
      }

      // 3) send whatever arrived live while history was loading, then switch to live mode
      const pending = ws.data.pending ?? [];
      ws.data.pending = null;
      for (const raw of pending) {
        sendEvent(ws, raw);
      }
    },

    // this stream only goes server -> browser, so messages from the browser are ignored
    message() {},

    close(ws) {
      const { taskId } = ws.data;
      const watch = watches.get(taskId);
      if (!watch) {
        return;
      }
      watch.tabs.delete(ws);

      // last tab left: stop listening to this task
      if (watch.tabs.size === 0) {
        watches.delete(taskId);
        subscriber.unsubscribe(taskChannel(taskId)).catch((err) => console.error('[ws] Unsubscribe failed:', err));
      }
    },
  },

  // anything that doesn't match a route above
  fetch() {
    return Response.json({ error: 'Not found' }, { status: 404 });
  },
});

console.log(`API listening on ${server.url}`);
