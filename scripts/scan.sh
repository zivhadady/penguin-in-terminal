#!/usr/bin/env bash
# Security scans, all run in containers (nothing to install except Podman/Docker).
#
#   ./scripts/scan.sh            run everything, fail on HIGH/CRITICAL findings
#   ./scripts/scan.sh secrets    only the secret scan (fast)
#
# What runs:
#   1. Gitleaks      - hard-coded secrets in the repository
#   2. Trivy fs      - vulnerable npm dependencies + secrets in files
#   3. Trivy config  - misconfigurations in Containerfiles, workflows and Terraform (IaC)
#   4. Trivy image   - OS + library CVEs in the app and sandbox images
# Reports go to ./reports/ as JSON + SARIF (GitHub code scanning) + readable tables.
set -uo pipefail
cd "$(dirname "$0")/.."
source scripts/tools.sh

SEVERITY="${SEVERITY:-HIGH,CRITICAL}"
failed=()
check() { if [ "$1" -ne 0 ]; then failed+=("$2"); echo "FAILED: $2"; else echo "passed: $2"; fi; }

# trivy_report <name> <trivy args...>: scan to JSON, then print a table and write SARIF.
trivy_report() {
  local name="$1"; shift
  trivy "$@" --format json --output "/reports/${name}.json"
  local rc=$?
  trivy convert --format table "/reports/${name}.json" | grep -vE '^\s*$' | tail -n 25
  trivy convert --format sarif --output "/reports/${name}.sarif" "/reports/${name}.json" >/dev/null 2>&1
  return $rc
}

step "Secrets (gitleaks)"
gitleaks dir /src --redact --no-banner --report-format sarif --report-path /reports/gitleaks.sarif
check $? "gitleaks"
[ "${1:-}" = secrets ] && { [ ${#failed[@]} -eq 0 ]; exit; }

step "Dependencies + secrets in files (trivy fs)"
trivy_report trivy-fs fs --scanners vuln,secret --severity "$SEVERITY" --ignore-unfixed --exit-code 1 \
  --skip-dirs node_modules --skip-dirs app/node_modules --skip-dirs reports .
check $? "trivy fs"

step "Infrastructure-as-code + Containerfile misconfigurations (trivy config)"
trivy_report trivy-config config --severity "$SEVERITY" --exit-code 1 --ignorefile .trivyignore --skip-dirs reports .
check $? "trivy config"

for img in "$APP_IMAGE" "$SANDBOX_IMAGE"; do
  name="$(image_name "$img")"
  step "Image CVEs: $img (trivy image)"
  if ! export_image "$img"; then
    echo "skipped: $img not built (run ./scripts/local.sh build)"; continue
  fi
  trivy_report "trivy-image-${name}" image --input "/reports/${name}.tar" --severity "$SEVERITY" --ignore-unfixed --exit-code 1
  check $? "trivy image $name"
  rm -f "reports/${name}.tar"
done

echo
if [ ${#failed[@]} -gt 0 ]; then
  printf '\033[1;31mSecurity scan failed:\033[0m %s\n' "${failed[*]}"
  exit 1
fi
printf '\033[1;32mAll security scans passed.\033[0m Reports in ./reports\n'
