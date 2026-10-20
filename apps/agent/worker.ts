import { Worker } from 'bullmq';
import { prisma } from './db';
import { createRedisConnection, TASK_QUEUE, type TaskJob } from './queue';
import { runTask } from './runTask';

// how many tasks this one worker process runs at the same time; run more processes to scale further
const CONCURRENCY = 2;

const worker = new Worker<TaskJob>(
  TASK_QUEUE,
  async (job) => {
    const task = await prisma.task.findUnique({ where: { id: job.data.taskId } });

    if (!task) {
      throw new Error(`Task ${job.data.taskId} not found`);
    }

    console.log(`[worker] Starting task ${task.id}: ${task.prompt}`);
    await prisma.task.update({
      where: { id: task.id },
      data: { status: 'RUNNING', startedAt: new Date(), error: null },
    });

    try {
      const answer = await runTask({
        repoOwner: task.repoOwner,
        repoName: task.repoName,
        prompt: task.prompt,
        installationId: task.installationId,
      });

      await prisma.task.update({
        where: { id: task.id },
        data: {
          status: 'COMPLETED',
          // the model's final content is usually a string, but can be a list of content parts
          result: typeof answer === 'string' ? answer : JSON.stringify(answer ?? null),
          finishedAt: new Date(),
        },
      });
      console.log(`[worker] Completed task ${task.id}`);
    } catch (err) {
      await prisma.task.update({
        where: { id: task.id },
        data: { status: 'FAILED', error: String(err), finishedAt: new Date() },
      });
      console.error(`[worker] Failed task ${task.id}:`, err);
      // rethrow so BullMQ also marks the job as failed
      throw err;
    }
  },
  {
    connection: createRedisConnection(),
    concurrency: CONCURRENCY,
  },
);

console.log(`[worker] Waiting for jobs on "${TASK_QUEUE}" (concurrency ${CONCURRENCY})`);

// Ctrl+C: stop taking new jobs and let the current ones finish instead of dying mid-task
process.on('SIGINT', async () => {
  console.log('[worker] Shutting down...');
  await worker.close();
  await prisma.$disconnect();
  process.exit(0);
});
