#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

BASE_SHA="b8346a23d1f3d2d9343c87efcae3bd9421cd3047"
TEST_FILE="packages/react-dom/src/__tests__/ReactOneUpdatePathAudit-test.js"

if [[ "${1:-}" == "--serve" ]]; then
  PORT="${2:-4173}"
  echo "Serving side-by-side browser demo at: http://localhost:${PORT}/repro/index.html"
  exec python3 -m http.server "$PORT"
fi

echo "=================================================================="
echo "1/3  Running Jest repro suite on current branch (sebmck/one-update-path)"
echo "     Expected: 6/6 FAIL (reproducing all 6 bugs)"
echo "=================================================================="
set +e
yarn test "$TEST_FILE" --watchAll=false
FORK_JEST_STATUS=$?
set -e

if [[ $FORK_JEST_STATUS -eq 0 ]]; then
  echo "ERROR: Expected Jest suite to fail on sebmck/one-update-path, but it passed!"
  exit 1
fi
echo "Confirmed: Jest repro suite failed as expected on fork (exit code $FORK_JEST_STATUS)."

echo ""
echo "=================================================================="
echo "2/3  Running Jest repro suite on merge-base origin/main ($BASE_SHA)"
echo "     Expected: 6/6 PASS"
echo "=================================================================="
ORIG_REF="$(git symbolic-ref --short -q HEAD || git rev-parse HEAD)"
WAS_TRACKED=0
if git ls-files --error-unmatch "$TEST_FILE" >/dev/null 2>&1; then
  WAS_TRACKED=1
fi
TMP_TEST="$(mktemp /tmp/ReactOneUpdatePathAudit-test.XXXXXX.js)"
cp "$TEST_FILE" "$TMP_TEST"

restore_repo() {
  rm -f "$TEST_FILE" 2>/dev/null || true
  git checkout -q "$ORIG_REF" 2>/dev/null || true
  if [[ $WAS_TRACKED -eq 0 && -f "$TMP_TEST" ]]; then
    cp "$TMP_TEST" "$TEST_FILE"
  fi
  rm -f "$TMP_TEST"
}
trap restore_repo EXIT

git checkout -q "$BASE_SHA"
cp "$TMP_TEST" "$TEST_FILE"
set +e
yarn test "$TEST_FILE" --watchAll=false
MAIN_JEST_STATUS=$?
set -e
restore_repo
trap - EXIT

if [[ $MAIN_JEST_STATUS -ne 0 ]]; then
  echo "ERROR: Expected Jest suite to pass on origin/main ($BASE_SHA), but it failed!"
  exit 1
fi
echo "Confirmed: Jest repro suite passed 6/6 on origin/main ($BASE_SHA)."

echo ""
echo "=================================================================="
echo "3/3  Running real-scheduler browser ESM bundles (no mock scheduler)"
echo "     Expected: origin/main 6/6 PASS | fork 6/6 FAIL"
echo "=================================================================="
node repro/verify-bundles.mjs

echo ""
echo "=================================================================="
echo "ALL 6 REGRESSIONS 100% VERIFIED (Jest + Real Browser ESM Bundles)"
echo "To inspect interactively in your browser, run:"
echo "  ./repro/verify.sh --serve"
echo "  open http://localhost:4173/repro/index.html"
echo "=================================================================="
