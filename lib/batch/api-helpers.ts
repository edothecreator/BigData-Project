import { NextResponse } from "next/server";
import type { ZodError } from "zod";
import { classifyDbError } from "@/lib/businesses/api-helpers";
import {
  HBaseRowNotFoundError,
  HBaseTableMissingError,
  HBaseUnreachableError,
} from "@/lib/batch/hbase";
import type { BatchApiError } from "@/lib/batch/types";

export const NO_STORE = "no-store, max-age=0, must-revalidate";

/** Map a thrown error to the shared error envelope without leaking raw messages. */
export function classifyBatchError(err: unknown): BatchApiError {
  if (err instanceof HBaseUnreachableError) {
    return {
      error: true,
      code: "HBASE_UNREACHABLE",
      message:
        "HBase is not running or not reachable. Start the batch stack and retry.",
    };
  }
  if (err instanceof HBaseTableMissingError) {
    return {
      error: true,
      code: "HBASE_UNREACHABLE",
      message: "HBase tables not found. Run the pipeline first.",
    };
  }
  if (err instanceof HBaseRowNotFoundError) {
    return { error: true, code: "NOT_FOUND", message: "No HBase row found." };
  }
  const db = classifyDbError(err);
  if (db.code === "DB_UNREACHABLE") return db;
  return {
    error: true,
    code: "QUERY_FAILED",
    message: "The batch analytics query failed.",
  };
}

export function batchValidationError(err: ZodError): BatchApiError {
  return {
    error: true,
    code: "VALIDATION_FAILED",
    message: "One or more query parameters are invalid.",
    issues: err.issues.map((i) => ({
      path: i.path.join("."),
      message: i.message,
    })),
  };
}

export function statusForBatchError(error: BatchApiError): number {
  switch (error.code) {
    case "VALIDATION_FAILED":
      return 400;
    case "NOT_FOUND":
      return 404;
    case "DB_UNREACHABLE":
    case "HBASE_UNREACHABLE":
      return 503;
    default:
      return 500;
  }
}

export function jsonOk<T>(body: T): NextResponse {
  return NextResponse.json(body, {
    status: 200,
    headers: { "Cache-Control": NO_STORE },
  });
}

export function jsonError(error: BatchApiError): NextResponse {
  return NextResponse.json(error, {
    status: statusForBatchError(error),
    headers: { "Cache-Control": NO_STORE },
  });
}
