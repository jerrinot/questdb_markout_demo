#!/usr/bin/env bash
set -Eeuo pipefail

if (( $# )); then
    exec "$@"
fi

declare -a service_pids=()
declare -A service_names=()
shutdown_started=false

start_service() {
    local name=$1
    shift
    echo "[all-in-one] starting ${name}"
    gosu questdb env HOME=/var/lib/questdb "$@" &
    local pid=$!
    service_pids+=("${pid}")
    service_names["${pid}"]="${name}"
}

shutdown_all() {
    local exit_code=${1:-0}
    if [[ "${shutdown_started}" == true ]]; then
        return
    fi
    shutdown_started=true
    trap - TERM INT

    echo "[all-in-one] stopping services"
    local pid
    for pid in "${service_pids[@]}"; do
        kill -TERM "${pid}" 2>/dev/null || true
    done

    for _ in {1..50}; do
        local alive=false
        for pid in "${service_pids[@]}"; do
            if kill -0 "${pid}" 2>/dev/null; then
                alive=true
                break
            fi
        done
        [[ "${alive}" == false ]] && break
        sleep 0.2
    done

    for pid in "${service_pids[@]}"; do
        if kill -0 "${pid}" 2>/dev/null; then
            kill -KILL "${pid}" 2>/dev/null || true
        fi
        wait "${pid}" 2>/dev/null || true
    done
    exit "${exit_code}"
}

trap 'shutdown_all 143' TERM
trap 'shutdown_all 130' INT

port_is_open() {
    (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
}

wait_for_questdb() {
    local questdb_pid=$1
    for _ in {1..90}; do
        if ! kill -0 "${questdb_pid}" 2>/dev/null; then
            echo "[all-in-one] QuestDB exited during startup" >&2
            return 1
        fi
        if port_is_open 9000; then
            echo "[all-in-one] QuestDB is ready"
            return 0
        fi
        sleep 1
    done
    echo "[all-in-one] timed out waiting for QuestDB" >&2
    return 1
}

echo "[all-in-one] starting QuestDB nightly"
/docker-entrypoint.sh &
questdb_pid=$!
service_pids+=("${questdb_pid}")
service_names["${questdb_pid}"]="questdb"

if ! wait_for_questdb "${questdb_pid}"; then
    shutdown_all 1
fi

start_service ingest \
    /opt/markout-venv/bin/python /opt/markout-demo/ingest.py
start_service dashboard \
    /opt/markout-venv/bin/streamlit run /opt/markout-demo/dashboard.py \
    --server.headless true --server.address 0.0.0.0 --server.port 8501
start_service game \
    /opt/markout-venv/bin/uvicorn game.main:app --host 0.0.0.0 --port 8000

echo "[all-in-one] ready: game :8000, Research Desk :8501, QuestDB :9000"

stopped_pid=""
set +e
wait -n -p stopped_pid "${service_pids[@]}"
exit_code=$?
set -e
echo "[all-in-one] ${service_names[${stopped_pid}]:-service} exited with status ${exit_code}" >&2
shutdown_all "${exit_code}"
