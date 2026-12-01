// Central configuration. Every setting comes from an environment variable so the
// same image runs locally (podman/docker) and on AWS without code changes.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));

export const config = {
  port: int(process.env.PORT, 8080),
  host: process.env.HOST ?? '0.0.0.0',
  // Public origin of the site, used to reject cross-site WebSocket / POST requests.
  publicOrigin: process.env.PUBLIC_ORIGIN ?? 'http://localhost:8080',
  contentDir: process.env.CONTENT_DIR ?? path.resolve(here, '../../content'),
  publicDir: path.resolve(here, '../public'),

  auth: {
    // "dev"  : local only, a single fake user (refuses to start if NODE_ENV=production)
    // "alb"  : AWS ALB + Cognito; identity comes from the signed x-amzn-oidc-data header
    mode: process.env.AUTH_MODE ?? 'dev',
    awsRegion: process.env.AWS_REGION ?? 'us-east-1',
    albArn: process.env.ALB_ARN ?? '',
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
  if (!['dev', 'alb'].includes(config.auth.mode)) {
    throw new Error(`Unknown AUTH_MODE "${config.auth.mode}"`);
  }
}
