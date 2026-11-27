import type { Me } from '../api';
import { Composer } from './Composer';
import { Logo } from './Icon';

export function Home({ me, onCreated }: { me: Me; onCreated: (taskId: string) => void }) {
  return (
    <div className="home">
      <div className="home-inner">
        <div className="home-title">
          <Logo size={30} />
          <h1>What should loh work on?</h1>
        </div>

        {me.installations.length === 0 ? (
          <div className="notice">
            <p>loh isn't installed on any of your repos yet.</p>
            <a className="button button-primary" href="/github/install">Install on GitHub</a>
          </div>
        ) : (
          <Composer onCreated={onCreated} />
        )}

        <p className="home-hint">
          loh works in its own cloud sandbox and can open a pull request when it's done.
        </p>
      </div>
    </div>
  );
}
