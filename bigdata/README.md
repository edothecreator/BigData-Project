# ReviewScope Big Data extension

A batch layer next to MongoDB, built for the "HBase and Hadoop" requirement:

```
 MongoDB (host)            HDFS                 YARN MapReduce            HBase               Next.js
 yelp_analytics   export   /reviewscope/input   Hadoop Streaming (python) tables via REST    page
 reviews        --------> reviews/part-*.tsv --> business_year, global_year --> :8085 -----> "Batch Analytics"
 127.0.0.1:27017  (Simo)    (rs-namenode)        (Mouad, rs-nodemanager)     (Belfqih, rs-hbase)   (owner)
```

Job: review count, sum of stars and sum of useful votes per business per year, plus a global year x stars count.

| Part | Folder | Owner | Docs |
|------|--------|-------|------|
| Docker stack, scripts, orchestrator | `bigdata/compose.bigdata.yaml`, `bigdata/docker/`, `bigdata/scripts/` | Hamza | this file |
| Export MongoDB to HDFS | `bigdata/export/` | Simo | [export/README.md](export/README.md) |
| MapReduce jobs | `bigdata/mapreduce/` | Mouad | [mapreduce/README.md](mapreduce/README.md) |
| HBase load | `bigdata/hbase/` | Belfqih | [hbase/README.md](hbase/README.md) |

## Requirements

Windows, Docker Desktop (running), PowerShell 5.1 or 7, and the host MongoDB on `127.0.0.1:27017`. Run every command from the repo root.

## Start and stop

```powershell
powershell -File bigdata/scripts/up.ps1        # build (first time) + start + wait until healthy
powershell -File bigdata/scripts/health.ps1    # PASS/FAIL table, exit code 1 on any failure
powershell -File bigdata/scripts/down.ps1      # stop, keep data
powershell -File bigdata/scripts/down.ps1 -Volumes   # stop and DELETE HDFS + HBase data
```

The first `up.ps1` builds `reviewscope/hadoop:3.3.6` (`apache/hadoop:3.3.6` plus python3) and pulls `harisekhon/hbase:2.1` (standalone HBase 2.1.3 with the REST server).

## Run the pipeline

```powershell
powershell -File bigdata/scripts/run-pipeline.ps1 -Limit 10000   # small sample
powershell -File bigdata/scripts/run-pipeline.ps1                # all reviews (-Limit 0)
```

It runs `export/export-reviews.ps1`, `mapreduce/run-jobs.ps1` and `hbase/load-results.ps1` in order, reads the final `RESULT {json}` line of each, and passes the measured numbers to the loader. It stops at the first failure. A stage whose script is not merged yet fails with `stage not available yet`.

## URLs and ports

| Service | URL |
|---------|-----|
| HDFS NameNode UI | http://127.0.0.1:9870 (RPC `hdfs://127.0.0.1:9000`) |
| YARN ResourceManager UI | http://127.0.0.1:8088 |
| HBase Master UI | http://127.0.0.1:16010 |
| HBase REST gateway (used by the app) | http://127.0.0.1:8085 |

Containers: `rs-namenode`, `rs-datanode`, `rs-resourcemanager`, `rs-nodemanager`, `rs-hbase` on network `reviewscope-bigdata`. Containers reach the host MongoDB at `host.docker.internal:27017`.

Data lives in named volumes (`hdfs-namenode`, `hdfs-datanode`, `yarn-nodemanager`, `hbase-data`, `hbase-zookeeper`), so `down.ps1` followed by `up.ps1` keeps it.

Inside `rs-namenode` and `rs-nodemanager`: Hadoop 3.3.6 in `/opt/hadoop`, `python3` (3.6), and the streaming jar at `/opt/hadoop/share/hadoop/tools/lib/hadoop-streaming-3.3.6.jar` (also linked into `share/hadoop/mapreduce/`).

## RAM notes

YARN offers 8 GB to jobs (`yarn.nodemanager.resource.memory-mb`); containers are 512 MB to 4 GB; map tasks use 1 GB, reduce tasks 2 GB. Measured idle use: about 2.7 GB for the five containers (HBase about 1 GB, each Hadoop daemon 0.25-0.65 GB); a running job adds up to the 8 GB YARN limit. Docker Desktop (WSL2) needs at least 12 GB available; with 32 GB on the host the default is enough. To change limits, edit `bigdata/docker/hadoop/conf/yarn-site.xml` and `mapred-site.xml`, then run `up.ps1` again (it rebuilds).

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `Docker is not running` | Start Docker Desktop and wait for the whale icon to be steady. |
| `up.ps1` times out | `docker logs rs-namenode` (or the unhealthy container). The first start of HDFS and HBase can take 1-2 minutes. |
| Port already in use (9870, 9000, 8088, 16010, 8085) | Stop the program using it; these ports are fixed by the contract. |
| MongoDB check FAILS in `health.ps1` | Start MongoDB on the host (`127.0.0.1:27017`). Containers reach it through `host.docker.internal:27017`; a firewall rule blocking Docker can also cause this. |
| MapReduce job stays ACCEPTED | Check http://127.0.0.1:8088 for the node's free memory; free RAM for Docker Desktop. |
| HBase REST answers `/version` but table reads hang | `docker logs rs-hbase`. If `hbase:meta` never comes online, wipe the HBase state with `down.ps1 -Volumes` (this also wipes HDFS). |
| Start from scratch | `down.ps1 -Volumes`, then `up.ps1`. |