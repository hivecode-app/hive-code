#!/usr/bin/env bash
# The checks of scripts/deploy.sh (task 2497): contract, typecheck, npm test, and for the app flutter analyze and test.
# deploy.sh runs this under `company-run --lease` (scripts/lib/deploy-lease.mjs), so a deploy is held to the same rule as
# any heavy run: a lease, its ceiling, its place in the queue. NPM_CI=1: `npm ci` first, inside the lease too (the lease
# is taken before the checkout moves, and one nobody runs under within 5 minutes goes back). On a failure the failing
# step is the last line of $DEPLOY_CHECKS_FAILED, for deploy.sh's `fail`, with the path of its log in $DSTATE when it has one.
#   DSTATE=… FLUTTER=… NPM_CI=0|1 DEPLOY_CHECKS_FAILED=… bash scripts/lib/deploy-checks.sh <target>   (from the checkout's root)
set -uo pipefail
target="$1"
failed() { echo "$1" >"$DEPLOY_CHECKS_FAILED"; exit 1; }

if [[ "${NPM_CI:-0}" == 1 ]]; then npm ci --no-audit --no-fund >/dev/null || failed "npm ci"; fi
npm run -s check:contract >/dev/null || failed "check:contract"
npm run -s test:contract >"$DSTATE/last-test-contract.log" 2>&1 || failed "test:contract (הלוג: $DSTATE/last-test-contract.log)"
npm run -s test:deploy >"$DSTATE/last-test-deploy.log" 2>&1 || failed "test:deploy (הלוג: $DSTATE/last-test-deploy.log)"
npm run -s typecheck || failed "typecheck"
npm test >"$DSTATE/last-test.log" 2>&1 || failed "npm test (הלוג: $DSTATE/last-test.log)"
if [[ "$target" == app || "$target" == all ]]; then
  (cd packages/app && "$FLUTTER" pub get >/dev/null && "$FLUTTER" analyze >/dev/null) || failed "flutter analyze"
  (cd packages/app && "$FLUTTER" test >"$DSTATE/last-flutter-test.log" 2>&1) || failed "flutter test (הלוג: $DSTATE/last-flutter-test.log)"
fi
exit 0
