import type { ServerWebSocket } from 'bun';
import { createSession, deleteSession, getUser, isAllowed, randomToken, SESSION_COOKIE } from './auth';
import { prisma } from './db';
import { taskChannel } from './events';
import { exchangeOAuthCode, getGitHubUser, getUserInstallations, listInstallationRepos } from './github';
import { enqueueTask } from './queue';
import app from './web/index.html';

const {
  REDIS_URL, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_APP_SLUG, APP_URL, GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_PATH,
} = process.env;

if (!GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET || !GITHUB_APP_SLUG || !APP_URL) {
  throw new Error('Set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_APP_SLUG and APP_URL in apps/agent/.env');
}

if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY_PATH) {
  throw new Error('Set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_PATH in apps/agent/.env');
}

// the API lists repos for the repo picker, which needs the app's own credentials
const githubApp = {
  appId: GITHUB_APP_ID,
  privateKey: await Bun.file(GITHUB_APP_PRIVATE_KEY_PATH).text(),
};

const OAUTH_CALLBACK_URL = `${APP_URL}/auth/callback`;
// cookies only travel over https in production; localhost is plain http
const cookieOptions = { httpOnly: true, secure: APP_URL.startsWith('https://'), sameSite: 'lax', path: '/' } as const;

if (!REDIS_URL) {
  throw new Error('Set REDIS_URL in apps/agent/.env');
}

const PORT = Number(process.env.PORT ?? 3000);

// how many QUEUED + RUNNING tasks one user may have at once
const MAX_ACTIVE_TASKS = 3;

