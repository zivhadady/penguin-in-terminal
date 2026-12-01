<p align="center">
  <img src="assets/icon.svg" width="96" height="96" alt="Penguin in Terminal logo">
</p>

<h1 align="center">Penguin in Terminal</h1>

<p align="center">
  Learn <b>Linux, Git, AWS and Kubernetes</b> by typing real commands in a real, private terminal, right in your browser.<br>
  Then fix production when it breaks: crash loops, full disks, runaway processes and bad Kubernetes releases.
</p>

<p align="center">
  <a href="https://github.com/zivhadady/penguin-in-terminal/actions/workflows/release.yml"><img alt="CI / Release" src="https://github.com/zivhadady/penguin-in-terminal/actions/workflows/release.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/zivhadady/penguin-in-terminal/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/zivhadady/penguin-in-terminal/actions/workflows/codeql.yml/badge.svg?branch=main"></a>
  <img alt="SBOM: CycloneDX 1.6" src="https://img.shields.io/badge/SBOM-CycloneDX%201.6-blue">
  <img alt="Images: signed with cosign" src="https://img.shields.io/badge/images-signed%20%2B%20attested-success">
</p>

---

## What it is

Each lesson gives the learner their own locked-down Linux container and a short list of steps.
They type real commands, press **Check my work**, and get instant feedback from a script that
inspects what they actually did.

| | |
|---|---|
| 🖥️ **Real terminal** | A full Bash shell (xterm.js) in a private sandbox: no simulations, no multiple choice |
| ✅ **Instant checks** | Every step is verified inside the sandbox; failures explain what's missing |
| 🚨 **Real outages** | Incident lessons break things for real (crash loops, a full disk, CrashLoopBackOff, OOMKilled) for you to fix |
| 🗺️ **Diagrams + live views** | Lesson diagrams, plus a Git commit timeline and file tree that redraw as you type |
| ❓ **Explain any command** | Breaks a command into program, subcommands, flags, pipes and paths |
| 🔒 **Secure by design** | One container per learner, no internet, non-root, read-only, strict limits ([security model](docs/security.md)) |
| 🧾 **Supply-chain checked** | Tests, CodeQL, scans, SBOMs, signed + attested images ([CI/CD](docs/ci-cd.md)) |

## Lessons

| Track | Lessons |
|---|---|
| 🐧 **Linux Fundamentals** | Finding your way around · Pipes and text superpowers · Permissions and scripts |
| 🌿 **Git** | Your first repository · Configuring Git · Branches and merging · Undoing mistakes · Resolving merge conflicts · Rebasing for a clean history |
| ☁️ **AWS Cloud** | Storing files in S3 · IAM and least privilege · Firewalls with security groups |
| 🚨 **Incident Response** | The service that keeps crashing · Disk full at 3 a.m. · The runaway process · Kubernetes: CrashLoopBackOff · Kubernetes: roll back a bad release · Kubernetes: OOMKilled |
| ☸️ **Kubernetes** | *Coming soon* (basics; the incident lessons already use a cluster) |

