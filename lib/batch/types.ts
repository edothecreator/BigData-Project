/** Browser-facing types for Batch Analytics (HBase batch layer). */

export interface BatchApiError {
  error: true;
  code:
    | "VALIDATION_FAILED"
    | "DB_UNREACHABLE"
    | "HBASE_UNREACHABLE"
    | "QUERY_FAILED"
    | "NOT_FOUND";
  message: string;
  issues?: { path: string; message: string }[];
}

/** Parsed pipeline_meta row "latest". */
export interface PipelineMeta {
  finishedAt: string | null;
  inputRows: number;
  businessRows: number;
  globalRows: number;
  exportSeconds: number;
  mapreduceSeconds: number;
  loadSeconds: number;
  /** 0 = full dataset. */
  limit: number;
  isSample: boolean;
}

export interface BatchStatus {
  hbase: { reachable: boolean; version?: string };
  pipeline: PipelineMeta | null;
  tables: {
    business_review_stats: boolean;
    global_review_stats: boolean;
    pipeline_meta: boolean;
  };
  generatedAt: string;
}

export interface YearStat {
  year: string;
  count: number;
  starsSum: number;
  usefulSum: number;
  avgStars: number | null;
}

export interface YearTotals {
  count: number;
  starsSum: number;
  usefulSum: number;
  avgStars: number | null;
}

export interface BusinessBatchResult {
  business: { businessId: string; name: string };
  hbase: {
    found: boolean;
    years: YearStat[];
    totals: YearTotals;
    latencyMs: number;
  };
  mongo: {
    years: YearStat[];
    totals: YearTotals;
    latencyMs: number;
  };
  comparison: {
    years: { year: string; match: boolean }[];
    consistent: boolean;
    note: string | null;
  };
  pipeline: PipelineMeta | null;
  generatedAt: string;
}

export interface GlobalYearStat {
  year: string;
  star1: number;
  star2: number;
  star3: number;
  star4: number;
  star5: number;
  total: number;
  fiveStarShare: number | null;
}

export interface GlobalBatchResult {
  years: GlobalYearStat[];
  kpis: {
    yearsCovered: number;
    totalReviews: number;
    fiveStarShare: number | null;
  };
  generatedAt: string;
}
