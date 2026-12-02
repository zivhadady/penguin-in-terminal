// Authentication.
//
// In AWS the Application Load Balancer authenticates users against Cognito and
// forwards a signed JWT in the `x-amzn-oidc-data` header. We verify that
// signature (ES256, key fetched from the regional ELB key endpoint) and the
// `signer` claim, so a request that bypasses the ALB can't spoof an identity.
import crypto from 'node:crypto';
import { importSPKI, jwtVerify, decodeProtectedHeader } from 'jose';
import { config } from './config.js';
import { createGithubAuth } from './github-auth.js';

let github;
/** The GitHub sign-in handlers (AUTH_MODE=github), created on first use. */
export function githubAuth() {
  github ??= createGithubAuth({ github: config.auth.github, publicOrigin: config.publicOrigin });
  return github;
}

const keyCache = new Map();

async function albKey(kid) {
  if (!/^[a-f0-9-]{36}$/i.test(kid)) throw new Error('bad kid');
  if (keyCache.has(kid)) return keyCache.get(kid);
  const url = `https://public-keys.auth.elb.${config.auth.awsRegion}.amazonaws.com/${kid}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`key fetch failed: ${res.status}`);
  const key = await importSPKI(await res.text(), 'ES256');
  keyCache.set(kid, key);
  return key;
}

async function verifyAlbToken(token) {
  // ALB tokens use base64url *with* padding, which strict JWT libraries reject.
  const normalised = token.split('.').map((p) => p.replace(/=+$/, '')).join('.');
  const header = decodeProtectedHeader(normalised);
  if (header.signer !== config.auth.albArn) throw new Error('token not issued by our ALB');
  const { payload } = await jwtVerify(normalised, await albKey(header.kid), {
    algorithms: ['ES256'],
    clockTolerance: 30,
  });
  return payload;
}

/** Opaque, stable user id that never exposes the raw Cognito / GitHub subject. */
export function userKey(sub) {
  return crypto.createHash('sha256').update(`pit:${sub}`).digest('hex').slice(0, 24);
}

/** Resolve the caller's identity or return null. */
export async function identify(request) {
  if (config.auth.mode === 'dev') {
    return { id: userKey('dev-user'), name: 'Local learner', email: 'learner@localhost' };
  }
  if (config.auth.mode === 'github') {
    const session = await githubAuth().readSession(request);
    return session && { id: userKey(session.sub), name: session.name, email: '', login: session.login };
  }
  const token = request.headers['x-amzn-oidc-data'];
  if (typeof token !== 'string' || token.length > 8192) return null;
  try {
    const claims = await verifyAlbToken(token);
    if (!claims.sub) return null;
    return {
      id: userKey(claims.sub),
      name: String(claims.name ?? claims.email ?? 'Learner').slice(0, 80),
      email: String(claims.email ?? '').slice(0, 120),
    };
  } catch (err) {
    request.log.warn({ err: err.message }, 'rejected identity token');
    return null;
  }
}

/** Reject cross-site requests (CSRF and Cross-Site WebSocket Hijacking). */
export function sameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return request.method === 'GET'; // browsers always send Origin on POST/WS
  return origin === config.publicOrigin;
}
