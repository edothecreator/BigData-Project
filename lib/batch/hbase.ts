import "server-only";
import { env } from "@/lib/env";

const TIMEOUT_MS = 4000;

/** HBase REST gateway cannot be reached (network error, timeout, 5xx). */
export class HBaseUnreachableError extends Error {
  constructor(message = "HBase REST gateway is unreachable.") {
    super(message);
    this.name = "HBaseUnreachableError";
  }
}

/** HBase answered but the table does not exist. */
export class HBaseTableMissingError extends Error {
  constructor(public readonly table: string) {
    super(`HBase table ${table} does not exist.`);
    this.name = "HBaseTableMissingError";
  }
}

/** The table exists but the row key does not. */
export class HBaseRowNotFoundError extends Error {
  constructor(
    public readonly table: string,
    public readonly row: string,
  ) {
    super(`Row not found in ${table}.`);
    this.name = "HBaseRowNotFoundError";
  }
}

interface RawCell {
  column: string;
  $: string;
}
interface RawRow {
  key: string;
  Cell?: RawCell[];
}
interface RawCellSet {
  Row?: RawRow[];
}

/** Decoded row: qualifier key like "y:c_2019" -> UTF-8 string value. */
export type HBaseRow = Record<string, string>;

function decode(b64: string): string {
  return Buffer.from(b64, "base64").toString("utf8");
}

async function request(path: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const base = env.HBASE_REST_URL.replace(/\/+$/, "");
    const response = await fetch(`${base}${path}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    });
    if (response.status >= 500) throw new HBaseUnreachableError();
    return response;
  } catch (err) {
    if (err instanceof HBaseUnreachableError) throw err;
    throw new HBaseUnreachableError();
  } finally {
    clearTimeout(timer);
  }
}

async function parseCellSet(response: Response): Promise<RawRow[]> {
  try {
    const body = (await response.json()) as RawCellSet;
    return Array.isArray(body.Row) ? body.Row : [];
  } catch {
    throw new HBaseUnreachableError("Unexpected HBase response.");
  }
}

function toRow(raw: RawRow): HBaseRow {
  const out: HBaseRow = {};
  for (const cell of raw.Cell ?? []) {
    out[decode(cell.column)] = decode(cell.$);
  }
  return out;
}

/** Cluster ping via GET /version/cluster. Never throws. */
export async function ping(): Promise<{ reachable: boolean; version?: string }> {
  try {
    const response = await request("/version/cluster");
    if (!response.ok) return { reachable: false };
    const text = (await response.text()).trim();
    let version: string | undefined = text || undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "string") version = parsed;
    } catch {
      /* plain text version */
    }
    return { reachable: true, version };
  } catch {
    return { reachable: false };
  }
}

export async function tableExists(table: string): Promise<boolean> {
  const response = await request(`/${encodeURIComponent(table)}/schema`);
  return response.ok;
}

/** Read one row. Throws HBaseTableMissingError or HBaseRowNotFoundError. */
export async function getRow(table: string, row: string): Promise<HBaseRow> {
  const response = await request(
    `/${encodeURIComponent(table)}/${encodeURIComponent(row)}`,
  );
  if (response.status === 404) {
    if (!(await tableExists(table))) throw new HBaseTableMissingError(table);
    throw new HBaseRowNotFoundError(table, row);
  }
  if (!response.ok) throw new HBaseUnreachableError();
  const rows = await parseCellSet(response);
  if (!rows.length) throw new HBaseRowNotFoundError(table, row);
  const first = rows[0];
  if (!first) throw new HBaseRowNotFoundError(table, row);
  return toRow(first);
}

/** Read several rows in one request. Missing keys are simply absent. */
export async function getRows(
  table: string,
  keys: string[],
): Promise<Map<string, HBaseRow>> {
  const result = new Map<string, HBaseRow>();
  if (!keys.length) return result;
  const query = keys.map((k) => `row=${encodeURIComponent(k)}`).join("&");
  const response = await request(
    `/${encodeURIComponent(table)}/multiget?${query}`,
  );
  if (response.status === 404 || response.status === 204) {
    if (!(await tableExists(table))) throw new HBaseTableMissingError(table);
    return result;
  }
  if (!response.ok) throw new HBaseUnreachableError();
  for (const raw of await parseCellSet(response)) {
    result.set(decode(raw.key), toRow(raw));
  }
  return result;
}

/** Parse a UTF-8 decimal cell; returns null when absent or not a number. */
export function cellNumber(row: HBaseRow, column: string): number | null {
  const value = row[column];
  if (value === undefined) return null;
  const n = Number(value.trim());
  return Number.isFinite(n) ? n : null;
}
