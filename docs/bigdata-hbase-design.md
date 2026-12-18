# ReviewScope — Hadoop + HBase batch layer: design document

Status: all pieces are merged and the pipeline has been run end to end against the real dataset (6,990,280 reviews in MongoDB).

| Stage | Owner | State |
|The example cell values in section 4 are illustrative, not taken from the run.

---

## 1. Why we are adding this

The professor asked for HBase and Hadoop. MongoDB stays the live database that every existing page queries. We add a **batch layer** next to it:

- **Hadoop** (HDFS for storage, MapReduce for computation) does an expensive computation offline over the whole review collection.
- **HBase** stores the precomputed results so the web app can read them by key in milliseconds.

This is the classic *batch layer + serving layer* pattern. It is honest to say MongoDB could compute the same numbers alone: the value here is the architecture and the tools, plus a correctness check against MongoDB.

## 2. The job

**Review activity per business per year.** For every business and every year: number of reviews, sum of stars, sum of useful votes. Plus a global table: number of reviews per year and star rating.

Dataset: 6,990,280 reviews, 150,346 businesses, years 2005–2022 (up to 18 columns per business).

## 3. The path to HBase, step by step

```
 MongoDB (live, 7M reviews)
    │  [1] EXPORT  (Mohammed Elomri)  bigdata/export/export-reviews.ps1
    ▼
 HDFS  /reviewscope/input/reviews/part-*.tsv
    │  [2] MAPREDUCE (Mouad)  bigdata/mapreduce/run-jobs.ps1
    ▼
 HDFS  /reviewscope/output/business_year/   and   /reviewscope/output/global_year/
    │  [3] LOAD  (Belfqih)  bigdata/hbase/load-results.ps1
    ▼
 HBase  business_review_stats, global_review_stats, pipeline_meta
    │  [4] SERVE  REST gateway  http://127.0.0.1:8085
    ▼
 Next.js  /api/batch/*   →   /batch page
```

The infrastructure underneath (Hamza) is `bigdata/compose.bigdata.yaml`; `bigdata/scripts/run-pipeline.ps1` chains stages 1–3 and records timings.

### Stage 1 — Export (MongoDB → HDFS)
- Streams reviews with a cursor and a **projection** of only `business_id, stars, useful, date`. Review text and `user_id` are never read.
- Writes tab-separated lines: `business_id <TAB> year <TAB> stars <TAB> useful`, where `year` is the first 4 characters of the date string.
- Invalid rows (bad date, stars outside 1–5, missing id) are skipped and counted.
- Output is split into chunk files of about 1M rows so Hadoop gets several input splits.
- Loaded into HDFS with `docker cp` + `hdfs dfs -put` (never through the PowerShell pipeline, which corrupts bytes).

### Stage 2 — MapReduce (Hadoop Streaming, Python)
- **Job A (business × year).**
  - *Map:* each review line becomes key `(business_id, year)`, value `(1, stars, useful)`.
  - *Combine:* partial sums on each mapper so the shuffle is small.
  - *Shuffle/sort:* Hadoop groups all values with the same key and sorts them.
  - *Reduce:* sums them and writes `business_id <TAB> year <TAB> count <TAB> stars_sum <TAB> useful_sum`.
- **Job B (global year × stars).** Key `(year, stars)`, value 1, reduce sums to `year <TAB> stars <TAB> count`.

### Stage 3 — Load (HDFS → HBase)
Belfqih picks one method and justifies it:
- **Preferred:** pivot output A into one line per business (all `c_/s_/u_` columns), then HBase `ImportTsv` + bulk load.
- **Fallback:** batched PUTs through the HBase REST gateway (500–1000 rows per request).

Before loading, the business and global tables are **truncated**, so re-running never leaves stale cells. Finally the `pipeline_meta` row is written.

### Stage 4 — Serve
The app never talks to HBase directly from the browser. Server-side API routes call the REST gateway (`HBASE_REST_URL`, default `http://127.0.0.1:8085`) with plain `fetch` and decode the base64 cells.

## 4. HBase structure

