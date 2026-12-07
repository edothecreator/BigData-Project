import { getGlobalBatch } from "@/lib/batch/queries";
import { classifyBatchError, jsonError, jsonOk } from "@/lib/batch/api-helpers";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

export async function GET() {
  try {
    return jsonOk(await getGlobalBatch());
  } catch (err) {
    return jsonError(classifyBatchError(err));
  }
}
