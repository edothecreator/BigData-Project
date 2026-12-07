import { createWriteStream } from "node:fs";
import { mkdir, readdir, unlink } from "node:fs/promises";
import { once } from "node:events";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { finished } from "node:stream/promises";
import { performance } from "node:perf_hooks";
import { MongoClient } from "mongodb";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_OUTPUT = resolve(ROOT, "bigdata/.tmp/export");
const CHUNK_ROWS = 1_000_000;
const CURSOR_BATCH_SIZE = 10_000;
const PROJECTION = { _id: 0, business_id: 1, stars: 1, useful: 1, date: 1 };

function parseArgs(argv) {
  let limit = 0;
  let outputDir = DEFAULT_OUTPUT;
  let localOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--local-only") localOnly = true;
    else if (arg === "--limit") {
      const raw = argv[++i];
      if (raw === undefined || !/^\d+$/.test(raw)) throw new Error("--limit requires a non-negative integer");
      limit = Number(raw);
      if (!Number.isSafeInteger(limit)) throw new Error("--limit is too large");
    } else if (arg === "--output-dir") {
      const raw = argv[++i];
      if (!raw) throw new Error("--output-dir requires a path");
      outputDir = resolve(raw);
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node export-reviews.mjs [--limit N] [--local-only] [--output-dir PATH]");
      process.exit(0);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return { limit, outputDir, localOnly };
}

function validRecord(doc) {
  if (typeof doc.business_id !== "string" || doc.business_id.length === 0 || /[\t\r\n]/.test(doc.business_id)) {
    return { reason: "missingId" };
  }
  if (typeof doc.date !== "string" || !/^\d{4}-/.test(doc.date)) return { reason: "badDate" };
  if (!Number.isInteger(doc.stars) || doc.stars < 1 || doc.stars > 5) return { reason: "badStars" };
  if (!Number.isInteger(doc.useful) || doc.useful < 0) return { reason: "badUseful" };
  return { line: `${doc.business_id}\t${doc.date.slice(0, 4)}\t${doc.stars}\t${doc.useful}\n` };
}

async function cleanChunks(outputDir) {
  await mkdir(outputDir, { recursive: true });
  const entries = await readdir(outputDir, { withFileTypes: true });
  await Promise.all(entries
    .filter((entry) => entry.isFile() && /^part-\d{5}\.tsv$/.test(entry.name))
    .map((entry) => unlink(resolve(outputDir, entry.name))));
}

async function main() {
  const started = performance.now();
  const { limit, outputDir } = parseArgs(process.argv.slice(2));
  const uri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DB;
  if (!uri || !dbName) throw new Error("MONGODB_URI and MONGODB_DB must be set (for example with node --env-file=.env.local)");

  await cleanChunks(outputDir);
  const skipped = { badDate: 0, badStars: 0, badUseful: 0, missingId: 0 };
  let rows = 0;
  let chunkIndex = -1;
  let chunkStream;
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000, connectTimeoutMS: 10_000 });
  try {
    await client.connect();
    const cursor = client.db(dbName).collection("reviews")
      .find({}, { projection: PROJECTION, batchSize: CURSOR_BATCH_SIZE })
      .limit(limit);

    for await (const doc of cursor) {
      const record = validRecord(doc);
      if (!record.line) {
        skipped[record.reason] += 1;
        continue;
      }
      if (rows % CHUNK_ROWS === 0) {
        if (chunkStream) {
          chunkStream.end();
          await finished(chunkStream);
        }
        chunkIndex += 1;
        const name = `part-${String(chunkIndex).padStart(5, "0")}.tsv`;
        chunkStream = createWriteStream(resolve(outputDir, name), { encoding: "utf8", highWaterMark: 1024 * 1024 });
      }
      if (!chunkStream.write(record.line)) await once(chunkStream, "drain");
      rows += 1;
    }
    if (chunkStream) {
      chunkStream.end();
      await finished(chunkStream);
    }
    const seconds = Number(((performance.now() - started) / 1000).toFixed(3));
    console.log(`Exported ${rows.toLocaleString()} valid rows; skipped ${Object.values(skipped).reduce((a, b) => a + b, 0).toLocaleString()} (bad date: ${skipped.badDate}, bad stars: ${skipped.badStars}, bad useful: ${skipped.badUseful}, missing id: ${skipped.missingId}).`);
    console.log(`Local chunks: ${outputDir}`);
    console.log(`EXPORT_RESULT ${JSON.stringify({ rows, skipped, seconds })}`);
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(`Export failed: ${error.message}`);
  process.exitCode = 1;
});
