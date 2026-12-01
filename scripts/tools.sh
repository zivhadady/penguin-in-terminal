# Shared helpers for scan.sh and sbom.sh. Source it; don't run it.
# Every tool runs from a pinned container image, so results match locally and in CI.
# Bump versions deliberately (and check the release is a few weeks old and its digest).

ENGINE="${ENGINE:-$(command -v podman >/dev/null && echo podman || echo docker)}"
TRIVY_IMAGE=docker.io/aquasec/trivy:0.62.1
GITLEAKS_IMAGE=docker.io/zricethezav/gitleaks:v8.24.3
APP_IMAGE="${APP_IMAGE:-localhost/pit-app:latest}"
SANDBOX_IMAGE="${SANDBOX_IMAGE:-localhost/pit-sandbox:latest}"

mkdir -p reports

_run() { "$ENGINE" run --rm --security-opt label=disable "$@"; }
trivy() {
  _run -v "$PWD:/src:ro" -v pit-trivy-cache:/root/.cache -v "$PWD/reports:/reports" -w /src "$TRIVY_IMAGE" "$@"
}
gitleaks() {
  _run -v "$PWD:/src:ro" -v "$PWD/reports:/reports" "$GITLEAKS_IMAGE" "$@"
}
step() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }

image_name() { local n="${1##*/}"; echo "${n%%:*}"; }

# Save a local image to reports/<name>.tar so the Trivy container can read it.
export_image() {
  local img="$1" name
  name="$(image_name "$img")"
  "$ENGINE" image inspect "$img" >/dev/null 2>&1 || return 1
  "$ENGINE" save -o "reports/${name}.tar" "$img" >/dev/null 2>&1
}
