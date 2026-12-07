# ReviewScope serving layer: HBase

This folder holds the last stage of the batch layer:

```
MongoDB -> HDFS -> MapReduce -> HBase (this folder) -> Next.js "Batch Analytics"
```

It creates the HBase tables, loads the MapReduce results into them and checks
the loaded numbers against MongoDB. The app reads the tables through the HBase
REST gateway at `http://127.0.0.1:8085`; see [REST-CHEATSHEET.md](REST-CHEATSHEET.md).

| File | Runs on | Purpose |
| --- | --- | --- |
| `create-tables.ps1` + `create-tables.rb` | host, then `hbase shell -n` in `rs-hbase` | Creates missing tables. Never drops or truncates. |
| `load-results.ps1` | host | Stage script: pivot, truncate, bulk load, `pipeline_meta`. |
| `pivot_results.py` | `rs-namenode` (python3 + `hdfs`) | Validates output A/B and pivots them into ImportTsv files. |
| `hbase-tasks.sh` | `rs-hbase` | Truncate, ImportTsv, completebulkload, row counts. |
| `verify-against-mongo.ps1` + `.mjs` | host (Node.js + project `mongodb` driver) | Compares HBase with MongoDB. |
| `common.ps1` | host | Helpers shared by the PowerShell scripts. |

## Schema

All cell values are UTF-8 decimal strings. Every table has one column family
with `VERSIONS => 1`.

| Table | Row key | Family | Qualifiers |
| --- | --- | --- | --- |
| `business_review_stats` | `business_id` | `y` | `c_<year>` review count, `s_<year>` sum of stars, `u_<year>` sum of useful votes |
| `global_review_stats` | `year` | `r` | `star_1` .. `star_5` review counts |
| `pipeline_meta` | `latest` | `m` | `finished_at`, `input_rows`, `business_rows`, `global_rows`, `export_seconds`, `mapreduce_seconds`, `load_seconds`, `limit` |

Example business row (one `get` returns the whole timeline):

```
row key  Pns2l4eNsfO8kk83dixA6A
y:c_2014 = 3     y:s_2014 = 11    y:u_2014 = 4
y:c_2015 = 7     y:s_2015 = 30    y:u_2015 = 9
...
```

A business has cells only for the years in which it received reviews (sparse
row). A global row always has the five `star_k` cells, `0` included.

### Why this shape

HBase vocabulary used below: a **table** is split by row-key range into
**regions**, each served by one region server. A **row key** is the only
index. A **column family** is a group of columns stored together in its own
files; a **qualifier** is the column name inside a family and can be created
freely per row. A **cell** is (row, family:qualifier, timestamp) -> value, and
each stored value of a cell is a **version**.

- **Row key = `business_id`.** Yelp IDs are 22-character random-looking
  URL-safe base64 tokens, so keys spread evenly over the key space. Writes and
  reads hit all regions equally, with no hotspot such as the one a sequential
  or date-prefixed key would create. `create-tables.rb` pre-splits the table
  at `F`, `V` and `k`: the first character takes 64 values in byte order
  (`-`, `0-9`, `A-Z`, `_`, `a-z`), so this gives four regions of about a
  quarter of the businesses each.
- **One row per business, year in the qualifier.** The app's main read is
  "show this business's yearly activity". With `c_2019`, `s_2019`, `u_2019` ...
  as qualifiers, that is a single `get` on a single row, served by one region.
  HBase rows are sparse, so years without reviews cost nothing.
  The alternative composite key `business_id#year` (one row per business and
  year) would need a prefix scan per business. It would suit an unbounded
  number of time buckets (for example days), or reads of one year across all
  businesses, which this app does not need. The Yelp data spans fewer than 20
  years, so a row holds at most 3 x 20 small cells. The cost of the chosen
  shape: "all businesses in 2019" is a full-table scan with a column filter.
  The global table answers that kind of question instead.
- **Counts and sums, not averages.** `s_<year> / c_<year>` gives the average
  rating for a year. Sums can also be added across years or businesses
  without losing precision, which averages cannot (an average of averages is
  wrong when counts differ). Decimal strings keep the values readable in
  `hbase shell` and over REST.
- **One column family per table.** HBase flushes and compacts per family, and
  every family of a region is flushed when one fills up. Several families only
  help when columns have different access patterns, which these do not.
- **`VERSIONS => 1`.** Each load replaces the previous batch view, and old
  values have no use. Keeping one version keeps the store files small.

## How the load works

`load-results.ps1` runs these steps and stops with a non-zero exit code on the
first failure:

1. Waits for the REST gateway (`/version/cluster`) and runs
   `create-tables.ps1` if a table is missing (checked with `/<table>/schema`).
