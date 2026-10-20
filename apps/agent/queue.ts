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
