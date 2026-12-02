// "Sign in with GitHub" (AUTH_MODE=github): the full OAuth round trip against a stubbed
// GitHub, plus the ways it must refuse (state mismatch, new or blocked accounts, forged
// or tampered session cookies, cross-site logout).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import { config, assertSafeConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { createGithubAuth, parseCookies } from '../src/github-auth.js';

const ORIGIN = 'https://learn.example.test';
const DAY = 86_400_000;

const fakeSandboxes = {
  status: () => ({ running: false }),
  get: () => null,
  touch() {},
};

// Stubbed GitHub: the code "good" belongs to an old account, "fresh" to a 2-day-old one,
// "blocked" to a blocked login.
const accounts = {
  good: { id: 42, login: 'octo', name: 'Octo Cat', created_at: new Date(Date.now() - 400 * DAY).toISOString() },
  fresh: { id: 43, login: 'newbie', name: '', created_at: new Date(Date.now() - 2 * DAY).toISOString() },
  blocked: { id: 44, login: 'Spammer', name: 'x', created_at: new Date(Date.now() - 900 * DAY).toISOString() },
};
const realFetch = globalThis.fetch;
const githubCalls = [];
function fakeGithub(url, init = {}) {
  githubCalls.push(String(url));
  if (String(url) === 'https://github.com/login/oauth/access_token') {
    const { code, client_secret: secret } = JSON.parse(init.body);
    if (secret !== 'test-secret' || !accounts[code]) return Response.json({ error: 'bad_verification_code' });
    return Response.json({ access_token: `tok-${code}`, token_type: 'bearer' });
  }
  if (String(url) === 'https://api.github.com/user') {
    const code = init.headers.authorization.replace('Bearer tok-', '');
    return Response.json(accounts[code]);
  }
  return new Response('not found', { status: 404 });
}

let app;
before(async () => {
  Object.assign(config, { publicOrigin: ORIGIN });
  config.progress.store = 'memory';
  config.auth.mode = 'github';
  Object.assign(config.auth.github, {
    clientId: 'test-client',
    clientSecret: 'test-secret',
    sessionSecret: 'x'.repeat(48),
    minAccountAgeDays: 30,
    blockedUsers: ['spammer'],
  });
  globalThis.fetch = fakeGithub;
  app = await buildServer({ sandboxes: fakeSandboxes, logger: false });
});
after(async () => {
  globalThis.fetch = realFetch;
  await app.close();
});

const setCookies = (res) => [res.headers['set-cookie']].flat().filter(Boolean);
const cookieValue = (res, name) => {
  const c = setCookies(res).find((x) => x.startsWith(`${name}=`));
  return c && c.slice(name.length + 1).split(';')[0];
};

