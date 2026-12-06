import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker, { createSessionToken } from "../src/index.js";

const origin = "https://leweex95.github.io";
const url = "https://bridge.workers.dev/auth/session/";
const migration = readFileSync(new URL("../migrations/0007_owner_device_sessions.sql", import.meta.url), "utf8");

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(migration);
  const env = {
    PAGES_ORIGIN: origin, ALLOWED_GITHUB_LOGIN: "owner", ALLOWED_GITHUB_USER_ID: "123",
    SESSION_SIGNING_SECRET: "test-secret-at-least-thirty-two-bytes",
    SUMMARY_DB: {
      prepare(sql) {
        return {bind(...values) {
          return {
            run: async () => sqlite.prepare(sql).run(...values),
            first: async () => sqlite.prepare(sql).get(...values),
          };
        }};
      },
    },
  };
  const call = (action, {token, cookie, requestOrigin = origin, method = "POST"} = {}) => worker.fetch(
    new Request(url + action, {method, headers: {
      Origin: requestOrigin,
      ...(token ? {Authorization: "Bearer " + token} : {}),
      ...(cookie ? {Cookie: cookie} : {}),
      ...(method === "OPTIONS" ? {"Access-Control-Request-Method":"POST","Access-Control-Request-Headers":"authorization"} : {}),
    }}), env);
  return {sqlite,env,call};
}

test("remember, renew across independent requests, absolute expiry and revoke", async () => {
  const {sqlite,env,call} = fixture();
  try {
    const access = await createSessionToken("owner","123",env);
    const issued = await call("remember",{token:access.token});
    assert.equal(issued.status,200);
    assert.equal(issued.headers.get("Access-Control-Allow-Credentials"),"true");
    const header = issued.headers.get("Set-Cookie");
    assert.match(header,/Max-Age=2592000; Secure; HttpOnly; SameSite=None; Partitioned/);
    const cookie = header.split(";")[0];
    const secret = cookie.split("=")[1];
    const row = sqlite.prepare("SELECT * FROM owner_device_sessions").get();
    assert.notEqual(row.token_hash,secret);
    assert.ok(row.expires_at*1000 - Date.now() > 29*86400*1000);
    const remembered = await issued.json();
    assert.equal(remembered.rememberedUntil,row.expires_at*1000);
    // Browser restart uses only its cookie; the old access token is not needed.
    for (let i=0;i<2;i++) {
      const result = await call("renew",{cookie});
      assert.equal(result.status,200);
      const data = await result.json();
      assert.equal(data.rememberedUntil,remembered.rememberedUntil);
      assert.ok(data.expiresAt-Date.now()<=600000);
      assert.ok(data.expiresAt>Date.now());
      assert.equal(data.ok,true);
    }
    const logout = await call("logout",{cookie});
    assert.equal(logout.status,200);
    assert.match(logout.headers.get("Set-Cookie"),/Max-Age=0/);
    assert.equal((await call("renew",{cookie})).status,401);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM owner_device_sessions").get().n,0);
  } finally { sqlite.close(); }
});

test("wrong origin, expired owner access, invalid cookie and changed owner are rejected", async () => {
  const {sqlite,env,call} = fixture();
  try {
    const access = await createSessionToken("owner","123",env);
    const expired = await createSessionToken("owner","123",env,Date.now()-601000);
    assert.equal((await call("remember",{token:expired.token})).status,401);
    assert.equal((await call("remember",{token:access.token,requestOrigin:"https://evil.example"})).status,401);
    assert.equal((await call("renew",{cookie:"__Secure-youtubesum-device=invalid"})).status,401);
    const issued = await call("remember",{token:access.token});
    const cookie = issued.headers.get("Set-Cookie").split(";")[0];
    assert.equal((await call("renew",{cookie,requestOrigin:"https://evil.example"})).status,401);
    assert.equal((await call("logout",{cookie,requestOrigin:"https://evil.example"})).status,401);
    assert.equal((await call("renew",{cookie})).status,200);
    env.ALLOWED_GITHUB_USER_ID = "456";
    assert.equal((await call("renew",{cookie})).status,401);
    env.ALLOWED_GITHUB_USER_ID = "123";
    sqlite.prepare("UPDATE owner_device_sessions SET expires_at = 0").run();
    assert.equal((await call("renew",{cookie})).status,401);
    const preflight = await call("remember",{method:"OPTIONS"});
    assert.equal(preflight.status,204);
    assert.equal(preflight.headers.get("Access-Control-Allow-Credentials"),"true");
  } finally { sqlite.close(); }
});