### 4.1 Vocabulary
| Term | Meaning here |
|---|---|
| Table | Like a MongoDB collection |
| Row key | The unique ID of a row. HBase can only look rows up quickly by this key (or a range of it) |
| Column family | A group of columns stored together on disk. Must be declared up front |
| Qualifier | The column name inside a family. Any number per row; rows may differ |
| Cell | One value, addressed as `rowkey / family:qualifier` |
| Region | A contiguous range of row keys; HBase splits tables into regions and spreads them across servers |
| Version | HBase can keep several timestamped values per cell. We keep 1 |

### 4.2 Table `business_review_stats`
One row per business. The whole yearly timeline lives in that row.

- Row key: `business_id` (22-character token, e.g. `PWWGbkPC_agn-4s1Hv1W5A`)
- Column family: `y`, `VERSIONS => 1`
- Qualifiers per year: `c_<year>` review count, `s_<year>` sum of stars, `u_<year>` sum of useful votes

| row key | y:c_2018 | y:s_2018 | y:u_2018 | y:c_2019 | y:s_2019 | y:u_2019 | … |
|---|---|---|---|---|---|---|---|
| `PWWGbkPC…` | 41 | 172 | 63 | 58 | 241 | 90 | … |

Average stars for a year = `s_<year> / c_<year>`. A business with no reviews in a year simply has no cells for it (sparse storage: HBase stores nothing for absent columns).

### 4.3 Table `global_review_stats`
One row per year for the whole dataset.

- Row key: `year` (e.g. `2019`)
- Column family: `r`
- Qualifiers: `star_1` … `star_5` (number of reviews with that rating)

| row key | r:star_1 | r:star_2 | r:star_3 | r:star_4 | r:star_5 |
|---|---|---|---|---|---|
| `2019` | 98214 | 52107 | 71993 | 160551 | 343870 |

Integrity rule: the sum of all `star_k` over all years equals the number of rows exported.

### 4.4 Table `pipeline_meta`
One row describing the latest run, so the page can show when and how the data was produced.

- Row key: `latest`
- Column family: `m`
- Qualifiers: `finished_at` (ISO-8601 UTC), `input_rows`, `business_rows`, `global_rows`, `export_seconds`, `mapreduce_seconds`, `load_seconds`, `limit` (`0` = full dataset)

### 4.5 All values are UTF-8 decimal strings
The REST gateway returns text cells base64-encoded; plain strings keep decoding trivial in the app and readable in the HBase shell.

## 5. Design decisions (the questions a professor may ask)

1. **Why `business_id` as row key?** HBase reads by key, and the page needs "all years of one business". The id is random-looking, so rows spread evenly across regions (no hotspot). Sequential keys such as timestamps would pile writes on one region.
2. **Why year as a column rather than part of the key?** One `get` returns the entire timeline. With a composite key `business_id + year` we would need a range scan and several rows per business. The trade-off: a row grows with the number of years, which is bounded (18) so it stays tiny.
3. **Why store counts and sums, not averages?** An average cannot be re-aggregated; a sum and a count can (for example by category, or over several years). Nothing is lost and averages are computed on read.
4. **Why one column family per table?** Each family is stored in its own files. Extra families add flush/compaction cost and HBase documentation recommends few (ideally one) per table.
5. **Why not scans or joins?** HBase is not built for them. The app only does key lookups, which is what HBase is good at. Anything relational stays in MongoDB.
6. **Why batch plus HBase when MongoDB can aggregate?** To demonstrate the batch/serving architecture and the Hadoop ecosystem. The page shows both read paths side by side (HBase `get` vs a live MongoDB aggregation) with real latency numbers and a per-year equality check, whichever way the numbers come out.

## 6. How the app uses it

| Route | Reads |
|---|---|
| `GET /api/batch/status` | REST ping, which tables exist, `pipeline_meta/latest` |
| `GET /api/batch/business/[businessId]` | `business_review_stats/<business_id>` plus a live MongoDB aggregation for comparison |
| `GET /api/batch/global` | `global_review_stats/<year>` for each year |

REST examples (Belfqih documents the tested versions in `bigdata/hbase/REST-CHEATSHEET.md`):

