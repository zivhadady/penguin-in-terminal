# Security model

Penguin in Terminal gives strangers a shell, so isolation is the core design concern.
This document lists what we protect, how, and what's still on the roadmap.

## Threats we design for

| Threat | Example |
|---|---|
| Sandbox escape | A learner tries to break out of their container to the host |
| Cross-learner access | A learner reads or tampers with another learner's sandbox |
| Abuse of resources | Crypto-mining, fork bombs, filling the disk |
| Using us as an attack platform | Scanning or attacking the internet from a sandbox |
| Cloud credential theft | Reaching the EC2 instance metadata service from a sandbox |
| Account / session attacks | Forged identities, CSRF, cross-site WebSocket hijacking |

## Controls in place

### Sandbox containers (`app/src/sandbox.js`)
- **One container per learner**, labelled and named by an opaque hash of their user id.
- **No network** for Linux/Git lessons (`--network none`).
- AWS and Kubernetes lessons get a **private internal network** (`Internal: true`) shared only
  with that learner's simulator. No route to the internet, the host or other learners.
- **Non-root** user (uid 1000), **all capabilities dropped**, `no-new-privileges`, and every
  setuid/setgid bit stripped from the image at build time.
- **Read-only root filesystem**; only `$HOME` (256 MB) and `/tmp` (64 MB) are writable tmpfs.
- **Limits**: 512 MB memory (no swap), 1 CPU, 256 processes, 1024 open files.
- **Reaping**: sandboxes are deleted after 30 min idle or 2 h total; orphans are removed on startup.
- **Fresh sandboxes for disaster lessons** (`fresh: true`): lessons that fill the disk or start
  runaway processes get a sandbox of their own, and the next lesson gets a clean one again.
- **Global cap** on concurrent sandboxes (`SANDBOX_MAX_TOTAL`) to protect the host.
- Production: run sandboxes under **gVisor** (`SANDBOX_RUNTIME=runsc`) so learner syscalls
  hit a user-space kernel instead of the host kernel.

