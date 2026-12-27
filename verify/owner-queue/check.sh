#!/bin/bash
# Runs TLC on the configurations in cfg/ and compares each result with the first line of its file.
#   ./check.sh              all but the deep ones
#   DEEP=1 ./check.sh       the deep ones too
#   ./check.sh <name>...    only these
#   CONTROL=1 ./check.sh    the broken-* ones without their fault: each must hold, so the fault alone is what fails
# LOGS=<folder> keeps TLC's output there. JOBS and WORKERS set the load: runs side by side, and threads of each.
# TLC is 1.7.4: TLA2TOOLS=<jar>, or it is downloaded once into ~/.cache/tla.
set -uo pipefail; cd "$(dirname "$0")"
JAR=${TLA2TOOLS:-$HOME/.cache/tla/tla2tools-1.7.4.jar}; SUM=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
[ -f "$JAR" ] || { mkdir -p "$(dirname "$JAR")"; curl -fsSL -o "$JAR" https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar || exit 2; }
echo "$SUM  $JAR" | shasum -a 256 -c - >/dev/null || { echo "$JAR is not TLC 1.7.4"; exit 2; }
if [ $# -ne 1 ]; then
  if [ $# -eq 0 ]; then
    if [ -n "${CONTROL:-}" ]; then only='^broken-'; elif [ -n "${DEEP:-}" ]; then only=.; else only='^[^d]'; fi
    set -- $(ls cfg | sed 's/\.cfg$//' | grep "$only")
  fi
  printf '%s\n' "$@" | TLA2TOOLS=$JAR xargs -n 1 -P "${JOBS:-4}" ./check.sh; exit
fi
name=$1; [ -f "cfg/$name.cfg" ] || { echo "No cfg/$name.cfg"; exit 2; }
keep=${LOGS:+$(mkdir -p "$LOGS" && cd "$LOGS" && pwd)}; out=${keep:-$(mktemp -d)}/$name; mkdir -p "$out/tmp"
want=$(sed -n '1s/^\\\* expect: //p' "cfg/$name.cfg"); cfg=cfg/$name.cfg
if [ -n "${CONTROL:-}" ]; then sed 's/Broken = .*/Broken = {}/' "$cfg" > "$out/control.cfg"; cfg=$out/control.cfg want=holds; fi
java -Djava.io.tmpdir="$out/tmp" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers "${WORKERS:-3}" -metadir "$out/states" -config "$cfg" OwnerQueue.tla > "$out/log" 2>&1; code=$?
rm -rf "$out/states" "$out/tmp"
got=$(sed -n 's/^Error: Invariant \(.*\) is violated.*/\1/p' "$out/log" | head -1)
[ -n "$got" ] || { grep -q '^Error: Temporal properties were violated' "$out/log" && got=$(sed -n '/^PROPERTIES/{n;s/ //g;p;}' "$cfg"); }   # TLC does not name it
[ -n "$got" ] || { [ $code -eq 0 ] && grep -q 'No error has been found' "$out/log" && got=holds || got="error $code"; }
states=$(sed -n 's/.* generated, \([0-9]*\) distinct.*/\1/p' "$out/log" | tail -1)
[ "$got" = "$want" ] && mark=ok || mark=WRONG
printf '%-5s %-28s %-24s %s states\n' "$mark" "$name" "$got" "$states"
[ -n "$keep" ] || { [ $mark = ok ] || tail -5 "$out/log"; rm -rf "$out"; }
[ $mark = ok ] || { echo "      expected $want"; exit 1; }
