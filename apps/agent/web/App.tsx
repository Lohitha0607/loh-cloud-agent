import { useCallback, useEffect, useState } from 'react';
import { getMe, type Me } from './api';
import { Logo } from './components/Icon';
import { Home } from './components/Home';
import { Sidebar } from './components/Sidebar';
import { SignIn } from './components/SignIn';
import { TaskView } from './components/TaskView';

// a tiny router: the URL path decides the page, and navigate() changes it without reloading
function usePath() {
  const [path, setPath] = useState(location.pathname);

  useEffect(() => {
    // the browser's back/forward buttons
    const onPopState = () => setPath(location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((to: string) => {
    history.pushState(null, '', to);
    setPath(to);
  }, []);

  return [path, navigate] as const;
}

export function App() {
  // undefined = still checking, null = signed out
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [path, navigate] = usePath();
  // bumped after creating a task, so the sidebar reloads right away
  const [tasksVersion, setTasksVersion] = useState(0);

  useEffect(() => {
    getMe().then(setMe).catch(() => setMe(null));
  }, []);

  if (me === undefined) {
    return (
      <div className="boot">
        <Logo size={36} />
      </div>
    );
  }

  if (me === null) {
    return <SignIn />;
  }

  const taskId = path.match(/^\/t\/([^/]+)/)?.[1];

  return (
    <div className="app">
      <Sidebar
        me={me}
        activeTaskId={taskId}
        navigate={navigate}
        tasksVersion={tasksVersion}
        onSignedOut={() => setMe(null)}
      />
      <main className="main">
        {taskId ? (
          // key: a different task gets a fresh TaskView (and a fresh WebSocket)
          <TaskView key={taskId} taskId={taskId} />
        ) : (
          <Home
            me={me}
            onCreated={(id) => {
              setTasksVersion((v) => v + 1);
              navigate(`/t/${id}`);
            }}
          />
        )}
      </main>
    </div>
  );
}