2. Copies `pivot_results.py` into `rs-namenode` and runs it there. It reads
   `/reviewscope/output/business_year/part-*` and `global_year/part-*`
   (after checking both `_SUCCESS` markers), validates every line, rejects
   duplicates and checks that both outputs agree: the same years, and per year
   the same review count and star sum. It then writes one line per business
   with every `c_`/`s_`/`u_` column (empty fields for years without reviews),
   one line per year with `star_1..star_5`, and the matching ImportTsv column
   specs. HBase is not modified yet, so bad input leaves the previous load in
   place.
3. Moves the files `rs-namenode -> host temp dir -> rs-hbase` with
   `docker cp` (byte-exact; no data goes through the PowerShell pipeline).
4. In `rs-hbase`, `hbase-tasks.sh`:
   - truncates `business_review_stats` and `global_review_stats` with
     `truncate_preserve` (keeps the region splits). Re-runs therefore never
     keep stale rows or year columns. `pipeline_meta` is not truncated; its
     eight cells are overwritten.
   - runs ImportTsv per table with `importtsv.bulk.output` (writes HFiles),
     `importtsv.skip.empty.columns=true` (no cells for empty year fields) and
     `importtsv.skip.bad.lines=false` (a bad line fails the job). It checks
     that `Map input records` equals the pivot's row count.
   - runs `completebulkload`, which hands the HFiles to the region servers.
   - counts the rows of both tables with the HBase shell `count`.
5. Fails if HBase's row counts differ from the pivot, then writes
   `pipeline_meta:latest` through REST and reads it back.
6. Prints a summary and, as the last stdout line,
   `RESULT {"businessRows":N,"globalRows":M,"seconds":S}`.

### Why ImportTsv + completebulkload rather than REST PUTs

- **Throughput.** ImportTsv writes HFiles, the store-file format, in a
  MapReduce job; `completebulkload` then moves them into the regions. No
  write-ahead log, no memstore and no flushes or compactions are triggered by
  millions of PUTs. With REST, every cell would go through JSON, base64, the
  gateway and the region server write path.
- **All-or-nothing per table.** A failed job leaves no partial table behind
  (the HFiles are simply not loaded), whereas a failure halfway through
  batched PUTs leaves a partially written table.
- **Fixed column list.** ImportTsv needs the same columns on every line, which
  is why `pivot_results.py` turns `(business_id, year, ...)` lines into one
  wide line per business. The year list is taken from the data. Empty fields
  are skipped, so rows stay sparse.
- **Independent of how `rs-hbase` stores its data.** ImportTsv runs as a
  local MapReduce job inside `rs-hbase` on `file://` paths
  (`-Dfs.defaultFS=file:/// -Dmapreduce.framework.name=local`). It works
  whether `hbase.rootdir` is local or on HDFS. With an HDFS root, the region
  server copies the HFiles in. The pivoted input is about 150K lines, so YARN
  would add start-up time without speeding anything up.

The pivot groups output A in memory because the MapReduce job partitions by
`(business_id, year)`, so one business's years can be in different part files.
That is about one million small tuples for the full Yelp data. For a much
larger dataset, the same pivot would become a MapReduce job keyed by
`business_id`.

## How to run

From the repository root, with the Big Data stack up and the export and
MapReduce stages done:

```powershell
.\bigdata\hbase\create-tables.ps1            # optional, load-results does it when needed
.\bigdata\hbase\load-results.ps1 -InputRows 6990280 -ExportSeconds 95 -MapReduceSeconds 210 -Limit 0
npm ci                                      # once, for the mongodb driver
.\bigdata\hbase\verify-against-mongo.ps1 -Count 20
```

`run-pipeline.ps1` passes the parameters from the earlier stages. If
`-InputRows` is omitted, `load-results.ps1` counts the lines of
`/reviewscope/input/reviews/part-*.tsv` instead. `-ExportSeconds` and
`-MapReduceSeconds` default to 0 and `-Limit` to 0 (full dataset).

`verify-against-mongo.ps1 [-Count 10] [-LatencyRequests 20]`:

- reads `pipeline_meta:latest` and the whole `global_review_stats` table, and
  checks that the sum of every `star_k` cell equals `input_rows`;
- for a `-Limit 0` load, also compares every (year, stars) count with a
  MongoDB aggregation over all reviews, and compares `-Count` random
  businesses year by year (count, stars sum, useful sum). Half of them are
  sampled uniformly from `businesses`, half from `reviews` (weighted by review
  volume, so large businesses get tested too). MongoDB groups by
  `$substrBytes(date, 0, 4)` and uses the `reviews.business_id` index;
- for a limited load, prints a note and skips the per-business comparison;
- times single-row REST gets;
- prints `PASS`/`FAIL` per check and an overall verdict. Exit code 0 = all
  pass, 1 = mismatch, 2 = could not run.

It only reads from MongoDB. No review text or `user_id` is read into the
scripts or stored in HBase.

## Measured results

To be completed with the real runs.
