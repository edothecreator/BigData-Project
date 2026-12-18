#!/usr/bin/env node
/**
 * Checks the HBase serving tables against MongoDB (read-only).
 *
 *   node bigdata/hbase/verify-against-mongo.mjs [--count 10] [--latency-requests 20]
 *   (or .\bigdata\hbase\verify-against-mongo.ps1 -Count 10)
 *
 * 1. Reads pipeline_meta:latest through the REST gateway.
 * 2. Global table: sum of every star_k cell must equal input_rows. For a full
 *    run (limit 0) every (year, stars) count is also compared with MongoDB.
 * 3. Picks N random businesses that have reviews (half uniformly over
 *    businesses, half weighted by review volume), reads their HBase rows and
 *    recomputes count / stars sum / useful sum per year in MongoDB with the
 *    same rule as the pipeline: year = first 4 bytes of reviews.date.
 * 4. Times single-row REST gets.
 *
 * Exit code: 0 = all PASS, 1 = mismatch, 2 = could not run.
 * Environment: HBASE_REST_URL, MONGODB_URI, MONGODB_DB (defaults: local).
 */
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";

const { values: args } = parseArgs({
  options: {
    count: { type: "string", default: "10" },
    "latency-requests": { type: "string", default: "20" },
  },
});
const count = Number(args.count);
const latencyRequests = Number(args["latency-requests"]);
if (!Number.isInteger(count) || count < 1 || count > 1000) fatal("--count must be an integer from 1 to 1000.");
if (!Number.isInteger(latencyRequests) || latencyRequests < 0 || latencyRequests > 10000) {
  fatal("--latency-requests must be an integer from 0 to 10000.");
}

const hbaseUrl = (process.env.HBASE_REST_URL || "http://127.0.0.1:8085").replace(/\/+$/, "");
const mongoUri = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017";
const mongoDb = process.env.MONGODB_DB || "yelp_analytics";
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const BUSINESS_QUALIFIER = /^y:([csu])_([0-9]{4})$/;
const STAR_QUALIFIERS = [1, 2, 3, 4, 5].map((stars) => `r:star_${stars}`);

function fatal(message) {
  console.error(`verify-against-mongo: ${message}`);
  process.exit(2);
}

const decode = (base64) => Buffer.from(base64, "base64").toString("utf8");

/** GET through the REST gateway; returns [{ key, cells: { "family:qualifier": value } }]. */
async function hbaseRows(path) {
  const response = await fetch(hbaseUrl + path, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) {
    await response.arrayBuffer();
    return [];
  }
  if (!response.ok) throw new Error(`HBase REST GET ${path} returned HTTP ${response.status}`);
  const body = await response.json();
  return (body.Row ?? []).map((row) => ({
    key: decode(row.key),
    cells: Object.fromEntries((row.Cell ?? []).map((cell) => [decode(cell.column), decode(cell.$)])),
  }));
}

function toNumber(value, label) {
  if (!DECIMAL.test(value)) throw new Error(`${label} is not a decimal string: ${JSON.stringify(value)}`);
  return Number(value);
}

/** HBase business row -> Map(year -> { c, s, u }); throws on unexpected cells. */
function parseBusinessRow(cells) {
  const years = new Map();
  for (const [qualifier, value] of Object.entries(cells)) {
    const match = BUSINESS_QUALIFIER.exec(qualifier);
    if (!match) throw new Error(`unexpected cell ${qualifier}`);
    const [, metric, year] = match;
    if (!years.has(year)) years.set(year, {});
    years.get(year)[metric] = toNumber(value, qualifier);
  }
  for (const [year, values] of years) {
    for (const metric of ["c", "s", "u"]) {
      if (values[metric] === undefined) throw new Error(`year ${year} has no y:${metric}_${year} cell`);
    }
  }
  return years;
}

function compareBusiness(hbase, mongo) {
  const problems = [];
  const years = [...new Set([...hbase.keys(), ...mongo.keys()])].sort();
  for (const year of years) {
    const h = hbase.get(year);
    const m = mongo.get(year);
    if (!h) problems.push(`${year}: missing in HBase (MongoDB count ${m.c})`);
    else if (!m) problems.push(`${year}: in HBase (count ${h.c}) but not in MongoDB`);
    else {
      for (const [metric, name] of [["c", "count"], ["s", "stars"], ["u", "useful"]]) {
        if (h[metric] !== m[metric]) problems.push(`${year} ${name}: HBase ${h[metric]} vs MongoDB ${m[metric]}`);
      }
    }
  }
  return problems;
}

async function sampleBusinessIds(db, collection, size) {
  const docs = await db.collection(collection).aggregate(
    [{ $sample: { size } }, { $project: { _id: 0, business_id: 1 } }],
    { maxTimeMS: 120_000 },
  ).toArray();
  return docs.map((doc) => doc.business_id).filter((id) => typeof id === "string" && id.length > 0);
}

