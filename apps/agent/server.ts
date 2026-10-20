import { prisma } from './db';
import { taskQueue } from './queue';

const { GITHUB_INSTALLATION_ID } = process.env;

if (!GITHUB_INSTALLATION_ID) {
  throw new Error('Set GITHUB_INSTALLATION_ID in apps/agent/.env');
}

const PORT = Number(process.env.PORT ?? 3000);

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

const server = Bun.serve({
  port: PORT,
  routes: {
    '/tasks': {
      POST: async (req) => {
        const body = await req.json().catch(() => null);

        if (!isCreateTaskBody(body)) {
          return Response.json({ error: 'repoOwner, repoName and prompt are required strings' }, { status: 400 });
        }

        const task = await prisma.task.create({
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

        try {
          // jobId = task id, so the same task can never be queued twice;
          // attempts: 1 because without checkpoints a retry would start over (and could open a duplicate PR)
          await taskQueue.add('run', { taskId: task.id }, { jobId: task.id, attempts: 1 });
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
  },

  // anything that doesn't match a route above
  fetch() {
    return Response.json({ error: 'Not found' }, { status: 404 });
  },
});

console.log(`API listening on ${server.url}`);
