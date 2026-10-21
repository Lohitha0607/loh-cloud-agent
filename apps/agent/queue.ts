import { Queue, createBunRedisClient } from 'bullmq';

const REDIS_URL = process.env.REDIS_URL;

if (!REDIS_URL) {
  throw new Error('Set REDIS_URL in apps/agent/.env');
}

// the queue's name: the API adds jobs to it, the worker reads jobs from it
export const TASK_QUEUE = 'tasks';

// what each job carries: only the task id; the full task lives in Postgres
export type TaskJob = {
  taskId: string;
};

// each Queue and Worker gets its own Redis connection (a waiting worker keeps its connection busy)
export function createRedisConnection() {
  return createBunRedisClient(new Bun.RedisClient(REDIS_URL));
}

// the API uses this to add jobs
export const taskQueue = new Queue<TaskJob>(TASK_QUEUE, {
  connection: createRedisConnection(),
});

// the one way to queue a task, shared by the API and the sweeper.
// jobId = task id makes this idempotent: adding the same task again is ignored while its job exists.
// with checkpoints a retry continues instead of starting over, so retrying is safe;
// exponential backoff waits 10s, then 20s, giving a flaky API time to recover
export async function enqueueTask(taskId: string) {
  await taskQueue.add('run', { taskId }, {
    jobId: taskId,
    attempts: 3,
    backoff: { type: 'exponential', delay: 10_000 },
  });
}
