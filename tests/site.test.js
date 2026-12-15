import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("request page links to the public walkthrough and starts disabled", async () => {
  const html = await read("index.html");
  assert.match(html, /href="how-it-works\.html"/);
  assert.match(html, /id="sign-in"[^>]*disabled/);
  assert.match(html, /id="video-url"[^>]*disabled/);
  assert.match(html, /id="submit-request"[^>]*disabled/);
  assert.doesNotMatch(html, /id="summary-mode"/);
  assert.match(html, /id="stt-engine"/);
  assert.match(html, /id="open-prompts"/);
  assert.match(html, /id="prompt-panel"/);
  assert.doesNotMatch(html, /id="prompt-editor"/);
  assert.match(html, /type="radio" name="format"/);
  assert.match(html, /The selected format controls the summary and its narration\./);
  assert.match(html, /class="tab-bar dashboard-tabs" role="tablist"/);
  assert.match(html, /id="request-tab" class="tab-button"[^>]*aria-selected="true"/);
  assert.match(html, /id="library-tab" class="tab-button"[^>]*aria-selected="false"/);
  assert.match(html, /id="progress-panel"/);
  assert.match(html, /id="cancel-request"[^>]*hidden>Cancel request/);
});

test("request bridge is configured and owner submissions are enabled after end-to-end verification", async () => {
  const script = await read("app.js");
  assert.match(script, /const BRIDGE_URL = "https:\/\/youtubesum-submit\.csibi-levente14\.workers\.dev"/);
  assert.match(script, /const SUBMISSIONS_ENABLED = true/);
  assert.match(script, /\/api\/runner-status/);
  assert.match(script, /Windows runner: online/);
  assert.match(script, /Windows runner: busy/);
  assert.match(script, /Windows runner: offline/);
  assert.match(script, /Windows runner: status check failed/);
  assert.match(script, /Your owner sign-in remains active/);
  assert.match(script, /\/api\/cancel\//);
  assert.match(script, /cancel_token/);
});

test("walkthrough explains the data boundary and practical limits", async () => {
  const html = await read("how-it-works.html");
  assert.match(html, /Architecture and handoffs/);
  assert.match(html, /Cloudflare Worker bridge/);
  assert.match(html, /GITHUB ACTIONS SELF-HOSTED RUNNER/);
  assert.match(html, /TextGenHub → ChatGPT/);
  assert.match(html, /chunked: chunk summaries/);
  assert.match(html, /nvidia-t4-x2/);
  assert.match(html, /Prompt editing/);
  assert.match(html, /Inspect or change the prompts/);
  assert.match(html, /prompts\/chunk_summary\.md/);
  assert.match(html, /the Pages host does not receive it/);
  assert.match(html, /does not display transcripts, summaries, or job logs/);
  assert.match(html, /regular code with explicit tests/);
  assert.match(html, /not a durable job service/);
});

test("Learning bank refreshes on demand and confirms permanent repository deletion", async () => {
  const [html, script, css] = await Promise.all([read("index.html"), read("app.js"), read("styles.css")]);
  assert.match(html, /id="refresh-library"[^>]*aria-label="Refresh learning bank"/);
  assert.match(html, /id="delete-library"[^>]*disabled>Delete selected/);
  assert.match(html, /id="library-delete-confirm"[^>]*aria-labelledby="library-delete-title"/);
  assert.match(html, /This permanently removes the selected videos, transcripts, summaries, and narration files from the private repository and the Learning bank\./);
  assert.match(html, /id="confirm-library-delete"[^>]*>Delete permanently/);
  assert.match(html, /app\.js\?v=[A-Za-z0-9._-]+/);
  assert.match(script, /api\/library\/delete/);
  assert.match(script, /delete_workflow_unavailable/);
  assert.match(script, /not available on the repository’s default branch yet/);
  assert.match(script, /refresh=1/);
  assert.match(script, /Date\.now\(\) - libraryLoadedAt > 45_000/);
  assert.match(css, /\.library-header-actions \{ display: flex;/);
  assert.match(css, /\.library-delete-dialog::backdrop/);
});

test("Learning bank deletion closes confirmation on acceptance and keeps live status visible", async () => {
  const script = await read("app.js");
  assert.match(script, /libraryDeleteDialog\.close\(\);\s*showLibraryDeleteProgress\("Deletion accepted by GitHub Actions/);
  assert.match(script, /function showLibraryDeleteProgress\(message, actionsUrl = "", loading = false\)/);
  assert.match(script, /status\.state === "in_progress"\s*\? "GitHub is committing the permanent deletion/);
  assert.match(script, /repository may already have been updated/);
  assert.match(script, /attempt < 90/);
});

test("Learning bank presents linked video metadata, multi-keyword filters, and a traceability tab", async () => {
  const [html, script, css, worker, migration] = await Promise.all([
    read("index.html"), read("app.js"), read("styles.css"), read("worker/src/index.js"), read("worker/migrations/0005_library_trace.sql"),
  ]);
  assert.match(html, /id="library-keyword-options"/);
  assert.match(html, /class="thumbnail-heading">Thumbnail<\/th>/);
  assert.match(html, /img-src 'self' data: https:\/\/youtubesum-submit\.csibi-levente14\.workers\.dev https:\/\/img\.youtube\.com https:\/\/i\.ytimg\.com/);
  assert.match(html, /aria-label="Filter by keywords"/);
  assert.match(html, /styles\.css\?v=20261205-video-knowledge1/);
  assert.match(html, /id="library-trace-tab"[^>]*>Run reproducibility/);
  assert.match(html, /id="library-reproducibility"/);
  assert.match(script, /new Set\(\)/);
  assert.match(script, /selectedLibraryKeywords\.size/);
  assert.match(script, /Intl\.DisplayNames/);
  assert.match(script, /i\.ytimg\.com\/vi/);
  assert.match(script, /img\.youtube\.com\/vi/);
  assert.match(script, /\/api\/library\/thumbnail\//);
  assert.match(script, /safeChannelUrl\(item\.channel_url\)/);
  assert.match(script, /label === "Channel"/);
  assert.match(script, /library-thumbnail-unavailable/);
  assert.match(script, /thumbnailAttempt/);
  assert.match(script, /Videos must match every selected keyword/);
  assert.match(script, /exactTime\(value\)/);
  assert.match(css, /\.library-thumbnail/);
  assert.match(css, /justify-content: flex-end/);
  assert.match(css, /\.library-keyword-options-head/);
  assert.match(css, /\.library-keyword-options input\[type="checkbox"\][^{]*\{[^}]*flex: 0 0 14px/);
  assert.match(css, /\.library-trace-panel/);
  assert.match(worker, /reproducibility_json/);
  assert.match(migration, /ADD COLUMN channel_url TEXT/);
  assert.match(migration, /ADD COLUMN reproducibility_json TEXT NOT NULL DEFAULT '\{\}'/);
});

test("third dashboard tab exposes owner-only topic map and linked evidence", async () => {
  const [html,script,css]=await Promise.all([read("index.html"),read("app.js"),read("styles.css")]);
  assert.match(html,/id="library-tab"[\s\S]*id="knowledge-tab"[^>]*disabled[^>]*>Knowledge map/);
  assert.match(html,/id="knowledge-panel"[^>]*hidden/);
  assert.match(html,/id="knowledge-graph"/);
  assert.match(script,/\/api\/library\/knowledge/);
  assert.match(script,/view:"topics"/);
  assert.match(script,/entry\.evidence/);
  assert.match(script,/resetKnowledge\(\)/);
  assert.match(css,/\.knowledge-layout/);
});

test("topic briefing supports date range, duration, audio and private result download", async()=>{
 const [html,script]=await Promise.all([read("index.html"),read("app.js")]);
 for(const id of ["briefing-form","knowledge-start","knowledge-end","briefing-minutes","briefing-audio","briefing-submit","briefing-check"])assert.ok(html.includes('id="'+id+'"'));
 assert.match(script,/\/api\/library\/briefing/);
 assert.match(script,/result\.download_url/);
});

test("archived video details expose extracted knowledge as the third tab", async()=>{
 const [html,script]=await Promise.all([read("index.html"),read("app.js")]);
 assert.match(html,/id="library-knowledge-tab"[^>]*>Extracted knowledge/);
 assert.match(html,/id="library-knowledge-panel"[^>]*hidden/);
 assert.match(script,/renderVideoKnowledge\(item\.knowledge\)/);
});


test("dashboard exposes explicit Qwen CPU choice alongside Kaggle", async () => {
  const html = await read("index.html");
  assert.match(html, /<option value="qwen-kaggle">/);
  assert.match(html, /<option value="qwen-kaggle-batch">Qwen3-TTS · Kaggle native batching/);
  assert.match(html, /<option value="qwen-cpu">Qwen3-TTS · Local CPU/);
});
