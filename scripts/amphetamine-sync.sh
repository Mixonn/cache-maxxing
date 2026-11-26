#!/bin/bash
# Keeps Amphetamine on while any Claude Code session is working, off otherwise.
#
# cache-maxxing: a copy of amphetamine-keeper's script (a local plugin of the fork's author), kept
# word for word so both share one state folder, lock and "owned" marker. Keepwarm (0.9.0, setting
# keepAwake) records "<session id>.keepwarm" as busy while its window runs and drops it when it ends,
# so the Mac stays awake for the pings; amphetamine-keeper, where installed, sees that entry too and
# never ends the Amphetamine session under it.
#
#   amphetamine-sync.sh set <session_id> <busy|waiting|idle> <pid>   record one session, then reconcile
#   amphetamine-sync.sh drop <session_id>                            forget one session, then reconcile
#   amphetamine-sync.sh sync                                         reconcile only (launchd runs this)
#   amphetamine-sync.sh status                                       print what is recorded
#
# A session counts as working only while its state is "busy" AND its engine process
# (pid) is still alive, so a crashed session never keeps the Mac awake.
# Amphetamine is ended only if this script started the session ("owned" marker);
# a session the person started by hand is left alone.

set -u
DIR="${AMPH_KEEPER_DIR:-$HOME/.claude/amphetamine-keeper}"
SESSIONS="$DIR/sessions"
LOCK="$DIR/lock"
OWNED="$DIR/owned"
LOG="$DIR/log"
# Allow the display to sleep while the Mac itself stays awake (set to false to keep the screen on too).
DISPLAY_SLEEP="${AMPH_KEEPER_DISPLAY_SLEEP:-true}"

mkdir -p "$SESSIONS"

log() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$LOG"
  if [ "$(wc -l <"$LOG")" -gt 2000 ]; then
    tail -n 1000 "$LOG" >"$LOG.tmp" && mv "$LOG.tmp" "$LOG"
  fi
}

lock() {
  local i
  for i in $(seq 1 100); do
    mkdir "$LOCK" 2>/dev/null && return 0
    # a lock older than a minute was left by a killed run
    if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then rmdir "$LOCK" 2>/dev/null; fi
    sleep 0.1
  done
  return 1
}

valid_id() { [[ "$1" =~ ^[A-Za-z0-9._-]+$ ]]; }

amph() { osascript -e "tell application \"Amphetamine\" to $1" 2>>"$LOG"; }

amph_running() { pgrep -xq Amphetamine; }

reconcile() {
  local busy=0 f state pid
  for f in "$SESSIONS"/*; do
    [ -f "$f" ] || continue
    read -r state pid <"$f" || true
    if [ -z "${pid:-}" ] || ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$f"
      log "removed $(basename "$f"): process ${pid:-?} is gone"
      continue
    fi
    [ "$state" = busy ] && busy=$((busy + 1))
  done

  if [ "$busy" -gt 0 ]; then
    if ! amph_running; then
      open -ga Amphetamine && sleep 2
    fi
    if [ "$(amph 'session is active')" != true ]; then
      if amph "start new session with options {duration:0, interval:0, displaySleepAllowed:$DISPLAY_SLEEP}" >/dev/null; then
        touch "$OWNED"
        log "ON  ($busy busy)"
      else
        log "failed to start an Amphetamine session"
      fi
    fi
  elif [ -f "$OWNED" ]; then
    if amph_running && [ "$(amph 'session is active')" = true ]; then
      amph 'end session' >/dev/null && log "OFF (nothing busy)"
    fi
    rm -f "$OWNED"
  fi
}

cmd="${1:-sync}"
case "$cmd" in
  set)
    id="${2:-}"; state="${3:-}"; pid="${4:-}"
    valid_id "$id" || { echo "bad session id" >&2; exit 2; }
    case "$state" in busy | waiting | idle) ;; *) echo "bad state" >&2; exit 2 ;; esac
    [[ "$pid" =~ ^[0-9]+$ ]] || { echo "bad pid" >&2; exit 2; }
    lock || exit 1
    trap 'rmdir "$LOCK" 2>/dev/null' EXIT
    printf '%s %s\n' "$state" "$pid" >"$SESSIONS/$id"
    reconcile
    ;;
  drop)
    id="${2:-}"
    valid_id "$id" || { echo "bad session id" >&2; exit 2; }
    lock || exit 1
    trap 'rmdir "$LOCK" 2>/dev/null' EXIT
    rm -f "$SESSIONS/$id"
    reconcile
    ;;
  sync)
    lock || exit 1
    trap 'rmdir "$LOCK" 2>/dev/null' EXIT
    reconcile
    ;;
  status)
    for f in "$SESSIONS"/*; do
      [ -f "$f" ] && printf '%s  %s\n' "$(basename "$f")" "$(cat "$f")"
    done
    [ -f "$OWNED" ] && echo "Amphetamine session: started by amphetamine-keeper" || echo "Amphetamine session: not ours"
    ;;
  *)
    echo "usage: $0 set <id> <busy|waiting|idle> <pid> | drop <id> | sync | status" >&2
    exit 2
    ;;
esac