AWS lessons run against a private, per-learner AWS simulator, so there's no real account and no bill.
Kubernetes lessons get a private cluster of their own: a real Kubernetes API, scheduler and controllers
([kwok](https://kwok.sigs.k8s.io)) with simulated nodes, so `kubectl get/describe/logs/rollout` behave
like the real thing, while nothing deployed actually runs. Linux disaster lessons always start in a fresh sandbox.
Every lesson is solved end-to-end by the test suite, which also proves each check **fails before**
the step is done and **passes after**.

## Quick start

Requirements: **Podman** (or Docker) and `curl`. Node.js is only needed to run tests outside containers.

```bash
./scripts/local.sh up      # build images and start on http://localhost:8080
```

Open <http://localhost:8080> and pick a lesson. The first `up` takes a few minutes, because it builds
the sandbox image (Ubuntu, Git, AWS CLI, kubectl) and the Kubernetes simulator, and pulls the AWS simulator. After that it starts in seconds.

| Command | What it does |
|---|---|
| `./scripts/local.sh up` | Build images and start the app (bound to `127.0.0.1` only) |
| `./scripts/local.sh logs` | Follow the app logs |
| `./scripts/local.sh down` | Stop the app and delete all learner sandboxes |
| `./scripts/local.sh test` | Unit tests, end-to-end lesson tests and sandbox isolation tests |
| `./scripts/local.sh scan` | Security scans: Gitleaks (secrets, incl. history), ShellCheck, Hadolint, Trivy (dependencies, config, images) |
| `./scripts/local.sh sbom` | Generate CycloneDX SBOMs + vulnerability and license checks |

## How it works

```mermaid
flowchart LR
  B[Browser<br/>lesson + xterm.js] -- HTTPS + WebSocket --> A[pit-app container<br/>Node.js / Fastify]
  A -- container API socket --> E[(Podman / Docker)]
  E --> S1[pit-sbx-&lt;user&gt;<br/>learner sandbox<br/>no network]
  E --> S2[pit-sbx-&lt;user&gt;<br/>AWS lesson sandbox]
  S2 -- private internal network --> M[pit-aws-&lt;user&gt;<br/>moto AWS simulator]
  E --> S3[pit-sbx-&lt;user&gt;<br/>Kubernetes lesson sandbox]
  S3 -- private internal network --> K[pit-k8s-&lt;user&gt;<br/>kwok Kubernetes simulator]
  A --> P[(progress<br/>file / DynamoDB)]
```

1. **Start.** `local.sh up` builds `pit-sandbox` (the learner's Linux box) and `pit-app` (web app +
   lesson content), then runs `pit-app` with the container socket mounted so it can create sandboxes.
2. **Open a lesson.** The app creates (or reuses) your sandbox `pit-sbx-<id>`: non-root, read-only,
   no network, with CPU, memory and process limits. Then it runs the lesson's `setup` script.
   AWS lessons also start `pit-aws-<id>`, and Kubernetes lessons `pit-k8s-<id>`: simulators reachable
   only from your sandbox. Lessons marked `fresh: true` (the Linux disasters) always get a new sandbox.
3. **Type.** The terminal is a WebSocket (`/api/terminal`) piped to `bash -l` inside your sandbox.
4. **Check my work.** The step's check script runs in your sandbox with a timeout. Exit code 0 is a
   pass and saves progress; anything else shows the script's hint.
5. **Live views.** After you press Enter, a small read-only query (`git log`, `git status`, `find`)
   runs in the sandbox and the browser redraws the timeline or file tree.
6. **Cleanup.** Sandboxes are deleted after 30 minutes idle or 2 hours total. Progress is kept.

## Security

Learners are untrusted and have a shell, so isolation is the core design concern:

- One container per learner, **no network** (AWS/Kubernetes lessons: an internal-only network to their own simulator)
- **Non-root**, all capabilities dropped, `no-new-privileges`, setuid bits stripped, **read-only** root
- Memory (no swap), CPU, process and open-file limits; global cap on concurrent sandboxes
- Strict CSP, origin checks on every API call and WebSocket; sign-in via GitHub (or ALB + Cognito in AWS)
- In production, sandboxes run under **gVisor** so learner syscalls never reach the host kernel

Every pull request **attacks real sandboxes** to prove this still holds: escaping to root, writing
outside home, reaching the internet, the metadata service, the container socket or another
learner's cluster, and a fork bomb.

Full threat model: [docs/security.md](docs/security.md).

## CI/CD and the `main` rule

Every pull request is built and tested on GitHub-hosted runners:

| Check | Tooling |
|---|---|
| Lint workflows | actionlint, zizmor |
| Test, scan and SBOM | `npm audit`, unit tests, **e2e test of every lesson in real sandboxes**, **sandbox isolation tests** (escape attempts), Gitleaks (files + history), ShellCheck (incl. lesson scripts), Hadolint, Trivy, SBOM checks |
| Static analysis | CodeQL (`security-extended`) for JavaScript and workflows |
| Dependency review | Blocks new HIGH+ vulnerabilities and GPL/AGPL/SSPL licenses |
| OpenSSF Scorecard | Weekly grade of the repo's own security practices |
| Code review | Claude reviews the diff against [REVIEW.md](REVIEW.md) (optional, needs an API key) |

**`main` is protected** by the ruleset in [`.github/rulesets/main.json`](.github/rulesets/main.json):
changes only land through a pull request whose checks all passed, that is up to date with `main`,
and has no unresolved review threads. No force pushes, no deletion, linear history.
Apply or update it with `./scripts/github-ruleset.sh`.

**Merging to `main`** runs CI again, then publishes both images to GitHub Container Registry with a
CVE gate, a keyless **cosign** signature, **SLSA build provenance** and a signed **CycloneDX SBOM**
attestation. Details and verification commands: [docs/ci-cd.md](docs/ci-cd.md).

## Project layout

```
app/                 web app (Node.js, Fastify, plain ES modules, no build step)
  src/server.js        HTTP + WebSocket API
  src/sandbox.js       creates and locks down learner containers
  src/auth.js          ALB/Cognito token verification, origin checks
  src/lessons.js       loads YAML lessons, renders Markdown + diagrams
  src/visuals.js       live views (git timeline, file tree)
  public/              browser UI (terminal, explainer, live panel)
  test/                unit tests + end-to-end lesson tests
content/             all learning content: add lessons without touching code
  <track>/track.yaml   track metadata and lesson order
  <track>/lessons/     one YAML file per lesson
  diagrams/            SVG diagrams used in lessons
  glossary.yaml        commands and flags for the Explain button
sandbox/             the learner container image
k8s-sim/             per-learner Kubernetes simulator (kwok + fault rules + simulated logs)
scripts/             local.sh (run), scan.sh (scans), sbom.sh (SBOMs), github-ruleset.sh (main rule)
.github/workflows/   CI, CodeQL, dependency review, code review, release
.github/rulesets/    the main-branch ruleset
docs/                security model, CI/CD
.trivyignore.yaml    accepted vulnerability risks (path-scoped, each with a reason and expiry)
REVIEW.md            code review checklist (people and the review bot)
```

## Writing a lesson

Create `content/<track>/lessons/<id>.yaml`:

```yaml
id: git-example
title: An example lesson
summary: One sentence shown on the catalog.
minutes: 10
environment: basic            # or "aws" (simulated AWS account) or "k8s" (simulated cluster)
fresh: false                  # true = always start in a brand-new sandbox (for disaster scenarios)
visual: { type: git, repo: ~/demo }   # optional live view (git or tree)
setup: |                      # runs in the sandbox when the lesson starts
  mkdir -p ~/demo && cd ~/demo && git init -q
intro: |
  Markdown. Embed a diagram with ![Caption](diagram:git-areas)
steps:
  - title: Make a commit
    body: Markdown with `code` and fenced command blocks.
    hint: Shown when the learner clicks Hint.
    solution: optional one-liner
    check:
      script: |               # exit 0 = pass; anything printed = feedback on failure
        git -C ~/demo rev-parse HEAD >/dev/null 2>&1 || { echo "No commits yet."; exit 1; }
wrapup: Markdown shown when all steps pass.
```

Add it to the track's `track.yaml`, then add its solution to `app/test/lessons.e2e.test.js`.
CI fails if any lesson has no end-to-end test.

## Roadmap

- [x] Local platform: Linux, Git and AWS tracks, diagrams, live views, command explainer
- [x] Security scanning locally and in CI
- [x] CI/CD: SBOMs, CodeQL, dependency review, code review, signed + attested images, protected `main`
- [x] Incident Response track: Linux disasters and Kubernetes recovery on a per-learner simulated cluster
- [x] Multi-arch images (amd64 + arm64) and "Sign in with GitHub" for free hosting (Oracle Cloud Always Free)
- [ ] AWS deployment (alternative): VPC, ALB + Cognito, WAF, EC2 with gVisor, ECR, DynamoDB
- [ ] **Kubernetes track** basics (Pods, Deployments, Services) on the simulator