const notSignedIn = () => Response.json({ error: 'Not signed in' }, { status: 401 });
// someone else's task looks exactly like a missing one, so task ids can't be probed
const taskNotFound = () => Response.json({ error: 'Task not found' }, { status: 404 });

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
  // kept so close() can remove exactly this listener, not every listener on the channel
  listener: (raw: string) => void;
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
  // in development Bun rebuilds the page on save; in production it serves a prebuilt bundle
  development: process.env.NODE_ENV !== 'production',
  routes: {
    // the web app: both pages load the same index.html, and React picks the screen from the URL
    '/': app,
    '/t/:id': app,

    '/auth/login': (req) => {
      // CSRF protection: remember a random value and check that GitHub sends the same one back
      const state = randomToken();
      req.cookies.set('oauth_state', state, { ...cookieOptions, maxAge: 10 * 60 });

      const url = new URL('https://github.com/login/oauth/authorize');
      url.searchParams.set('client_id', GITHUB_CLIENT_ID);
      url.searchParams.set('redirect_uri', OAUTH_CALLBACK_URL);
      url.searchParams.set('state', state);
      return Response.redirect(url.toString(), 302);
    },

    // starts an install from our side, so it carries a state value like a normal sign-in;
    // with "Request user authorization during installation" on, GitHub comes back to /auth/callback
    '/github/install': (req) => {
      const state = randomToken();
      req.cookies.set('oauth_state', state, { ...cookieOptions, maxAge: 10 * 60 });
      return Response.redirect(`https://github.com/apps/${GITHUB_APP_SLUG}/installations/new?state=${state}`, 302);
    },

    '/auth/callback': async (req) => {
      const url = new URL(req.url);
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const expectedState = req.cookies.get('oauth_state');
      req.cookies.delete('oauth_state', { path: '/' });

      // a sign-in we didn't start (or an old or forged link): refuse it
      if (!code || !state || state !== expectedState) {
        return Response.json({ error: 'Invalid sign-in request, please try again' }, { status: 400 });
      }

      let githubUser: { id: number; login: string };
      let installations: { id: string; accountLogin: string }[];
      try {
        const userToken = await exchangeOAuthCode(GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, code, OAUTH_CALLBACK_URL);
        githubUser = await getGitHubUser(userToken);
        installations = await getUserInstallations(userToken);
      } catch (err) {
        console.error('[auth] Sign-in failed:', err);
        return Response.json({ error: 'Sign-in with GitHub failed, please try again' }, { status: 400 });
      }

      // invite-only: no user row and no session for anyone not on the list
      if (!isAllowed(githubUser.login)) {
        console.warn(`[auth] Refused sign-in from ${githubUser.login}: not on ALLOWED_GITHUB_USERS`);
        return new Response('Sorry, loh is invite-only right now.', { status: 403 });
      }

      // first sign-in creates the user; later sign-ins just refresh the login name
      const user = await prisma.user.upsert({
        where: { githubId: githubUser.id },
        create: { githubId: githubUser.id, login: githubUser.login },
        update: { login: githubUser.login },
      });

      // sync which installations this user may use, straight from GitHub.
      // The installation_id in the URL is never trusted, or even read
      for (const installation of installations) {
        await prisma.installation.upsert({
          where: { id: installation.id },
          create: installation,
          update: { accountLogin: installation.accountLogin },
        });
      }
      await prisma.user.update({
        where: { id: user.id },
        // set = replace the user's list, so installations they lost access to are removed
        data: { installations: { set: installations.map(({ id }) => ({ id })) } },
      });

      const session = await createSession(user.id);
      req.cookies.set(SESSION_COOKIE, session.token, { ...cookieOptions, maxAge: session.maxAgeSeconds });

      return Response.redirect(`${APP_URL}/`, 302);
    },

    '/me': async (req) => {
      const user = await getUser(req);

      if (!user) {
        return notSignedIn();
      }

      const installations = await prisma.installation.findMany({ where: { users: { some: { id: user.id } } } });
      return Response.json({ id: user.id, login: user.login, installations });
    },

    // POST, not GET: a GET could be triggered from another site by something as simple as an <img> tag
    '/auth/logout': {
      POST: async (req) => {
        const token = req.cookies.get(SESSION_COOKIE);

        if (token) {
          await deleteSession(token);
        }

        req.cookies.delete(SESSION_COOKIE, { path: '/' });
        return Response.json({ ok: true });
      },
    },

    '/repos': async (req) => {
      const user = await getUser(req);

      if (!user) {
        return notSignedIn();
      }

      const installations = await prisma.installation.findMany({ where: { users: { some: { id: user.id } } } });
      // ask GitHub for each installation's repos at the same time
      const lists = await Promise.all(installations.map((installation) => listInstallationRepos(githubApp, installation.id)));
      return Response.json(lists.flat());
    },

    '/tasks': {
      // newest first, without the big checkpoint data the list doesn't need
      GET: async (req) => {
        const user = await getUser(req);

        if (!user) {
          return notSignedIn();
        }

        const tasks = await prisma.task.findMany({
          where: { userId: user.id },
          orderBy: { createdAt: 'desc' },
          take: 50,
          select: {
            id: true, repoOwner: true, repoName: true, prompt: true, status: true,
            createdAt: true, startedAt: true, finishedAt: true,
          },
        });
        return Response.json(tasks);
      },

      POST: async (req) => {
        const user = await getUser(req);

        if (!user) {
          return notSignedIn();
        }

        // a second check, so a session from before the list changed can't start tasks
        if (!isAllowed(user.login)) {
          return Response.json({ error: 'loh is invite-only right now' }, { status: 403 });
        }

        const body = await req.json().catch(() => null);

        if (!isCreateTaskBody(body)) {
          return Response.json({ error: 'repoOwner, repoName and prompt are required strings' }, { status: 400 });
        }

        // the installation for this repo's owner, and only if this user may use it
        const installation = await prisma.installation.findFirst({
          where: {
            accountLogin: { equals: body.repoOwner, mode: 'insensitive' },
            users: { some: { id: user.id } },
          },
        });

        if (!installation) {
          return Response.json(
            { error: `The app isn't installed on ${body.repoOwner} for you. Install it at ${APP_URL}/github/install` },
            { status: 400 },
          );
        }

        // count + create as one unit, so two requests at the same instant can't both squeeze past the limit
        const task = await prisma.$transaction(async (tx) => {
          // only one request per user gets past this line at a time; released when the transaction ends.
          // hashtext turns the id into the lock's number, so different users don't block each other
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${user.id}))`;

          const active = await tx.task.count({
            where: { userId: user.id, status: { in: ['QUEUED', 'RUNNING'] } },
          });

          if (active >= MAX_ACTIVE_TASKS) {
            return null;
          }

          return tx.task.create({
            data: {
              repoOwner: body.repoOwner,
              repoName: body.repoName,
              prompt: body.prompt,
              installationId: installation.id,
              userId: user.id,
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
        const user = await getUser(req);

        if (!user) {
          return notSignedIn();
        }

        // the checkpoint holds the whole conversation; the page doesn't need it
        const task = await prisma.task.findFirst({ where: { id: req.params.id, userId: user.id }, omit: { checkpoint: true } });

        if (!task) {
          return taskNotFound();
        }

        return Response.json(task);
      },
    },

    '/tasks/:id/events': async (req, server) => {
      // browsers send cookies on the WebSocket upgrade request too, so the same check works here
      const user = await getUser(req);

      if (!user) {
        return notSignedIn();
      }

      const task = await prisma.task.findFirst({ where: { id: req.params.id, userId: user.id }, select: { id: true } });

      if (!task) {
        return taskNotFound();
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
        const listener = (raw: string) => {
          for (const tab of tabs) {
            // still loading history? hold it. Otherwise send it now.
            if (tab.data.pending) {
              tab.data.pending.push(raw);
            } else {
              sendEvent(tab, raw);
            }
          }
        };
        const subscribed = subscriber.subscribe(taskChannel(taskId), listener);
        watch = { tabs, subscribed, listener };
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
        // the tab can close before subscribe() has finished (e.g. a quick reload);
        // wait for it first, otherwise Redis isn't listening yet and unsubscribe throws
        watch.subscribed
          .then(() => subscriber.unsubscribe(taskChannel(taskId), watch.listener))
          .catch((err) => console.error('[ws] Unsubscribe failed:', err));
      }
    },
  },

  // anything that doesn't match a route above
  fetch() {
    return Response.json({ error: 'Not found' }, { status: 404 });
  },
});

console.log(`API listening on ${server.url}`);