/** MongoDB: Map(business_id -> Map(year -> { c, s, u })), uses the business_id index. */
async function mongoBusinessStats(db, ids) {
  const groups = await db.collection("reviews").aggregate([
    { $match: { business_id: { $in: ids }, useful: { $gte: 0 } } },
    {
      $group: {
        _id: { business: "$business_id", year: { $substrBytes: ["$date", 0, 4] } },
        c: { $sum: 1 }, s: { $sum: "$stars" }, u: { $sum: "$useful" },
      },
    },
  ], { allowDiskUse: true, maxTimeMS: 300_000 }).toArray();
  const stats = new Map();
  for (const group of groups) {
    if (!stats.has(group._id.business)) stats.set(group._id.business, new Map());
    stats.get(group._id.business).set(group._id.year, { c: group.c, s: group.s, u: group.u });
  }
  return stats;
}

async function checkGlobalTable(db, meta, fullRun) {
  const rows = await hbaseRows("/global_review_stats/*");
  const problems = [];
  const hbase = new Map();
  let total = 0;
  for (const row of rows) {
    if (!/^[0-9]{4}$/.test(row.key)) problems.push(`unexpected row key ${JSON.stringify(row.key)}`);
    const extra = Object.keys(row.cells).filter((qualifier) => !STAR_QUALIFIERS.includes(qualifier));
    if (extra.length) problems.push(`${row.key}: unexpected cells ${extra.join(", ")}`);
    const histogram = STAR_QUALIFIERS.map((qualifier) => {
      if (row.cells[qualifier] === undefined) {
        problems.push(`${row.key}: missing ${qualifier}`);
        return 0;
      }
      return toNumber(row.cells[qualifier], `${row.key} ${qualifier}`);
    });
    hbase.set(row.key, histogram);
    total += histogram.reduce((sum, value) => sum + value, 0);
  }
  const inputRows = toNumber(meta["m:input_rows"], "m:input_rows");
  const years = [...hbase.keys()].sort();
  console.log(`  ${rows.length} year rows (${years[0] ?? "-"}-${years.at(-1) ?? "-"}), star counts sum to ${total}`);
  console.log(`  ${total === inputRows ? "PASS" : "FAIL"}  sum of star_1..star_5 = ${total}, exported rows (input_rows) = ${inputRows}`);
  if (total !== inputRows) problems.push(`star counts sum to ${total}, input_rows is ${inputRows}`);
  if (rows.length !== Number(meta["m:global_rows"])) {
    problems.push(`${rows.length} rows in HBase, pipeline_meta says ${meta["m:global_rows"]}`);
  }

  if (fullRun) {
    const started = performance.now();
    const groups = await db.collection("reviews").aggregate([
      // Same validity rule as the exporter: reviews with negative useful are skipped by design.
      { $match: { useful: { $gte: 0 } } },
      { $group: { _id: { year: { $substrBytes: ["$date", 0, 4] }, stars: "$stars" }, count: { $sum: 1 } } },
    ], { allowDiskUse: true, maxTimeMS: 900_000 }).toArray();
    const mongo = new Map();
    for (const { _id, count: reviews } of groups) {
      const index = [1, 2, 3, 4, 5].indexOf(_id.stars);
      if (index < 0) {
        problems.push(`MongoDB has ${reviews} reviews in ${_id.year} with stars=${JSON.stringify(_id.stars)}`);
        continue;
      }
      if (!mongo.has(_id.year)) mongo.set(_id.year, [0, 0, 0, 0, 0]);
      mongo.get(_id.year)[index] = reviews;
    }
    let mismatches = 0;
    for (const year of [...new Set([...hbase.keys(), ...mongo.keys()])].sort()) {
      const h = hbase.get(year) ?? [0, 0, 0, 0, 0];
      const m = mongo.get(year) ?? [0, 0, 0, 0, 0];
      h.forEach((value, index) => {
        if (value !== m[index]) {
          mismatches += 1;
          problems.push(`${year} star_${index + 1}: HBase ${value} vs MongoDB ${m[index]}`);
        }
      });
    }
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    console.log(`  ${mismatches === 0 ? "PASS" : "FAIL"}  every (year, stars) count equals MongoDB's full-collection aggregation (${seconds} s in MongoDB)`);
  }
  for (const problem of problems) console.log(`        ${problem}`);
  return problems.length === 0;
}

