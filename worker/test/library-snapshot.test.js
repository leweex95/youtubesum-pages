import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { snapshotDigests } from "../verify-library-snapshot.mjs";

test("D1 snapshot emits only stable aggregate digests", () => {
  const a = "a".repeat(40), b = "b".repeat(40);
  const output = snapshotDigests([{success:true,results:[
    {archive_sha:b,metadata_ok:1,knowledge_ok:0,delivery_ok:1},
    {archive_sha:a,metadata_ok:1,knowledge_ok:1,delivery_ok:1},
  ]}]);
  const hash = value => createHash("sha256").update(value).digest("hex");
  assert.deepEqual(output, {archive_digest:hash(a+"\n"+b),metadata_digest:hash(a+"\n"+b),
    knowledge_digest:hash(a),delivery_digest:hash(a+"\n"+b)});
  assert.throws(() => snapshotDigests([{success:true,results:[{archive_sha:a},{archive_sha:a}]}]), /duplicated/);
  assert.throws(() => snapshotDigests([{success:false,results:[]}]), /failed/);
});
