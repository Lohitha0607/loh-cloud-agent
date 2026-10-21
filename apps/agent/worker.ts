import { UnrecoverableError, Worker } from 'bullmq';
import { prisma } from './db';
import { Prisma } from './generated/prisma/client';
import { createRedisConnection, TASK_QUEUE, type TaskJob } from './queue';
import { emitTaskEvent } from './events';
import { runTask, TaskLimitError, type Checkpoint, type Checkpointing, type EmitEvent } from './runTask';
import { sweepStuckTasks } from './sweeper';

// how many tasks this one worker process runs at the same time; run more processes to scale further
const CONCURRENCY = 2;
// hard limits per task, so one bad task can't run or spend forever
const TASK_TIME_LIMIT_MS = 20 * 60_000;
const TASK_MAX_COST_USD = 1;

const worker = new Worker<TaskJob>(
  TASK_QUEUE,
  async (job) => {
    const task = await prisma.task.findUnique({ where: { id: job.data.taskId } });

    if (!task) {
      throw new Error(`Task ${job.data.taskId} not found`);
    }

    // a finished task must never run again (e.g. a duplicate job, or the API marked it FAILED
    // because queueing looked like it failed but the job actually got through)
    if (task.status === 'COMPLETED' || task.status === 'FAILED') {
      console.log(`[worker] Skipping task ${task.id}: already ${task.status}`);
      return;
    }

    // the worker knows the task id, so runTask can just say what happened;
    // also printed here so checkpoints and resumes show up in the worker terminal
    const emit: EmitEvent = async (type, message) => {
      console.log(`[${task.id.slice(0, 8)}] ${type}: ${message.slice(0, 300)}`);
      await emitTaskEvent(task.id, type, message);
    };

    // runTask says when to save; the worker decides where (code on GitHub, messages in Postgres)
    const checkpointing: Checkpointing = {
      wipBranch: `wip/${task.id}`,
      saved: task.checkpoint as unknown as Checkpoint | null,
      save: async (checkpoint) => {
        await prisma.task.update({
          where: { id: task.id },
          data: { checkpoint: checkpoint as unknown as Prisma.InputJsonValue },
        });
      },
    };

    // the first start, kept across retries and resumes, so crashing can't buy a task extra time
    const startedAt = task.startedAt ?? new Date();
    const limits = { deadline: startedAt.getTime() + TASK_TIME_LIMIT_MS, maxCostUsd: TASK_MAX_COST_USD };

    console.log(`[worker] Starting task ${task.id} (attempt ${job.attemptsMade + 1}): ${task.prompt}`);
    await prisma.task.update({
      where: { id: task.id },
      data: { status: 'RUNNING', startedAt, error: null },
    });
    await emit('status', 'RUNNING');

    try {
      const answer = await runTask({
        repoOwner: task.repoOwner,
        repoName: task.repoName,
        prompt: task.prompt,
        installationId: task.installationId,
      }, emit, checkpointing, limits);
      // the model's final content is usually a string, but can be a list of content parts
      const result = typeof answer === 'string' ? answer : JSON.stringify(answer ?? null);

      await prisma.task.update({
        where: { id: task.id },
        data: { status: 'COMPLETED', result, finishedAt: new Date(), checkpoint: Prisma.DbNull },
      });
      await emit('answer', result);
      await emit('status', 'COMPLETED');
      console.log(`[worker] Completed task ${task.id}`);
    } catch (err) {
      const attempts = job.opts.attempts ?? 1;
      const isLastAttempt = job.attemptsMade + 1 >= attempts;
      // a limit is permanent: retrying would hit the same wall
      const permanent = err instanceof TaskLimitError;

      if (isLastAttempt || permanent) {
        await prisma.task.update({
          where: { id: task.id },
          data: { status: 'FAILED', error: String(err), finishedAt: new Date() },
        });
        await emit('error', String(err));
        await emit('status', 'FAILED');
        console.error(`[worker] Failed task ${task.id}:`, err);
      } else {
        // a retry is coming: back to QUEUED (FAILED would make the guard skip it) and keep the checkpoint
        await prisma.task.update({
          where: { id: task.id },
          data: { status: 'QUEUED', error: String(err) },
        });
        await emit('log', `Attempt ${job.attemptsMade + 1} of ${attempts} failed, retrying: ${String(err)}`);
        await emit('status', 'QUEUED');
        console.error(`[worker] Attempt ${job.attemptsMade + 1} failed for task ${task.id}, retrying:`, err);
      }
      // rethrow so BullMQ schedules the retry, or marks the job failed after the last attempt;
      // UnrecoverableError tells BullMQ to skip the remaining attempts
      throw permanent ? new UnrecoverableError(err.message) : err;
    }
  },
  {
    connection: createRedisConnection(),
    concurrency: CONCURRENCY,
    // how many times a job may lose its worker (crash, kill -9) before BullMQ fails it;
    // each time, the next run resumes from the checkpoint
    maxStalledCount: 2,
  },
);

console.log(`[worker] Waiting for jobs on "${TASK_QUEUE}" (concurrency ${CONCURRENCY})`);

// every worker also runs the sweeper; with several workers that's harmless because re-queueing is idempotent
const SWEEP_INTERVAL_MS = 60_000;

function sweep() {
  sweepStuckTasks().catch((err) => console.error('[sweeper] Failed:', err));
}

sweep();
const sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS);

// Ctrl+C: stop taking new jobs and let the current ones finish instead of dying mid-task
process.on('SIGINT', async () => {
  console.log('[worker] Shutting down...');
  clearInterval(sweepTimer);
  await worker.close();
  await prisma.$disconnect();
  process.exit(0);
});
