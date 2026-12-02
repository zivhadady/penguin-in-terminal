# Code review guide

What reviewers (people and the automated Claude review) should check in every pull request.
Ordered by how much damage a miss can do.

## 1. Sandbox isolation - blocking
Learners are untrusted and have a shell. Any change to `app/src/sandbox.js`,
`sandbox/Containerfile` or how containers are created must keep **all** of these:
- No network for `basic` lessons; AWS and Kubernetes lessons only on an `Internal: true` per-learner
  network. Simulators (`pit-aws`, `pit-k8s`) keep `CapDrop: ALL`, `no-new-privileges` and limits.
- Non-root user, `CapDrop: ALL`, `no-new-privileges`, read-only root, tmpfs size limits.
- Memory (no swap), CPU, PID and open-file limits.
- No host paths mounted into a sandbox, ever. No `Privileged`, no extra capabilities, no
  `--network host`, no access to the container socket from inside a sandbox.
- No setuid binaries in the sandbox image.
- Learner-controlled input must never reach a shell command on the host. Commands run in a
  sandbox are built from lesson content (trusted) or passed as argv, not string-concatenated
  with request data.

## 2. Authentication and web security - blocking
- Every `/api/*` route, including WebSockets, stays behind the `onRequest` auth + origin hook.
- ALB tokens: signature, `signer` (our ALB ARN) and expiry must all be verified.
- GitHub sign-in: `state` checked against its cookie before any call to GitHub; session cookies
  stay `__Host-`, `HttpOnly`, `Secure`, signed, short-lived; the blocklist is checked on every request.
- `AUTH_MODE=dev` must remain impossible with `NODE_ENV=production`.
- No inline scripts or new external origins that would weaken the CSP.
- Lesson check scripts and setup scripts are never sent to the browser.
- New endpoints get a rate limit appropriate to their cost (anything that execs into a sandbox).
- No secrets, keys or tokens in code, tests, fixtures or logs.

## 3. Lessons and content
- Every lesson in `content/` has solutions in `app/test/lessons.e2e.test.js`. The e2e test must
  show each check **fails before** the step and **passes after**.
- Check scripts print a helpful, specific message on failure (not just exit 1).
- AWS checks finish inside the timeout (each `aws` CLI call takes about 1s).
- Commands shown to learners have glossary entries in `content/glossary.yaml` so "Explain" works.
- Diagrams are plain SVG with no scripts or event handlers (the loader rejects them anyway).

## 4. Correctness and tests
- New behaviour has a unit test; bug fixes have a regression test.
- Errors returned to users are friendly and don't leak internals (stack traces, paths, ids).
- Async code: no unhandled rejections; sandboxes and streams are cleaned up on every path.

## 5. Supply chain and CI
- New dependencies are justified, maintained and permissively licensed (dependency review
  blocks GPL/AGPL/SSPL and known HIGH/CRITICAL vulnerabilities).
- GitHub Actions are pinned to a full commit SHA with a version comment.
- Workflow `permissions` are the minimum needed; untrusted input (`github.event.*` titles,
  branch names) is passed through `env:`, never interpolated into `run:` scripts.
- Container base images and tool images are pinned to explicit versions.
