import { prisma } from './db';
import type { TaskEventType } from './runTask';

const REDIS_URL = process.env.REDIS_URL;

if (!REDIS_URL) {
  throw new Error('Set REDIS_URL in apps/agent/.env');
}

// a separate connection just for publishing events
const publisher = new Bun.RedisClient(REDIS_URL);

// each task gets its own channel, so a viewer only hears their own task
export function taskChannel(taskId: string) {
  return `task:${taskId}`;
}

// history first (Postgres), then live (Redis pub/sub). Events are only for watching,
// so a failed event is logged and never crashes the task.
export async function emitTaskEvent(taskId: string, type: TaskEventType, message: string) {
  try {
    const event = await prisma.taskEvent.create({ data: { taskId, type, message } });
    // publish the saved row (with id + createdAt) so live and history events look the same
    await publisher.publish(taskChannel(taskId), JSON.stringify(event));
  } catch (err) {
    console.error(`[events] Failed to emit ${type} event for task ${taskId}:`, err);
  }
}
