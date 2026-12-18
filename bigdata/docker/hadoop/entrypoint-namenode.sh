#!/usr/bin/env bash
# Formats HDFS on first start, runs the NameNode, then creates the pipeline directories.
set -euo pipefail

if [ ! -f /data/hadoop/nn/current/VERSION ]; then
    echo "First start: formatting the NameNode"
    hdfs namenode -format -nonInteractive -force
fi

hdfs namenode &
nn_pid=$!
trap 'kill -TERM "$nn_pid" 2>/dev/null || true' TERM INT

# Wait for the RPC port, then for safe mode to end (needs the DataNode after a restart).
until hdfs dfsadmin -safemode get >/dev/null 2>&1; do sleep 2; done
hdfs dfsadmin -safemode wait
hdfs dfs -mkdir -p /reviewscope/input /reviewscope/output
echo "HDFS ready: /reviewscope/input and /reviewscope/output exist"

wait "$nn_pid"