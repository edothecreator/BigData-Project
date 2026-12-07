# MongoDB review export

`export-reviews.mjs` streams the `reviews` collection from MongoDB and writes
MapReduce input chunks to `bigdata/.tmp/export/`. It requests only
`business_id`, `date`, `stars`, and `useful` from MongoDB. It does not read
review text, user IDs, or review IDs. The `.ps1` stage script transfers these
local chunks into HDFS.

## Run locally

From the repository root, with the project's dependencies installed and
MongoDB variables in `.env.local`:

```powershell
node --env-file=.env.local bigdata/export/export-reviews.mjs --local-only --limit 1000
```

Omit `--limit` or use `--limit 0` to scan the full collection. `--local-only`
keeps this step independent of Docker and HDFS; the Node script always writes
local chunks. `--output-dir PATH` can select a different chunk directory. Each
run removes prior `part-NNNNN.tsv` chunks in that output directory before it
starts. MongoDB variables can also be supplied directly in the environment.

For the HDFS stage, start the team's cluster and run:

```powershell
.\bigdata\export\export-reviews.ps1 -Limit 1000
# Full collection:
.\bigdata\export\export-reviews.ps1 -Limit 0
# Local-only through the stage script (no Docker required):
.\bigdata\export\export-reviews.ps1 -LocalOnly -Limit 1000
```

The normal stage clears `/reviewscope/input/reviews`, copies chunk files into
`rs-namenode` with `docker cp`, loads them with `hdfs dfs -put`, and checks the
HDFS line count against the exporter result. It removes the local and
container-side temporary chunk files after a successful HDFS check. A failed
run exits non-zero. Its final stdout line is `RESULT {"rows":N,"seconds":S}`.
`-LocalOnly` skips all Docker and HDFS operations and keeps the local chunks;
it also prints the `RESULT` line.

## TSV and validation

Each UTF-8, LF-terminated file has no header or BOM. Each row has four
tab-separated fields:

```text
business_id<TAB>year<TAB>stars<TAB>useful
```

`year` is the first four characters of a date matching `YYYY-`; stars must be
an integer from 1 through 5; useful must be a non-negative integer. Missing or
malformed values are skipped. The exporter counts one reason for each skipped
record, using this precedence: missing/unsafe business ID, bad date, bad stars,
then bad useful value. Counts and elapsed time are printed in its final
`EXPORT_RESULT` record. `--limit N` limits source documents scanned, including
documents later skipped for invalid fields.

The chunk target is 1,000,000 valid rows per file. Files are named
`part-00000.tsv`, `part-00001.tsv`, and so on. Cursor reads use batches of
10,000; rows are written incrementally with stream back-pressure.

To compare per-year counts for one business between MongoDB and the local
chunks, first export the same full or limited source set, then run:

```powershell
node --env-file=.env.local bigdata/export/verify-export.mjs --business-id BUSINESS_ID
```

Add `--input-dir PATH` if the chunks are elsewhere. For a limited export, the
comparison uses the same MongoDB collection's leading `N` cursor documents;
the verifier is intended for full exports unless the sample boundary is also
reproduced.

## Timing

Expected full-dataset duration: **not measured in this workspace**. The
workspace has no `.env.local` or MongoDB environment variables, so the
6,990,280-document run and the requested three-business spot checks could not
be measured here. Run the full local-only command and use the reported
`EXPORT_RESULT.seconds` as the measured duration before publishing a runtime
estimate. The HDFS stage duration is reported separately by its final `RESULT`
line.
