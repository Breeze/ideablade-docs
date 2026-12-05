#!/usr/bin/env bash
# Starts PostgreSQL, Ollama (unless OLLAMA_URL points elsewhere) and the server in one container,
# and stops them in reverse order: the server first, so a running ingestion ends as canceled.
# If any of them exits, the others are stopped and the container exits too.
set -euo pipefail

# The database password, made on the first start and kept in the data volume. PostgreSQL listens
# only on 127.0.0.1 inside the container, so nothing outside can use it anyway.
password_file=/var/lib/postgresql/app-db-password
if [[ ! -s $password_file ]]; then
  head -c 32 /dev/urandom | base64 | tr -d '/+=\n' > "$password_file"
  chown postgres:postgres "$password_file"
  chmod 600 "$password_file"
fi
export POSTGRES_PASSWORD
POSTGRES_PASSWORD=$(<"$password_file")

pids=()
stop_all() {
  trap - TERM INT
  echo "Stopping."
  [[ -n ${server_pid:-} ]] && kill -TERM "$server_pid" 2>/dev/null && wait "$server_pid" || true
  [[ -n ${watchdog_pid:-} ]] && kill -TERM "$watchdog_pid" 2>/dev/null || true
  [[ -n ${ollama_pid:-} ]] && kill -TERM "$ollama_pid" 2>/dev/null || true
  # SIGINT is PostgreSQL's fast shutdown: it doesn't wait for clients to disconnect.
  [[ -n ${postgres_pid:-} ]] && kill -INT "$postgres_pid" 2>/dev/null || true
  wait || true
}
trap 'stop_all; exit 0' TERM INT

wait_for() { # name, pid, command
  local name=$1 pid=$2; shift 2
  for _ in $(seq 1 120); do
    "$@" >/dev/null 2>&1 && return 0
    kill -0 "$pid" 2>/dev/null || { echo "$name exited while starting." >&2; stop_all; exit 1; }
    sleep 1
  done
  echo "$name didn't start within 2 minutes." >&2
  stop_all
  exit 1
}

# The image's own entrypoint creates a new database on the first start, then runs PostgreSQL.
docker-entrypoint.sh postgres -c listen_addresses=127.0.0.1 &
postgres_pid=$!
pids+=("$postgres_pid")

if [[ -z ${OLLAMA_URL:-} ]]; then
  # Only Ollama's warnings, errors and the device it uses (CPU or GPU): otherwise it logs every
  # request, and its runner every batch.
  ollama serve > >(grep --line-buffered -E 'level=(WARN|ERROR)|msg="inference compute"') 2>&1 &
  ollama_pid=$!
  pids+=("$ollama_pid")
  export OLLAMA_URL="http://$OLLAMA_HOST"
  wait_for Ollama "$ollama_pid" ollama list
  # Restarts Ollama's runner when it hangs. Not one of the pids: if it ends, nothing else has to.
  node /usr/local/lib/ideablade-docs/ollama-watchdog.mjs &
  watchdog_pid=$!
fi

# The temporary server of a first start listens only on the socket, so this waits for the real one.
wait_for PostgreSQL "$postgres_pid" pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"

export DATABASE_URL="postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@127.0.0.1:5432/$POSTGRES_DB"
gosu app node src/server/main.ts &
server_pid=$!
pids+=("$server_pid")

# Whichever ends first ends the container.
set +e
wait -n "${pids[@]}"
status=$?
set -e
echo "A process exited (status $status); stopping the others." >&2
stop_all
exit "$status"
