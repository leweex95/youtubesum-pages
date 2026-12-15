import assert from "node:assert/strict";
import test from "node:test";
import { createHash, createPrivateKey, randomBytes, webcrypto } from "node:crypto";
import { gzipSync } from "node:zlib";
import worker, { canonicalizeYouTubeUrl, captionAvailability, createSessionToken, handleRequest, RequestDispatch } from "../src/index.js";

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const baseEnv = {
  PAGES_ORIGIN: "https://leweex95.github.io",
  ALLOWED_GITHUB_LOGIN: "leweex95",
  ALLOWED_GITHUB_USER_ID: "74991597",
  REPOSITORY_OWNER: "leweex95",
  REPOSITORY_NAME: "youtubesum",
  WORKFLOW_FILE: "summarize.yml",
  WORKFLOW_REF: "main",
  GITHUB_APP_ID: "12345",
  GITHUB_APP_INSTALLATION_ID: "67890",
  SESSION_SIGNING_SECRET: "test-session-signing-secret-32-bytes-minimum",
};

function memoryLibraryDb() {
  const videos = new Map();
  const keywords = new Map();
  const syncState = new Map();
  const pendingDeletes = new Map();
  return {
    seedVideo(id, record) { videos.set(id, record); },
    prepare(sql) {
      let values = [];
      return {
        sql,
        bind(...bound) { values = bound; this.values = values; return this; },
        async all() {
          if (sql === "SELECT video_id, archive_sha FROM summaries") {
            return { results: [...videos.entries()].map(([video_id, row]) => ({ video_id, archive_sha: row.archive_sha })) };
          }
          if (sql.startsWith("SELECT keywords_json FROM summaries WHERE video_id NOT IN")) {
            const excluded = new Set(values);
            return { results: [...videos.entries()].filter(([id]) => !excluded.has(id)).map(([, row]) => ({ keywords_json: row.keywords_json })) };
          }
          if (sql.includes("FROM library_keywords")) {
            return { results: [...keywords.values()].sort((a, b) => a.normalized.localeCompare(b.normalized)) };
          }
          if (sql.includes("AS entry_json")) {
            const [topic, , , , , , limit, offset] = values;
            const entries = [...videos.values()].flatMap(row => (JSON.parse(row.knowledge_json || "null")?.entries || []).filter(e => !topic || e.topics.some(t => t.toLowerCase().includes(topic.toLowerCase()))).map(e => ({title: row.title, video_url: row.video_url, entry_json: JSON.stringify(e)})));
            return {results: entries.slice(offset, offset + limit)};
          }
          if (sql.includes("AS source_video_id")) {
            const all=new Map([...videos.values()].flatMap(row=>(JSON.parse(row.knowledge_json||"null")?.entries||[]).map(e=>[e.id,{...e,title:row.title}])));
            return {results:[...videos.values()].flatMap(row=>JSON.parse(row.knowledge_json||"null")?.relations||[]).filter(r=>all.has(r.source)&&all.has(r.target)&&(all.get(r.source).video_id===values[0]||all.get(r.target).video_id===values[0])).map(r=>({...r,source_video_id:all.get(r.source).video_id,source_title:all.get(r.source).title,source_text:all.get(r.source).text,target_video_id:all.get(r.target).video_id,target_title:all.get(r.target).title,target_text:all.get(r.target).text}))};
          }
          if (sql.includes("AS relation_json")) {
            const payloads = [...videos.values()].map(row => JSON.parse(row.knowledge_json || "null"));
            const all = new Set(payloads.flatMap(p => (p?.entries || []).map(e => e.id)));
            const ids = new Set(JSON.parse(values[0]));
            return {results: payloads.flatMap(p => p?.relations || []).filter(r => all.has(r.source) && all.has(r.target) && (ids.has(r.source) || ids.has(r.target))).map(r => ({relation_json: JSON.stringify(r)}))};
          }
          if (sql.includes("FROM summaries")) {
            const [limit, offset] = values;
            const rows = [...videos.values()].sort((a, b) => b.summarized_at.localeCompare(a.summarized_at));
            return { results: rows.slice(offset, offset + limit).map(({ summaries_json, ...row }) => row) };
          }
          return { results: [] };
        },
        async first() {
          if (sql.includes("COUNT(*)")) return { total: videos.size };
          if (sql.includes("FROM library_sync_state")) return syncState.has(values[0]) ? {checked_at:syncState.get(values[0])} : null;
          if (sql.includes("FROM pending_library_deletions")) return pendingDeletes.has(values[0]) ? {video_ids_json:pendingDeletes.get(values[0])} : null;
          if (sql.includes("WHERE video_id =")) {
            const row = videos.get(values[0]);
            return row ? { ...row } : null;
          }
          return null;
        },
        async run() {
          if (sql.startsWith("INSERT INTO library_sync_state")) syncState.set(values[0], values[1]);
          else if (sql.startsWith("DELETE FROM summaries WHERE video_id =")) videos.delete(values[0]);
          else if (sql.startsWith("INSERT INTO pending_library_deletions")) pendingDeletes.set(values[0],values[1]);
          else if (sql.startsWith("DELETE FROM pending_library_deletions")) pendingDeletes.delete(values[0]);
          return { success:true };
        },
      };
    },
    async batch(statements) {
      for (const statement of statements) {
        const values = statement.values;
        if (statement.sql.startsWith("INSERT INTO summaries")) {
          videos.set(values[0], {
            video_id: values[0], title: values[1], video_url: values[2], summarized_at: values[3],
            output_language: values[4], summaries_json: values[5], keywords_json: values[6], updated_at: values[7],
            channel_name: values[8], video_language: values[9], upload_date: values[10], upload_datetime: values[11],
            duration_seconds: values[12], transcript_language: values[13], transcript_type: values[14],
            transcript_is_auto_translated: values[15], summary_formats_json: values[16], transcript: values[17],
            channel_url: values[18], reproducibility_json: values[19], archive_sha: values[20], knowledge_json: values[21],
          });
        } else if (statement.sql.startsWith("INSERT OR IGNORE INTO library_keywords")) {
          if (!keywords.has(values[0])) keywords.set(values[0], { normalized: values[0], keyword: values[1] });
        } else if (statement.sql.startsWith("DELETE FROM summaries WHERE video_id IN")) {
          for (const id of values) videos.delete(id);
        } else if (statement.sql === "DELETE FROM library_keywords") {
          keywords.clear();
        }
      }
      return [];
    },
  };
}

test("canonicalizes supported one-video URLs and strips query parameters", () => {
  assert.equal(
    canonicalizeYouTubeUrl("https://www.youtube.com/watch?v=jNQXAC9IVRw&feature=share"),
    "https://www.youtube.com/watch?v=jNQXAC9IVRw",
  );
  assert.equal(
    canonicalizeYouTubeUrl("https://youtu.be/jNQXAC9IVRw?si=tracking-value"),
    "https://www.youtube.com/watch?v=jNQXAC9IVRw",
  );
  assert.equal(
    canonicalizeYouTubeUrl("https://youtube.com/shorts/jNQXAC9IVRw"),
    "https://www.youtube.com/watch?v=jNQXAC9IVRw",
  );
});

test("rejects non-YouTube hosts, playlists, malformed IDs, and credential-bearing URLs", () => {
  for (const value of [
    "https://youtube.com.evil.example/watch?v=jNQXAC9IVRw",
    "https://www.youtube.com/watch?v=jNQXAC9IVRw&list=PL123",
    "https://www.youtube.com/watch?v=short",
    "https://user:password@youtu.be/jNQXAC9IVRw",
    "file:///C:/private.txt",
  ]) {
    assert.throws(() => canonicalizeYouTubeUrl(value));
  }
});

test("health is public but returns no configuration details", async () => {
  const response = await handleRequest(new Request("https://bridge.workers.dev/health"), baseEnv);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, revision: "native-sdpa-v1" });
});

