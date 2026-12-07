# ReviewScope MapReduce jobs

This stage reads the exporter's UTF-8 TSV files at `/reviewscope/input/reviews/part-*.tsv`. Each record contains `business_id`, the first four characters of the review date, `stars`, and `useful`.

| Job | Key | HDFS output | Output columns |
| --- | --- | --- | --- |
| `business_year` | Business ID and year | `/reviewscope/output/business_year/` | `business_id`, `year`, `count`, `stars_sum`, `useful_sum` |
| `global_year` | Year and stars | `/reviewscope/output/global_year/` | `year`, `stars`, `count` |

## How the jobs work

1. **Map.** Both jobs read the same input and validate all four fields. The first emits `(business_id, year)` with `(1, stars, useful)`. The second emits `(year, stars)` with `1`. A malformed input line increments `reviewscope.bad_lines` once per job.
2. **Combine.** Hadoop can sum repeated keys within each mapper's sorted output before moving records across the network. Counts and sums are additive, so the same Python code handles individual values and partial totals.
3. **Shuffle.** Hadoop Streaming treats the first two tab-separated fields as the key. Using both fields sends every record for the same business and year, or year and rating, to the same reducer and groups matching records together there.
4. **Reduce.** The reducer reads one sorted key group at a time and keeps only its running totals in memory. Business-year uses four reducers. Global-year uses one because its key space is small. Each reducer writes plain TSV part files.

## Run locally

From the repository root with Python 3 and PowerShell:

```powershell
.\bigdata\mapreduce\test-local.ps1
# If Python is not on PATH:
.\bigdata\mapreduce\test-local.ps1 -Python 'C:\path\to\python.exe'
```

The fixture contains 42 input lines. The expectations were generated with SQLite `GROUP BY` queries over the 33 manually identified valid records. The harness checks both jobs with and without a combiner, all nine malformed-line reports, and the sum of each job's output counts.

## Run on the cluster

Start the team's Big Data cluster and export input before running this stage. For a small run, use `-Limit 10000` on the exporter. For a full run, use `-Limit 0`.

```powershell
.\bigdata\export\export-reviews.ps1 -Limit 10000
.\bigdata\mapreduce\run-jobs.ps1
```

`run-jobs.ps1` checks that `rs-namenode` and `rs-nodemanager` are running and can execute `python3`. It stages the job files in the NameNode container and runs Hadoop Streaming against HDFS. The stage requires at least one nonempty input part file. Each run replaces the two output directories. Run exports and this stage sequentially because they share fixed HDFS paths.

Both jobs must exit successfully and produce `_SUCCESS`. The stage checks the stored row counts against Hadoop's reduce output counters and the summed review counts against map inputs minus malformed rows. Hadoop logs, job counters, and per-job elapsed times go to stderr. The final stdout line has this format:

```text
RESULT {"businessRows":N,"globalRows":M,"seconds":S}
```

`N` and `M` count lines across the respective part files. `S` is the elapsed time in seconds inside the cluster runner, including its HDFS checks. The script exits with a nonzero status if a required step fails.

For a MongoDB spot check, select three business IDs from `business_year` output and aggregate their reviews by the first four characters of `date`. Compare row counts and the sums of `stars` and `useful`. For a limited export, apply the exporter's selection and limit before filtering to those business IDs so the two checks cover the same source reviews.

## Measured results

On Windows PowerShell with Python 3.12.10, the 42-line fixture took about 0.85 seconds for `business_year` and 0.66 seconds for `global_year`, including Python process startup and both reducer paths. The jobs produced 18 and 14 output rows respectively. Both outputs represented 33 reviews, and each mapper reported 9 malformed lines.

Apache Hadoop 3.3.6 Streaming also processed the same fixture in Ubuntu local mode with a temporary local filesystem. The initial run took 13 seconds and the rerun took 14 seconds. Each run produced both `_SUCCESS` markers and matched both expected TSVs. Hadoop reported 42 input records, 9 bad lines, and 18 or 14 reduce output records per job.

The team cluster and exporter were unavailable during verification. Timings for the exporter sample and the full Yelp dataset, HDFS reruns, and MongoDB spot checks remain unmeasured.
