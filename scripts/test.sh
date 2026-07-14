#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
SUITE="${1:-all}"

run_e2e() {
  "$SCRIPT_DIR/build.sh" tests
  docker run --rm --security-opt seccomp=unconfined \
    -v "$PROJECT_DIR/kicktick:/runner/kicktick" \
    kicktick-tests:dev sh -lc 'cd /runner/relayer && npm run test:e2e'
}

run_contracts() {
  "$SCRIPT_DIR/build.sh" contracts
  "$SCRIPT_DIR/run.sh" contracts
  docker exec kicktick-contracts npm test
}

run_relayer() {
  "$SCRIPT_DIR/build.sh" tests
  docker run --rm kicktick-tests:dev sh -lc 'cd /runner/relayer && npm test'
}

case "$SUITE" in
  contracts) run_contracts ;;
  relayer) run_relayer ;;
  e2e) run_e2e ;;
  all) run_contracts; run_relayer; run_e2e ;;
  *) echo "Usage: $0 [contracts|relayer|e2e|all]"; exit 1 ;;
esac
