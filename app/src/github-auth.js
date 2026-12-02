// "Sign in with GitHub" (AUTH_MODE=github), for hosting without a load balancer or
// identity-aware proxy in front of the app.
//
// Flow (OAuth 2.0 authorization code, confidential client):
//   GET /auth/login     -> random `state` in a short-lived HttpOnly cookie, redirect to GitHub
//   GET /auth/callback  -> `state` must match the cookie; exchange the code server-side,
//                          read the public profile, refuse accounts that are too new or blocked,
//                          then set a signed session cookie (HS256 JWT) and drop the token
//   POST /auth/logout   -> clear the session (same-origin only)
//
// No OAuth scopes are requested: we only read the public profile (id, login, name, created_at)
// and never keep the GitHub access token.
import crypto from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';

const GITHUB = 'https://github.com';
const GITHUB_API = 'https://api.github.com';
const STATE_TTL_S = 600;

export function createGithubAuth({ github, publicOrigin }) {
  const secure = publicOrigin.startsWith('https://');
  // __Host- cookies must be Secure, Path=/ and have no Domain: browsers then refuse to let
  // any other (sub)domain or plain-http page set or overwrite them.
  const SESSION = secure ? '__Host-pit_session' : 'pit_session';
  const STATE = secure ? '__Host-pit_oauth' : 'pit_oauth';
  const key = crypto.createHash('sha256').update(`pit-session:${github.sessionSecret}`).digest();
  const redirectUri = `${publicOrigin}/auth/callback`;
  const blocked = new Set(github.blockedUsers);

  const cookie = (name, value, maxAge) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;

  async function issueSession(user) {
    return new SignJWT({ login: user.login, name: user.name })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(`github:${user.id}`)
      .setIssuedAt()
      .setExpirationTime(`${github.sessionHours}h`)
      .sign(key);
  }

  /** Returns { sub, login, name } for a valid session cookie, else null. */
  async function readSession(request) {
    const token = parseCookies(request.headers.cookie)[SESSION];
    if (!token || token.length > 2048) return null;
    try {
      const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'], clockTolerance: 30 });
      if (typeof payload.sub !== 'string' || typeof payload.login !== 'string') return null;
      if (blocked.has(payload.login.toLowerCase())) return null;
      return { sub: payload.sub, login: payload.login, name: String(payload.name || payload.login) };
    } catch {
      return null;
    }
  }

  async function exchangeCode(code) {
    const res = await fetch(`${GITHUB}/login/oauth/access_token`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: github.clientId, client_secret: github.clientSecret, code, redirect_uri: redirectUri }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || typeof data.access_token !== 'string') throw new Error(`token exchange failed: ${data.error ?? res.status}`);
    return data.access_token;
  }

  async function fetchUser(accessToken) {
    const res = await fetch(`${GITHUB_API}/user`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${accessToken}`, 'user-agent': 'penguin-in-terminal' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`user lookup failed: ${res.status}`);
    const u = await res.json();
    if (!Number.isInteger(u.id) || typeof u.login !== 'string') throw new Error('unexpected user payload');
    return { id: u.id, login: u.login, name: String(u.name || u.login).slice(0, 80), createdAt: Date.parse(u.created_at) };
  }

  /** Why this account may not sign in, or null if it may. */
  function refusal(user, now = Date.now()) {
    if (blocked.has(user.login.toLowerCase())) return 'blocked';
    const ageDays = (now - user.createdAt) / 86_400_000;
    if (!Number.isFinite(ageDays) || ageDays < github.minAccountAgeDays) return 'new-account';
    return null;
  }

  async function routes(app) {
    const limit = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
    const fail = (reply, reason) =>
      reply.header('set-cookie', cookie(STATE, '', 0)).redirect(`/?signin=${encodeURIComponent(reason)}`);

    app.get('/auth/login', limit, async (req, reply) => {
      const state = crypto.randomBytes(32).toString('base64url');
      const url = new URL(`${GITHUB}/login/oauth/authorize`);
      url.search = new URLSearchParams({ client_id: github.clientId, redirect_uri: redirectUri, state, allow_signup: 'true' });
      reply.header('set-cookie', cookie(STATE, state, STATE_TTL_S)).header('cache-control', 'no-store');
      return reply.redirect(url.toString());
    });

    app.get('/auth/callback', limit, async (req, reply) => {
      const { code, state, error } = req.query ?? {};
      if (error) return fail(reply, 'cancelled');
      const expected = parseCookies(req.headers.cookie)[STATE];
      if (typeof code !== 'string' || typeof state !== 'string' || !expected || !safeEqual(state, expected) || code.length > 256) {
        return fail(reply, 'expired');
      }
      let user;
      try {
        user = await fetchUser(await exchangeCode(code));
      } catch (err) {
        req.log.warn({ err: err.message }, 'GitHub sign-in failed');
        return fail(reply, 'github-error');
      }
      const why = refusal(user);
      if (why) {
        req.log.info({ login: user.login, why }, 'sign-in refused');
        return fail(reply, why);
      }
      reply.header('set-cookie', [cookie(STATE, '', 0), cookie(SESSION, await issueSession(user), github.sessionHours * 3600)]);
      reply.header('cache-control', 'no-store');
      return reply.redirect('/');
    });

    app.post('/auth/logout', limit, async (req, reply) => {
      if (req.headers.origin !== publicOrigin) return reply.code(403).send({ error: 'Cross-origin request rejected' });
      reply.header('set-cookie', cookie(SESSION, '', 0));
      return reply.redirect('/', 303);
    });
  }

  return { routes, readSession, issueSession, refusal, cookieNames: { SESSION, STATE } };
}

export function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string' || header.length > 8192) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    const name = i > 0 ? part.slice(0, i).trim() : '';
    if (name) out[name] = part.slice(i + 1).trim();
  }
  return out;
}

function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
