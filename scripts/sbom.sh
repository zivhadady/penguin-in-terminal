#!/usr/bin/env bash
# Software Bill of Materials: generate and check.
#
#   ./scripts/sbom.sh          generate SBOMs and run the checks (fails on problems)
#
# Produces CycloneDX JSON in ./reports/sbom/ for:
#   - source.cdx.json        the repository (npm dependencies from package-lock.json)
#   - pit-app.cdx.json       the app image (Alpine packages + node_modules)
#   - pit-sandbox.cdx.json   the learner sandbox image (Ubuntu packages, AWS CLI, kubectl, ...)
#   - pit-k8s.cdx.json       the Kubernetes simulator image (kwok, Kubernetes binaries)
#
# Checks:
#   1. Each SBOM is valid and non-empty (a broken SBOM silently hides everything).
#   2. Vulnerabilities: every SBOM is re-scanned with `trivy sbom` (HIGH/CRITICAL, fixable).
#   3. Licenses: npm dependencies must not use copyleft licenses Trivy classes as
#      restricted/forbidden (e.g. AGPL, GPL), which would affect how we can ship the app.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
source scripts/tools.sh

SEVERITY="${SEVERITY:-HIGH,CRITICAL}"
mkdir -p reports/sbom
failed=()
check() { if [ "$1" -ne 0 ]; then failed+=("$2"); echo "FAILED: $2"; else echo "passed: $2"; fi; }

validate() { # <file> <min components>
  python3 - "$1" "$2" <<'PY'
import json, sys
path, minimum = sys.argv[1], int(sys.argv[2])
try:
    doc = json.load(open(path))
except Exception as e:
    sys.exit(f"{path}: not valid JSON ({e})")
if doc.get("bomFormat") != "CycloneDX":
    sys.exit(f"{path}: not a CycloneDX document")
comps = doc.get("components", [])
named = [c for c in comps if c.get("name") and c.get("version")]
print(f"  {path}: CycloneDX {doc.get('specVersion')}, {len(comps)} components, {len(named)} with name+version")
if len(named) < minimum:
    sys.exit(f"{path}: only {len(named)} components - expected at least {minimum}")
PY
}

step "SBOM: source repository"
trivy fs --format cyclonedx --output /reports/sbom/source.cdx.json --skip-dirs reports . >/dev/null 2>&1
validate reports/sbom/source.cdx.json 20
check $? "source SBOM generated"

for img in "$APP_IMAGE" "$SANDBOX_IMAGE" "$K8S_SIM_IMAGE"; do
  name="$(image_name "$img")"
  step "SBOM: image $img"
  if ! export_image "$img"; then
    echo "skipped: $img not built (run ./scripts/local.sh build)"; continue
  fi
  trivy image --input "/reports/${name}.tar" --format cyclonedx --output "/reports/sbom/${name}.cdx.json" >/dev/null 2>&1
  rm -f "reports/${name}.tar"
  validate "reports/sbom/${name}.cdx.json" 20
  check $? "${name} SBOM generated"
done

step "Vulnerabilities in every SBOM (trivy sbom)"
for f in reports/sbom/*.cdx.json; do
  echo "  scanning ${f##*/}"
  trivy sbom --severity "$SEVERITY" --ignore-unfixed --ignorefile .trivyignore.yaml --exit-code 1 --quiet --format table "/${f}" | grep -E 'Total: [1-9]' || true
  check "${PIPESTATUS[0]}" "vulnerabilities: ${f##*/}"
done

step "Licenses of npm dependencies"
if [ -d app/node_modules ]; then
  trivy fs --scanners license --license-full --severity "$SEVERITY" --exit-code 1 --quiet --format table app/ \
    | grep -vE '^\s*$' | tail -n 15
  check "${PIPESTATUS[0]}" "license policy"
else
  echo "skipped: run 'npm ci' in app/ first so licenses can be read"
fi

echo
if [ ${#failed[@]} -gt 0 ]; then
  printf '\033[1;31mSBOM checks failed:\033[0m %s\n' "${failed[*]}"
  exit 1
fi
printf '\033[1;32mSBOMs generated and all checks passed.\033[0m Files in ./reports/sbom\n'