async function measureLatency(ids) {
  if (latencyRequests === 0 || ids.length === 0) return null;
  const get = async (id) => {
    const response = await fetch(`${hbaseUrl}/business_review_stats/${encodeURIComponent(id)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(30_000),
    });
    await response.arrayBuffer();
    if (!response.ok && response.status !== 404) throw new Error(`latency GET returned HTTP ${response.status}`);
  };
  await get(ids[0]); // warm-up: opens the keep-alive connection
  const timings = [];
  for (let index = 0; index < latencyRequests; index += 1) {
    const started = performance.now();
    await get(ids[index % ids.length]);
    timings.push(performance.now() - started);
  }
  timings.sort((a, b) => a - b);
  const average = timings.reduce((sum, value) => sum + value, 0) / timings.length;
  return { average, min: timings[0], median: timings[Math.floor(timings.length / 2)], max: timings.at(-1) };
}

async function main() {
  let MongoClient;
  try {
    ({ MongoClient } = await import("mongodb"));
  } catch {
    fatal("the mongodb driver is not installed. Run `npm ci` in the repository root.");
  }

  const metaRows = await hbaseRows("/pipeline_meta/latest");
  if (metaRows.length === 0) fatal(`pipeline_meta:latest not found at ${hbaseUrl}. Run load-results.ps1 first.`);
  const meta = metaRows[0].cells;
  const limit = Number(meta["m:limit"]);
  const fullRun = limit === 0;
  console.log(`HBase REST ${hbaseUrl} | MongoDB ${mongoUri}/${mongoDb}`);
  console.log(`pipeline_meta:latest  finished_at=${meta["m:finished_at"]} input_rows=${meta["m:input_rows"]} ` +
    `business_rows=${meta["m:business_rows"]} global_rows=${meta["m:global_rows"]} limit=${meta["m:limit"]}`);

  const client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 5000, appName: "reviewscope-hbase-verify" });
  try {
    await client.connect();
    const db = client.db(mongoDb);

    console.log("\nGlobal table (global_review_stats)");
    const globalOk = await checkGlobalTable(db, meta, fullRun);

    let checked = 0;
    let failed = 0;
    let latencyIds;
    if (!fullRun) {
      console.log(`\nNOTE: the last load used -Limit ${meta["m:limit"]}, so HBase holds only part of the reviews.`);
      console.log("Per-business comparison with MongoDB is only meaningful for -Limit 0 runs and was skipped.");
      latencyIds = await sampleBusinessIds(db, "businesses", Math.max(count, 1));
    } else {
      const uniformWanted = Math.ceil(count / 2);
      const uniform = await sampleBusinessIds(db, "businesses", uniformWanted * 3);
      const weighted = await sampleBusinessIds(db, "reviews", (count - uniformWanted) * 3 + count);
      const started = performance.now();
      const stats = await mongoBusinessStats(db, [...new Set([...uniform, ...weighted])]);
      const mongoMs = performance.now() - started;

      const selected = [];
      const pick = (ids, source, wanted) => {
        for (const id of ids) {
          if (selected.length >= wanted) break;
          if (stats.has(id) && !selected.some((entry) => entry.id === id)) selected.push({ id, source });
        }
      };
      pick(uniform, "uniform", uniformWanted);
      pick(weighted, "by review volume", count);
      pick(uniform, "uniform", count);
      if (selected.length < count) fatal(`only found ${selected.length} sampled businesses with reviews.`);

      console.log(`\nBusinesses (business_review_stats), ${count} sampled; MongoDB aggregation took ${mongoMs.toFixed(0)} ms`);
      for (const { id, source } of selected) {
        const mongo = stats.get(id);
        const reviews = [...mongo.values()].reduce((sum, value) => sum + value.c, 0);
        let problems;
        try {
          const rows = await hbaseRows(`/business_review_stats/${encodeURIComponent(id)}`);
          problems = rows.length === 0 ? ["row missing in HBase"] : compareBusiness(parseBusinessRow(rows[0].cells), mongo);
        } catch (error) {
          problems = [error.message];
        }
        checked += 1;
        if (problems.length) failed += 1;
        console.log(`  ${problems.length ? "FAIL" : "PASS"}  ${id}  ${mongo.size} years, ${reviews} reviews (${source})`);
        for (const problem of problems) console.log(`        ${problem}`);
      }
      latencyIds = selected.map((entry) => entry.id);
    }

    const latency = await measureLatency(latencyIds);
    if (latency) {
      console.log(`\nREST single-row GET latency over ${latencyRequests} requests: average ${latency.average.toFixed(1)} ms ` +
        `(min ${latency.min.toFixed(1)}, median ${latency.median.toFixed(1)}, max ${latency.max.toFixed(1)})`);
    }

    const pass = globalOk && failed === 0;
    console.log(`\nVERDICT: ${pass ? "PASS" : "FAIL"}  global table ${globalOk ? "OK" : "MISMATCH"}, ` +
      (fullRun ? `${checked - failed}/${checked} businesses match MongoDB` : "per-business check skipped (limited run)"));
    console.log(`RESULT ${JSON.stringify({
      businesses: checked, passed: checked - failed, failed, globalTable: globalOk ? "PASS" : "FAIL",
      fullRun, restGetAvgMs: latency ? Number(latency.average.toFixed(1)) : null,
    })}`);
    process.exitCode = pass ? 0 : 1;
  } finally {
    await client.close();
  }
}

main().catch((error) => fatal(error.message));
