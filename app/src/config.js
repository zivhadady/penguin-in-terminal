// Central configuration. Every setting comes from an environment variable so the
// same image runs locally (podman/docker) and on AWS without code changes.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));
const list = (v) => (v ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

export const config = {
  port: int(process.env.PORT, 8080),
  host: process.env.HOST ?? '0.0.0.0',
  // Public origin of the site, used to reject cross-site WebSocket / POST requests.
  publicOrigin: process.env.PUBLIC_ORIGIN ?? 'http://localhost:8080',
  // Reverse proxies whose X-Forwarded-For we believe (e.g. "127.0.0.1" behind Caddy on the same host).
  trustProxy: process.env.TRUST_PROXY === 'true' ? true : process.env.TRUST_PROXY || false,
  contentDir: process.env.CONTENT_DIR ?? path.resolve(here, '../../content'),
  publicDir: path.resolve(here, '../public'),

  auth: {
    // "dev"  : local only, a single fake user (refuses to start if NODE_ENV=production)
    // "alb"  : AWS ALB + Cognito; identity comes from the signed x-amzn-oidc-data header
    // "github": "Sign in with GitHub" (OAuth app); the app keeps a signed session cookie
    mode: process.env.AUTH_MODE ?? 'dev',
    awsRegion: process.env.AWS_REGION ?? 'us-east-1',
    albArn: process.env.ALB_ARN ?? '',
    github: {
      clientId: process.env.GITHUB_CLIENT_ID ?? '',
      clientSecret: process.env.GITHUB_CLIENT_SECRET ?? '',
      // Signs session cookies. At least 32 random characters; rotating it signs everyone out.
      sessionSecret: process.env.SESSION_SECRET ?? '',
      sessionHours: int(process.env.SESSION_HOURS, 72),
      // Sign-up is open, so brand-new throwaway accounts are refused.
      minAccountAgeDays: int(process.env.GITHUB_MIN_ACCOUNT_AGE_DAYS, 30),
      // Comma-separated GitHub logins that may not sign in (checked on every request).
      blockedUsers: list(process.env.GITHUB_BLOCKED_USERS),
    },
  },

  progress: {
    // "memory" | "file" | "dynamodb"
    store: process.env.PROGRESS_STORE ?? 'file',
    file: process.env.PROGRESS_FILE ?? path.resolve(here, '../../.data/progress.json'),
    table: process.env.PROGRESS_TABLE ?? '',
  },

  sandbox: {
    socketPath: process.env.CONTAINER_SOCKET ?? '/var/run/docker.sock',
    image: process.env.SANDBOX_IMAGE ?? 'localhost/pit-sandbox:latest',
    awsMockImage: process.env.AWS_MOCK_IMAGE ?? 'docker.io/motoserver/moto:5.1.4',
    k8sSimImage: process.env.K8S_SIM_IMAGE ?? 'localhost/pit-k8s:latest',
    // Set to "runsc" (gVisor) in production for a much stronger isolation boundary.
    runtime: process.env.SANDBOX_RUNTIME || undefined,
    memoryMb: int(process.env.SANDBOX_MEMORY_MB, 512),
    cpus: Number(process.env.SANDBOX_CPUS ?? 1),
    pidsLimit: int(process.env.SANDBOX_PIDS_LIMIT, 256),
    homeSizeMb: int(process.env.SANDBOX_HOME_MB, 256),
    idleTimeoutMin: int(process.env.SANDBOX_IDLE_MINUTES, 30),
    maxLifetimeMin: int(process.env.SANDBOX_MAX_MINUTES, 120),
    maxSandboxes: int(process.env.SANDBOX_MAX_TOTAL, 20),
    checkTimeoutMs: int(process.env.CHECK_TIMEOUT_MS, 5000),
  },
};

export function assertSafeConfig() {
  if (config.auth.mode === 'dev' && process.env.NODE_ENV === 'production') {
    throw new Error('AUTH_MODE=dev is not allowed when NODE_ENV=production');
  }
  if (config.auth.mode === 'alb' && !config.auth.albArn) {
    throw new Error('AUTH_MODE=alb requires ALB_ARN so tokens from other load balancers are rejected');
  }
  if (config.auth.mode === 'github') {
    const gh = config.auth.github;
    if (!gh.clientId || !gh.clientSecret) throw new Error('AUTH_MODE=github requires GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET');
    if (gh.sessionSecret.length < 32) throw new Error('AUTH_MODE=github requires SESSION_SECRET with at least 32 characters');
    if (!config.publicOrigin.startsWith('https://') && process.env.NODE_ENV === 'production') {
      throw new Error('AUTH_MODE=github in production requires an https:// PUBLIC_ORIGIN');
    }
  }
  if (!['dev', 'alb', 'github'].includes(config.auth.mode)) {
    throw new Error(`Unknown AUTH_MODE "${config.auth.mode}"`);
  }
}