```
curl -H "Accept: application/json" http://127.0.0.1:8085/business_review_stats/<business_id>
curl -H "Accept: application/json" http://127.0.0.1:8085/global_review_stats/2019
curl -H "Accept: application/json" http://127.0.0.1:8085/pipeline_meta/latest
```

Responses contain `Row` → `key` and `Cell` entries with base64 `column`, `$` (value). Columns look like `y:c_2019` once decoded.

If HBase is stopped, `/batch` shows an honest "HBase not running" state and every other page keeps working.

## 7. Infrastructure

Everything runs locally in Docker Desktop (Windows, 32 GB RAM), defined in `bigdata/compose.bigdata.yaml`:

| Container | Role | Host access |
|---|---|---|
| `rs-namenode` | HDFS metadata | UI `http://localhost:9870`, RPC 9000 |
| `rs-datanode` | HDFS storage | — |
| `rs-resourcemanager` | YARN scheduler | UI `http://localhost:8088` |
| `rs-nodemanager` | runs MapReduce tasks | — |
| `rs-hbase` | HBase (standalone) + REST gateway | Master UI `http://localhost:16010`, REST `http://localhost:8085` |

Network `reviewscope-bigdata`. The containers reach the host MongoDB at `host.docker.internal:27017`. HDFS replication is 1 (single node). HDFS and HBase data live in named volumes so they survive restarts.

## 8. Running it

```powershell
powershell bigdata/scripts/up.ps1          # start the stack, wait until healthy
powershell bigdata/scripts/health.ps1      # PASS/FAIL table
powershell bigdata/scripts/run-pipeline.ps1 -Limit 100000   # quick test
powershell bigdata/scripts/run-pipeline.ps1                 # full dataset
powershell bigdata/hbase/verify-against-mongo.ps1 -Count 20 # correctness check
npm run dev                                 # then open http://localhost:3000/batch
```

Use `-Limit` for quick runs. A sample run will not match MongoDB's totals by design; the page says so instead of showing a mismatch.

## 9. Definition of done (end-to-end acceptance, all met)

1. `up.ps1` reaches healthy; `health.ps1` all PASS.
2. `run-pipeline.ps1` completes on the full dataset; total time recorded.
3. `verify-against-mongo.ps1 -Count 20`: all PASS (per-year counts, stars sums, useful sums equal MongoDB's).
4. On `/batch`, three businesses show `consistent = true` in the comparison card.
5. Stopping `rs-hbase` makes `/batch` show the honest "HBase not running" state while other pages work.

## 10. Risks and observations

- Hadoop and HBase images on Docker Desktop for Windows can be fragile. python3 3.6.8 is present in the Hadoop containers, so Streaming works.
- The full run (export + MapReduce over 7M rows) took 177.4 s in total on the test machine. Idle use of the five containers is about 2.7 GB of RAM; a running job can use up to the 8 GB YARN limit.
- Review text and user ids never appear anywhere in the pipeline; the export projection enforces this.

---

## Résumé en français (pour la soutenance)

MongoDB reste la base opérationnelle. Nous ajoutons une **couche batch** : les avis sont exportés de MongoDB vers **HDFS**, un job **MapReduce** calcule, pour chaque entreprise et chaque année, le nombre d'avis, la somme des notes et des votes « useful », puis les résultats sont chargés dans **HBase**.

HBase est une base orientée colonnes, accessible par clé de ligne. Notre table principale `business_review_stats` a **une ligne par entreprise** (clé = `business_id`), une seule famille de colonnes `y`, et des colonnes par année (`c_2019` = nombre d'avis, `s_2019` = somme des étoiles, `u_2019` = somme des votes). Une seule lecture ramène donc toute la chronologie d'une entreprise. La table `global_review_stats` (clé = année) contient la distribution des notes, et `pipeline_meta` décrit la dernière exécution.

On stocke des **sommes et des comptes** plutôt que des moyennes pour pouvoir recalculer n'importe quelle moyenne. La page `/batch` compare la lecture HBase à une agrégation MongoDB en direct, vérifie l'égalité année par année et affiche les deux latences.
