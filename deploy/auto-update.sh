#!/usr/bin/env bash
# Chorus automatisch aktualisieren (läuft per systemd-Timer, siehe auto-update-einrichten.sh)
#
# Ablauf:
#  1. Schaut auf GitHub nach, ob es auf "main" einen neuen Stand gibt.
#  2. Wartet, bis GitHub das fertige Docker-Image dazu gebaut hat (ghcr.io …:sha-<commit>-amd64,
#     auf ARM …:sha-<commit>).
#     Schlägt der Build bei GitHub fehl, gibt es kein Image – dann bleibt einfach alles, wie es ist.
#  3. Holt das Image, aktualisiert die Dateien im Ordner (nur die aus dem Repo) und startet Chorus neu.
#  4. Wird Chorus nicht innerhalb von 4 Minuten "healthy", geht es automatisch zurück auf den alten Stand.
#     Dieser Commit wird dann nicht noch einmal versucht (erst der nächste, oder von Hand mit --force).
#
# Vor jedem Neustart wird das Protokoll des alten Containers nach logs/ gesichert (die letzten 30).
#
# Unangetastet bleiben: data/ (Tresor, Datenbank, Dateien), logs/, .env und alle anderen Dateien,
# die nicht im Repo liegen (z. B. data.bak-*). Es wird nie "git clean" ausgeführt.
#
# Aufruf von Hand:  bash deploy/auto-update.sh           (nur wenn es etwas Neues gibt)
#                   bash deploy/auto-update.sh --force   (aktuellen Stand von main auf jeden Fall einspielen)

