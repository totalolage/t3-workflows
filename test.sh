#!/bin/bash
# Run every suite whose inputs changed. Arguments go to turbo: ./test.sh --force, ./test.sh test:flows
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
library=$PWD
. ./test_env.sh
run_tests "$@"
