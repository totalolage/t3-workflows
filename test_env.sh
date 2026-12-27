# Sourced by test.sh, here and in a private overlay, from the directory that holds turbo.json.
# $library is this package. Sets up what the suites need, then hands over to Turborepo.
unset T3CODE_HOME $(git rev-parse --local-env-vars)
mkdir -p .test/home

run_tests() {
  [[ node_modules/.modules.yaml -nt pnpm-lock.yaml ]] || pnpm install --frozen-lockfile
  # Part of every cache key: tools and setup that no input file shows.
  export T3WF_TOOLS="$(node -v) $(python3.15 -V) $(shasum <"$library/test_env.sh") ${extra_key:-}"
  # The installer suite reads this checkout.
  export T3WF_DOTFILES=$(git -C ~/.dotfiles rev-parse origin/master 2>/dev/null || echo none)
  # One local cache for every checkout and worktree on this machine.
  export TURBO_CACHE_DIR=${T3WF_TURBO_CACHE:-$HOME/Library/Caches/t3-workflows-turbo}
  export TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1 REAL_HOME=$HOME
  export HOME=$PWD/.test/home
  [[ " $* " == *" test"* ]] || set -- test "$@"
  exec nice -n 16 node_modules/.bin/turbo run "$@" --concurrency=6 --continue --output-logs=errors-only
}
