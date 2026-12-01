#!/usr/bin/env bash
# Run Penguin in Terminal locally, fully in containers (Podman or Docker).
#
#   ./scripts/local.sh up       build images and start the app on http://localhost:8080
#   ./scripts/local.sh build [IMAGE]  build all images, or one: sandbox | k8s | app | aws
#   ./scripts/local.sh down     stop the app and remove all learner sandboxes
#   ./scripts/local.sh logs     follow app logs
#   ./scripts/local.sh test     run unit + end-to-end lesson tests
#   ./scripts/local.sh scan     security scans (see scripts/scan.sh)
#   ./scripts/local.sh sbom     generate + check SBOMs (see scripts/sbom.sh)
set -euo pipefail
cd "$(dirname "$0")/.."

ENGINE="${ENGINE:-$(command -v podman >/dev/null && echo podman || echo docker)}"
[ "$ENGINE" = podman ] && FMT="--format docker"  # keep HEALTHCHECK in the image
PORT="${PORT:-8080}"
APP_IMAGE=localhost/pit-app:latest
SANDBOX_IMAGE=localhost/pit-sandbox:latest
K8S_SIM_IMAGE=localhost/pit-k8s:latest
AWS_MOCK_IMAGE=docker.io/motoserver/moto:5.1.4

socket() {
  if [ "$ENGINE" = podman ]; then
    local s; s="$(podman info --format '{{.Host.RemoteSocket.Path}}')"
    if [ ! -S "$s" ]; then
      systemctl --user start podman.socket 2>/dev/null || (podman system service --time=0 "unix://$s" >/dev/null 2>&1 &)
      sleep 1
    fi
    echo "$s"
  else
    echo /var/run/docker.sock
  fi
}

# build [sandbox|k8s|app|aws]: build one image, or all of them (the default).
build() {
  local what="${1:-all}"
  case "$what" in all|sandbox|k8s|app|aws) ;; *) echo "unknown image: $what (sandbox|k8s|app|aws)" >&2; exit 2 ;; esac
  if [ "$what" = all ] || [ "$what" = sandbox ]; then
    echo "==> Building sandbox image"
    "$ENGINE" build ${FMT:-} -t "$SANDBOX_IMAGE" -f sandbox/Containerfile sandbox
  fi
  if [ "$what" = all ] || [ "$what" = k8s ]; then
    echo "==> Building Kubernetes simulator image"
    "$ENGINE" build ${FMT:-} -t "$K8S_SIM_IMAGE" -f k8s-sim/Containerfile k8s-sim
  fi
  if [ "$what" = all ] || [ "$what" = app ]; then
    echo "==> Building app image"
    "$ENGINE" build ${FMT:-} -t "$APP_IMAGE" -f app/Containerfile .
  fi
  if [ "$what" = all ] || [ "$what" = aws ]; then
    echo "==> Pulling AWS simulator image"
    "$ENGINE" pull -q "$AWS_MOCK_IMAGE" >/dev/null
  fi
}

up() {
  build
  local sock; sock="$(socket)"
  "$ENGINE" rm -f pit-app >/dev/null 2>&1 || true
  local extra=()
  if [ "$ENGINE" = podman ]; then
    # keep-id maps the container's "node" user to you, so it can use your rootless podman socket.
    extra+=(--userns=keep-id --security-opt label=disable -v pit-data:/data:U)
  else
    extra+=(--group-add "$(stat -c %g /var/run/docker.sock)" -v pit-data:/data)
  fi
  echo "==> Starting app"
  "$ENGINE" run -d --name pit-app \
    -p "127.0.0.1:${PORT}:8080" \
    -v "${sock}:/var/run/docker.sock" \
    --read-only --tmpfs /tmp \
    --cap-drop ALL --security-opt no-new-privileges \
    --memory 512m --pids-limit 256 \
    -e NODE_ENV=development \
    -e AUTH_MODE=dev \
    -e PROGRESS_STORE=file \
    -e PUBLIC_ORIGIN="http://localhost:${PORT}" \
    -e SANDBOX_IMAGE="$SANDBOX_IMAGE" \
    -e AWS_MOCK_IMAGE="$AWS_MOCK_IMAGE" \
    -e K8S_SIM_IMAGE="$K8S_SIM_IMAGE" \
    "${extra[@]}" \
    "$APP_IMAGE" >/dev/null
  for _ in $(seq 30); do
    if curl -fsS "http://localhost:${PORT}/healthz" >/dev/null 2>&1; then
      echo "==> Ready: http://localhost:${PORT}"
      return
    fi
    sleep 1
  done
  echo "App did not become healthy. Logs:" >&2
  "$ENGINE" logs --tail 50 pit-app >&2
  exit 1
}

down() {
  "$ENGINE" rm -f pit-app >/dev/null 2>&1 || true
  # Remove any sandboxes and networks the app created.
  "$ENGINE" ps -aq --filter label=io.penguin-in-terminal.managed=true | xargs -r "$ENGINE" rm -f >/dev/null
  "$ENGINE" network ls -q --filter label=io.penguin-in-terminal.managed=true | xargs -r "$ENGINE" network rm >/dev/null
  echo "==> Stopped"
}

case "${1:-up}" in
  up) up ;;
  build) build "${2:-all}" ;;
  down) down ;;
  logs) "$ENGINE" logs -f pit-app ;;
  test)
    (cd app && npm test)
    (cd app && E2E=1 CONTAINER_SOCKET="$(socket)" node --test --test-concurrency=1 "test/*.test.js")
    ;;
  scan) ./scripts/scan.sh ;;
  sbom) ./scripts/sbom.sh ;;
  *) echo "usage: $0 {up|down|logs|build [sandbox|k8s|app|aws]|test|scan|sbom}" >&2; exit 2 ;;
esac
