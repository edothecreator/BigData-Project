import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_INPUT = resolve(ROOT, "bigdata/.tmp/export");

function parseArgs(argv) {
  let businessId;
  let inputDir = DEFAULT_INPUT;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--business-id") businessId = argv[++i];
    else if (argv[i] === "--input-dir") inputDir = resolve(argv[++i] ?? "");
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("Usage: node verify-export.mjs --business-id ID [--input-dir PATH]");
      process.exit(0);
    } else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (!businessId) throw new Error("--business-id is required");
  return { businessId, inputDir };
}

function valid(doc) {
  return typeof doc.business_id === "string" && doc.business_id.length > 0 && !/[\t\r\n]/.test(doc.business_id)
    && typeof doc.date === "string" && /^\d{4}-/.test(doc.date)
    && Number.isInteger(doc.stars) && doc.stars >= 1 && doc.stars <= 5
    && Number.isInteger(doc.useful) && doc.useful >= 0;
}

function addYear(counts, year) {
  counts.set(year, (counts.get(year) ?? 0) + 1);
}

async function main() {
  const { businessId, inputDir } = parseArgs(process.argv.slice(2));
  if (!process.env.MONGODB_URI || !process.env.MONGODB_DB) {
    throw new Error("MONGODB_URI and MONGODB_DB must be set (for example with node --env-file=.env.local)");
  }
  const fromMongo = new Map();
  const fromExport = new Map();
  const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10_000 });
  try {
    await client.connect();
    const cursor = client.db(process.env.MONGODB_DB).collection("reviews").find(
      { business_id: businessId },
      { projection: { _id: 0, business_id: 1, stars: 1, useful: 1, date: 1 }, batchSize: 10_000 },
    );
    for await (const doc of cursor) if (valid(doc)) addYear(fromMongo, doc.date.slice(0, 4));

    const files = (await readdir(inputDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /^part-\d{5}\.tsv$/.test(entry.name))
      .map((entry) => entry.name).sort();
    for (const file of files) {
      const lines = createInterface({ input: createReadStream(resolve(inputDir, file), { encoding: "utf8" }), crlfDelay: Infinity });
      for await (const line of lines) {
        const fields = line.split("\t");
        if (fields.length !== 4) throw new Error(`Malformed TSV row in ${file}`);
        const [id, year, stars, useful] = fields;
        if (id === businessId && /^\d{4}$/.test(year) && /^[1-5]$/.test(stars) && /^\d+$/.test(useful)) {
          addYear(fromExport, year);
        }
      }
    }
  } finally {
    await client.close();
  }

  const years = [...new Set([...fromMongo.keys(), ...fromExport.keys()])].sort();
  console.log(`Business ${businessId}`);
  console.log("year\tMongoDB\tExported");
  let matches = true;
  for (const year of years) {
    const mongoCount = fromMongo.get(year) ?? 0;
    const exportCount = fromExport.get(year) ?? 0;
    console.log(`${year}\t${mongoCount}\t${exportCount}`);
    if (mongoCount !== exportCount) matches = false;
  }
  console.log(matches ? "MATCH" : "MISMATCH");
  if (!matches) process.exitCode = 2;
}

main().catch((error) => {
  console.error(`Verification failed: ${error.message}`);
  process.exitCode = 1;
});
