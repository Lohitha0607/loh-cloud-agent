import { useEffect, useState } from 'react';
import type { TaskEvent } from './api';

// live events for one task: the server sends the history first, then new events as they happen
export function useTaskEvents(taskId: string) {
  const [events, setEvents] = useState<TaskEvent[]>([]);

  useEffect(() => {
    setEvents([]);
    // same origin, so the browser sends the session cookie with the upgrade request
    const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${protocol}://${location.host}/tasks/${taskId}/events`);

    ws.onmessage = (message) => {
      const event = JSON.parse(message.data) as TaskEvent;
      // new state -> React redraws -> a new line appears
      setEvents((previous) => [...previous, event]);
    };

    // leaving the page (or switching tasks) closes the connection
    return () => ws.close();
  }, [taskId]);

  return events;
}
