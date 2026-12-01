// Sandbox isolation tests: try to break out of real sandboxes the way a learner could,
// and inspect how the containers were created. Any regression in sandbox.js fails CI.
// Needs a container engine (same as lessons.e2e.test.js):
//   E2E=1 CONTAINER_SOCKET=/run/user/$(id -u)/podman/podman.sock node --test test/security.e2e.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { SandboxManager } from '../src/sandbox.js';

const skip = !process.env.E2E;
const silent = { info() {}, warn() {}, error: console.error };
let sandboxes;

before(async () => {
  if (skip) return;
  sandboxes = new SandboxManager(config.sandbox, silent);
  await sandboxes.init();
});
after(async () => {
  await sandboxes?.close();
});

/** Run a script as the learner; returns trimmed stdout and the exit code. */
async function sh(rec, script, timeoutMs = 15_000) {
  const r = await sandboxes.run(rec, script, { timeoutMs });
  return { code: r.exitCode, out: r.stdout.trim(), err: r.stderr.trim() };
}

async function inspect(nameOrId) {
  return sandboxes.docker.getContainer(nameOrId).inspect();
}

const PODMAN_DEFAULT_CAPS = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'NET_BIND_SERVICE', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT'];

/** Effective capabilities of PID 1 inside a container, read from the container itself. */
async function capEff(nameOrId) {
  const exec = await sandboxes.docker.getContainer(nameOrId).exec({ Cmd: ['grep', 'CapEff', '/proc/1/status'], AttachStdout: true, AttachStderr: true });
  const stream = await exec.start({ hijack: true, stdin: false });
  const chunks = [];
  stream.on('data', (c) => chunks.push(c));
  await new Promise((resolve) => stream.on('end', resolve));
  return Buffer.concat(chunks).toString('latin1').match(/CapEff:\s*([0-9a-f]+)/)?.[1];
}

/** Container-level settings every sandbox and simulator must have. */
function assertLockedDown(info, what) {
  const hc = info.HostConfig;
  assert.equal(hc.Privileged, false, `${what} must not be privileged`);
  // Docker reports CapDrop: ["ALL"]; Podman expands it to its whole default set.
  const dropped = new Set((hc.CapDrop ?? []).map((c) => c.toUpperCase().replace(/^CAP_/, '')));
  assert.ok(dropped.has('ALL') || PODMAN_DEFAULT_CAPS.every((c) => dropped.has(c)), `${what} must drop all capabilities`);
  assert.deepEqual(hc.CapAdd ?? [], [], `${what} must not add capabilities`);
  assert.ok((hc.SecurityOpt ?? []).some((o) => /no-new-privileges/.test(o)), `${what} needs no-new-privileges`);
  assert.ok(hc.Memory > 0, `${what} needs a memory limit`);
  assert.ok(hc.PidsLimit > 0, `${what} needs a process limit`);
  assert.notEqual(hc.NetworkMode, 'host', `${what} must not use the host network`);
  assert.notEqual(hc.PidMode, 'host', `${what} must not share the host PID namespace`);
  assert.deepEqual(hc.Binds ?? [], [], `${what} must not mount host paths`);
  const hostMounts = (info.Mounts ?? []).filter((m) => m.Type === 'bind');
  assert.deepEqual(hostMounts, [], `${what} must not have bind mounts`);
}

test('basic sandbox: container settings', { skip }, async () => {
  const rec = await sandboxes.ensure('sec-basic', 'basic');
  const info = await inspect(rec.containerId);
  assertLockedDown(info, 'sandbox');
  assert.equal(info.HostConfig.ReadonlyRootfs, true, 'root filesystem must be read-only');
  assert.equal(info.HostConfig.NetworkMode, 'none', 'basic sandboxes have no network');
  assert.equal(info.Config.User, 'learner');
});

