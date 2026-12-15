#!/usr/bin/env bash
# tools/run-tmp.sh — sourced by tools/ci-local.sh and tools/lock.sh: the shell half of the test
# runs' temp directories (tools/run-tmp.ts tells what filled the disk on 2026-10-04).
#
#   lkup_tmp_sweep   removes what dead runs left in the temp dir
#   lkup_tmp_enter   gives this shell a run directory, <tmp>/lkup-runs/<pid>-<random>, and points
#                    TMPDIR at it, so every step and its children write there
#   lkup_tmp_leave   removes that directory (for an EXIT trap: green, red or interrupted)

# The real temp dir, also from inside a run (where TMPDIR is the run's own directory).
LKUP_TMP_BASE="${LKUP_TMP_BASE:-${TMPDIR:-/tmp}}"
LKUP_TMP_BASE="${LKUP_TMP_BASE%/}"

lkup_tmp_sweep() {
  local base="$LKUP_TMP_BASE" dir name owner swept=0
  [[ -d "$base" ]] || return 0
  # Run directories whose maker is gone (a run killed outright). A child it left may still write
  # there, so a directory that changed in the last ten minutes waits for the next sweep.
  for dir in "$base"/lkup-runs/*; do
    [[ -d "$dir" && "$dir" != "${LKUP_RUN_TMP:-}" ]] || continue
    name="${dir##*/}"
    owner="${name%%-*}"
    [[ "$owner" =~ ^[0-9]+$ ]] && kill -0 "$owner" 2>/dev/null && continue
    [[ -n "$(find "$dir" -mmin -10 -print -quit 2>/dev/null)" ]] && continue
    rm -rf "$dir" && swept=$((swept + 1))
  done
  # Leftovers of runs without a directory of their own (a checkout from before 2026-10-04), only
  # those untouched for a day: nothing tells whether a running test still uses a younger one.
  #   lkup-*                          the tests' and scripts' mkdtemp directories, the e2e servers'
  #                                   data (lkup-e2e-*), a gate's logs (lkup-ci-local.*)
  #   lkupkit-*                       the LKUpKit tests' directories: the Swift test runner does not
  #                                   see the gate's TMPDIR, so the mac stage leaves ~80 of them (~1 MB)
  #   21 characters, only ssr|client  vitest's copies of transformed modules
  while IFS= read -r dir; do
    name="${dir##*/}"
    if [[ "$name" != lkup-* && "$name" != lkupkit-* ]]; then
      [[ "$name" =~ ^[A-Za-z0-9_-]{21}$ && -d "$dir" ]] || continue
      [[ -n "$(ls -A "$dir")" && -z "$(ls -A "$dir" | grep -vxE 'ssr|client')" ]] || continue
    fi
    rm -rf "$dir" && swept=$((swept + 1))
  done < <(find "$base" -maxdepth 1 -mindepth 1 -mmin +1440 \
    \( -name 'lkup-*' ! -name lkup-runs -o -name 'lkupkit-*' \
    -o -type d -name '?????????????????????' \) 2>/dev/null)
  [[ $swept -gt 0 ]] && echo "temp: removed $swept leftovers of earlier test runs from $base" >&2
  return 0
}

lkup_tmp_enter() {
  # Inside a run already: its directory serves, and its maker removes it.
  [[ -n "${LKUP_RUN_TMP:-}" && -d "$LKUP_RUN_TMP" ]] && return 0
  mkdir -p "$LKUP_TMP_BASE/lkup-runs" || return 0
  LKUP_RUN_TMP="$(mktemp -d "$LKUP_TMP_BASE/lkup-runs/$$-XXXXXX")" || { unset LKUP_RUN_TMP; return 0; }
  LKUP_RUN_TMP_OWNER=$$
  export LKUP_TMP_BASE LKUP_RUN_TMP TMPDIR="$LKUP_RUN_TMP"
}

lkup_tmp_leave() {
  [[ "${LKUP_RUN_TMP_OWNER:-}" == "$$" && -n "${LKUP_RUN_TMP:-}" ]] && rm -rf "$LKUP_RUN_TMP"
  return 0
}
