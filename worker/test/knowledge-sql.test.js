import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { webcrypto } from "node:crypto";
import { createSessionToken, handleRequest } from "../src/index.js";

if (!globalThis.crypto) globalThis.crypto = webcrypto;

test("D1 migration and real SQLite queries preserve source identity and exclude deleted relations", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const directory = new URL("../migrations/", import.meta.url);
    const files = readdirSync(directory).filter(name => name.endsWith(".sql")).sort();
    const knowledgeMigration = files.indexOf("0006_knowledge_index.sql");
    assert.ok(knowledgeMigration >= 0);
    for (const name of files.slice(0,knowledgeMigration)) db.exec(readFileSync(new URL(name,directory),"utf8"));
    db.prepare("INSERT INTO summaries (video_id,title,video_url,summarized_at,output_language,summaries_json,keywords_json,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(
      "AAAAAAAAAAA","Legacy","https://www.youtube.com/watch?v=AAAAAAAAAAA","2026-01-01","en","{}","[]","2026-01-01");
    for (const name of files.slice(knowledgeMigration)) db.exec(readFileSync(new URL(name,directory),"utf8"));
    assert.equal(db.prepare("SELECT knowledge_json FROM summaries").get().knowledge_json,null);
    const a = {id:"a".repeat(64),video_id:"AAAAAAAAAAA",topics:["Science","Research"],text:"First assertion",event_date:"2025-01-01"};
    const b = {id:"b".repeat(64),video_id:"BBBBBBBBBBB",topics:["Science"],text:"Second assertion"};
    const relation = {source:b.id,target:a.id,relation:"DUPLICATE"};
    const knowledge = (entries,relations) => JSON.stringify({entries,relations});
    db.prepare("UPDATE summaries SET archive_sha=?, knowledge_json=?, upload_date=? WHERE video_id=?").run("1".repeat(40),knowledge([a],[]),"2026-01-01",a.video_id);
    db.prepare("INSERT INTO summaries (video_id,title,video_url,summarized_at,output_language,summaries_json,keywords_json,updated_at,archive_sha,knowledge_json) VALUES (?,?,?,?,?,?,?,?,?,?)").run(
      b.video_id,"Second","https://www.youtube.com/watch?v="+b.video_id,"2026-01-02","en","{}","[]","2026-01-02","2".repeat(40),knowledge([b],[relation]));
    db.prepare("UPDATE summaries SET upload_date=? WHERE video_id=?").run("2026-02-01",b.video_id);
    db.prepare("INSERT INTO library_sync_state (sync_key,checked_at) VALUES (?,?)").run("archives",new Date().toISOString());
    const d1 = {prepare(sql) {
      let args = [];
      return {
        bind(...values) {args = values; return this;},
        async first() {return db.prepare(sql).get(...args) || null;},
        async all() {return {results:db.prepare(sql).all(...args)};},
      };
    }};
    const env = {
      PAGES_ORIGIN:"https://leweex95.github.io",
      ALLOWED_GITHUB_LOGIN:"leweex95",
      ALLOWED_GITHUB_USER_ID:"74991597",
      SESSION_SIGNING_SECRET:"test-session-signing-secret-32-bytes-minimum",
      SUMMARY_DB:d1,
    };
    const session = await createSessionToken("leweex95","74991597",env);
    const headers = {Origin:env.PAGES_ORIGIN,Authorization:`Bearer ${session.token}`};
    const url = "https://bridge.workers.dev/api/library/knowledge?topic=science";
    const get = async (suffix="") => {
      const response = await handleRequest(new Request(url+suffix,{headers}),env);
      assert.equal(response.status,200);
      return response.json();
    };
    const topicsResponse = await handleRequest(new Request("https://bridge.workers.dev/api/library/knowledge?view=topics",{headers}),env);
    assert.equal(topicsResponse.status,200);
    const overview = await topicsResponse.json();
    assert.deepEqual(overview.topics.map(t=>[t.label,t.entry_count,t.video_count]),[["Science",2,2],["Research",1,1]]);
    assert.deepEqual(overview.edges.map(e=>[e.source,e.target,e.weight]),[["Research","Science",1]]);
    assert.equal(overview.coverage.total,2);
    assert.equal(overview.coverage.indexed,2);
    assert.equal((await get("&exact=1")).items.length,0);
    const exactResponse = await handleRequest(new Request("https://bridge.workers.dev/api/library/knowledge?topic=Science&exact=1",{headers}),env);
    assert.equal((await exactResponse.json()).items.length,2);
    const dated = await get("&start=2026-02-01");
    assert.deepEqual(dated.items.map(e=>e.id),[b.id]);
    assert.equal(dated.items[0].published,"2026-02-01");
    const events = await get("&date_basis=event&start=2025-01-01&end=2025-01-01");
    assert.deepEqual(events.items.map(e=>e.id),[a.id]);
    const first = await get("&limit=1");
    assert.equal(first.items.length,1);
    assert.equal(first.next_offset,1);
    assert.deepEqual(first.relations,[relation]);
    assert.equal((await get("&limit=1&offset=1")).items[0].id,b.id);
    const detail = async id => {
      const response=await handleRequest(new Request("https://bridge.workers.dev/api/library/video/"+id,{headers}),env);
      assert.equal(response.status,200);
      return (await response.json()).item.knowledge;
    };
    const firstDetail=await detail(a.video_id);
    assert.deepEqual(firstDetail.topics,["Research","Science"]);
    assert.equal(firstDetail.entries[0].text,"First assertion");
    assert.equal(firstDetail.relations[0].source_entry.video_id,b.video_id);
    assert.equal(firstDetail.relations[0].target_entry.text,"First assertion");
    assert.equal((await detail(b.video_id)).relations[0].target_entry.video_id,a.video_id);
    db.prepare("DELETE FROM summaries WHERE video_id=?").run(a.video_id);
    assert.deepEqual((await detail(b.video_id)).relations,[]);
    const result = await get();
    assert.deepEqual(result.items.map(e=>e.id),[b.id]);
    assert.deepEqual(result.relations,[]);
    db.prepare("UPDATE summaries SET knowledge_json=? WHERE video_id=?").run(knowledge([{...b,topics:["Economy"]}],[]),b.video_id);
    assert.equal((await get()).items.length,0);
  } finally { db.close(); }
});
