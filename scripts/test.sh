#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
SUITE="${1:-all}"
shift || true

run_e2e() {
  "$SCRIPT_DIR/build.sh" tests
  docker run --rm --security-opt seccomp=unconfined \
    -v "$PROJECT_DIR/kicktick:/runner/kicktick" \
    kicktick-tests:dev sh -lc 'cd /runner/relayer && npm run test:e2e -- "$@"' sh "$@"
}

run_trading_e2e() {
  "$SCRIPT_DIR/build.sh" tests
  local mocha_command
  if [[ -n "${TRADING_E2E_ONLY:-}" ]]; then
    mocha_command="cd /runner/relayer && node --import tsx ./node_modules/mocha/bin/mocha --extension ts --timeout 1000000 ${TRADING_E2E_ONLY} \"\$@\""
  else
    mocha_command='cd /runner/relayer && node --import tsx ./node_modules/mocha/bin/mocha --extension ts --timeout 1000000 /runner/tests/e2e/{binary-order-paths,fill-settlement,relayer-recovery,trading-order-lifecycle}.e2e.ts "$@"'
  fi
  docker run --rm --security-opt seccomp=unconfined \
    -v "$PROJECT_DIR/kicktick:/runner/kicktick" \
    kicktick-tests:dev sh -lc "$mocha_command" sh "$@"
}

run_contracts() {
  "$SCRIPT_DIR/build.sh" contracts
  "$SCRIPT_DIR/run.sh" contracts
  docker exec kicktick-contracts npm test
}

run_relayer() {
  "$SCRIPT_DIR/build.sh" tests
  docker run --rm kicktick-tests:dev sh -lc 'cd /runner/relayer && node --import tsx ./node_modules/mocha/bin/mocha --extension ts --timeout 1000000 "tests/**/*.ts" "$@"' sh "$@"
}

case "$SUITE" in
  contracts) run_contracts ;;
  relayer) run_relayer ;;
  e2e) run_e2e ;;
  trading-e2e) run_trading_e2e ;;
  all) run_contracts; run_relayer; run_e2e ;;
  *) echo "Usage: $0 [contracts|relayer|e2e|trading-e2e|all]"; exit 1 ;;
esac
