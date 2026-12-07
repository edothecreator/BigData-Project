import "server-only";
import { getDb } from "@/lib/mongodb";
import {
  HBaseRowNotFoundError,
  HBaseTableMissingError,
  cellNumber,
  getRow,
  getRows,
  ping,
  tableExists,
  type HBaseRow,
} from "@/lib/batch/hbase";
import type {
  BatchStatus,
  BusinessBatchResult,
  GlobalBatchResult,
  GlobalYearStat,
  PipelineMeta,
  YearStat,
  YearTotals,
} from "@/lib/batch/types";

const TABLES = [
  "business_review_stats",
  "global_review_stats",
  "pipeline_meta",
] as const;

const FIRST_YEAR = 2004;

function avg(starsSum: number, count: number): number | null {
  return count > 0 ? starsSum / count : null;
}

function totalsOf(years: YearStat[]): YearTotals {
  const count = years.reduce((s, y) => s + y.count, 0);
  const starsSum = years.reduce((s, y) => s + y.starsSum, 0);
  const usefulSum = years.reduce((s, y) => s + y.usefulSum, 0);
  return { count, starsSum, usefulSum, avgStars: avg(starsSum, count) };
}

function parsePipelineMeta(row: HBaseRow): PipelineMeta {
  const num = (q: string) => cellNumber(row, `m:${q}`) ?? 0;
  const limit = num("limit");
  return {
    finishedAt: row["m:finished_at"] ?? null,
    inputRows: num("input_rows"),
    businessRows: num("business_rows"),
    globalRows: num("global_rows"),
    exportSeconds: num("export_seconds"),
    mapreduceSeconds: num("mapreduce_seconds"),
    loadSeconds: num("load_seconds"),
    limit,
    isSample: limit !== 0,
  };
}

/** pipeline_meta "latest", or null when the table or row is missing. */
async function readPipelineMeta(): Promise<PipelineMeta | null> {
  try {
    return parsePipelineMeta(await getRow("pipeline_meta", "latest"));
  } catch (err) {
    if (
      err instanceof HBaseRowNotFoundError ||
      err instanceof HBaseTableMissingError
    ) {
      return null;
    }
    throw err;
  }
}

export async function getBatchStatus(): Promise<BatchStatus> {
  const hbase = await ping();
  const tables = {
    business_review_stats: false,
    global_review_stats: false,
    pipeline_meta: false,
  };
  let pipeline: PipelineMeta | null = null;
  if (hbase.reachable) {
    try {
      const exists = await Promise.all(TABLES.map((t) => tableExists(t)));
      TABLES.forEach((t, i) => {
        tables[t] = exists[i] === true;
      });
      if (tables.pipeline_meta) pipeline = await readPipelineMeta();
    } catch {
      return {
        hbase: { reachable: false },
        pipeline: null,
        tables,
        generatedAt: new Date().toISOString(),
      };
    }
  }
  return { hbase, pipeline, tables, generatedAt: new Date().toISOString() };
}

function yearsFromRow(row: HBaseRow): YearStat[] {
  const years = new Set<string>();
  for (const key of Object.keys(row)) {
    const match = /^y:c_(\d{4})$/.exec(key);
    if (match?.[1]) years.add(match[1]);
  }
  return [...years].sort().map((year) => {
    const count = cellNumber(row, `y:c_${year}`) ?? 0;
    const starsSum = cellNumber(row, `y:s_${year}`) ?? 0;
    const usefulSum = cellNumber(row, `y:u_${year}`) ?? 0;
    return { year, count, starsSum, usefulSum, avgStars: avg(starsSum, count) };
  });
}

