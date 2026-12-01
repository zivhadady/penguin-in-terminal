// Sandbox manager: one isolated container per learner.
//
// Isolation defaults (see docs/security.md):
//   * no network at all ("basic"), or a private internal network that only
//     reaches a per-learner simulator: a mock AWS API ("aws") or a simulated
//     Kubernetes cluster ("k8s") - never the internet or the host
//   * all Linux capabilities dropped, no-new-privileges, non-root user
//   * read-only root filesystem; only $HOME and /tmp are writable (tmpfs, size-capped)
//   * memory, CPU and process-count limits
//   * optional gVisor runtime (SANDBOX_RUNTIME=runsc) for a user-space kernel
//   * idle and maximum-lifetime reaping
import { PassThrough } from 'node:stream';
import Docker from 'dockerode';

const LABEL = 'io.penguin-in-terminal.managed';
const HOME = '/home/learner';

// Per-learner simulators that share a private network with the sandbox.
const SIDECARS = {
  // moto: a local AWS API. No real account, no bill.
  aws: { prefix: 'pit-aws', alias: 'aws', imageKey: 'awsMockImage', env: ['MOTO_PORT=5000'], memoryMb: 256, cpus: 0.25, pids: 128 },
  // kwok: a real Kubernetes control plane with simulated nodes and pods (see k8s-sim/).
  // Nothing the learner deploys ever runs, so it needs no privileges.
  k8s: { prefix: 'pit-k8s', alias: 'k8s', imageKey: 'k8sSimImage', env: [], memoryMb: 768, cpus: 1, pids: 512 },
};

// Point kubectl at the learner's cluster, then wait until its API and both nodes are ready.
const K8S_READY = `
mkdir -p ~/.kube && cat > ~/.kube/config <<'YAML'
apiVersion: v1
kind: Config
clusters: [{ name: penguin, cluster: { server: "http://k8s:8080" } }]
users: [{ name: learner, user: {} }]
contexts: [{ name: penguin, context: { cluster: penguin, user: learner, namespace: default } }]
current-context: penguin
YAML
chmod 600 ~/.kube/config
for i in $(seq 100); do
  [ "$(kubectl get nodes --no-headers 2>/dev/null | grep -c ' Ready ')" -ge 2 ] && exit 0
  sleep 0.5
done
echo "cluster not ready"; exit 1
`;

