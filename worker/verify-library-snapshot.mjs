import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Only opaque aggregate digests are emitted. Never print video IDs, titles,
// summaries, archive SHAs, row counts, or raw D1 responses in public CI.
export function snapshotDigests(result) {
  if (!Array.isArray(result) || result.length !== 1 || result[0].success !== true || !Array.isArray(result[0].results)) {
    throw new Error("D1 snapshot query failed");
  }
  const rows = result[0].results;
  if (!rows.every(r => /^[a-f0-9]{40}$/.test(r.archive_sha || "")) ||
      new Set(rows.map(r => r.archive_sha)).size !== rows.length) {
    throw new Error("D1 archive revision missing or duplicated");
  }
  const digest = items => createHash("sha256").update(items.map(r => r.archive_sha).sort().join("\n")).digest("hex");
  return {
    archive_digest: digest(rows),
    metadata_digest: digest(rows.filter(r => r.metadata_ok === 1)),
    knowledge_digest: digest(rows.filter(r => r.knowledge_ok === 1)),
    delivery_digest: digest(rows.filter(r => r.delivery_ok === 1)),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(snapshotDigests(JSON.parse(readFileSync(process.argv[2], "utf8")))));
}