/** Returns null when the business does not exist in MongoDB. */
export async function getBusinessBatch(
  businessId: string,
): Promise<BusinessBatchResult | null> {
  const db = await getDb();
  const business = await db
    .collection("businesses")
    .findOne(
      { business_id: businessId },
      { projection: { _id: 0, business_id: 1, name: 1 } },
    );
  if (!business) return null;

  // HBase first, then MongoDB, so the two timings do not overlap.
  let hbaseYears: YearStat[] = [];
  let found = true;
  const hbaseStart = performance.now();
  try {
    hbaseYears = yearsFromRow(await getRow("business_review_stats", businessId));
  } catch (err) {
    if (!(err instanceof HBaseRowNotFoundError)) throw err;
    found = false;
  }
  const hbaseLatency = performance.now() - hbaseStart;

  const mongoStart = performance.now();
  const grouped = await db
    .collection("reviews")
    .aggregate<{
      _id: string;
      count: number;
      starsSum: number;
      usefulSum: number;
    }>([
      { $match: { business_id: businessId } },
      {
        $group: {
          _id: { $substrBytes: ["$date", 0, 4] },
          count: { $sum: 1 },
          starsSum: { $sum: "$stars" },
          usefulSum: { $sum: "$useful" },
        },
      },
      { $sort: { _id: 1 } },
    ])
    .toArray();
  const mongoLatency = performance.now() - mongoStart;

  const mongoYears: YearStat[] = grouped.map((g) => ({
    year: g._id,
    count: g.count,
    starsSum: g.starsSum,
    usefulSum: g.usefulSum,
    avgStars: avg(g.starsSum, g.count),
  }));

  let pipeline: PipelineMeta | null = null;
  try {
    pipeline = await readPipelineMeta();
  } catch {
    pipeline = null;
  }

  const hbaseByYear = new Map(hbaseYears.map((y) => [y.year, y]));
  const mongoByYear = new Map(mongoYears.map((y) => [y.year, y]));
  const allYears = [
    ...new Set([...hbaseByYear.keys(), ...mongoByYear.keys()]),
  ].sort();
  const years = allYears.map((year) => {
    const h = hbaseByYear.get(year);
    const m = mongoByYear.get(year);
    return {
      year,
      match:
        !!h &&
        !!m &&
        h.count === m.count &&
        h.starsSum === m.starsSum &&
        h.usefulSum === m.usefulSum,
    };
  });
  const consistent = found && years.every((y) => y.match);

  let note: string | null = null;
  if (!found) {
    note = "This business has no row in HBase for the latest pipeline run.";
  } else if (pipeline?.isSample) {
    note = `The last pipeline run was a sample (limit ${pipeline.limit}), so HBase totals can differ from MongoDB by design.`;
  }

  return {
    business: {
      businessId,
      name: typeof business.name === "string" ? business.name : businessId,
    },
    hbase: {
      found,
      years: hbaseYears,
      totals: totalsOf(hbaseYears),
      latencyMs: hbaseLatency,
    },
    mongo: {
      years: mongoYears,
      totals: totalsOf(mongoYears),
      latencyMs: mongoLatency,
    },
    comparison: { years, consistent, note },
    pipeline,
    generatedAt: new Date().toISOString(),
  };
}

export async function getGlobalBatch(): Promise<GlobalBatchResult> {
  const lastYear = new Date().getFullYear();
  const keys: string[] = [];
  for (let y = FIRST_YEAR; y <= lastYear; y += 1) keys.push(String(y));
  const rows = await getRows("global_review_stats", keys);

  const years: GlobalYearStat[] = keys
    .filter((k) => rows.has(k))
    .map((year) => {
      const row = rows.get(year) ?? {};
      const n = (i: number) => cellNumber(row, `r:star_${i}`) ?? 0;
      const [star1, star2, star3, star4, star5] = [n(1), n(2), n(3), n(4), n(5)];
      const total = star1 + star2 + star3 + star4 + star5;
      return {
        year,
        star1,
        star2,
        star3,
        star4,
        star5,
        total,
        fiveStarShare: total > 0 ? star5 / total : null,
      };
    });

  const totalReviews = years.reduce((a, y) => a + y.total, 0);
  const five = years.reduce((a, y) => a + y.star5, 0);
  return {
    years,
    kpis: {
      yearsCovered: years.length,
      totalReviews,
      fiveStarShare: totalReviews > 0 ? five / totalReviews : null,
    },
    generatedAt: new Date().toISOString(),
  };
}