test("private prompt catalogue and request status require an approved origin and bearer token", async () => {
  const prompts = await handleRequest(new Request("https://bridge.workers.dev/api/prompts", {
    headers: { Origin: baseEnv.PAGES_ORIGIN },
  }), baseEnv);
  assert.equal(prompts.status, 401);

  const status = await handleRequest(new Request(
    "https://bridge.workers.dev/api/status/0123456789abcdef0123456789abcdef",
    { headers: { Origin: baseEnv.PAGES_ORIGIN } },
  ), baseEnv);
  assert.equal(status.status, 401);

  const wrongOrigin = await handleRequest(new Request("https://bridge.workers.dev/api/prompts", {
    headers: { Origin: "https://attacker.example", Authorization: "Bearer invalid" },
  }), baseEnv);
  assert.equal(wrongOrigin.status, 401);

  const privateLibrary = await handleRequest(new Request("https://bridge.workers.dev/api/library", {
    headers: { Origin: baseEnv.PAGES_ORIGIN },
  }), { ...baseEnv, SUMMARY_DB: memoryLibraryDb() });
  assert.equal(privateLibrary.status, 401);
});

test("CORS preflight permits only the Pages origin and dispatch headers", async () => {
  const approved = await handleRequest(new Request("https://bridge.workers.dev/api/dispatch", {
    method: "OPTIONS",
    headers: {
      Origin: baseEnv.PAGES_ORIGIN,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  }), baseEnv);
  assert.equal(approved.status, 204);
  assert.equal(approved.headers.get("Access-Control-Allow-Origin"), baseEnv.PAGES_ORIGIN);
  assert.equal(approved.headers.get("Access-Control-Allow-Credentials"), null);

  const statusOptions = await handleRequest(new Request("https://bridge.workers.dev/api/status/0123456789abcdef0123456789abcdef", {
    method: "OPTIONS",
    headers: {
      Origin: baseEnv.PAGES_ORIGIN,
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "authorization",
    },
  }), baseEnv);
  assert.equal(statusOptions.status, 204);

  const cancelOptions = await handleRequest(new Request("https://bridge.workers.dev/api/cancel/0123456789abcdef0123456789abcdef", {
    method: "OPTIONS",
    headers: {
      Origin: baseEnv.PAGES_ORIGIN,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  }), baseEnv);
  assert.equal(cancelOptions.status, 204);

  const libraryOptions = await handleRequest(new Request("https://bridge.workers.dev/api/library/keywords", {
    method: "OPTIONS",
    headers: {
      Origin: baseEnv.PAGES_ORIGIN,
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "authorization",
    },
  }), baseEnv);
  assert.equal(libraryOptions.status, 204);

  const libraryDeleteStatusOptions = await handleRequest(new Request("https://bridge.workers.dev/api/library/delete/0123456789abcdef0123456789abcdef", {
    method:"OPTIONS",
    headers:{Origin:baseEnv.PAGES_ORIGIN,"Access-Control-Request-Method":"GET","Access-Control-Request-Headers":"authorization"},
  }),baseEnv);
  assert.equal(libraryDeleteStatusOptions.status,204);

  const denied = await handleRequest(new Request("https://bridge.workers.dev/api/dispatch", {
    method: "OPTIONS",
    headers: {
      Origin: "https://attacker.example",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  }), baseEnv);
  assert.equal(denied.status, 403);
});

test("OAuth start uses a random state cookie and the Worker's fixed callback", async () => {
  const env = { ...baseEnv, GITHUB_APP_CLIENT_ID: "public-client-id" };
  const response = await handleRequest(new Request("https://bridge.workers.dev/auth/start"), env);
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get("Location"));
  assert.equal(location.origin, "https://github.com");
  assert.equal(location.pathname, "/login/oauth/authorize");
  assert.equal(location.searchParams.get("client_id"), "public-client-id");
  assert.equal(location.searchParams.get("redirect_uri"), "https://bridge.workers.dev/auth/callback");
  assert.ok(location.searchParams.get("state"));
  assert.match(response.headers.get("Set-Cookie"), /Secure; HttpOnly; SameSite=Lax/);
});

test("OAuth callback accepts only the configured owner and returns no GitHub access token", async () => {
  const env = {
    ...baseEnv,
    GITHUB_APP_CLIENT_ID: "public-client-id",
    GITHUB_APP_CLIENT_SECRET: "test-oauth-client-secret",
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    if (String(input) === "https://github.com/login/oauth/access_token") {
      assert.equal(JSON.parse(init.body).client_secret, env.GITHUB_APP_CLIENT_SECRET);
      return Response.json({ access_token: "temporary-github-user-token" });
    }
    if (String(input) === "https://api.github.com/user") {
      assert.equal(init.headers.Authorization, "Bearer temporary-github-user-token");
      return Response.json({ id: 74991597, login: "leweex95" });
    }
    throw new Error("unexpected upstream request");
  };

  try {
    const start = await handleRequest(new Request("https://bridge.workers.dev/auth/start"), env);
    const state = new URL(start.headers.get("Location")).searchParams.get("state");
    const stateCookie = start.headers.get("Set-Cookie").split(";")[0];
    const callback = await handleRequest(new Request(
      `https://bridge.workers.dev/auth/callback?code=one-time-code&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: stateCookie } },
    ), env);
    const html = await callback.text();
    assert.equal(callback.status, 200);
    assert.match(html, /youtubesum-auth/);
    assert.match(html, /"ok":true/);
    assert.doesNotMatch(html, /temporary-github-user-token/);
    assert.match(callback.headers.get("Set-Cookie"), /Max-Age=0/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OAuth callback rejects a different GitHub account", async () => {
  const env = {
    ...baseEnv,
    GITHUB_APP_CLIENT_ID: "public-client-id",
    GITHUB_APP_CLIENT_SECRET: "test-oauth-client-secret",
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (String(input) === "https://github.com/login/oauth/access_token") {
      return Response.json({ access_token: "temporary-github-user-token" });
    }
    if (String(input) === "https://api.github.com/user") {
      return Response.json({ id: 123, login: "not-the-owner" });
    }
    throw new Error("unexpected upstream request");
  };

  try {
    const start = await handleRequest(new Request("https://bridge.workers.dev/auth/start"), env);
    const state = new URL(start.headers.get("Location")).searchParams.get("state");
    const callback = await handleRequest(new Request(
      `https://bridge.workers.dev/auth/callback?code=one-time-code&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: start.headers.get("Set-Cookie").split(";")[0] } },
    ), env);
    const html = await callback.text();
    assert.match(html, /account_not_allowed/);
    assert.doesNotMatch(html, /temporary-github-user-token/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("dispatch requires the exact Pages origin and a signed owner session", async () => {
  const wrongOrigin = new Request("https://bridge.workers.dev/api/dispatch", {
    method: "POST",
    headers: { Origin: "https://attacker.example", "Content-Type": "application/json" },
    body: JSON.stringify({ youtube_url: "https://youtu.be/jNQXAC9IVRw" }),
  });
  const deniedOrigin = await handleRequest(wrongOrigin, baseEnv);
  assert.equal(deniedOrigin.status, 403);

  const noSession = new Request("https://bridge.workers.dev/api/dispatch", {
    method: "POST",
    headers: { Origin: baseEnv.PAGES_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ youtube_url: "https://youtu.be/jNQXAC9IVRw" }),
  });
  const deniedSession = await handleRequest(noSession, baseEnv);
  assert.equal(deniedSession.status, 401);

  const otherOwner = await createSessionToken("someone-else", "123", baseEnv);
  const deniedAccount = await handleRequest(new Request("https://bridge.workers.dev/api/dispatch", {
    method: "POST",
    headers: {
      Origin: baseEnv.PAGES_ORIGIN,
      Authorization: `Bearer ${otherOwner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ youtube_url: "https://youtu.be/jNQXAC9IVRw" }),
  }), baseEnv);
  assert.equal(deniedAccount.status, 401);

  const expired = await createSessionToken("leweex95", "74991597", baseEnv, Date.now() - 11 * 60 * 1000);
  const deniedExpired = await handleRequest(new Request("https://bridge.workers.dev/api/dispatch", {
    method: "POST",
    headers: {
      Origin: baseEnv.PAGES_ORIGIN,
      Authorization: `Bearer ${expired.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ youtube_url: "https://youtu.be/jNQXAC9IVRw" }),
  }), baseEnv);
  assert.equal(deniedExpired.status, 401);
});

test("deployed placeholder Worker refuses dispatch until secrets are configured", async () => {
  const env = {
    ...baseEnv,
    GITHUB_APP_ID: "CONFIGURE_ME",
    GITHUB_APP_INSTALLATION_ID: "CONFIGURE_ME",
    GITHUB_APP_PRIVATE_KEY: "",
  };
  const session = await createSessionToken("leweex95", "74991597", env);
  const response = await handleRequest(new Request("https://bridge.workers.dev/api/dispatch", {
    method: "POST",
    headers: {
      Origin: env.PAGES_ORIGIN,
      Authorization: `Bearer ${session.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ youtube_url: "https://youtu.be/jNQXAC9IVRw" }),
  }), env);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "bridge_not_configured" });
});

test("owner dispatch rejects unsupported modes, formats, and prompt overrides", async () => {
  const env = { ...baseEnv, GITHUB_APP_PRIVATE_KEY: "not-used-by-invalid-request" };
  const session = await createSessionToken("leweex95", "74991597", env);
  for (const body of [
    { youtube_url: "https://youtu.be/jNQXAC9IVRw", request_id: "0123456789abcdef0123456789abcdef", mode: "untrusted" },
    { youtube_url: "https://youtu.be/jNQXAC9IVRw", request_id: "0123456789abcdef0123456789abcdef", output_language: "hu" },
    { youtube_url: "https://youtu.be/jNQXAC9IVRw", request_id: "0123456789abcdef0123456789abcdef", stt_engine: "kaggle-untrusted" },
    { youtube_url: "https://youtu.be/jNQXAC9IVRw", request_id: "0123456789abcdef0123456789abcdef", formats: ["concise", "detailed"] },
    { youtube_url: "https://youtu.be/jNQXAC9IVRw", request_id: "0123456789abcdef0123456789abcdef", prompt_overrides: { concise: "missing placeholders" } },
  ]) {
    const response = await handleRequest(new Request("https://bridge.workers.dev/api/dispatch", {
      method: "POST",
      headers: {
        Origin: env.PAGES_ORIGIN,
        Authorization: `Bearer ${session.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }), env);
    assert.equal(response.status, 400);
  }
});

async function verifyDispatch(dispatchStatus, ttsEngine = "edge") {
  const generated = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", generated.privateKey));
  const der = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })
    .export({ format: "pem", type: "pkcs1" });
  const records = new Map();
  const storage = {
    get: (key) => records.get(key),
    put: (key, value) => records.set(key, value),
    setAlarm: () => {},
    deleteAll: () => records.clear(),
    transaction: (callback) => callback(storage),
  };
  const dispatchRecord = new RequestDispatch({ storage });
  const env = {
    ...baseEnv,
    GITHUB_APP_PRIVATE_KEY: der.toString(),
    REQUEST_DISPATCH: {
      idFromName: (id) => id,
      get: () => ({ fetch: (url, init) => dispatchRecord.fetch(new Request(url, init)) }),
    },

    SUMMARY_DB: memoryLibraryDb(),
  };
  const session = await createSessionToken("leweex95", "74991597", env);
  const calls = [];
  const commitStatuses = [];
  const sha = "a".repeat(40);
  const runRecord = {
    id: 123,
    display_title: "YouTube summary request 0123456789abcdef0123456789abcdef",
    head_sha: sha,
    status: "in_progress",
    updated_at: "2026-11-18T12:00:00Z",
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/app/installations/67890/access_tokens")) {
      return Response.json({ token: "temporary-installation-token" }, { status: 201 });
    }
    if (url.endsWith("/actions/workflows/publish-public-site.yml/dispatches")) return new Response(null, { status: 204 });
    if (url.endsWith("/actions/workflows/summarize.yml/dispatches")) {
      return dispatchStatus === 200
        ? Response.json({ workflow_run_id: 123 })
        : new Response(null, { status: 204 });
    }
    if (url.endsWith("/actions/runs/123/cancel")) return new Response(null, { status: 202 });
    if (url.includes("/contents/prompts/")) {
      return Response.json({
        encoding: "base64",
        content: Buffer.from("Template {transcript} {output_language}").toString("base64"),
      });
    }
    if (url.includes("/contents/learning-bank?ref=main")) return Response.json([]);
    if (url.endsWith("/actions/runs/123")) return Response.json(runRecord);
    if (url.includes("/actions/workflows/summarize.yml/runs?")) return Response.json({ workflow_runs: [runRecord] });
    if (url.endsWith(`/statuses/${sha}`) || url.includes(`/commits/${sha}/statuses`)) {
      if (init.method === "POST") {
        const status = JSON.parse(init.body);
        commitStatuses.unshift({ ...status, updated_at: "2026-11-18T12:01:00Z" });
        return Response.json(status, { status: 201 });
      }
      return Response.json(commitStatuses);
    }
    throw new Error("unexpected upstream request");
  };

  try {
    const unauthorized = await handleRequest(new Request("https://bridge.workers.dev/api/redeploy", {
      method: "POST", headers: { Origin: env.PAGES_ORIGIN },
    }), env);
    assert.equal(unauthorized.status, 401);
    assert.equal(calls.length, 0);
    const publish = await handleRequest(new Request("https://bridge.workers.dev/api/redeploy", {
      method: "POST", headers: { Origin: env.PAGES_ORIGIN, Authorization: `Bearer ${session.token}` },
    }), env);
    assert.equal(publish.status, 202);
    assert.match(calls[1].url, /publish-public-site\.yml\/dispatches$/);
    assert.deepEqual(JSON.parse(calls[1].init.body), { ref: "main", inputs: { dry_run: "false" } });
    calls.length = 0;
    const request = new Request("https://bridge.workers.dev/api/dispatch", {
      method: "POST",
      headers: {
        Origin: env.PAGES_ORIGIN,
        Authorization: `Bearer ${session.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        youtube_url: "https://youtu.be/jNQXAC9IVRw?si=private-tracker",
        request_id: "0123456789abcdef0123456789abcdef",
        mode: "chunked",
        output_language: "es",
        tts_engine: ttsEngine,
        stt_engine: "kaggle-large-v3-turbo",
        formats: ["concise"],
        prompt_overrides: { concise: "Summary in {output_language}: {transcript}" },
      }),
    });
    const retry = request.clone();
    const response = await handleRequest(request, env);
    assert.equal(response.status, 202);
    const result = await response.json();
    assert.deepEqual({ ok: result.ok, request_id: result.request_id, actions_url: result.actions_url }, {
      ok: true,
      request_id: "0123456789abcdef0123456789abcdef",
      actions_url: "https://github.com/leweex95/youtubesum/actions/workflows/summarize.yml",
    });
    assert.match(result.status_token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.match(result.cancel_token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.equal(calls.length, 2);
    assert.match(calls[0].url, /\/app\/installations\/67890\/access_tokens$/);
    assert.match(calls[1].url, /\/repos\/leweex95\/youtubesum\/actions\/workflows\/summarize\.yml\/dispatches$/);
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      repositories: ["youtubesum"],
      permissions: { actions: "write" },
    });
    const dispatch = JSON.parse(calls[1].init.body);
    assert.equal(dispatch.ref, "main");
    assert.equal(dispatch.inputs.youtube_url, "https://www.youtube.com/watch?v=jNQXAC9IVRw");
    assert.equal(dispatch.inputs.request_id, "0123456789abcdef0123456789abcdef");
    assert.match(dispatch.inputs.status_token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.equal(dispatch.inputs.summary_mode, "chunked");
    assert.equal(dispatch.inputs.output_language, "es");
    assert.equal(dispatch.inputs.speech_engines, `${ttsEngine}:kaggle-large-v3-turbo`);
    assert.deepEqual(JSON.parse(dispatch.inputs.existing_keywords), []);
    assert.equal(Object.hasOwn(result, "archive_token"), false);
    assert.equal(Object.hasOwn(dispatch.inputs, "archive_token"), false);
    assert.equal(dispatch.inputs.summary_formats, "concise");
    assert.deepEqual(JSON.parse(dispatch.inputs.prompt_overrides), {
      concise: "Summary in {output_language}: {transcript}",
    });

    const privateList = await handleRequest(new Request("https://bridge.workers.dev/api/library", {
      headers: { Origin: env.PAGES_ORIGIN, Authorization: `Bearer ${session.token}` },
    }), env);
    assert.equal(privateList.status, 200);
    assert.equal((await privateList.json()).total, 0);

    const privateVideo = await handleRequest(new Request("https://bridge.workers.dev/api/library/video/jNQXAC9IVRw", {
      headers: { Origin: env.PAGES_ORIGIN, Authorization: `Bearer ${session.token}` },
    }), env);
    assert.equal(privateVideo.status, 404);

    const privateKeywords = await handleRequest(new Request("https://bridge.workers.dev/api/library/keywords", {
      headers: { Origin: env.PAGES_ORIGIN, Authorization: `Bearer ${session.token}` },
    }), env);
    assert.equal(privateKeywords.status, 200);
    assert.deepEqual((await privateKeywords.json()).keywords, []);

    const cancelResponse = await handleRequest(new Request(
      "https://bridge.workers.dev/api/cancel/0123456789abcdef0123456789abcdef",
      {
        method: "POST",
        headers: {
          Origin: env.PAGES_ORIGIN,
          Authorization: `Bearer ${result.cancel_token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
    ), env);
    assert.equal(cancelResponse.status, 202);
    assert.deepEqual(await cancelResponse.json(), { ok: true, state: "cancelling" });
    assert.ok(calls.some(({ url, init }) => url.endsWith("/actions/runs/123/cancel") && init.method === "POST"));

    const wrongRequestCancel = await handleRequest(new Request(
      "https://bridge.workers.dev/api/cancel/ffffffffffffffffffffffffffffffff",
      {
        method: "POST",
        headers: {
          Origin: env.PAGES_ORIGIN,
          Authorization: `Bearer ${result.cancel_token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
    ), env);
    assert.equal(wrongRequestCancel.status, 401);

    const progress = await handleRequest(new Request("https://bridge.workers.dev/api/progress", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${dispatch.inputs.status_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        request_id: "0123456789abcdef0123456789abcdef",
        run_id: "123",
        state: "summary_ready",
      }),
    }), env);
    assert.equal(progress.status, 202);
    assert.deepEqual(commitStatuses[0], {
      state: "pending",
      context: "youtubesum/request/0123456789abcdef0123456789abcdef",
      description: "Summary generated",
      target_url: "https://github.com/leweex95/youtubesum/actions/workflows/summarize.yml",
      updated_at: "2026-11-18T12:01:00Z",
    });

    const status = await handleRequest(new Request(
      "https://bridge.workers.dev/api/status/0123456789abcdef0123456789abcdef",
      { headers: { Origin: env.PAGES_ORIGIN, Authorization: `Bearer ${result.status_token}` } },
    ), env);
    const statusResult = await status.json();
    assert.equal(status.status, 200);
    assert.equal(statusResult.state, "running");
    assert.equal(statusResult.message, "Summary generated");

    const summarizerFailure = await handleRequest(new Request("https://bridge.workers.dev/api/progress", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${dispatch.inputs.status_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        request_id: "0123456789abcdef0123456789abcdef",
        run_id: "123",
        state: "summarizer_failed",
      }),
    }), env);
    assert.equal(summarizerFailure.status, 202);
    assert.equal(commitStatuses[0].state, "failure");
    assert.equal(commitStatuses[0].description, "Summarizer produced no result report. Open this run’s Actions step for sanitized CLI diagnostics.");

    const recovered = await handleRequest(new Request(
      `https://bridge.workers.dev/api/request/${result.request_id}`,
      { headers: { Origin: env.PAGES_ORIGIN, Authorization: `Bearer ${session.token}` } },
    ), env);
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).request_id, result.request_id);
    const replay = await handleRequest(retry, env);
    assert.equal(replay.status, 202);
    assert.equal(calls.filter(({ url }) => url.endsWith("/dispatches")).length, 1);

    assert.deepEqual(statusResult.events.map((event) => event.message), ["Summary generated"]);

    runRecord.status = "completed";
    runRecord.conclusion = "cancelled";
    const cancelledStatus = await handleRequest(new Request(
      "https://bridge.workers.dev/api/status/0123456789abcdef0123456789abcdef",
      { headers: { Origin: env.PAGES_ORIGIN, Authorization: `Bearer ${result.status_token}` } },
    ), env);
    const cancelledResult = await cancelledStatus.json();
    assert.equal(cancelledResult.state, "cancelled");
    assert.equal(cancelledResult.message, "The request was cancelled.");

    const catalogResponse = await handleRequest(new Request("https://bridge.workers.dev/api/prompts", {
      headers: { Origin: env.PAGES_ORIGIN, Authorization: `Bearer ${session.token}` },
    }), env);
    const catalog = await catalogResponse.json();
    assert.equal(catalogResponse.status, 200);
    assert.equal(Object.keys(catalog.prompts).length, 7);
    assert.equal(catalog.prompts["system:final_synthesis.md"], "Template {transcript} {output_language}");
    const tokenPermissions = calls
      .filter((call) => call.url.endsWith("/access_tokens"))
      .map((call) => JSON.parse(call.init.body).permissions);
    assert.deepEqual(tokenPermissions, [
      { actions: "write" },
      { contents: "read" },
      { actions: "write" },
      { actions: "read", statuses: "write" },
      { actions: "read", statuses: "read" },
      { actions: "read", statuses: "write" },
      { actions: "read", statuses: "read" },
      { contents: "read" },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

for (const status of [200, 204]) {
  test(`owner dispatch accepts GitHub HTTP ${status} with a narrowly scoped installation token`, () => verifyDispatch(status));
}

test("owner dispatch accepts explicit local Qwen CPU without substituting a provider", () => verifyDispatch(204, "qwen-cpu"));
test("owner dispatch preserves explicit native SDPA batch provider", () => verifyDispatch(204, "qwen-kaggle-batch"));

test("caption probe distinguishes tracks, a playable video without tracks, and unknown", () => {
  const videoId = "jNQXAC9IVRw";
  const player = {
    videoDetails: { videoId, title: 'A quoted "brace }" title' },
    playabilityStatus: { status: "OK" },
    streamingData: { formats: [{}] },
  };
  const page = (data) => `<script>var ytInitialPlayerResponse = ${JSON.stringify(data)};</script>`;
  const withTracks = (captionTracks) => ({
    ...player, captions: { playerCaptionsTracklistRenderer: { captionTracks } },
  });
  const baseUrl = "https://youtube.com/captions";
  assert.equal(captionAvailability(page(withTracks([{ baseUrl }])), videoId), "available");
  assert.equal(captionAvailability(page(withTracks([{ baseUrl, kind: "asr" }])), videoId), "available");
  assert.equal(captionAvailability(page(withTracks([{ kind: "asr" }])), videoId), "available");
  assert.equal(captionAvailability(page(withTracks([])), videoId), "unavailable");
  assert.equal(captionAvailability(page(player), videoId), "unavailable");
  assert.equal(captionAvailability(page({ ...player, streamingData: undefined }), videoId), "unknown");
  assert.equal(captionAvailability(page({ ...player, playabilityStatus: { status: "LOGIN_REQUIRED" } }), videoId), "unknown");
  assert.equal(captionAvailability(page(player), "dQw4w9WgXcQ"), "unknown");
  assert.equal(captionAvailability("<p>Consent required</p>", videoId), "unknown");
});

test("caption tracks are available even if a player omits their optional base URL", async () => {
  const session = await createSessionToken("leweex95", "74991597", baseEnv);
  const videoId = "jNQXAC9IVRw";
  const request = new Request("https://bridge.workers.dev/api/captions", {
    method: "POST",
    headers: { Origin: baseEnv.PAGES_ORIGIN, Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ video_id: videoId }),
  });
  const player = {
    videoDetails: { videoId }, playabilityStatus: { status: "OK" }, streamingData: { formats: [{}] },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: "en", kind: "asr" }] } },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(`<script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script>`);
  try {
    const response = await handleRequest(request, baseEnv);
    assert.deepEqual(await response.json(), { ok: true, availability: "available" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("caption lookup requires an owner session and only returns availability", async () => {
  const session = await createSessionToken("leweex95", "74991597", baseEnv);
  const videoId = "jNQXAC9IVRw";
  const request = (token, video_id) => new Request("https://bridge.workers.dev/api/captions", {
    method: "POST",
    headers: { Origin: baseEnv.PAGES_ORIGIN, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ video_id }),
  });
  assert.equal((await handleRequest(request("invalid", videoId), baseEnv)).status, 401);
  assert.equal((await handleRequest(request(session.token, "http://example.test/"), baseEnv)).status, 400);
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response("Consent required");
  };
  try {
    const response = await handleRequest(request(session.token, videoId), baseEnv);
    assert.deepEqual(await response.json(), { ok: true, availability: "blocked", reason: "consent_required" });
    assert.deepEqual(calls, [
      `https://www.youtube.com/watch?v=${videoId}&hl=en`,
      `https://www.youtube.com/embed/${videoId}?hl=en`,
      `https://m.youtube.com/watch?v=${videoId}&hl=en`,
      `https://www.youtube-nocookie.com/embed/${videoId}?hl=en`,
      `https://www.youtube.com/api/timedtext?type=list&v=${videoId}`,
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("caption lookup uses the Innertube player API when public pages omit player data", async () => {
  const session = await createSessionToken("leweex95", "74991597", baseEnv);
  const videoId = "jNQXAC9IVRw";
  const request = new Request("https://bridge.workers.dev/api/captions", {
    method: "POST",
    headers: { Origin: baseEnv.PAGES_ORIGIN, Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ video_id: videoId }),
  });
  const playerPage = '<script>ytcfg.set({"INNERTUBE_API_KEY":"test-key","INNERTUBE_CLIENT_VERSION":"2.20261203.01.00"});</script>';
  const player = {
    videoDetails: { videoId }, playabilityStatus: { status: "OK" }, streamingData: { formats: [{}] },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: "https://youtube.com/captions" }] } },
  };
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.includes("youtubei/v1/player")) {
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(init.body).videoId, videoId);
      return Response.json(player);
    }
    return new Response(playerPage);
  };
  try {
    const response = await handleRequest(request, baseEnv);
    assert.deepEqual(await response.json(), { ok: true, availability: "available" });
    assert.ok(calls.some(({ url }) => url.includes("youtubei/v1/player?key=test-key")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const [status, reason, body] of [
  [401, "http_401", "Authentication required"],
  [403, "http_403", "Forbidden"],
  [429, "http_429", "Too many requests"],
  [200, "access_denied", "Access denied. Your request was blocked."],
]) {
  test(`caption lookup reports YouTube block ${reason} separately`, async () => {
    const session = await createSessionToken("leweex95", "74991597", baseEnv);
    const videoId = "jNQXAC9IVRw";
    const request = new Request("https://bridge.workers.dev/api/captions", {
      method: "POST",
      headers: { Origin: baseEnv.PAGES_ORIGIN, Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ video_id: videoId }),
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(body, { status });
    try {
      const response = await handleRequest(request, baseEnv);
      assert.deepEqual(await response.json(), { ok: true, availability: "blocked", reason });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test("caption lookup falls back to embed player metadata when the watch page is inconclusive", async () => {
  const session = await createSessionToken("leweex95", "74991597", baseEnv);
  const videoId = "jNQXAC9IVRw";
  const request = new Request("https://bridge.workers.dev/api/captions", {
    method: "POST",
    headers: { Origin: baseEnv.PAGES_ORIGIN, Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ video_id: videoId }),
  });
  const player = {
    videoDetails: { videoId }, playabilityStatus: { status: "OK" },
    streamingData: { formats: [{}] },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: "https://youtube.com/captions" }] } },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).includes("/embed/")
    ? new Response(`<script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script>`)
    : new Response("Consent required");
  try {
    const response = await handleRequest(request, baseEnv);
    assert.deepEqual(await response.json(), { ok: true, availability: "available" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("runner status reads GitHub inventory immediately and distinguishes idle, busy, offline, and permission errors", async () => {
  const generated = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", generated.privateKey));
  const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" }).export({ format: "pem", type: "pkcs1" }).toString();
  const env = { ...baseEnv, GITHUB_APP_PRIVATE_KEY: privateKey };
  const session = await createSessionToken("leweex95", "74991597", env);
  const headers = { Origin: env.PAGES_ORIGIN, Authorization: `Bearer ${session.token}` };
  const statusRequest = () => new Request("https://bridge.workers.dev/api/runner-status", { method:"POST", headers });
  const originalFetch = globalThis.fetch;
  const calls = [];
  let runnerInventory = [{status:"online",busy:false,labels:[{name:"self-hosted"},{name:"youtube-summarizer"}]}];
  try {
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/app/installations/67890/access_tokens")) {
        const permissions = JSON.parse(init.body).permissions;
        assert.equal(permissions.actions,"read");
        assert.equal(permissions.administration,"read");
        return Response.json({ token: "temporary-installation-token" }, { status: 201 });
      }
      if (url.endsWith("/actions/runners?per_page=100")) {
        return Response.json({runners:runnerInventory});
      }
      throw new Error(`Unexpected GitHub request: ${url}`);
    };
    let response = await handleRequest(statusRequest(), env);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).state,"online");
    runnerInventory = [{status:"online",busy:true,labels:[{name:"youtube-summarizer"}]}];
    response = await handleRequest(statusRequest(), env);
    assert.equal((await response.json()).state,"busy");
    runnerInventory = [{status:"offline",busy:false,labels:[{name:"youtube-summarizer"}]}];
    response = await handleRequest(statusRequest(), env);
    assert.equal((await response.json()).state,"offline");
    assert.equal(calls.some(({url}) => url.endsWith("/actions/runners?per_page=100")),true);
    globalThis.fetch = async (input) => String(input).endsWith("/actions/runners?per_page=100") ? new Response("{}",{status:403}) : Response.json({token:"temporary-installation-token"},{status:201});
    response = await handleRequest(statusRequest(), env);
    assert.equal(response.status,403);
    assert.equal((await response.json()).error,"runner_permission_missing");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("prompt persistence and resend require the owner and reject malformed changes", async () => {
  const session = await createSessionToken("leweex95", "74991597", baseEnv);
  for (const [path, body] of [
    ["/api/prompts", {name:"../secrets",text:"unsafe"}],
    ["/api/prompts", {name:"concise",text:"missing placeholders"}],
    ["/api/library/resend", {video_ids:["../../secrets"]}],
    ["/api/library/resend", {video_ids:[]}],
    ["/api/library/delete", {video_ids:["../../secrets"]}],
    ["/api/library/delete", {video_ids:[]}],
  ]) {
    const request = token => new Request(`https://bridge.workers.dev${path}`, {method:"POST",headers:{Origin:baseEnv.PAGES_ORIGIN,"Content-Type":"application/json",...(token ? {Authorization:`Bearer ${token}`} : {})},body:JSON.stringify(body)});
    assert.equal((await handleRequest(request(),baseEnv)).status,401);
    assert.equal((await handleRequest(request(session.token),baseEnv)).status,400);
  }
});

test("Learning bank imports legacy private GitHub archives before listing D1", async () => {
  const generated = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", generated.privateKey));
  const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" }).export({ format: "pem", type: "pkcs1" }).toString();
  const db = memoryLibraryDb();
  db.seedVideo("jNQXAC9IVRw",{video_id:"jNQXAC9IVRw",keywords_json:'["obsolete"]'});
  const env = { ...baseEnv, GITHUB_APP_PRIVATE_KEY: privateKey, SUMMARY_DB: db };
  const archive = {
    title: "Archived video",
    video_id: "H-XChPzuhX4",
    output_language: "hu",
    keywords: ["history"],
    channel: "Archive channel",
    channel_url: "https://www.youtube.com/@archive-channel",
    video_language: "hu",
    upload_date: "2024-01-02",
    upload_datetime: "2024-01-02T03:04:05Z",
    duration_seconds: 300,
    transcript_language: "hu",
    transcript_type: "manual",
    transcript_is_auto_translated: false,
    summary_formats: ["concise"],
    transcript: "Full transcript text.",
    summarized_at: "2026-12-03T20:00:00Z",
    summaries: { concise: "Archived summary." },
    reproducibility: { request: { stt_engine: "kaggle-small" }, kaggle: { run_url: "https://www.kaggle.com/code/demo/run/123" }, cost: { kaggle_usd: 0 } },
    audio_opus: { concise: "YXVkaW8=" },
  };
  archive.knowledge = {schema_version: 1, fingerprint: "a".repeat(64), entries: [{id:"b".repeat(64), video_id:archive.video_id, summary_format:"concise", source_hash:"c".repeat(64), kind:"claim", text:"Archived summary.", topics:["history"], evidence:"Archived summary."}], relations:[]};
  let archiveSha = "a".repeat(40);
  let compressed = gzipSync(JSON.stringify(archive)).toString("base64");
  let largeBlob = null;
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/app/installations/67890/access_tokens")) {
      assert.deepEqual(JSON.parse(init.body).permissions, { contents: "read" });
      return Response.json({ token: "temporary-installation-token" }, { status: 201 });
    }
    if (url.includes("/contents/learning-bank?ref=main")) return Response.json([
      { type: "file", name: "H-XChPzuhX4.json.gz", sha: archiveSha, ...(largeBlob ? {size:largeBlob.length} : {}) },
      { type: "file", name: "README.md" },
      { type: "dir", name: "nested.json.gz" },
    ]);
    if (url.includes("/contents/learning-bank/H-XChPzuhX4.json.gz?ref=main")) {
      assert.equal(init.headers.Accept, "application/vnd.github.object+json");
      return largeBlob ? Response.json({encoding:"none", content:"", sha:archiveSha, size:largeBlob.length})
        : Response.json({ encoding: "base64", content: compressed });
    }
    if (largeBlob && url.endsWith("/git/blobs/" + archiveSha)) {
      assert.equal(init.headers.Accept, "application/vnd.github.raw+json");
      return new Response(largeBlob);
    }
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
  try {
    const session = await createSessionToken("leweex95", "74991597", env);
    const libraryResponse = await handleRequest(new Request("https://bridge.workers.dev/api/library", {
      headers: { Origin: env.PAGES_ORIGIN, Authorization: `Bearer ${session.token}` },
    }), env);
    assert.equal(libraryResponse.status, 200);
    const result = await libraryResponse.json();
    assert.equal(result.total, 1);
    assert.equal(result.items[0].video_id, "H-XChPzuhX4");
    assert.equal(result.items[0].title, "Archived video");
    assert.equal(result.items[0].channel, "Archive channel");
    assert.equal(result.items[0].channel_url, "https://www.youtube.com/@archive-channel");
    assert.equal(result.items[0].video_language, "hu");
    assert.equal(result.items[0].upload_datetime, "2024-01-02T03:04:05Z");
    assert.equal(await db.prepare("SELECT video_id FROM summaries WHERE video_id = ?").bind("jNQXAC9IVRw").first(),null);
    const detailResponse = await handleRequest(new Request("https://bridge.workers.dev/api/library/video/H-XChPzuhX4", {
      headers: { Origin: env.PAGES_ORIGIN, Authorization: `Bearer ${session.token}` },
    }), env);
    const detail = await detailResponse.json();
    assert.equal(detail.item.transcript, "Full transcript text.");
    assert.equal(detail.item.transcript_language, "hu");
    assert.deepEqual(detail.item.summaries, { concise: "Archived summary." });
    assert.deepEqual(detail.item.reproducibility, archive.reproducibility);
    assert.deepEqual(detail.item.knowledge.topics, ["history"]);
    assert.equal(detail.item.knowledge.entries.length, 1);
    assert.ok(calls.some(({ url }) => url.includes("/contents/learning-bank/H-XChPzuhX4.json.gz?ref=main")));

    const knowledgeUrl = "https://bridge.workers.dev/api/library/knowledge?topic=history";
    const auth = {Origin:env.PAGES_ORIGIN, Authorization:`Bearer ${session.token}`};
    const before = await handleRequest(new Request(knowledgeUrl, {headers:auth}), env);
    assert.equal(before.status, 200);
    assert.equal((await before.json()).items.length, 1);
    const denied = await handleRequest(new Request(knowledgeUrl, {headers:{Origin:env.PAGES_ORIGIN}}), env);
    assert.equal(denied.status, 401);
    archive.knowledge.entries[0].topics = ["science"];
    archive.audio_opus.concise = randomBytes(1100000).toString("base64");
    largeBlob = gzipSync(JSON.stringify(archive));
    assert.ok(largeBlob.length > 1024 * 1024);
    archiveSha = createHash("sha1").update(`blob ${largeBlob.length}\0`).update(largeBlob).digest("hex");
    compressed = "";
    const fetchesBeforeRead = calls.length;
    const cachedMap = await handleRequest(new Request(knowledgeUrl + "&refresh=1", {headers:auth}), env);
    assert.equal(cachedMap.status, 200);
    assert.equal((await cachedMap.json()).items.length, 1);
    assert.equal(calls.length, fetchesBeforeRead, "Map refresh must not contact GitHub");
    await worker.scheduled({}, env);
    assert.ok(calls.some(({url}) => url.endsWith("/git/blobs/" + archiveSha)));
    const updated = await handleRequest(new Request(knowledgeUrl, {headers:auth}), env);
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).items.length, 0);
    const science = await handleRequest(new Request(knowledgeUrl.replace("history", "science"), {headers:auth}), env);
    assert.equal((await science.json()).items.length, 1);
    // A changed listing must not overwrite the indexed record with a blob
    // whose bytes do not match the advertised immutable SHA.
    const validSha = archiveSha;
    archiveSha = "f".repeat(40);
    const badBlob = await handleRequest(new Request("https://bridge.workers.dev/api/library?refresh=1", {headers:auth}), env);
    assert.equal(badBlob.status, 503);
    assert.equal((await (await handleRequest(new Request(knowledgeUrl.replace("history", "science"), {headers:auth}), env)).json()).items.length, 1);
    archiveSha = validSha;

    const listingCallsBeforeCacheHit = calls.filter(({url}) => url.includes("/contents/learning-bank?ref=main")).length;
    const cachedResponse = await handleRequest(new Request("https://bridge.workers.dev/api/library", {
      headers: { Origin: env.PAGES_ORIGIN, Authorization: `Bearer ${session.token}` },
    }), env);
    assert.equal(cachedResponse.status, 200);
    assert.equal(calls.filter(({url}) => url.includes("/contents/learning-bank?ref=main")).length, listingCallsBeforeCacheHit);

    globalThis.fetch = async (input) => String(input).endsWith("/app/installations/67890/access_tokens")
      ? Response.json({ token: "temporary-installation-token" }, { status: 201 })
      : new Response("forbidden", { status: 403 });
    const unavailable = await handleRequest(new Request("https://bridge.workers.dev/api/library?refresh=1", {
      headers: { Origin: env.PAGES_ORIGIN, Authorization: `Bearer ${session.token}` },
    }), env);
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { ok: false, error: "library_archive_sync_unavailable" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Learning bank serves cached rows before its background archive refresh finishes", async () => {
  const env = {...baseEnv};
  const db = memoryLibraryDb();
  env.SUMMARY_DB = db;
  db.seedVideo("jNQXAC9IVRw", {
    video_id:"jNQXAC9IVRw",title:"Cached video",video_url:"https://www.youtube.com/watch?v=jNQXAC9IVRw",
    summarized_at:"2026-12-03T20:00:00Z",output_language:"en",keywords_json:"[]",channel_name:"Channel",
    channel_url:null,video_language:"en",upload_date:null,upload_datetime:null,duration_seconds:60,
    transcript_language:"en",summary_formats_json:'["concise"]',
  });
  const session = await createSessionToken("leweex95", "74991597", env);
  const originalFetch = globalThis.fetch;
  let releaseListing;
  const blockedListing = new Promise((resolve) => { releaseListing = resolve; });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/app/installations/67890/access_tokens")) return Response.json({token:"temporary-installation-token"},{status:201});
    if (url.includes("/contents/learning-bank?ref=main")) return blockedListing;
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
  const background = [];
  try {
    const response = await handleRequest(new Request("https://bridge.workers.dev/api/library", {
      headers:{Origin:env.PAGES_ORIGIN,Authorization:`Bearer ${session.token}`},
    }),env,{waitUntil(promise){background.push(promise);}});
    assert.equal(response.status,200);
    const result = await response.json();
    assert.equal(result.total,1);
    assert.equal(result.items[0].title,"Cached video");
    assert.equal(background.length,1);
    releaseListing(Response.json([]));
    await background[0];
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Learning bank thumbnail proxy validates IDs and falls through YouTube image variants", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input) => {
    calls.push(String(input));
    if (calls.length === 1) return new Response("missing", { status: 404 });
    return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200, headers: { "Content-Type": "image/jpeg" } });
  };
  try {
    const invalid = await handleRequest(new Request("https://bridge.workers.dev/api/library/thumbnail/not-a-video-id"), baseEnv);
    assert.equal(invalid.status, 404);
    assert.equal(calls.length, 0);

    const response = await handleRequest(new Request("https://bridge.workers.dev/api/library/thumbnail/W71_vZ4wfL4", {
      headers: { Origin: baseEnv.PAGES_ORIGIN },
    }), baseEnv);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("Content-Type"), /^image\//);
    assert.match(response.headers.get("Cache-Control"), /s-maxage=604800/);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), baseEnv.PAGES_ORIGIN);
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [0xff, 0xd8, 0xff]);
    assert.deepEqual(calls, [
      "https://i.ytimg.com/vi/W71_vZ4wfL4/mqdefault.jpg",
      "https://i.ytimg.com/vi/W71_vZ4wfL4/hqdefault.jpg",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Learning bank deletion dispatches through Actions and removes D1 only after the commit succeeds", async () => {
  const generated = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", generated.privateKey));
  const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" }).export({ format: "pem", type: "pkcs1" }).toString();
  const db = memoryLibraryDb();
  const videoId = "jNQXAC9IVRw";
  db.seedVideo(videoId, {
    video_id:videoId, title:"Saved video", video_url:`https://www.youtube.com/watch?v=${videoId}`,
    summarized_at:"2026-12-04T11:00:00Z", output_language:"en", summaries_json:'{"concise":"Notes"}',
    keywords_json:'["history"]', updated_at:"2026-12-04T11:00:00Z",
  });
  const env = { ...baseEnv, GITHUB_APP_PRIVATE_KEY: privateKey, SUMMARY_DB: db };
  const session = await createSessionToken("leweex95", "74991597", env);
  const originalFetch = globalThis.fetch;
  let deletionRun = {id:123,status:"queued",display_title:"Learning bank deletion 0123456789abcdef0123456789abcdef"};
  let dispatchBody;
  const requestedPermissions=[];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/app/installations/67890/access_tokens")) {
      requestedPermissions.push(JSON.parse(init.body).permissions);
      return Response.json({token:"temporary-installation-token"},{status:201});
    }
    if (url.endsWith("/actions/workflows/delete-library.yml/dispatches")) {
      dispatchBody=JSON.parse(init.body);
      return new Response(null,{status:204});
    }
    if (url.includes("/actions/workflows/delete-library.yml/runs?")) {
      return Response.json({workflow_runs:[deletionRun]});
    }
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
  try {
    const request = new Request("https://bridge.workers.dev/api/library/delete", {
      method:"POST", headers:{Origin:env.PAGES_ORIGIN,Authorization:`Bearer ${session.token}`,"Content-Type":"application/json"},
      body:JSON.stringify({video_ids:[videoId]}),
    });
    const response = await handleRequest(request,env);
    assert.equal(response.status,202);
    const queued=await response.json();
    assert.equal(queued.state,"queued");
    assert.equal(dispatchBody.ref,"main");
    assert.deepEqual(JSON.parse(dispatchBody.inputs.video_ids),[videoId]);
    assert.equal(dispatchBody.inputs.request_id,queued.request_id);
    assert.notEqual((await db.prepare("SELECT video_id FROM summaries WHERE video_id = ?").bind(videoId).first()),null);

    deletionRun={...deletionRun,status:"completed",conclusion:"success",display_title:`Learning bank deletion ${queued.request_id}`};
    const status=await handleRequest(new Request(`https://bridge.workers.dev/api/library/delete/${queued.request_id}`,{
      headers:{Origin:env.PAGES_ORIGIN,Authorization:`Bearer ${session.token}`},
    }),env);
    assert.equal(status.status,200);
    assert.equal((await status.json()).state,"completed");
    assert.deepEqual(requestedPermissions,[{actions:"write"},{actions:"read"}]);
    assert.equal((await db.prepare("SELECT video_id FROM summaries WHERE video_id = ?").bind(videoId).first()),null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Learning bank deletion never requests GitHub App contents:write", async () => {
  const generated = await crypto.subtle.generateKey(
    { name:"RSASSA-PKCS1-v1_5",modulusLength:2048,publicExponent:Uint8Array.of(1,0,1),hash:"SHA-256" },true,["sign","verify"],
  );
  const pkcs8=Buffer.from(await crypto.subtle.exportKey("pkcs8",generated.privateKey));
  const privateKey=createPrivateKey({key:pkcs8,format:"der",type:"pkcs8"}).export({format:"pem",type:"pkcs1"}).toString();
  const env={...baseEnv,GITHUB_APP_PRIVATE_KEY:privateKey,SUMMARY_DB:memoryLibraryDb()};
  const session=await createSessionToken("leweex95","74991597",env);
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async (input,init={})=>{
    if(String(input).endsWith("/app/installations/67890/access_tokens")){
      const permissions=JSON.parse(init.body).permissions;
      assert.deepEqual(permissions,{actions:"write"});
      return Response.json({token:"temporary-installation-token"},{status:201});
    }
    if(String(input).endsWith("/actions/workflows/delete-library.yml/dispatches")) return new Response(null,{status:204});
    throw new Error(`Unexpected GitHub request: ${String(input)}`);
  };
  try{
    const response=await handleRequest(new Request("https://bridge.workers.dev/api/library/delete",{
      method:"POST",headers:{Origin:env.PAGES_ORIGIN,Authorization:`Bearer ${session.token}`,"Content-Type":"application/json"},
      body:JSON.stringify({video_ids:["jNQXAC9IVRw"]}),
    }),env);
    assert.equal(response.status,202);
    assert.notEqual((await response.json()).error,"repository_delete_unavailable");
  }finally{globalThis.fetch=originalFetch;}
});

test("missing default-branch deletion workflow returns a precise error and preserves the archive", async () => {
  const generated=await crypto.subtle.generateKey(
    {name:"RSASSA-PKCS1-v1_5",modulusLength:2048,publicExponent:Uint8Array.of(1,0,1),hash:"SHA-256"},true,["sign","verify"],
  );
  const pkcs8=Buffer.from(await crypto.subtle.exportKey("pkcs8",generated.privateKey));
  const privateKey=createPrivateKey({key:pkcs8,format:"der",type:"pkcs8"}).export({format:"pem",type:"pkcs1"}).toString();
  const db=memoryLibraryDb();
  db.seedVideo("jNQXAC9IVRw",{video_id:"jNQXAC9IVRw",keywords_json:"[]"});
  const env={...baseEnv,GITHUB_APP_PRIVATE_KEY:privateKey,SUMMARY_DB:db};
  const session=await createSessionToken("leweex95","74991597",env);
  const originalFetch=globalThis.fetch;
  let dispatchBody;
  globalThis.fetch=async (input,init={})=>{
    if(String(input).endsWith("/app/installations/67890/access_tokens")) return Response.json({token:"temporary-installation-token"},{status:201});
    if(String(input).endsWith("/actions/workflows/delete-library.yml/dispatches")){
      dispatchBody=JSON.parse(init.body);
      return Response.json({message:"Not Found"},{status:404});
    }
    throw new Error(`Unexpected GitHub request: ${String(input)}`);
  };
  try{
    const response=await handleRequest(new Request("https://bridge.workers.dev/api/library/delete",{
      method:"POST",headers:{Origin:env.PAGES_ORIGIN,Authorization:`Bearer ${session.token}`,"Content-Type":"application/json"},
      body:JSON.stringify({video_ids:["jNQXAC9IVRw"]}),
    }),env);
    assert.equal(response.status,502);
    assert.equal((await response.json()).error,"delete_workflow_unavailable");
    assert.equal(dispatchBody.ref,"main");
    assert.notEqual((await db.prepare("SELECT video_id FROM summaries WHERE video_id = ?").bind("jNQXAC9IVRw").first()),null);
    assert.equal(await db.prepare("SELECT request_id FROM pending_library_deletions").first(),null);
  }finally{globalThis.fetch=originalFetch;}
});

test("GitHub App permission failure has a precise new error and creates no false deletion", async () => {
  const generated=await crypto.subtle.generateKey(
    {name:"RSASSA-PKCS1-v1_5",modulusLength:2048,publicExponent:Uint8Array.of(1,0,1),hash:"SHA-256"},true,["sign","verify"],
  );
  const pkcs8=Buffer.from(await crypto.subtle.exportKey("pkcs8",generated.privateKey));
  const privateKey=createPrivateKey({key:pkcs8,format:"der",type:"pkcs8"}).export({format:"pem",type:"pkcs1"}).toString();
  const env={...baseEnv,GITHUB_APP_PRIVATE_KEY:privateKey,SUMMARY_DB:memoryLibraryDb()};
  const session=await createSessionToken("leweex95","74991597",env);
  const originalFetch=globalThis.fetch;
  let workflowDispatched=false;
  globalThis.fetch=async (input)=>{
    if(String(input).endsWith("/app/installations/67890/access_tokens")) return Response.json({message:"Resource not accessible"},{status:422});
    if(String(input).endsWith("/actions/workflows/delete-library.yml/dispatches")){workflowDispatched=true;return new Response(null,{status:204});}
    throw new Error(`Unexpected GitHub request: ${String(input)}`);
  };
  try{
    const response=await handleRequest(new Request("https://bridge.workers.dev/api/library/delete",{
      method:"POST",headers:{Origin:env.PAGES_ORIGIN,Authorization:`Bearer ${session.token}`,"Content-Type":"application/json"},
      body:JSON.stringify({video_ids:["jNQXAC9IVRw"]}),
    }),env);
    const body=await response.json();
    assert.equal(response.status,502);
    assert.equal(body.error,"delete_workflow_unavailable");
    assert.notEqual(body.error,"repository_delete_unavailable");
    assert.equal(workflowDispatched,false);
  }finally{globalThis.fetch=originalFetch;}
});

test("failed archive deletion workflow keeps the Learning bank record", async () => {
  const generated=await crypto.subtle.generateKey(
    {name:"RSASSA-PKCS1-v1_5",modulusLength:2048,publicExponent:Uint8Array.of(1,0,1),hash:"SHA-256"},true,["sign","verify"],
  );
  const pkcs8=Buffer.from(await crypto.subtle.exportKey("pkcs8",generated.privateKey));
  const privateKey=createPrivateKey({key:pkcs8,format:"der",type:"pkcs8"}).export({format:"pem",type:"pkcs1"}).toString();
  const db=memoryLibraryDb();
  db.seedVideo("jNQXAC9IVRw",{video_id:"jNQXAC9IVRw",keywords_json:"[]"});
  const env={...baseEnv,GITHUB_APP_PRIVATE_KEY:privateKey,SUMMARY_DB:db};
  const session=await createSessionToken("leweex95","74991597",env);
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async (input)=>String(input).endsWith("/app/installations/67890/access_tokens")
    ? Response.json({token:"temporary-installation-token"},{status:201})
    : Response.json({workflow_runs:[{id:124,status:"completed",conclusion:"failure",display_title:"Learning bank deletion aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]});
  try{
    const response=await handleRequest(new Request("https://bridge.workers.dev/api/library/delete/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",{
      headers:{Origin:env.PAGES_ORIGIN,Authorization:`Bearer ${session.token}`},
    }),env);
    assert.equal(response.status,200);
    assert.equal((await response.json()).error,"repository_delete_failed");
    assert.notEqual(await db.prepare("SELECT video_id FROM summaries WHERE video_id = ?").bind("jNQXAC9IVRw").first(),null);
  }finally{globalThis.fetch=originalFetch;}
});

test("Knowledge index filters dangling cross-video relations after archive deletion", async () => {
  const db = memoryLibraryDb();
  const env = {...baseEnv, SUMMARY_DB:db};
  const a = {id:"a".repeat(64),video_id:"AAAAAAAAAAA",topics:["Science"]};
  const b = {id:"b".repeat(64),video_id:"BBBBBBBBBBB",topics:["Science"]};
  const edge = {source:b.id,target:a.id,relation:"DUPLICATE"};
  db.seedVideo(a.video_id,{video_id:a.video_id,title:"First",video_url:"https://www.youtube.com/watch?v="+a.video_id,knowledge_json:JSON.stringify({entries:[a],relations:[]}),keywords_json:"[]"});
  db.seedVideo(b.video_id,{video_id:b.video_id,title:"Second",video_url:"https://www.youtube.com/watch?v="+b.video_id,knowledge_json:JSON.stringify({entries:[b],relations:[edge]}),keywords_json:"[]"});
  await db.prepare("INSERT INTO library_sync_state (sync_key, checked_at) VALUES (?, ?)").bind("archives",new Date().toISOString()).run();
  const session = await createSessionToken("leweex95","74991597",env);
  const auth = {Origin:env.PAGES_ORIGIN,Authorization:`Bearer ${session.token}`};
  const url = "https://bridge.workers.dev/api/library/knowledge?topic=science";
  const before = await (await handleRequest(new Request(url,{headers:auth}),env)).json();
  assert.equal(before.items.length,2);
  assert.deepEqual(before.relations,[edge]);
  await db.batch([db.prepare("DELETE FROM summaries WHERE video_id IN (?)").bind(a.video_id)]);
  const after = await (await handleRequest(new Request(url,{headers:auth}),env)).json();
  assert.equal(after.items.length,1);
  assert.equal(after.items[0].video_id,b.video_id);
  assert.deepEqual(after.relations,[]);
});

test("owner briefing dispatch and status are scoped to private workflow artifacts", async()=>{
  const generated=await crypto.subtle.generateKey({name:"RSASSA-PKCS1-v1_5",modulusLength:2048,publicExponent:Uint8Array.of(1,0,1),hash:"SHA-256"},true,["sign","verify"]);
  const pkcs8=Buffer.from(await crypto.subtle.exportKey("pkcs8",generated.privateKey));
  const privateKey=createPrivateKey({key:pkcs8,format:"der",type:"pkcs8"}).export({format:"pem",type:"pkcs1"}).toString();
  const env={...baseEnv,GITHUB_APP_PRIVATE_KEY:privateKey};
  const session=await createSessionToken("leweex95","74991597",env);
  const headers={Origin:env.PAGES_ORIGIN,Authorization:`Bearer ${session.token}`,"Content-Type":"application/json"};
  const url="https://bridge.workers.dev/api/library/briefing";
  const original=globalThis.fetch;
  let dispatched, expired=false;
  globalThis.fetch=async(input,init={})=>{
    const address=String(input);
    if(address.endsWith("/app/installations/67890/access_tokens"))return Response.json({token:"temporary-token"},{status:201});
    if(address.endsWith("/knowledge-briefing.yml/dispatches")){dispatched=JSON.parse(init.body);return new Response(null,{status:204});}
    if(address.includes("/knowledge-briefing.yml/runs?"))return Response.json({workflow_runs:[{id:123,display_title:"Knowledge briefing request "+dispatched.inputs.request_id,head_branch:"main",status:"completed",conclusion:"success"}]});
    if(address.includes("/runs/123/artifacts"))return Response.json({artifacts:[{id:456,name:"briefing-"+dispatched.inputs.request_id,expired}]});
    throw Error("Unexpected request "+address);
  };
  try{
    assert.equal((await handleRequest(new Request(url,{method:"POST",headers:{Origin:env.PAGES_ORIGIN},body:"{}"}),env)).status,401);
    const payload={topic:"Science",language:"en",minutes:15,related:true,audio:true,start:"2026-01-01",end:"2026-12-01"};
    const post=body=>handleRequest(new Request(url,{method:"POST",headers,body:JSON.stringify(body)}),env);
    assert.equal((await post({...payload,start:"2026-02-31"})).status,400);
    const response=await post(payload);
    assert.equal(response.status,202);
    const result=await response.json();
    assert.equal(dispatched.inputs.topic,"Science");
    assert.equal(dispatched.inputs.minutes,"15");
    assert.equal(dispatched.inputs.request_id,result.request_id);
    const status=async()=>await (await handleRequest(new Request(url+"/"+result.request_id,{headers}),env)).json();
    assert.equal((await status()).download_url,"https://github.com/leweex95/youtubesum/actions/runs/123/artifacts/456");
    expired=true;
    assert.equal((await status()).state,"unavailable");
  }finally{globalThis.fetch=original;}
});
