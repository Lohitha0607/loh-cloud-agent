import { Icon, Logo } from './Icon';

export function SignIn() {
  return (
    <div className="signin">
      <div className="signin-card">
        <Logo size={44} />
        <h1>Welcome to loh</h1>
        <p>Your cloud coding agent. It works on your repos and opens pull requests.</p>
        {/* a full page navigation, not fetch: GitHub's sign-in page has to open in the browser */}
        <a className="button button-primary button-wide" href="/auth/login">
          <Icon name="github" />
          Continue with GitHub
        </a>
      </div>
    </div>
  );
}
