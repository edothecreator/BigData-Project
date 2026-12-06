import type { NextRequest } from "next/server";
import { getBusinessBatch } from "@/lib/batch/queries";
import { businessIdSchema } from "@/lib/batch/schema";
import {
  batchValidationError,
  classifyBatchError,
  jsonError,
  jsonOk,
} from "@/lib/batch/api-helpers";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ businessId: string }> },
) {
  const { businessId } = await params;
  const parsed = businessIdSchema.safeParse(businessId);
  if (!parsed.success) return jsonError(batchValidationError(parsed.error));

  try {
    const result = await getBusinessBatch(parsed.data);
    if (!result) {
      return jsonError({
        error: true,
        code: "NOT_FOUND",
        message: "No business found with that id.",
      });
    }
    return jsonOk(result);
  } catch (err) {
    return jsonError(classifyBatchError(err));
  }
}
