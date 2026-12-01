#!/usr/bin/env bash
# Apply (create or update) the main-branch ruleset in .github/rulesets/main.json.
# Needs a gh login with admin rights on the repo:  ./scripts/github-ruleset.sh [owner/repo]
#
# The rule: main only changes through a pull request whose CI build on a GitHub-hosted
# runner passed (tests, e2e lessons, security scans, SBOM checks, CodeQL, dependency
# review), is up to date with main, and has no unresolved review threads. No force
# pushes, no deletion, linear history.
set -euo pipefail
cd "$(dirname "$0")/.."
repo="${1:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}"
file=.github/rulesets/main.json
name="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["name"])' "$file")"
id="$(gh api "repos/$repo/rulesets" --jq ".[] | select(.name == \"$name\") | .id" | head -n1)"
if [ -n "$id" ]; then
  gh api --method PUT "repos/$repo/rulesets/$id" --input "$file" --jq '"updated ruleset \(.name) (#\(.id))"'
else
  gh api --method POST "repos/$repo/rulesets" --input "$file" --jq '"created ruleset \(.name) (#\(.id))"'
fi
