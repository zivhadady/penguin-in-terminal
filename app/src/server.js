import Fastify from 'fastify';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import path from 'node:path';
import { createRequire } from 'node:module';
import { config, assertSafeConfig } from './config.js';
import { identify, sameOrigin, githubAuth } from './auth.js';
import { loadCatalog } from './lessons.js';
import { createProgressStore, markStep } from './progress.js';
import { SandboxManager } from './sandbox.js';
import { snapshot } from './visuals.js';

const MAX_SHELLS_PER_USER = 3;

export async function buildServer({ sandboxes, catalog, store, logger = true } = {}) {
  assertSafeConfig();
  const app = Fastify({
    logger,
    trustProxy: config.auth.mode === 'alb' || config.trustProxy,
    bodyLimit: 16 * 1024,
  });

  catalog ??= await loadCatalog(config.contentDir);
  store ??= createProgressStore(config.progress, config.auth.awsRegion);
  if (!sandboxes) {
    sandboxes = new SandboxManager(config.sandbox, app.log);
    await sandboxes.init();
    app.addHook('onClose', () => sandboxes.close());
  }
  const shellsPerUser = new Map();

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"], // xterm.js injects its own <style>
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: config.publicOrigin.startsWith('https') ? [] : null,
      },
    },
    strictTransportSecurity: config.publicOrigin.startsWith('https'),
    crossOriginEmbedderPolicy: false,
  });
  await app.register(rateLimit, {
    max: 300,
    timeWindow: '1 minute',
    keyGenerator: (req) => req.user?.id ?? req.ip,
  });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  const require = createRequire(import.meta.url);
  const xtermDir = path.dirname(require.resolve('@xterm/xterm/package.json'));
  const fitDir = path.dirname(require.resolve('@xterm/addon-fit/package.json'));
  await app.register(fastifyStatic, { root: config.publicDir, prefix: '/' });
  await app.register(fastifyStatic, { root: path.join(xtermDir, 'lib'), prefix: '/vendor/xterm/', decorateReply: false });
  await app.register(fastifyStatic, { root: path.join(xtermDir, 'css'), prefix: '/vendor/xterm-css/', decorateReply: false });
  await app.register(fastifyStatic, { root: path.join(fitDir, 'lib'), prefix: '/vendor/xterm-fit/', decorateReply: false });

  app.get('/healthz', { config: { rateLimit: false } }, async () => ({ ok: true }));
  if (config.auth.mode === 'github') await app.register(githubAuth().routes);

  // ---- authentication + CSRF guard for everything under /api ----
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    if (!sameOrigin(req) || (req.headers.upgrade && req.headers.origin !== config.publicOrigin)) {
      return reply.code(403).send({ error: 'Cross-origin request rejected' });
    }
    req.user = await identify(req);
    if (!req.user) {
      return reply.code(401).send({ error: 'Please sign in', signIn: config.auth.mode === 'github' ? '/auth/login' : null });
    }
  });

  const lessonOr404 = (id, reply) => {
    const lesson = catalog.lessons.get(id);
    if (!lesson) reply.code(404).send({ error: 'Lesson not found' });
    return lesson;
  };

  app.get('/api/me', async (req) => ({
    user: { name: req.user.name, email: req.user.email },
    sandbox: sandboxes.status(req.user.id),
    authMode: config.auth.mode,
  }));

  app.get('/api/glossary', async (req, reply) => {
    reply.header('cache-control', 'private, max-age=300');
    return catalog.glossary;
  });

  app.get('/api/tracks', async (req) => ({
    tracks: catalog.publicTracks(),
    progress: await store.get(req.user.id),
  }));

  app.get('/api/lessons/:id', async (req, reply) => {
    const lesson = catalog.publicLesson(req.params.id);
    if (!lesson) return reply.code(404).send({ error: 'Lesson not found' });
    const progress = await store.get(req.user.id);
    return { lesson, progress: progress[lesson.id] ?? { completedSteps: [] } };
  });

  app.post('/api/lessons/:id/start', { config: { rateLimit: { max: 15, timeWindow: '1 minute' } } }, async (req, reply) => {
    const lesson = lessonOr404(req.params.id, reply);
    if (!lesson) return;
    const rec = await sandboxes.ensure(req.user.id, lesson.environment, { freshFor: lesson.fresh ? lesson.id : null });
    if (lesson.setup && !rec.setupDone.has(lesson.id)) {
      const res = await sandboxes.run(rec, lesson.setup, { timeoutMs: 30_000 });
      if (res.exitCode !== 0) {
        req.log.error({ lesson: lesson.id, res }, 'lesson setup failed');
        return reply.code(500).send({ error: 'Lesson setup failed. Try resetting your sandbox.' });
      }
      rec.setupDone.add(lesson.id);
    }
    return { sandbox: sandboxes.status(req.user.id) };
  });

  app.post('/api/lessons/:id/steps/:step/check', { config: { rateLimit: { max: 40, timeWindow: '1 minute' } } }, async (req, reply) => {
    const lesson = lessonOr404(req.params.id, reply);
    if (!lesson) return;
    const index = Number.parseInt(req.params.step, 10);
    const step = lesson.steps[index];
    if (!step) return reply.code(404).send({ error: 'Step not found' });
    const rec = sandboxes.get(req.user.id);
    if (!rec || rec.environment !== lesson.environment || (lesson.fresh && rec.freshFor !== lesson.id)) {
      return reply.code(409).send({ error: 'Your sandbox is not running. Press "Start sandbox" first.' });
    }
    sandboxes.touch(req.user.id);
    // AWS CLI and kubectl calls are slower than local commands, so those checks get a longer budget.
    const timeoutMs = (step.check.timeoutSeconds ?? (lesson.environment === 'basic' ? 0 : 25)) * 1000 || config.sandbox.checkTimeoutMs;
    const res = await sandboxes.run(rec, step.check.script, { timeoutMs });
    if (res.exitCode === 124 || res.exitCode === 137) {
      return { passed: false, message: 'The check took too long to run. Is a command still running in your sandbox? Try again in a moment.' };
    }
    const passed = res.exitCode === 0;
    let entry = null;
    if (passed) entry = await markStep(store, req.user.id, lesson, index);
    return {
      passed,
      message: passed ? (step.check.success ?? 'Nice work!') : (res.stdout.trim() || step.check.failure || 'Not quite yet - check the hint.'),
      progress: entry,
    };
  });

  // Live visual aid (commit timeline / file tree) for the current lesson.
  app.get('/api/lessons/:id/visual', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const lesson = lessonOr404(req.params.id, reply);
    if (!lesson) return;
    if (!lesson.visual) return reply.code(404).send({ error: 'This lesson has no live view' });
    const rec = sandboxes.get(req.user.id);
    if (!rec || rec.environment !== lesson.environment) return reply.code(409).send({ error: 'Sandbox not running' });
    return snapshot(sandboxes, rec, lesson.visual);
  });

  app.post('/api/sandbox/reset', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req) => {
    await sandboxes.destroy(req.user.id);
    return { sandbox: sandboxes.status(req.user.id) };
  });

  // ---- interactive terminal over WebSocket ----
  app.get('/api/terminal', { websocket: true }, async (socket, req) => {
    const userId = req.user.id;
    const rec = sandboxes.get(userId);
    if (!rec) {
      socket.close(4000, 'No sandbox running');
      return;
    }
    const open = shellsPerUser.get(userId) ?? 0;
    if (open >= MAX_SHELLS_PER_USER) {
      socket.close(4001, 'Too many open terminals');
      return;
    }
    shellsPerUser.set(userId, open + 1);
    const release = () => shellsPerUser.set(userId, Math.max(0, (shellsPerUser.get(userId) ?? 1) - 1));

    let shell;
    try {
      const cols = clamp(Number(req.query.cols), 20, 400, 100);
      const rows = clamp(Number(req.query.rows), 5, 200, 30);
      shell = await sandboxes.shell(rec, { cols, rows });
    } catch (err) {
      req.log.error(err, 'shell failed');
      release();
      socket.close(1011, 'Could not open a shell');
      return;
    }

    shell.stream.on('data', (chunk) => socket.readyState === 1 && socket.send(chunk));
    shell.stream.on('end', () => socket.close(1000, 'Shell exited'));
    shell.stream.on('error', () => socket.close(1011, 'Shell error'));

    socket.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.t === 'i' && typeof msg.d === 'string') {
        sandboxes.touch(userId);
        shell.stream.write(msg.d);
      } else if (msg.t === 'r') {
        shell.resize(clamp(msg.c, 20, 400, 100), clamp(msg.r, 5, 200, 30));
      }
    });
    socket.on('close', () => {
      release();
      shell.stream.end();
      shell.stream.destroy();
    });
  });

  app.setErrorHandler((err, req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) req.log.error(err);
    reply.code(status).send({ error: status >= 500 && status !== 503 ? 'Something went wrong' : err.message });
  });

  return app;
}

function clamp(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const app = await buildServer();
  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  await app.listen({ port: config.port, host: config.host });
}
