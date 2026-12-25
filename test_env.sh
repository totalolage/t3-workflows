# Sourced by test.sh, here and in a private overlay, from the directory that holds turbo.json.
# $library is this package. Sets up what the suites need, then hands over to Turborepo.
unset T3CODE_HOME $(git rev-parse --local-env-vars)
mkdir -p .test/home

# admission-retry replays journals of the guard that the current one replaced. T3WF_PREVIOUS_GUARD names another one.
if [[ -n ${T3WF_PREVIOUS_GUARD:-} ]]; then
  mkdir -p .test/previous/runtime/lib
  rsync -a --delete "$(dirname "$T3WF_PREVIOUS_GUARD")/" .test/previous/runtime/lib/
  rm -f .test/previous/commit
else
  guard=runtime/lib/model-budget-v1.ts
  commit=$(git -C "$library" log --format=%H -2 -- $guard | tail -1)
  git -C "$library" diff --quiet HEAD -- $guard || commit=$(git -C "$library" rev-parse HEAD)
  if [[ $(cat .test/previous/commit 2>/dev/null) != "$commit" ]]; then
    rm -rf .test/previous
    mkdir -p .test/previous
    git -C "$library" archive "$commit" runtime/lib | tar -x -C .test/previous
    echo "$commit" >.test/previous/commit
  fi
fi

run_tests() {
  if ! command -v pnpm >/dev/null 2>&1 && command -v corepack >/dev/null 2>&1; then
    mkdir -p .test/bin
    printf '#!/bin/sh\nexec corepack pnpm "$@"\n' >.test/bin/pnpm
    chmod +x .test/bin/pnpm
    export PATH="$PWD/.test/bin:$PATH"
  fi
  [[ node_modules/.modules.yaml -nt pnpm-lock.yaml ]] || pnpm install --frozen-lockfile
  export T3WF_PYTHON=${T3WF_PYTHON:-$(command -v python3.15 || command -v python3)}
  local hash_cmd
  hash_cmd=$(command -v shasum || command -v sha256sum)
  # Part of every cache key: tools and setup that no input file shows.
  export T3WF_TOOLS="$(node -v) $("$T3WF_PYTHON" -V) $("$hash_cmd" <"$library/test_env.sh") ${extra_key:-}"
  # The installer suite reads this checkout.
  export T3WF_DOTFILES=$(git -C ~/.dotfiles rev-parse origin/master 2>/dev/null || echo none)
  # One local cache for every checkout and worktree on this machine.
  local default_cache
  if [[ $(uname -s) == Darwin ]]; then
    default_cache=$HOME/Library/Caches/t3-workflows-turbo
  else
    default_cache=${XDG_CACHE_HOME:-$HOME/.cache}/t3-workflows-turbo
  fi
  export TURBO_CACHE_DIR=${T3WF_TURBO_CACHE:-$default_cache}
  export TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1 REAL_HOME=$HOME
  export T3WF_PREVIOUS_GUARD=$PWD/.test/previous/runtime/lib/model-budget-v1.ts HOME=$PWD/.test/home
  [[ " $* " == *" test"* ]] || set -- test "$@"
  exec nice -n 16 node_modules/.bin/turbo run "$@" --concurrency=6 --continue --output-logs=errors-only
}
