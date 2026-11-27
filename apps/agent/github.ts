import { createPrivateKey, sign } from 'node:crypto';

const GITHUB_API = 'https://api.github.com';

export type GitHubAppConfig = {
  appId: string;
  // PEM contents of the private key downloaded from the GitHub App settings page
  privateKey: string;
};

function base64url(input: string | Buffer) {
  return Buffer.from(input).toString('base64url');
}

// A short-lived (max 10 min) JWT that authenticates as the GitHub App itself.
// It can only be used to mint installation tokens, not to touch repos.
function createAppJwt({ appId, privateKey }: GitHubAppConfig) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  // iat is backdated to tolerate clock drift between us and GitHub
  const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: appId }));
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), createPrivateKey(privateKey));
  return `${header}.${payload}.${base64url(signature)}`;
}

async function githubRequest<T>(path: string, token: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${GITHUB_API}${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...init.headers,
    },
  });

  if (!response.ok) {
    throw new Error(`GitHub ${init.method ?? 'GET'} ${path} failed: ${response.status} ${await response.text()}`);
  }

  return (response.status === 204 ? undefined : await response.json()) as T;
}

export type InstallationToken = {
  token: string;
  expiresAt: string;
};

// Mints a 1-hour installation token scoped to a single repo with only the
// permissions the agent needs to push a branch and open a PR.
export async function createInstallationToken(
  config: GitHubAppConfig,
  installationId: string,
  repo: string,
): Promise<InstallationToken> {
  const result = await githubRequest<{ token: string; expires_at: string }>(
    `/app/installations/${installationId}/access_tokens`,
    createAppJwt(config),
    {
      method: 'POST',
      body: JSON.stringify({
        repositories: [repo],
        permissions: { contents: 'write', pull_requests: 'write' },
      }),
    },
  );

  return { token: result.token, expiresAt: result.expires_at };
}

export async function revokeInstallationToken(token: string) {
  await githubRequest<void>('/installation/token', token, { method: 'DELETE' });
}

// The "<slug>[bot]" identity, so commits made by the agent are attributed to the app.
// The app JWT only works on /app endpoints, so the user lookup uses the installation token.
export async function getAppBotIdentity(config: GitHubAppConfig, installationToken: string) {
  const app = await githubRequest<{ slug: string }>('/app', createAppJwt(config));
  const login = `${app.slug}[bot]`;
  const user = await githubRequest<{ id: number }>(`/users/${encodeURIComponent(login)}`, installationToken);
  return { name: login, email: `${user.id}+${login}@users.noreply.github.com` };
}

// sign-in step 2: swap the one-time code from the redirect for a user access token (server to server).
// The code is useless without the client secret, so seeing it in a URL doesn't help anyone
export async function exchangeOAuthCode(clientId: string, clientSecret: string, code: string, redirectUri: string) {
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri }),
  });
  const data = (await res.json()) as { access_token?: string; error_description?: string };

  if (!data.access_token) {
    throw new Error(`GitHub sign-in failed: ${data.error_description ?? res.status}`);
  }

  return data.access_token;
}

// who does this user token belong to?
export async function getGitHubUser(userToken: string) {
  const res = await fetch('https://api.github.com/user', {
    headers: { Authorization: `Bearer ${userToken}`, Accept: 'application/vnd.github+json' },
  });

  if (!res.ok) {
    throw new Error(`GitHub GET /user failed: ${res.status}`);
  }

  return (await res.json()) as { id: number; login: string };
}

// installations of this app the user can access; asked with the user's own token, so it can't be faked
export async function getUserInstallations(userToken: string) {
  const res = await fetch('https://api.github.com/user/installations', {
    headers: { Authorization: `Bearer ${userToken}`, Accept: 'application/vnd.github+json' },
  });

  if (!res.ok) {
    throw new Error(`GitHub GET /user/installations failed: ${res.status}`);
  }

  const data = (await res.json()) as { installations: { id: number; account: { login: string } }[] };
  return data.installations.map((installation) => ({
    id: String(installation.id),
    accountLogin: installation.account.login,
  }));
}

// every repo the app can access in one installation (for the repo picker);
// a read-only metadata token, revoked right after
export async function listInstallationRepos(config: GitHubAppConfig, installationId: string) {
  const { token } = await githubRequest<{ token: string }>(
    `/app/installations/${installationId}/access_tokens`,
    createAppJwt(config),
    { method: 'POST', body: JSON.stringify({ permissions: { metadata: 'read' } }) },
  );

  try {
    const data = await githubRequest<{ repositories: { name: string; owner: { login: string } }[] }>(
      '/installation/repositories?per_page=100',
      token,
    );
    return data.repositories.map((repo) => ({ owner: repo.owner.login, name: repo.name }));
  } finally {
    await revokeInstallationToken(token).catch(() => {});
  }
}
