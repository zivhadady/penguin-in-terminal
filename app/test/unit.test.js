import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportSPKI, SignJWT } from 'jose';
import { config } from '../src/config.js';
import { loadCatalog } from '../src/lessons.js';
import { buildServer } from '../src/server.js';

const ORIGIN = 'http://localhost:8080';

// ---------- content ----------
test('all content loads and validates', async () => {
  const catalog = await loadCatalog(config.contentDir);
  assert.ok(catalog.lessons.size >= 10);
  for (const t of catalog.publicTracks()) assert.ok(t.title);
  const lesson = catalog.publicLesson('git-first-repo');
  assert.equal(lesson.track.id, 'git');
  // check scripts and setup must never be sent to the browser
  assert.ok(!JSON.stringify(lesson).includes('"script"'));
  assert.ok(!('setup' in lesson));
});

// ---------- HTTP API with a fake sandbox ----------
const fakeSandboxes = {
  recs: new Map(),
  status(u) { return { running: this.recs.has(u) }; },
  get(u) { return this.recs.get(u) ?? null; },
  touch() {},
  async ensure(u, environment) { const r = { environment, setupDone: new Set() }; this.recs.set(u, r); return r; },
  async destroy(u) { this.recs.delete(u); },
  async run() { return { exitCode: 0, stdout: '', stderr: '' }; },
};

let app;
before(async () => {
  config.publicOrigin = ORIGIN;
  config.progress.store = 'memory';
  app = await buildServer({ sandboxes: fakeSandboxes, logger: false });
});
after(() => app.close());

test('security headers are set', async () => {
  const res = await app.inject({ url: '/' });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-security-policy'], /default-src 'self'/);
  assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
});

test('cross-origin POST is rejected', async () => {
  const res = await app.inject({ method: 'POST', url: '/api/lessons/git-first-repo/start', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, payload: '{}' });
  assert.equal(res.statusCode, 403);
});

test('POST without Origin is rejected', async () => {
  const res = await app.inject({ method: 'POST', url: '/api/sandbox/reset', headers: { 'content-type': 'application/json' }, payload: '{}' });
  assert.equal(res.statusCode, 403);
});

test('same-origin flow: start, check, progress', async () => {
  const headers = { origin: ORIGIN, 'content-type': 'application/json' };
  let res = await app.inject({ method: 'POST', url: '/api/lessons/git-first-repo/start', headers, payload: '{}' });
  assert.equal(res.statusCode, 200);
  res = await app.inject({ method: 'POST', url: '/api/lessons/git-first-repo/steps/0/check', headers, payload: '{}' });
  assert.equal(res.json().passed, true);
  res = await app.inject({ url: '/api/lessons/git-first-repo' });
  assert.deepEqual(res.json().progress.completedSteps, [0]);
});

test('unknown lesson and step return 404', async () => {
  const headers = { origin: ORIGIN, 'content-type': 'application/json' };
  assert.equal((await app.inject({ url: '/api/lessons/nope' })).statusCode, 404);
  const res = await app.inject({ method: 'POST', url: '/api/lessons/git-first-repo/steps/99/check', headers, payload: '{}' });
  assert.equal(res.statusCode, 404);
});

// ---------- ALB / Cognito identity verification ----------
test('ALB tokens: valid accepted, forged and foreign rejected', async (t) => {
  const { identify } = await import('../src/auth.js');
  const kid = '11111111-2222-3333-4444-555555555555';
  const good = await generateKeyPair('ES256');
  const evil = await generateKeyPair('ES256');
  const pem = await exportSPKI(good.publicKey);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(pem);
  Object.assign(config.auth, { mode: 'alb', albArn: 'arn:aws:elasticloadbalancing:us-east-1:1:loadbalancer/app/pit/abc' });
  t.after(() => { globalThis.fetch = realFetch; config.auth.mode = 'dev'; });

  const sign = (key, signer = config.auth.albArn, exp = '5m') =>
    new SignJWT({ sub: 'user-1', email: 'a@b.c' }).setProtectedHeader({ alg: 'ES256', kid, signer }).setExpirationTime(exp).sign(key);
  const req = (token) => ({ headers: { 'x-amzn-oidc-data': token }, log: { warn() {} } });

  const ok = await identify(req(await sign(good.privateKey)));
  assert.ok(ok?.id);
  assert.notEqual(ok.id, 'user-1', 'raw subject must not be used as id');
  // ALB pads base64 segments with "=" - still accepted
  const padded = (await sign(good.privateKey)).split('.').map((p) => p + '=').join('.');
  assert.ok(await identify(req(padded)));
  assert.equal(await identify(req(await sign(evil.privateKey))), null, 'wrong key');
  assert.equal(await identify(req(await sign(good.privateKey, 'arn:other'))), null, 'other ALB');
  assert.equal(await identify(req(await sign(good.privateKey, undefined, '-1m'))), null, 'expired');
  assert.equal(await identify({ headers: {}, log: { warn() {} } }), null, 'missing');
});