main() {
  set -euo pipefail
  local DIR BRANCH IMAGE SERVICE FORCE=0 CAND
  DIR="${CHORUS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
  BRANCH="${CHORUS_BRANCH:-main}"
  # Image-Name fest ghcr.io/chorus-messenger/chorus (wie in docker-compose.yml). Der frühere
  # Ausweichname unter dem alten GitHub-Login ist entfallen (Login umbenannt, keine Weiterleitung).
  local -a IMAGES
  if [ -n "${CHORUS_IMAGE:-}" ]; then IMAGES=("$CHORUS_IMAGE"); else IMAGES=(ghcr.io/chorus-messenger/chorus); fi
  IMAGE="${IMAGES[0]}"
  SERVICE="${CHORUS_SERVICE:-chorus}"
  [ "${1:-}" = "--force" ] && FORCE=1
  cd "$DIR"

  # Nie zweimal gleichzeitig
  exec 9>"/tmp/chorus-auto-update.lock"
  flock -n 9 || { log "Läuft schon – übersprungen"; return 0; }

  git fetch -q origin "$BRANCH"
  local OLD NEW SHORT
  OLD=$(git rev-parse HEAD)
  NEW=$(git rev-parse "origin/$BRANCH")
  if [ "$OLD" = "$NEW" ] && [ "$FORCE" = 0 ]; then return 0; fi
  SHORT=${NEW:0:7}
  local FAILED_MARK=.git/chorus-update-fehlgeschlagen WAIT_MARK=.git/chorus-update-wartet
  if [ "$FORCE" = 0 ] && [ "$(cat "$FAILED_MARK" 2>/dev/null)" = "$NEW" ]; then
    return 0   # dieser Stand ist schon einmal gescheitert – erst der nächste Commit wird wieder versucht
  fi

  # Auf x86-Servern zuerst das schnell gebaute amd64-Image nehmen, sonst das Multi-Arch-Image
  local TAG=""
  for CAND in "${IMAGES[@]}"; do
    if [ "$(uname -m)" = x86_64 ] && docker pull -q "$CAND:sha-$SHORT-amd64" >/dev/null 2>&1; then
      TAG="sha-$SHORT-amd64"; IMAGE="$CAND"; break
    elif docker pull -q "$CAND:sha-$SHORT" >/dev/null 2>&1; then
      TAG="sha-$SHORT"; IMAGE="$CAND"; break
    fi
  done
  if [ -z "$TAG" ]; then
    [ "$(cat "$WAIT_MARK" 2>/dev/null)" = "$NEW" ] && return 0   # nur einmal ins Protokoll schreiben
    echo "$NEW" > "$WAIT_MARK"
    log "Image für $SHORT gibt es (noch) nicht – GitHub baut vermutlich noch oder der Build ist fehlgeschlagen. Alter Stand bleibt, nächster Versuch beim nächsten Lauf."
    return 0
  fi
  log "Neuer Stand ${OLD:0:7} → $SHORT, Image ist da, spiele ein"
  rm -f "$WAIT_MARK"

  # Aktuell laufendes Image merken, für den Rückweg
  local PREV_IMG
  PREV_IMG=$(docker inspect -f '{{.Image}}' "$SERVICE" 2>/dev/null || true)
  [ -n "$PREV_IMG" ] && docker tag "$PREV_IMG" "$IMAGE:vorher"

  save_logs "$SERVICE" "${OLD:0:7}"
  git reset -q --hard "$NEW"
  for CAND in "${IMAGES[@]}"; do docker tag "$IMAGE:$TAG" "$CAND:latest"; done

  if docker compose up -d --no-build "$SERVICE" && wait_healthy "$SERVICE"; then
    log "Chorus läuft jetzt auf $SHORT"
    # Hat sich die Timer-Einrichtung geändert, gleich mit übernehmen
    if [ -x /bin/systemctl ] && ! git diff --quiet "$OLD" "$NEW" -- deploy/auto-update-einrichten.sh 2>/dev/null; then
      bash deploy/auto-update-einrichten.sh >/dev/null && log "Timer-Einrichtung aktualisiert"
    fi
    docker rmi "$IMAGE:$TAG" >/dev/null 2>&1 || true   # nur das Etikett, das Image bleibt als :latest
    docker image prune -f >/dev/null 2>&1 || true            # alte, unbenutzte Images aufräumen
    return 0
  fi

  log "FEHLER: $SHORT startet nicht sauber – zurück auf ${OLD:0:7}. Dieser Stand wird nicht noch einmal versucht."
  echo "$NEW" > "$FAILED_MARK"
  save_logs "$SERVICE" "$SHORT-fehlgeschlagen"
  git reset -q --hard "$OLD"
  if [ -n "$PREV_IMG" ]; then
    for CAND in "${IMAGES[@]}"; do docker tag "$IMAGE:vorher" "$CAND:latest"; done
    docker compose up -d --no-build "$SERVICE" || true
  fi
  return 1
}

log() { echo "[chorus-update] $*"; }

# Protokoll des laufenden Containers sichern, bevor er neu erstellt wird (sonst sind die Logs mit dem alten Container weg).
# Liegt in logs/ im Chorus-Ordner (nicht im Repo), die letzten 30 Stände bleiben, gzip-komprimiert.
save_logs() {
  local d="logs" f
  docker inspect "$1" >/dev/null 2>&1 || return 0
  mkdir -p "$d"
  f="$d/chorus-$(date -u +%Y%m%d-%H%M%S)-$2.log.gz"
  if docker logs --timestamps "$1" 2>&1 | gzip > "$f"; then log "Protokoll gesichert: $f"; else rm -f "$f"; fi
  ls -1t "$d"/chorus-*.log.gz 2>/dev/null | tail -n +31 | xargs -r rm -f || true
  return 0
}

# Wartet, bis der Healthcheck des Containers "healthy" meldet (max. 4 Minuten)
wait_healthy() {
  local s i
  for i in $(seq 1 120); do
    sleep 2
    s=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$1" 2>/dev/null || echo fehlt)
    case "$s" in
      healthy) return 0 ;;
      unhealthy|exited|dead|fehlt) log "Zustand: $s"; return 1 ;;
    esac
  done
  log "Zeitüberschreitung, Zustand: $s"
  return 1
}

main "$@"
exit $?
