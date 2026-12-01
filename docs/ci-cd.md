# CI/CD, SBOMs and code review

```mermaid
flowchart LR
  PR[Pull request] --> CI & CQ[CodeQL] & DR[Dependency review] & RV[Claude code review]
  CI --> L[Lint workflows<br/>actionlint + zizmor]
  CI --> T[Unit + e2e tests]
  CI --> S[Scans<br/>gitleaks + trivy]
  CI --> B[SBOMs + checks]
  M[Merge to main / tag v*] --> CI2[CI again] --> P[Publish to GHCR<br/>scan gate, SBOM + provenance<br/>attestations, cosign signature]
  P -. auto-update every 15 min .-> D[Server pulls the new main image]
```

## Workflows

| Workflow | When | What it does |
|---|---|---|
| `ci.yml` | PRs, weekly, and called by `release.yml` | actionlint + zizmor; `npm audit`; unit tests; builds images; **e2e test solving every lesson**; **sandbox isolation tests**; gitleaks (files + history), ShellCheck, Hadolint, Trivy (SARIF to Security tab); **SBOM generation + checks** |
| `codeql.yml` | PRs, main, weekly | CodeQL static analysis (`security-extended`) of the JavaScript and the workflows |
| `scorecard.yml` | main, weekly, branch-protection changes | OpenSSF Scorecard: grades the repo's security practices, results in the Security tab |
| `dependency-review.yml` | PRs | Blocks new dependencies with HIGH+ vulnerabilities or GPL/AGPL/SSPL licenses, and shows OpenSSF Scorecards |
| `code-review.yml` | PRs | Claude reviews the diff against [REVIEW.md](../REVIEW.md), with inline comments and a verdict |
| `release.yml` | push to `main`, tags `v*.*.*` | Runs CI, then for each image (`pit-app`, `pit-sandbox`, `pit-k8s`): build natively on amd64 **and** arm64 runners → CVE gate → SBOM attestation per architecture → one multi-arch tag on GHCR → cosign sign (index + both architectures) → SLSA provenance |
| `dependabot.yml` | weekly | Update PRs for npm, base images and pinned actions (7-day cooldown) |

Every action is pinned to a full commit SHA, and every scanner image to an exact version.
Each workflow starts with `permissions: {}` and grants only what each job needs.

## SBOMs

`./scripts/sbom.sh` (also `./scripts/local.sh sbom`) writes **CycloneDX 1.6** SBOMs to `reports/sbom/`:

| SBOM | Contents |
|---|---|
| `source.cdx.json` | npm dependency tree from `app/package-lock.json` |
| `pit-app.cdx.json` | the app image: Alpine packages + `node_modules` |
| `pit-sandbox.cdx.json` | the learner image: Ubuntu packages, Python libraries of the AWS CLI, kubectl, ... |
| `pit-k8s.cdx.json` | the Kubernetes simulator: Alpine packages, kwok (built from source), Kubernetes and etcd binaries |

Checks that fail the build:
1. **Valid and complete**: the file is CycloneDX and has at least 20 named, versioned components.
   An empty SBOM would otherwise make every later check pass silently.
2. **Vulnerabilities**: `trivy sbom` re-scans each SBOM for fixable HIGH/CRITICAL CVEs.
   Accepted risks are listed in `.trivyignore.yaml` (path-scoped, with a reason and an expiry date).
3. **Licenses**: npm dependencies with restricted/forbidden licenses (GPL, AGPL, ...) fail.

All three checks were tested against deliberately bad inputs (a vulnerable `lodash`, an
AGPL package, an empty SBOM) to make sure they fail when they should.

Released images carry their SBOM as a signed attestation, so anyone can fetch it later:

```bash
gh attestation verify oci://ghcr.io/OWNER/pit-app@sha256:... --repo OWNER/REPO
gh attestation verify oci://ghcr.io/OWNER/pit-app@sha256:... --repo OWNER/REPO \
  --predicate-type https://cyclonedx.org/bom
cosign verify ghcr.io/OWNER/pit-app@sha256:... \
  --certificate-identity-regexp 'https://github.com/OWNER/REPO/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

## One-time GitHub setup

1. **Push the repository** to GitHub.
2. **Code review**: add the repository secret `ANTHROPIC_API_KEY`
   (Settings → Secrets and variables → Actions). Without it the review job is skipped.
3. **Code scanning**: enabled automatically for public repos. Private repos need GitHub Code
   Security for CodeQL, SARIF uploads and dependency review.
4. **Protect `main`**: run `./scripts/github-ruleset.sh`. It applies
   [`.github/rulesets/main.json`](../.github/rulesets/main.json): pull request required
   (0 approvals, so a solo maintainer can merge; raise it when there's a team), stale
   approvals dismissed, conversations resolved, and these checks passing on an up-to-date branch:
   `Lint workflows (actionlint + zizmor)`, `Test, scan and SBOM`,
   `Analyze (javascript-typescript)`, `Analyze (actions)`, `dependency-review`.
   Force pushes and deletion are blocked, and history must be linear.
5. **Packages**: after the first release, set the `pit-app`, `pit-sandbox` and `pit-k8s` packages'
   visibility (public or private) under your profile → Packages.

## Run the same checks locally

```bash
./scripts/local.sh test    # unit + e2e
./scripts/local.sh scan    # gitleaks, shellcheck, hadolint, trivy (writes SARIF/JSON to reports/)
./scripts/local.sh sbom    # SBOMs + vulnerability and license checks
podman run --rm -v "$PWD:/repo:ro" -w /repo docker.io/rhysd/actionlint:1.7.12
podman run --rm -v "$PWD:/repo:ro" ghcr.io/zizmorcore/zizmor:1.32.0 --offline /repo/.github/workflows
```