async function signIn(code) {
  const login = await app.inject({ url: '/auth/login' });
  assert.equal(login.statusCode, 302);
  const to = new URL(login.headers.location);
  assert.equal(to.origin + to.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(to.searchParams.get('client_id'), 'test-client');
  assert.equal(to.searchParams.get('redirect_uri'), `${ORIGIN}/auth/callback`);
  assert.equal(to.searchParams.get('scope'), null, 'no OAuth scopes are requested');
  const state = to.searchParams.get('state');
  assert.equal(cookieValue(login, '__Host-pit_oauth'), state);
  const cb = await app.inject({ url: `/auth/callback?code=${code}&state=${state}`, headers: { cookie: `__Host-pit_oauth=${state}` } });
  return cb;
}

test('unauthenticated API calls get 401 with a sign-in link', async () => {
  const res = await app.inject({ url: '/api/me' });
  assert.equal(res.statusCode, 401);
  assert.equal(res.json().signIn, '/auth/login');
});

test('full GitHub sign-in sets a secure session cookie that unlocks the API', async () => {
  const cb = await signIn('good');
  assert.equal(cb.statusCode, 302);
  assert.equal(cb.headers.location, '/');
  const raw = setCookies(cb).find((c) => c.startsWith('__Host-pit_session='));
  assert.match(raw, /HttpOnly/);
  assert.match(raw, /Secure/);
  assert.match(raw, /SameSite=Lax/);
  assert.match(raw, /Path=\//);
  const session = cookieValue(cb, '__Host-pit_session');
  const me = await app.inject({ url: '/api/me', headers: { cookie: `__Host-pit_session=${session}` } });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().user.name, 'Octo Cat');
  assert.equal(me.json().authMode, 'github');
  assert.ok(!JSON.stringify(me.json()).includes('tok-'), 'the GitHub token is never stored or returned');
});

test('callback with a state that does not match the cookie is refused (login CSRF)', async () => {
  const login = await app.inject({ url: '/auth/login' });
  const state = new URL(login.headers.location).searchParams.get('state');
  const before = githubCalls.length;
  for (const cookie of ['', '__Host-pit_oauth=other-state', `pit_oauth=${state}`]) {
    const cb = await app.inject({ url: `/auth/callback?code=good&state=${state}`, headers: { cookie } });
    assert.equal(cb.headers.location, '/?signin=expired');
    assert.equal(cookieValue(cb, '__Host-pit_session'), undefined);
  }
  assert.equal(githubCalls.length, before, 'GitHub is never called without a valid state');
});

test('accounts younger than the minimum age and blocked accounts are refused', async () => {
  assert.equal((await signIn('fresh')).headers.location, '/?signin=new-account');
  assert.equal((await signIn('blocked')).headers.location, '/?signin=blocked');
  assert.equal((await signIn('unknown-code')).headers.location, '/?signin=github-error');
});

test('forged, tampered and expired session cookies are rejected', async () => {
  const session = cookieValue(await signIn('good'), '__Host-pit_session');
  const [h, p, s] = session.split('.');
  const payload = JSON.parse(Buffer.from(p, 'base64url'));
  const tampered = [h, Buffer.from(JSON.stringify({ ...payload, sub: 'github:1' })).toString('base64url'), s].join('.');
  const wrongKey = await new SignJWT({ login: 'octo' }).setProtectedHeader({ alg: 'HS256' }).setSubject('github:42')
    .setExpirationTime('1h').sign(new TextEncoder().encode('y'.repeat(48)));
  const expired = await createGithubAuth({ github: { ...config.auth.github, sessionHours: -1 }, publicOrigin: ORIGIN })
    .issueSession({ id: 42, login: 'octo', name: 'Octo' });
  const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${p}.`;
  for (const bad of [tampered, wrongKey, expired, none, 'garbage']) {
    const res = await app.inject({ url: '/api/me', headers: { cookie: `__Host-pit_session=${bad}` } });
    assert.equal(res.statusCode, 401, bad.slice(0, 20));
  }
});

test('a blocked login loses access even with a valid session', async () => {
  const auth = createGithubAuth({ github: config.auth.github, publicOrigin: ORIGIN });
  const token = await auth.issueSession({ id: 44, login: 'Spammer', name: 'x' });
  const res = await app.inject({ url: '/api/me', headers: { cookie: `__Host-pit_session=${token}` } });
  assert.equal(res.statusCode, 401);
});

test('logout clears the session, and only from our own origin', async () => {
  const cross = await app.inject({ method: 'POST', url: '/auth/logout', headers: { origin: 'https://evil.example' } });
  assert.equal(cross.statusCode, 403);
  const ok = await app.inject({ method: 'POST', url: '/auth/logout', headers: { origin: ORIGIN } });
  assert.equal(ok.statusCode, 303);
  assert.match(setCookies(ok)[0], /^__Host-pit_session=; .*Max-Age=0/);
});

test('config: github mode needs credentials, a long session secret and https in production', () => {
  const saved = structuredClone(config.auth.github);
  const env = process.env.NODE_ENV;
  try {
    config.auth.github.sessionSecret = 'short';
    assert.throws(assertSafeConfig, /SESSION_SECRET/);
    config.auth.github.sessionSecret = 'x'.repeat(48);
    config.auth.github.clientSecret = '';
    assert.throws(assertSafeConfig, /GITHUB_CLIENT_SECRET/);
    config.auth.github.clientSecret = 'test-secret';
    config.publicOrigin = 'http://learn.example.test';
    process.env.NODE_ENV = 'production';
    assert.throws(assertSafeConfig, /https/);
  } finally {
    Object.assign(config.auth.github, saved);
    config.publicOrigin = ORIGIN;
    process.env.NODE_ENV = env;
  }
});

test('parseCookies ignores junk', () => {
  assert.deepEqual(parseCookies('a=1; b = 2 ;junk; =x'), { a: '1', b: '2' });
  assert.deepEqual(parseCookies(undefined), {});
  assert.deepEqual(parseCookies('x'.repeat(9000)), {});
});