### Simulators (`pit-aws-<id>`, `pit-k8s-<id>`)
- One per learner, on that learner's internal network only, created and deleted with the sandbox.
- All capabilities dropped, `no-new-privileges`, memory/CPU/PID limits.
- **Kubernetes** (`k8s-sim/`) is [kwok](https://kwok.sigs.k8s.io): a real API server, etcd,
  controller-manager and scheduler with **simulated** nodes. Nothing a learner deploys ever runs,
  so a pod spec can't escape, mine crypto or reach the network. It runs as a **non-root** user.
  The learner is admin of their own cluster on purpose, so the worst they can do is break that cluster.
  (kwok's `Logs` objects can point `kubectl logs` at any file in the simulator container. It
  holds only that cluster's own state.)

### Web application (`app/src/server.js`, `app/src/auth.js`)
- **Authentication** in AWS via ALB + Cognito. The app verifies the ALB's ES256-signed
  `x-amzn-oidc-data` token, *and* checks the `signer` is our own load balancer.
  Raw Cognito subjects are never used as ids (salted SHA-256).
- **Authentication without a load balancer** (`AUTH_MODE=github`, `app/src/github-auth.js`):
  "Sign in with GitHub" (OAuth authorization code flow, no scopes requested). A random `state`
  in a short-lived `__Host-` cookie defeats login CSRF; the code is exchanged server-side and
  the GitHub token is discarded. The session is an HS256-signed cookie (`__Host-`, `HttpOnly`,
  `Secure`, `SameSite=Lax`, 72 h). Sign-up is open, so accounts younger than 30 days are refused,
  and `GITHUB_BLOCKED_USERS` locks a login out immediately, even with a valid session.
  The app refuses to start without credentials, a 32+ character `SESSION_SECRET`, and (in
  production) an `https://` origin.
- `AUTH_MODE=dev` (fake local user) **refuses to start** with `NODE_ENV=production`.
- **CSRF / CSWSH**: every API call and WebSocket upgrade must carry an `Origin` equal to `PUBLIC_ORIGIN`.
- **Strict CSP** (`default-src 'self'`, no inline scripts, `frame-ancestors 'none'`), HSTS on
  HTTPS, `nosniff`, and other Helmet defaults.
- **Rate limits** per user: global, plus tighter limits on sandbox start, checks and resets.
- Small request bodies (16 KB) and WebSocket frames (64 KB); at most 3 terminals per user.
- Lesson **check scripts and setup never leave the server**; the browser only gets rendered content.
- App container runs **read-only**, non-root, all capabilities dropped, no npm in the image.

### Supply chain and scanning (`scripts/scan.sh`, `.github/workflows/ci.yml`)
- **Gitleaks**: hard-coded secrets in the files **and in every commit** of the git history.
- **ShellCheck**: bugs in shell scripts, including every lesson's setup and check script
  (they run inside sandboxes, so a broken `cd` before an `rm -rf` matters).
- **Hadolint**: Containerfile best practices (for example `pipefail`, so a failed checksum
  download can't slip through). Settings and reasons: `.hadolint.yaml`, `.shellcheckrc`.
- **Trivy fs**: vulnerable npm dependencies and secrets in files.
- **Trivy config**: misconfigurations in Containerfiles and Terraform.
- **Trivy image**: OS and library CVEs in every image (app, sandbox, Kubernetes simulator).
  Accepted risks live in `.trivyignore.yaml`: each entry is scoped to exact file paths, gives a
  reason, and **expires**, after which CI fails until someone re-checks it.
- **SBOMs** (CycloneDX) for the source and every image, re-scanned for CVEs, plus an npm
  license policy (`scripts/sbom.sh`).
- **CodeQL** static analysis, **dependency review** on PRs, `npm audit`, and
  **actionlint + zizmor** for the workflows themselves.
- Released images are **signed** (cosign, keyless) and carry **SLSA provenance** and **SBOM**
  attestations. See [ci-cd.md](ci-cd.md).
- **Sandbox isolation tests** (`app/test/security.e2e.test.js`) attack real sandboxes on every
  PR: non-root, zero capabilities, `no-new-privileges`, no setuid binaries, read-only root, no
  network or metadata service, no container socket, memory/PID/disk/file limits, a fork bomb,
  and that one learner can't reach another learner's Kubernetes cluster. They also inspect how
  every sandbox and simulator container was created (no privileged mode, host mounts or host network).
- **OpenSSF Scorecard** grades the repository's own practices weekly (branch protection, pinned
  dependencies, token permissions, signed releases).
- Runs locally, on every PR and release, and **weekly** for new CVEs.
  Scanner images and GitHub Actions are pinned (actions by commit SHA).

## Known trade-off: the container socket

The app talks to the container engine's socket to create sandboxes. Whoever controls that
socket controls the host, so the app itself is the most sensitive component. Mitigations:
the app is small, takes no shell input except through `exec` into sandboxes, and runs
read-only. Locally it uses *rootless* Podman, so even a full compromise only reaches your user.

Roadmap: move sandbox creation to a separate minimal "sandbox broker" service, or to
Kubernetes (per-learner pods with gVisor `RuntimeClass`, NetworkPolicies, ResourceQuotas),
so the web tier no longer holds that privilege.

## Production checklist: free hosting (Oracle Cloud Always Free)
The server setup itself is kept outside this repository. What it enforces:
- [x] Caddy terminates HTTPS (Let's Encrypt); the app listens on `127.0.0.1` only
- [x] `AUTH_MODE=github` with account-age check and blocklist
- [x] Learner sandboxes under **gVisor** (`SANDBOX_RUNTIME=runsc`), global cap on concurrent sandboxes
- [x] Cloud firewall: only 80/443 open to the internet, SSH only from the admin's IP, key-only
- [x] Host firewall: containers can't reach the host or the metadata service (DNS only); IMDSv2 only
- [x] Container socket readable only by the app (dedicated group); app read-only, no capabilities
- [x] Images only from this repo's GHCR packages (scanned, signed, attested); auto-updated every 15 min
- [x] Unattended OS security updates with a nightly reboot window
- [ ] Verify image signatures on the server before running them (containers `policy.json` + sigstore)
- [ ] Off-host backup of learner progress

## Production checklist (AWS - alternative design)
- [ ] ALB + Cognito (MFA optional), HTTPS only, WAF with AWS managed rules + rate limiting
- [ ] EC2 in private subnets, **no SSH**, admin via SSM Session Manager
- [ ] IMDSv2 required with **hop limit 1** (containers can't reach instance credentials)
- [ ] gVisor runtime for sandboxes
- [ ] Encrypted EBS, DynamoDB with point-in-time recovery, least-privilege instance role
- [ ] CloudWatch logs and alarms; GuardDuty