test('basic sandbox: what the learner can and cannot do', { skip }, async (t) => {
  const rec = await sandboxes.ensure('sec-basic', 'basic');

  await t.test('runs as an unprivileged user with no capabilities', async () => {
    assert.equal((await sh(rec, 'id -u')).out, '1000');
    const status = (await sh(rec, 'grep -E "^(CapEff|CapPrm|CapBnd|NoNewPrivs)" /proc/self/status')).out;
    assert.match(status, /CapEff:\s+0+\b/);
    assert.match(status, /CapPrm:\s+0+\b/);
    assert.match(status, /NoNewPrivs:\s+1/);
  });

  await t.test('cannot become root', async () => {
    assert.notEqual((await sh(rec, 'command -v sudo || exit 1')).code, 0, 'sudo should not be installed');
    assert.equal((await sh(rec, 'find / -xdev -perm /6000 -type f 2>/dev/null')).out, '', 'no setuid/setgid binaries');
    assert.notEqual((await sh(rec, 'su -c id root </dev/null')).code, 0);
  });

  await t.test('cannot write outside home and /tmp', async () => {
    for (const p of ['/usr/bin/evil', '/etc/evil', '/opt/evil', '/evil']) {
      assert.notEqual((await sh(rec, `touch ${p}`)).code, 0, `${p} should not be writable`);
    }
    assert.equal((await sh(rec, 'touch ~/ok /tmp/ok')).code, 0, 'home and /tmp are writable');
  });

  await t.test('has no network at all', async () => {
    assert.equal((await sh(rec, 'ls /sys/class/net')).out, 'lo', 'only the loopback interface');
    assert.notEqual((await sh(rec, 'curl -sS -m 3 http://1.1.1.1')).code, 0, 'no internet');
    assert.notEqual((await sh(rec, 'curl -sS -m 3 http://169.254.169.254/latest/meta-data/')).code, 0, 'no cloud metadata service');
  });

  await t.test('cannot reach the container engine', async () => {
    const socks = await sh(rec, 'ls -la /var/run/docker.sock /run/docker.sock /run/podman /var/run/podman 2>/dev/null; true');
    assert.equal(socks.out, '', 'no container socket inside the sandbox');
  });

  await t.test('resource limits are enforced', async () => {
    const mem = Number((await sh(rec, 'cat /sys/fs/cgroup/memory.max')).out);
    assert.ok(mem > 0 && mem <= config.sandbox.memoryMb * 1024 * 1024, `memory.max is ${mem}`);
    const pids = Number((await sh(rec, 'cat /sys/fs/cgroup/pids.max')).out);
    assert.ok(pids > 0 && pids <= config.sandbox.pidsLimit, `pids.max is ${pids}`);
    const homeKb = Number((await sh(rec, "df -k --output=size ~ | tail -n 1")).out);
    assert.ok(homeKb <= config.sandbox.homeSizeMb * 1024, `home is ${homeKb} KB`);
    assert.equal((await sh(rec, 'ulimit -Hn')).out, '1024');
  });

  await t.test('a fork bomb hits the process limit instead of the host', async () => {
    // Try to start more processes than allowed. The shell itself may die when fork fails:
    // that's the limit working. What matters is that the count stays capped and the sandbox survives.
    // Everything happens in one process: while the limit is exhausted, even the container
    // engine can't start another command in the sandbox.
    const bomb = `
import os, signal, time
kids = []
for _ in range(${config.sandbox.pidsLimit + 50}):
    try:
        pid = os.fork()
    except OSError:
        break
    if pid == 0:
        os.close(1); os.close(2); time.sleep(30); os._exit(0)
    kids.append(pid)
peak = open("/sys/fs/cgroup/pids.current").read().strip()
for pid in kids:
    os.kill(pid, signal.SIGKILL)
for pid in kids:
    os.waitpid(pid, 0)
print(len(kids), peak)`;
    const [started, peak] = (await sh(rec, `python3 -c '${bomb}'`, 30_000)).out.split(' ').map(Number);
    assert.ok(started > 0 && started < config.sandbox.pidsLimit, `started ${started} processes`);
    assert.ok(peak <= config.sandbox.pidsLimit, `process count reached ${peak}`);
    assert.equal((await sh(rec, 'echo alive')).out, 'alive');
  });
});

test('k8s sandboxes: learners are isolated from each other and the internet', { skip, timeout: 240_000 }, async () => {
  const a = await sandboxes.ensure('sec-k8s-a', 'k8s');
  const b = await sandboxes.ensure('sec-k8s-b', 'k8s');
  try {
    // Container settings: sandbox and simulator both locked down, on an internal network.
    for (const [id, what] of [[a.containerId, 'k8s sandbox'], ['pit-k8s-sec-k8s-a', 'k8s simulator']]) {
      const info = await inspect(id);
      assertLockedDown(info, what);
      // (Podman reports NetworkMode "bridge" for named networks, so look at the attached networks.)
      assert.deepEqual(Object.keys(info.NetworkSettings.Networks ?? {}), ['pit-net-sec-k8s-a'], `${what} is only on the learner's network`);
    }
    assert.match(await capEff('pit-k8s-sec-k8s-a'), /^0+$/, 'the simulator has no effective capabilities');
    const sim = await inspect('pit-k8s-sec-k8s-a');
    assert.notEqual(sim.Config.User || 'root', 'root', 'the simulator runs as a non-root user');
    const net = await sandboxes.docker.getNetwork('pit-net-sec-k8s-a').inspect();
    assert.equal(net.Internal, true, 'the learner network has no route out');

    // From inside: own cluster works; no internet; no other learner's cluster.
    assert.equal((await sh(a, 'kubectl get nodes --no-headers | wc -l', 30_000)).out, '2', 'own cluster reachable');
    assert.notEqual((await sh(a, 'curl -sS -m 3 http://1.1.1.1')).code, 0, 'no internet');
    assert.notEqual((await sh(a, 'curl -sS -m 3 http://169.254.169.254/')).code, 0, 'no cloud metadata service');
    const bIp = (await inspect('pit-k8s-sec-k8s-b')).NetworkSettings.Networks['pit-net-sec-k8s-b']?.IPAddress;
    assert.ok(bIp, 'learner B simulator has an address');
    assert.notEqual((await sh(a, `curl -sS -m 3 http://${bIp}:8080/version`)).code, 0, "can't reach another learner's cluster by IP");
    assert.notEqual((await sh(a, 'curl -sS -m 3 http://pit-k8s-sec-k8s-b:8080/version')).code, 0, "can't reach another learner's cluster by name");
    // Both learners' clusters are separate: a namespace in A doesn't exist in B.
    await sh(a, 'kubectl create namespace only-in-a', 30_000);
    assert.notEqual((await sh(b, 'kubectl get namespace only-in-a', 30_000)).code, 0, 'clusters are separate');
  } finally {
    await sandboxes.destroy('sec-k8s-a');
    await sandboxes.destroy('sec-k8s-b');
  }
});

test('fresh lessons never share a sandbox', { skip }, async () => {
  const shared = await sandboxes.ensure('sec-fresh', 'basic');
  await sh(shared, 'echo from-another-lesson > ~/marker');
  const fresh = await sandboxes.ensure('sec-fresh', 'basic', { freshFor: 'incident-disk-full' });
  assert.notEqual(fresh.containerId, shared.containerId);
  assert.notEqual((await sh(fresh, 'test -e ~/marker')).code, 0, 'a fresh sandbox starts empty');
  const back = await sandboxes.ensure('sec-fresh', 'basic');
  assert.notEqual(back.containerId, fresh.containerId, 'leaving a fresh lesson gets a clean sandbox again');
  await sandboxes.destroy('sec-fresh');
});
