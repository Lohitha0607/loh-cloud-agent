import { prisma } from './db';

export const SESSION_COOKIE = 'session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

// 32 random bytes: impossible to guess
export function randomToken() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
}

// the database only ever sees this hash, never the cookie value itself,
// so a leaked copy of the database can't be used to sign in as anyone
function hashToken(token: string) {
  return new Bun.CryptoHasher('sha256').update(token).digest('hex');
}

export async function createSession(userId: string) {
  const token = randomToken();
  await prisma.session.create({
    data: { id: hashToken(token), userId, expiresAt: new Date(Date.now() + SESSION_TTL_MS) },
  });
  return { token, maxAgeSeconds: SESSION_TTL_MS / 1000 };
}

// cookie -> session -> user, or null when not signed in (or the session expired)
export async function getUser(req: Bun.BunRequest) {
  const token = req.cookies.get(SESSION_COOKIE);

  if (!token) {
    return null;
  }

  const session = await prisma.session.findUnique({ where: { id: hashToken(token) }, include: { user: true } });

  if (!session || session.expiresAt < new Date()) {
    return null;
  }

  return session.user;
}

// invite-only: ALLOWED_GITHUB_USERS=alice,bob in .env. Unset = anyone may sign in (fine on localhost, not in production)
const allowedUsers = (process.env.ALLOWED_GITHUB_USERS ?? '')
  .split(',')
  .map((name) => name.trim().toLowerCase())
  .filter(Boolean);

if (allowedUsers.length === 0) {
  console.warn('[auth] ALLOWED_GITHUB_USERS is not set: anyone with a GitHub account can sign in and start tasks');
}

export function isAllowed(login: string) {
  return allowedUsers.length === 0 || allowedUsers.includes(login.toLowerCase());
}

export async function deleteSession(token: string) {
  await prisma.session.deleteMany({ where: { id: hashToken(token) } });
}
