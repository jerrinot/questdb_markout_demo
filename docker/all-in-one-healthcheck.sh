#!/usr/bin/env bash
set -Eeuo pipefail

for port in 9000 8000 8501; do
    (exec 3<>"/dev/tcp/127.0.0.1/${port}") 2>/dev/null || exit 1
done