export class SandboxManager {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.docker = new Docker({ socketPath: cfg.socketPath });
    this.sandboxes = new Map(); // userId -> record
    this.locks = new Map(); // userId -> Promise
  }

  async init() {
    await this.docker.ping();
    const version = await this.docker.version();
    this.isPodman = JSON.stringify(version.Components ?? []).includes('Podman');
    this.log.info({ engine: this.isPodman ? 'podman' : 'docker', runtime: this.cfg.runtime ?? 'default' }, 'container engine ready');
    await this.#removeOrphans();
    this.reaper = setInterval(() => this.reap().catch((e) => this.log.error(e, 'reap failed')), 60_000);
    this.reaper.unref();
  }

  async close() {
    clearInterval(this.reaper);
    await Promise.allSettled([...this.sandboxes.keys()].map((u) => this.destroy(u)));
  }

  /** Serialise operations per user so double-clicks can't create two sandboxes. */
  #withLock(userId, fn) {
    const prev = this.locks.get(userId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.locks.set(userId, next);
    next.finally(() => this.locks.get(userId) === next && this.locks.delete(userId)).catch(() => {});
    return next;
  }

  get(userId) {
    return this.sandboxes.get(userId) ?? null;
  }

  touch(userId) {
    const rec = this.sandboxes.get(userId);
    if (rec) rec.lastActive = Date.now();
  }

  status(userId) {
    const rec = this.sandboxes.get(userId);
    if (!rec) return { running: false };
    return {
      running: true,
      environment: rec.environment,
      startedAt: new Date(rec.createdAt).toISOString(),
      expiresAt: new Date(rec.createdAt + this.cfg.maxLifetimeMin * 60_000).toISOString(),
      idleTimeoutMinutes: this.cfg.idleTimeoutMin,
    };
  }

  /**
   * Make sure the user has a running sandbox for the given environment.
   * `freshFor` (a lesson id) asks for a sandbox dedicated to that lesson: disaster lessons
   * fill the disk or start runaway processes, so they never share a sandbox with others.
   */
  ensure(userId, environment, { freshFor = null } = {}) {
    return this.#withLock(userId, async () => {
      const existing = this.sandboxes.get(userId);
      if (
        existing &&
        existing.environment === environment &&
        existing.freshFor === freshFor &&
        (await this.#isRunning(existing.containerId))
      ) {
        existing.lastActive = Date.now();
        return existing;
      }
      if (existing) await this.#teardown(userId);
      if (this.sandboxes.size >= this.cfg.maxSandboxes) {
        const err = new Error('All sandboxes are busy right now. Please try again in a few minutes.');
        err.statusCode = 503;
        throw err;
      }
      return this.#create(userId, environment, freshFor);
    });
  }

  destroy(userId) {
    return this.#withLock(userId, () => this.#teardown(userId));
  }

  async #create(userId, environment, freshFor = null) {
    const name = `pit-sbx-${userId}`;
    const labels = { [LABEL]: 'true', 'io.penguin-in-terminal.user': userId };
    const rec = {
      userId,
      environment,
      freshFor,
      containerId: null,
      networkId: null,
      mockId: null,
      createdAt: Date.now(),
      lastActive: Date.now(),
      setupDone: new Set(),
    };
    this.sandboxes.set(userId, rec);

    try {
      await this.#removeByName(name); // left over from a crash
      let networkMode = 'none';
      const env = ['TERM=xterm-256color', 'LANG=C.UTF-8', `HOME=${HOME}`];

      if (environment === 'aws' || environment === 'k8s') {
        // Private network with no route to the internet, the host or other learners.
        await this.#removeSidecars(userId);
        await this.#removeNetwork(`pit-net-${userId}`);
        const net = await this.docker.createNetwork({
          Name: `pit-net-${userId}`,
          Internal: true,
          Labels: labels,
        });
        rec.networkId = net.id;
        networkMode = `pit-net-${userId}`;
      }
      if (environment === 'aws') {
        rec.mockId = await this.#startSidecar(userId, networkMode, labels, SIDECARS.aws);
        env.push(
          'AWS_ENDPOINT_URL=http://aws:5000',
          'AWS_ACCESS_KEY_ID=learner',
          'AWS_SECRET_ACCESS_KEY=learner-sandbox-not-a-real-key',
          'AWS_DEFAULT_REGION=us-east-1',
          'AWS_PAGER=',
        );
      }
      if (environment === 'k8s') {
        rec.mockId = await this.#startSidecar(userId, networkMode, labels, SIDECARS.k8s);
        env.push('KUBECONFIG=/home/learner/.kube/config');
      }

      const container = await this.docker.createContainer({
        name,
        Image: this.cfg.image,
        Hostname: 'penguin',
        User: 'learner',
        WorkingDir: HOME,
        Env: env,
        Cmd: ['sleep', 'infinity'],
        Labels: labels,
        HostConfig: {
          Runtime: this.cfg.runtime,
          Init: true,
          NetworkMode: networkMode,
          ReadonlyRootfs: true,
          Tmpfs: {
            // Podman chowns to the container user with "U"; Docker needs explicit uid/gid.
            [HOME]: `rw,exec,nosuid,nodev,size=${this.cfg.homeSizeMb}m,mode=0755,${this.isPodman ? 'U' : 'uid=1000,gid=1000'}`,
            '/tmp': 'rw,nosuid,nodev,size=64m,mode=1777',
          },
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          Memory: this.cfg.memoryMb * 1024 * 1024,
          MemorySwap: this.cfg.memoryMb * 1024 * 1024,
          NanoCpus: Math.round(this.cfg.cpus * 1e9),
          PidsLimit: this.cfg.pidsLimit,
          Ulimits: [{ Name: 'nofile', Soft: 1024, Hard: 1024 }],
          RestartPolicy: { Name: 'no' },
        },
      });
      rec.containerId = container.id;
      await container.start();
      // tmpfs hides the image's home dir, so copy the skeleton (dotfiles, welcome text).
      await this.run(rec, 'cp -rT /etc/skel ~ && touch ~/.hushlogin', { timeoutMs: 10_000 });
      if (environment === 'aws') {
        // Wait for the AWS simulator so the learner's first command doesn't fail.
        const ready = await this.run(
          rec,
          'for i in $(seq 60); do curl -fs -o /dev/null http://aws:5000/moto-api/ && exit 0; sleep 0.5; done; exit 1',
          { timeoutMs: 35_000 },
        );
        if (ready.exitCode !== 0) throw new Error('AWS simulator did not start');
      }
      if (environment === 'k8s') {
        // kubectl talks to the learner's own simulated cluster. Wait for its API and nodes.
        const ready = await this.run(rec, K8S_READY, { timeoutMs: 60_000 });
        if (ready.exitCode !== 0) throw new Error(`Kubernetes simulator did not start: ${ready.stdout}${ready.stderr}`);
      }
      this.log.info({ userId, environment }, 'sandbox started');
      return rec;
    } catch (err) {
      await this.#teardown(userId);
      throw err;
    }
  }

  async #startSidecar(userId, network, labels, kind) {
    const image = this.cfg[kind.imageKey];
    await this.#ensureImage(image);
    const sidecar = await this.docker.createContainer({
      name: `${kind.prefix}-${userId}`,
      Image: image,
      Labels: labels,
      Env: kind.env,
      Cmd: kind.cmd,
      NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [kind.alias] } } },
      HostConfig: {
        NetworkMode: network,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        Memory: kind.memoryMb * 1024 * 1024,
        MemorySwap: kind.memoryMb * 1024 * 1024,
        NanoCpus: kind.cpus * 1e9,
        PidsLimit: kind.pids,
        RestartPolicy: { Name: 'no' },
      },
    });
    await sidecar.start();
    return sidecar.id;
  }

  async #removeSidecars(userId) {
    await Promise.all(Object.values(SIDECARS).map((k) => this.#removeByName(`${k.prefix}-${userId}`)));
  }

  async #ensureImage(image) {
    try {
      await this.docker.getImage(image).inspect();
    } catch {
      this.log.info({ image }, 'pulling image');
      const stream = await this.docker.pull(image);
      await new Promise((resolve, reject) =>
        this.docker.modem.followProgress(stream, (err) => (err ? reject(err) : resolve())),
      );
    }
  }

  async #teardown(userId) {
    const rec = this.sandboxes.get(userId);
    this.sandboxes.delete(userId);
    await this.#removeByName(`pit-sbx-${userId}`);
    await this.#removeSidecars(userId);
    await this.#removeNetwork(`pit-net-${userId}`);
    if (rec) this.log.info({ userId }, 'sandbox removed');
  }

  async #removeByName(name) {
    try {
      await this.docker.getContainer(name).remove({ force: true, v: true });
    } catch (err) {
      if (err.statusCode !== 404) this.log.warn({ name, err: err.message }, 'remove failed');
    }
  }

  async #removeNetwork(name) {
    try {
      await this.docker.getNetwork(name).remove();
    } catch (err) {
      if (err.statusCode !== 404) this.log.warn({ name, err: err.message }, 'network remove failed');
    }
  }

  async #isRunning(id) {
    try {
      return (await this.docker.getContainer(id).inspect()).State.Running;
    } catch {
      return false;
    }
  }

  async #removeOrphans() {
    const filters = { label: [`${LABEL}=true`] };
    const containers = await this.docker.listContainers({ all: true, filters });
    await Promise.allSettled(containers.map((c) => this.docker.getContainer(c.Id).remove({ force: true })));
    const networks = await this.docker.listNetworks({ filters });
    await Promise.allSettled(networks.map((n) => this.docker.getNetwork(n.Id).remove()));
    if (containers.length) this.log.info({ count: containers.length }, 'removed orphaned sandboxes');
  }

  async reap() {
    const now = Date.now();
    for (const rec of [...this.sandboxes.values()]) {
      const idle = now - rec.lastActive > this.cfg.idleTimeoutMin * 60_000;
      const old = now - rec.createdAt > this.cfg.maxLifetimeMin * 60_000;
      if (idle || old) {
        this.log.info({ userId: rec.userId, idle, old }, 'reaping sandbox');
        await this.destroy(rec.userId);
      }
    }
  }

  /** Run a script as the learner and capture its output (used for setup and checks). */
  async run(rec, script, { timeoutMs = this.cfg.checkTimeoutMs, maxBytes = 4000 } = {}) {
    const container = this.docker.getContainer(rec.containerId);
    const exec = await container.exec({
      Cmd: ['timeout', '--kill-after=1', String(Math.ceil(timeoutMs / 1000)), 'bash', '-c', script],
      User: 'learner',
      WorkingDir: HOME,
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({ hijack: true, stdin: false });
    const out = new PassThrough();
    const err = new PassThrough();
    const chunks = { out: [], err: [] };
    out.on('data', (c) => chunks.out.push(c));
    err.on('data', (c) => chunks.err.push(c));
    this.docker.modem.demuxStream(stream, out, err);

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        stream.destroy();
        reject(new Error('check timed out'));
      }, timeoutMs + 3000);
      stream.on('end', () => {
        clearTimeout(timer);
        resolve();
      });
      stream.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    const { ExitCode } = await exec.inspect();
    const cap = (b) => Buffer.concat(b).toString('utf8').slice(0, maxBytes);
    return { exitCode: ExitCode, stdout: cap(chunks.out), stderr: cap(chunks.err) };
  }

  /** Start an interactive login shell; returns the raw TTY stream and a resize function. */
  async shell(rec, { cols = 100, rows = 30 } = {}) {
    const container = this.docker.getContainer(rec.containerId);
    const exec = await container.exec({
      Cmd: ['bash', '-l'],
      User: 'learner',
      WorkingDir: HOME,
      Env: ['TERM=xterm-256color', `COLUMNS=${cols}`, `LINES=${rows}`],
      Tty: true,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({ hijack: true, stdin: true, Tty: true });
    const resize = async (c, r) => {
      try {
        await exec.resize({ w: c, h: r });
      } catch {
        /* the shell may already be gone */
      }
    };
    await resize(cols, rows);
    return { stream, resize };
  }
}
