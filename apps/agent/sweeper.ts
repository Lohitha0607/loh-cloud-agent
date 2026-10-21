import { prisma } from './db';
import { emitTaskEvent } from './events';
import { enqueueTask, taskQueue } from './queue';

// a QUEUED task normally gets picked up within seconds; this long without a job means something went wrong
const STUCK_AFTER_MS = 2 * 60_000;

// fixes the dual-write gap: the task was saved in Postgres but its job never reached Redis
// (e.g. the API crashed between the two writes). Safe to run from many workers at once,
// because enqueueTask is idempotent.
async function requeueStuckTasks() {
  const stuckTasks = await prisma.task.findMany({
    where: {
      status: 'QUEUED',
      updatedAt: { lt: new Date(Date.now() - STUCK_AFTER_MS) },
    },
    select: { id: true },
  });

  for (const { id } of stuckTasks) {
    // the job is still in Redis (waiting, or running a long task), so the task isn't actually stuck
    if (await taskQueue.getJob(id)) {
      continue;
    }

    await enqueueTask(id);
    console.log(`[sweeper] Re-queued stuck task ${id}`);
  }
}

// the other direction: BullMQ gave up on a job by itself (it lost its worker more than maxStalledCount
// times, so our catch block never ran), but Postgres still says RUNNING. Marked FAILED rather than
// re-queued, so a task that crashes the worker every time can't loop forever.
async function failAbandonedTasks() {
  const runningTasks = await prisma.task.findMany({
    where: { status: 'RUNNING' },
    select: { id: true },
  });

  for (const { id } of runningTasks) {
    const job = await taskQueue.getJob(id);
    const state = job ? await job.getState() : 'missing';

    if (state !== 'failed' && state !== 'missing') {
      continue;
    }

    const error = `Job ${state}: ${job?.failedReason ?? 'not found in the queue'}`;
    // only if still RUNNING, in case a worker finished it in the meantime
    const { count } = await prisma.task.updateMany({
      where: { id, status: 'RUNNING' },
      data: { status: 'FAILED', error, finishedAt: new Date() },
    });

    if (count > 0) {
      await emitTaskEvent(id, 'error', error);
      await emitTaskEvent(id, 'status', 'FAILED');
      console.log(`[sweeper] Marked abandoned task ${id} FAILED (${error})`);
    }
  }
}

export async function sweepStuckTasks() {
  await requeueStuckTasks();
  await failAbandonedTasks();
}
