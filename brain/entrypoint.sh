#!/bin/sh
# Container entrypoint. Hosting platforms often mount persistent volumes as
# root, while the server runs as the unprivileged `node` user and writes its
# reading index and any recorded sessions to $DATA_DIR (default /data). So:
# make sure that folder belongs to `node`, then drop to `node` with gosu and
# run the real command. Without a mounted volume this changes nothing.

set -e

DATA_PATH="${DATA_DIR:-/data}"

if [ -d "$DATA_PATH" ]; then
  chown -R node:node "$DATA_PATH" || echo "[entrypoint] warn: could not chown $DATA_PATH"
fi

exec gosu node "$@"
