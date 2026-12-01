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
- AWS lessons get a **private internal network** (`Internal: true`) shared only with that
  learner's AWS simulator. No route to the internet, the host or other learners.
- **Non-root** user (uid 1000), **all capabilities dropped**, `no-new-privileges`, and every
  setuid/setgid bit stripped from the image at build time.
- **Read-only root filesystem**; only `$HOME` (256 MB) and `/tmp` (64 MB) are writable tmpfs.
- **Limits**: 512 MB memory (no swap), 1 CPU, 256 processes, 1024 open files.
- **Reaping**: sandboxes are deleted after 30 min idle or 2 h total; orphans are removed on startup.
- **Global cap** on concurrent sandboxes (`SANDBOX_MAX_TOTAL`) to protect the host.
- Production: run sandboxes under **gVisor** (`SANDBOX_RUNTIME=runsc`) so learner syscalls
  hit a user-space kernel instead of the host kernel.

### Web application (`app/src/server.js`, `app/src/auth.js`)
- **Authentication** in AWS via ALB + Cognito. The app verifies the ALB's ES256-signed
  `x-amzn-oidc-data` token, *and* checks the `signer` is our own load balancer.
  Raw Cognito subjects are never used as ids (salted SHA-256).
- `AUTH_MODE=dev` (fake local user) **refuses to start** with `NODE_ENV=production`.
- **CSRF / CSWSH**: every API call and WebSocket upgrade must carry an `Origin` equal to `PUBLIC_ORIGIN`.
- **Strict CSP** (`default-src 'self'`, no inline scripts, `frame-ancestors 'none'`), HSTS on
  HTTPS, `nosniff`, and other Helmet defaults.
- **Rate limits** per user: global, plus tighter limits on sandbox start, checks and resets.
- Small request bodies (16 KB) and WebSocket frames (64 KB); at most 3 terminals per user.
- Lesson **check scripts and setup never leave the server**; the browser only gets rendered content.
- App container runs **read-only**, non-root, all capabilities dropped, no npm in the image.

### Supply chain and scanning (`scripts/scan.sh`, `.github/workflows/ci.yml`)
- **Gitleaks**: hard-coded secrets.
- **Trivy fs**: vulnerable npm dependencies and secrets in files.
- **Trivy config**: misconfigurations in Containerfiles and Terraform.
- **Trivy image**: OS and library CVEs in both images.
- **SBOMs** (CycloneDX) for the source and both images, re-scanned for CVEs, plus an npm
  license policy (`scripts/sbom.sh`).
- **CodeQL** static analysis, **dependency review** on PRs, `npm audit`, and
  **actionlint + zizmor** for the workflows themselves.
- Released images are **signed** (cosign, keyless) and carry **SLSA provenance** and **SBOM**
  attestations. See [ci-cd.md](ci-cd.md).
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

## Production checklist (AWS - next phase)
- [ ] ALB + Cognito (MFA optional), HTTPS only, WAF with AWS managed rules + rate limiting
- [ ] EC2 in private subnets, **no SSH**, admin via SSM Session Manager
- [ ] IMDSv2 required with **hop limit 1** (containers can't reach instance credentials)
- [ ] gVisor runtime for sandboxes
- [ ] Encrypted EBS, DynamoDB with point-in-time recovery, least-privilege instance role
- [ ] CloudWatch logs and alarms; GuardDuty
