const encoder = new TextEncoder();
const GITHUB_API = "https://api.github.com";
const OWNER_ACTIONS_URL = "https://github.com/leweex95/youtubesum/actions/workflows/summarize.yml";
const SESSION_SECONDS = 10 * 60;
const DEVICE_SESSION_SECONDS = 30 * 24 * 60 * 60;
const DEVICE_COOKIE = "__Secure-youtubesum-device";
const MAX_BODY_BYTES = 24 * 1024;
const STT_ENGINES = new Set([
  "disabled", "local-small", "local-tiny",
  "kaggle-tiny", "kaggle-tiny.en", "kaggle-base", "kaggle-base.en",
  "kaggle-small", "kaggle-small.en", "kaggle-medium", "kaggle-medium.en",
  "kaggle-large-v1", "kaggle-large-v2", "kaggle-large-v3", "kaggle-large-v3-turbo",
  "kaggle-turbo", "kaggle-distil-large-v3",
]);
const MAX_LIBRARY_RECORD_BYTES = 900 * 1024;
// Incoming API payloads remain capped separately. Repository archives also
// contain compressed narration, which is not stored in D1.
const MAX_ARCHIVE_COMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_EXPANDED_BYTES = 16 * 1024 * 1024;
const PROMPT_FILES = Object.freeze({
  concise: "prompts/concise.md",
  detailed: "prompts/detailed.md",
  key_takeaways: "prompts/key_takeaways.md",
  critical: "prompts/critical_analysis.md",
  "system:chunk_summary.md": "prompts/chunk_summary.md",
  "system:chunk_reduction.md": "prompts/chunk_reduction.md",
  "system:final_synthesis.md": "prompts/final_synthesis.md",
});
const PROGRESS_STATES = Object.freeze({
  runner_started: ["pending", "Windows runner started"],
  processing: ["pending", "Processing video"],
  summary_ready: ["pending", "Summary generated"],
  audio_ready: ["pending", "MP3 narration generated"],
  email_sending: ["pending", "Sending email"],
  email_sent: ["pending", "Email sent (SMTP accepted)"],
  email_failed: ["failure", "Email delivery failed"],
  library_sync_pending: ["pending", "Email sent; saving this result in the Learning bank."],
  library_archived: ["success", "Email sent and saved in the Learning bank."],
  library_sync_failed: ["failure", "Email was delivered, but this result could not be saved in the Learning bank. Open Actions for details."],
  failed: ["failure", "Processing failed"],
  summarizer_failed: ["failure", "Summarizer produced no result report. Open this run’s Actions step for sanitized CLI diagnostics."],
  caption_download_failed: ["failure", "Caption download failed. Choose a Whisper engine under Speech to text and try again."],
  captions_missing: ["failure", "No usable captions. Choose a Whisper engine under Speech to text and try again."],
  transcription_failed: ["failure", "Whisper couldn’t transcribe the audio. Open Actions for details."],
});

export default {
  async fetch(request, env, ctx) {
    try {
      return await handleRequest(request, env, ctx);
    } catch {
      // Never return upstream response bodies, OAuth tokens, or signing details.
      return jsonResponse({ ok: false, error: "bridge_unavailable" }, 503, request, env);
    }
  },
  async scheduled(_controller, env) {
    // Synchronize already-enriched repository archives independently of the UI.
    if (!env.SUMMARY_DB) throw new Error("library_unavailable");
    const request = new Request(env.PAGES_URL || env.PAGES_ORIGIN, {
      headers: {Origin:env.PAGES_ORIGIN},
    });
    const more = await importMissingLibraryArchives(request, env);
    if (!more) await markLibraryArchivesSynced(env);
  },
};

// A per-request object serializes dispatch attempts across Worker isolates.
export class RequestDispatch {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    if (request.method === "GET") {
      return new Response(null, { status: await this.storage.get("reserved") ? 204 : 404 });
    }
    if (request.method === "DELETE") {
      await this.storage.deleteAll();
      return new Response(null, { status: 204 });
    }
    const acquired = await this.storage.transaction(async (storage) => {
      if (await storage.get("reserved")) return false;
      await storage.put("reserved", true);
      await storage.setAlarm(Date.now() + 48 * 60 * 60 * 1000);
      return true;
    });
    return new Response(null, { status: acquired ? 201 : 409 });
  }

  async alarm() {
    await this.storage.deleteAll();
  }
}

function dispatchRecord(env, requestId) {
  return env.REQUEST_DISPATCH.get(env.REQUEST_DISPATCH.idFromName(requestId));
}

async function requestAccess(request, env, requestId) {
  if (!isAllowedPagesOrigin(request, env) || !await hasOwnerSession(request, env)) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  if (!/^[a-f0-9]{32}$/.test(requestId)) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  const record = await dispatchRecord(env, requestId).fetch("https://dispatch.internal/");
  if (record.status === 404) return jsonResponse({ ok: false, error: "not_found" }, 404, request, env);
  if (!record.ok) throw new Error("dispatch_record_unavailable");
  return requestAccessResponse(request, env, requestId, 200);
}

async function requestAccessResponse(request, env, requestId, status) {
  return jsonResponse({
    ok: true,
    request_id: requestId,
    status_token: await createStatusReadToken(requestId, env),
    cancel_token: await createRequestCancelToken(requestId, env),
    actions_url: OWNER_ACTIONS_URL,
  }, status, request, env);
}

export async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);

  if (url.pathname === "/health" && request.method === "GET") {
    return jsonResponse({ ok: true, revision: "native-sdpa-v1" }, 200, request, env);
  }

  if (url.pathname === "/auth/start" && request.method === "GET") {
    return startOAuth(request, env);
  }

  if (url.pathname === "/auth/callback" && request.method === "GET") {
    return finishOAuth(request, env);
  }

  if (["/auth/session/remember", "/auth/session/renew", "/auth/session/logout"].includes(url.pathname)) {
    if (request.method === "OPTIONS") return preflight(request, env);
    if (request.method === "POST") return deviceSession(request, env, url.pathname.split("/").at(-1));
  }

  if (url.pathname === "/api/runner-status" && request.method === "OPTIONS") return preflight(request, env);
  if (url.pathname === "/api/runner-status" && request.method === "POST") return getRunnerInventory(request, env);
  if (url.pathname === "/api/runner-status" && request.method === "GET") return getRunnerInventory(request, env);

  if (url.pathname === "/api/captions") {
    if (request.method === "OPTIONS") return preflight(request, env);
    if (request.method === "POST") return checkCaptions(request, env);
  }

  if (url.pathname === "/api/redeploy" && request.method === "POST") {
    return redeploySite(request, env);
  }

  if (["/api/dispatch", "/api/redeploy", "/api/runner-status"].includes(url.pathname) && request.method === "OPTIONS") {
    return preflight(request, env);
  }

  if ((url.pathname === "/api/prompts" || url.pathname === "/api/status" || url.pathname.startsWith("/api/status/") || url.pathname === "/api/library" || url.pathname === "/api/library/keywords" || url.pathname === "/api/library/knowledge" || url.pathname.startsWith("/api/library/video/")) && request.method === "OPTIONS") {
    return preflight(request, env);
  }

  if (url.pathname.startsWith("/api/request/") && request.method === "GET") {
    return requestAccess(request, env, url.pathname.slice("/api/request/".length));
  }

  if ((url.pathname.startsWith("/api/request/") || url.pathname.startsWith("/api/cancel/")) && request.method === "OPTIONS") {
    return preflight(request, env);
  }

  if (url.pathname === "/api/prompts" && request.method === "POST") return savePrompt(request, env);

  if (url.pathname === "/api/prompts" && request.method === "GET") {
    return getPrompts(request, env);
  }

  if (url.pathname === "/api/library" && request.method === "GET") {
    return getLibrary(request, env, ctx);
  }

  if (url.pathname === "/api/library/briefing" || url.pathname.startsWith("/api/library/briefing/")) {
    if (request.method === "OPTIONS") return preflight(request, env);
    if (url.pathname === "/api/library/briefing" && request.method === "POST") return requestBriefing(request, env);
    if (url.pathname.startsWith("/api/library/briefing/") && request.method === "GET") return getBriefingStatus(request, env, url.pathname.split("/").at(-1));
  }

  if (url.pathname === "/api/library/knowledge" && request.method === "GET") {
    return getLibraryKnowledge(request, env);
  }

  if (url.pathname === "/api/library/keywords" && request.method === "GET") {
    return getLibraryKeywords(request, env);
  }

  if (url.pathname.startsWith("/api/library/thumbnail/") && request.method === "GET") {
    return getLibraryThumbnail(request, url.pathname.slice("/api/library/thumbnail/".length));
  }

  if (url.pathname.startsWith("/api/library/video/") && request.method === "GET") {
    return getLibraryVideo(request, env, url.pathname.slice("/api/library/video/".length));
  }

  if (url.pathname === "/api/library/resend" && request.method === "OPTIONS") return preflight(request, env);
  if (url.pathname === "/api/library/resend" && request.method === "POST") return resendLibrary(request, env);
  if (url.pathname === "/api/library/delete" && request.method === "OPTIONS") return preflight(request, env);
  if (url.pathname === "/api/library/delete" && request.method === "POST") return deleteLibrary(request, env);
  if (url.pathname.startsWith("/api/library/delete/") && request.method === "OPTIONS") return preflight(request, env);
  if (url.pathname.startsWith("/api/library/delete/") && request.method === "GET") {
    return getLibraryDeleteStatus(request, env, url.pathname.slice("/api/library/delete/".length));
  }

  if (url.pathname === "/api/library/record" && request.method === "POST") {
    return saveLibraryRecord(request, env);
  }
  if (url.pathname === "/api/library/sync" && request.method === "POST") {
    return syncLibraryRecord(request, env);
  }

  if (url.pathname === "/api/status" && request.method === "GET") {
    return getStatus(request, env);
  }

  if (url.pathname.startsWith("/api/status/") && request.method === "GET") {
    return getStatus(request, env, url.pathname.slice("/api/status/".length));
  }

  if (url.pathname === "/api/dispatch" && request.method === "POST") {
    return dispatchWorkflow(request, env);
  }

  if (url.pathname.startsWith("/api/cancel/") && request.method === "POST") {
    return cancelWorkflow(request, env, url.pathname.slice("/api/cancel/".length));
  }

  if (url.pathname === "/api/progress" && request.method === "POST") {
    return receiveProgress(request, env);
  }

  return jsonResponse({ ok: false, error: "not_found" }, 404, request, env);
}

async function getLibraryThumbnail(request, videoId) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=300" } });
  }
  const variants = ["mqdefault", "hqdefault", "sddefault", "default", "0"];
  for (const variant of variants) {
    const upstreamUrl = `https://i.ytimg.com/vi/${videoId}/${variant}.jpg`;
    let upstream;
    try {
      upstream = await fetch(upstreamUrl, {
        headers: { Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8" },
        cf: { cacheTtl: 86400, cacheEverything: true },
      });
    } catch {
      continue;
    }
    const contentType = upstream.headers.get("Content-Type") || "";
    if (!upstream.ok || !contentType.toLowerCase().startsWith("image/")) continue;
    const headers = new Headers({
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400",
      "X-Content-Type-Options": "nosniff",
    });
    const origin = request.headers.get("Origin");
    if (origin && /^https:\/\/leweex95\.github\.io$/.test(origin)) headers.set("Access-Control-Allow-Origin", origin);
    return new Response(upstream.body, { status: 200, headers });
  }
  return new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=300" } });
}

async function getRunnerInventory(request, env) {
  if (!isAllowedPagesOrigin(request, env) || !await hasOwnerSession(request, env)) {
    return jsonResponse({ ok:false, error:"unauthorized" },401,request,env);
  }
  try {
    const token = await createInstallationToken(env, { actions:"read", administration:"read" });
    const response = await fetch(`${GITHUB_API}/repos/${encodeURIComponent(env.REPOSITORY_OWNER)}/${encodeURIComponent(env.REPOSITORY_NAME)}/actions/runners?per_page=100`, {
      headers: githubHeaders(token), signal: AbortSignal.timeout(5000),
    });
    if (response.status === 403 || response.status === 404) {
      return jsonResponse({ ok:false, error:"runner_permission_missing", message:"The GitHub App needs Repository Administration: Read on the youtubesum repository to read runner status." },403,request,env);
    }
    if (!response.ok) return jsonResponse({ ok:false, error:"runner_status_unavailable", message:`GitHub runner inventory request failed (HTTP ${response.status}).` },503,request,env);
    const data = await response.json().catch(() => null);
    if (!Array.isArray(data?.runners)) return jsonResponse({ ok:false,error:"runner_status_unavailable",message:"GitHub returned an invalid runner inventory." },503,request,env);
    const selfHosted = data.runners.filter((runner) => runner?.labels?.some((label) => label?.name === "youtube-summarizer"));
    const online = selfHosted.filter((runner) => runner.status === "online");
    const idle = online.filter((runner) => runner.busy !== true);
    const state = idle.length ? "online" : online.length ? "busy" : "offline";
    return jsonResponse({ ok:true,state,online:online.length,idle:idle.length,checked_at:new Date().toISOString() },200,request,env);
  } catch (error) {
    if (error?.status === 422) {
      return jsonResponse({ ok:false,error:"runner_permission_missing",message:"The GitHub App needs Repository Administration: Read on the youtubesum repository to read runner status. Update the App permission and its repository installation." },403,request,env);
    }
    const timeout = error?.name === "TimeoutError" || error?.name === "AbortError";
    return jsonResponse({ ok:false,error:timeout?"runner_status_timeout":"runner_status_unavailable",message:timeout?"GitHub runner inventory timed out after 5 seconds.":"GitHub runner inventory could not be fetched." },503,request,env);
  }
}

export function canonicalizeYouTubeUrl(input) {
  if (typeof input !== "string" || input.length > 2048 || /[\u0000-\u0020\u007f]/.test(input)) {
    throw new Error("invalid_url");
  }

  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error("invalid_url");
  }

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const videoHosts = new Set([
    "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com",
    "youtube-nocookie.com", "www.youtube-nocookie.com", "youtu.be", "www.youtu.be",
  ]);
  if (!videoHosts.has(host) || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error("unsupported_url");
  }
  if (url.port && !((url.protocol === "https:" && url.port === "443") || (url.protocol === "http:" && url.port === "80"))) {
    throw new Error("unsupported_url");
  }

  let videoId = "";
  if (host === "youtu.be" || host === "www.youtu.be") {
    const match = /^\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname);
    if (match) videoId = match[1];
  } else if (url.pathname === "/watch") {
    const ids = url.searchParams.getAll("v");
    if (ids.length === 1 && !url.searchParams.has("list") && /^[A-Za-z0-9_-]{11}$/.test(ids[0])) {
      videoId = ids[0];
    }
  } else {
    const match = /^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname);
    if (match) videoId = match[1];
  }

  if (!videoId) throw new Error("unsupported_url");
  return `https://www.youtube.com/watch?v=${videoId}`;
}

export async function createSessionToken(login, userId, env, now = Date.now()) {
  const expiry = Math.floor(now / 1000) + SESSION_SECONDS;
  const payload = {
    aud: env.PAGES_ORIGIN,
    exp: expiry,
    iat: Math.floor(now / 1000),
    login: login.toLowerCase(),
    user_id: String(userId),
  };
  const encodedPayload = encodeBase64Url(encoder.encode(JSON.stringify(payload)));
  const signature = await signHmac(encodedPayload, env.SESSION_SIGNING_SECRET);
  return { token: `${encodedPayload}.${encodeBase64Url(signature)}`, expiresAt: expiry * 1000 };
}

function deviceCookie(value, maxAge) {
  return `${DEVICE_COOKIE}=${value}; Path=/auth/session/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=None; Partitioned`;
}

async function deviceDigest(value) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  return encodeBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

async function deviceSession(request, env, action) {
  if (!isAllowedPagesOrigin(request, env)) return jsonResponse({ok:false,error:"unauthorized"},401,request,env);
  if (!env.SUMMARY_DB) return jsonResponse({ok:false,error:"device_session_unavailable"},503,request,env);
  const db = env.SUMMARY_DB;
  const now = Math.floor(Date.now() / 1000);
  const digest = await deviceDigest(getCookie(request, DEVICE_COOKIE));
  const respond = (value, status, cookie) => {
    const response = jsonResponse(value, status, request, env);
    if (cookie) response.headers.append("Set-Cookie", cookie);
    return response;
  };
  if (action === "remember") {
    if (!await hasOwnerSession(request, env)) return respond({ok:false,error:"unauthorized"},401);
    const secret = encodeBase64Url(randomBytes(32));
    const hash = await deviceDigest(secret);
    const expires = now + DEVICE_SESSION_SECONDS;
    await db.prepare("DELETE FROM owner_device_sessions WHERE expires_at <= ? OR token_hash = ?").bind(now,digest || "").run();
    await db.prepare("INSERT INTO owner_device_sessions (token_hash, owner_login, owner_id, expires_at) VALUES (?, ?, ?, ?)")
      .bind(hash,String(env.ALLOWED_GITHUB_LOGIN).toLowerCase(),String(env.ALLOWED_GITHUB_USER_ID),expires).run();
    return respond({ok:true,rememberedUntil:expires*1000},200,deviceCookie(secret,DEVICE_SESSION_SECONDS));
  }
  if (action === "logout") {
    if (digest) await db.prepare("DELETE FROM owner_device_sessions WHERE token_hash = ?").bind(digest).run();
    return respond({ok:true},200,deviceCookie("",0));
  }
  const row = digest && await db.prepare("SELECT owner_login, owner_id, expires_at FROM owner_device_sessions WHERE token_hash = ?").bind(digest).first();
  if (!row || row.expires_at <= now || row.owner_login !== String(env.ALLOWED_GITHUB_LOGIN).toLowerCase() ||
      row.owner_id !== String(env.ALLOWED_GITHUB_USER_ID)) {
    return respond({ok:false,error:"device_session_expired"},401,deviceCookie("",0));
  }
  const session = await createSessionToken(row.owner_login,row.owner_id,env);
  return respond({ok:true,...session,rememberedUntil:row.expires_at*1000},200);
}

async function startOAuth(request, env) {
  if (!isConfiguredValue(env.GITHUB_APP_CLIENT_ID) || !isConfiguredValue(env.PAGES_ORIGIN)) {
    return popupResponse({ ok: false, code: "bridge_not_configured" }, env);
  }
  const requestUrl = new URL(request.url);
  if (!requestUrl.hostname.endsWith(".workers.dev")) {
    return popupResponse({ ok: false, code: "bridge_origin_invalid" }, env);
  }

  const state = encodeBase64Url(randomBytes(32));
  const callback = new URL("/auth/callback", requestUrl.origin).href;
  const authorize = new URL("https://github.com/login/oauth/authorize");
  authorize.searchParams.set("client_id", env.GITHUB_APP_CLIENT_ID);
  authorize.searchParams.set("redirect_uri", callback);
  authorize.searchParams.set("state", state);

  return new Response(null, {
    status: 302,
    headers: securityHeaders({
      Location: authorize.href,
      "Set-Cookie": `oauth_state=${state}; Path=/auth/callback; Max-Age=300; Secure; HttpOnly; SameSite=Lax`,
      "Cache-Control": "no-store",
    }),
  });
}

async function finishOAuth(request, env) {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") || "";
  const cookieState = getCookie(request, "oauth_state");
  const clearStateCookie = "oauth_state=; Path=/auth/callback; Max-Age=0; Secure; HttpOnly; SameSite=Lax";

  if (!url.hostname.endsWith(".workers.dev") || !state || !cookieState || !constantTimeEqual(state, cookieState)) {
    return popupResponse({ ok: false, code: "sign_in_failed" }, env, clearStateCookie);
  }
  if (url.searchParams.has("error")) {
    return popupResponse({ ok: false, code: "sign_in_cancelled" }, env, clearStateCookie);
  }
  const code = url.searchParams.get("code");
  if (!code || !isConfiguredValue(env.GITHUB_APP_CLIENT_ID) || !isConfiguredValue(env.GITHUB_APP_CLIENT_SECRET) ||
      !isConfiguredValue(env.SESSION_SIGNING_SECRET)) {
    return popupResponse({ ok: false, code: "bridge_not_configured" }, env, clearStateCookie);
  }

  const callback = new URL("/auth/callback", url.origin).href;
  const oauthResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_APP_CLIENT_ID,
      client_secret: env.GITHUB_APP_CLIENT_SECRET,
      code,
      redirect_uri: callback,
      state,
    }),
  });
  if (!oauthResponse.ok) return popupResponse({ ok: false, code: "sign_in_failed" }, env, clearStateCookie);
  const oauth = await oauthResponse.json().catch(() => ({}));
  if (typeof oauth.access_token !== "string" || !oauth.access_token) {
    return popupResponse({ ok: false, code: "sign_in_failed" }, env, clearStateCookie);
  }

  const userResponse = await fetch(`${GITHUB_API}/user`, {
    headers: githubHeaders(oauth.access_token),
  });
  if (!userResponse.ok) return popupResponse({ ok: false, code: "sign_in_failed" }, env, clearStateCookie);
  const user = await userResponse.json().catch(() => ({}));
  if (String(user.id) !== String(env.ALLOWED_GITHUB_USER_ID) ||
      String(user.login).toLowerCase() !== String(env.ALLOWED_GITHUB_LOGIN).toLowerCase()) {
    return popupResponse({ ok: false, code: "account_not_allowed" }, env, clearStateCookie);
  }

  const session = await createSessionToken(user.login, user.id, env);
  return popupResponse({ ok: true, token: session.token, expiresAt: session.expiresAt }, env, clearStateCookie);
}

function playerCaptionAvailability(player, videoId) {
  if (player.videoDetails?.videoId !== videoId || player.playabilityStatus?.status !== "OK") return "unknown";
  const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (Array.isArray(tracks) && tracks.length > 0) return "available";
  if (!player.streamingData?.formats?.length && !player.streamingData?.adaptiveFormats?.length) return "unknown";
  return player.captions && !Array.isArray(tracks) ? "unknown" : "unavailable";
}

// YouTube's public watch page can omit player data. Probe the embed and
// Innertube player endpoints before retaining an inconclusive result.
export function captionAvailability(html, videoId) {
  const match = /\bytInitialPlayerResponse\s*=\s*(?=\{)/.exec(html);
  if (!match) return "unknown";
  const start = match.index + match[0].length;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < html.length; index++) {
    const character = html[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\u005c") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') {
      quoted = true;
    } else if (character === "{") {
      depth++;
    } else if (character === "}" && --depth === 0) {
      try {
        const player = JSON.parse(html.slice(start, index + 1));
        return playerCaptionAvailability(player, videoId);
      } catch {
        return "unknown";
      }
    }
  }
  return "unknown";
}

function youtubeBlockReason(status, body = "", responseUrl = "") {
  if (status === 401) return "http_401";
  if (status === 403) return "http_403";
  if (status === 429) return "http_429";
  try {
    const host = new URL(responseUrl).hostname.toLowerCase();
    if (host === "consent.youtube.com" || host === "consent.google.com") return "consent_required";
  } catch { /* The response URL can be empty in a mocked response. */ }
  const text = body.toLowerCase();
  if (/consent\.youtube\.com|consent required|before you continue to youtube/.test(text)) return "consent_required";
  if (/unusual traffic|automated quer|captcha|not a robot|our systems have detected/.test(text)) return "bot_check";
  if (/access denied|request (?:was )?blocked|blocked your request|not allowed to access/.test(text)) return "access_denied";
  return "";
}

function innertubeCredentials(html) {
  const apiKey = /["']?INNERTUBE_API_KEY["']?\s*:\s*["']([^"']+)["']/.exec(html)?.[1];
  const clientVersion = /["']?INNERTUBE_CLIENT_VERSION["']?\s*:\s*["']([^"']+)["']/.exec(html)?.[1];
  return apiKey && clientVersion ? { apiKey, clientVersion } : null;
}

async function checkCaptions(request, env) {
  if (!isAllowedPagesOrigin(request, env) || !await hasOwnerSession(request, env)) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  const body = await readJsonLimited(request).catch(() => null);
  const videoId = body?.video_id;
  if (typeof videoId !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  let blockedReason = "";
  const pageResponses = [];
  const checkPlayerPage = async (url) => {
    try {
      const upstream = await fetch(url, {
        signal: AbortSignal.timeout(4500),
        headers: { "Accept": "text/html", "Accept-Language": "en-US,en;q=0.8" },
      });
      const body = await upstream.text();
      const blocked = youtubeBlockReason(upstream.status, body, upstream.url);
      if (blocked) blockedReason = blocked;
      if (upstream.ok) pageResponses.push(body);
      return upstream.ok ? captionAvailability(body, videoId) : "unknown";
    } catch { return "unknown"; }
  };
  const watchUrl = new URL("https://www.youtube.com/watch");
  watchUrl.searchParams.set("v", videoId);
  watchUrl.searchParams.set("hl", "en");
  let availability = await checkPlayerPage(watchUrl.href);
  if (availability === "unknown") {
    // Alternate YouTube page surfaces return player metadata in different
    // formats, especially for short videos and consent-redirected watch pages.
    const fallbacks = await Promise.all([
      `https://www.youtube.com/embed/${videoId}?hl=en`,
      `https://m.youtube.com/watch?v=${videoId}&hl=en`,
      `https://www.youtube-nocookie.com/embed/${videoId}?hl=en`,
    ].map(checkPlayerPage));
    if (fallbacks.includes("available")) availability = "available";
    else if (fallbacks.includes("unavailable")) availability = "unavailable";
  }
  if (availability === "unknown") {
    for (const html of pageResponses) {
      const credentials = innertubeCredentials(html);
      if (!credentials) continue;
      try {
        const upstream = await fetch(`https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(credentials.apiKey)}`, {
          method: "POST",
          signal: AbortSignal.timeout(4500),
          headers: {
            "Content-Type": "application/json",
            "Origin": "https://www.youtube.com",
            "Referer": `https://www.youtube.com/watch?v=${videoId}`,
          },
          body: JSON.stringify({
            context: { client: { clientName: "WEB", clientVersion: credentials.clientVersion, hl: "en", gl: "US" } },
            videoId,
          }),
        });
        const body = await upstream.text();
        const blocked = youtubeBlockReason(upstream.status, body, upstream.url);
        if (blocked) blockedReason = blocked;
        if (!upstream.ok) continue;
        try {
          const result = JSON.parse(body);
          availability = playerCaptionAvailability(result.playerResponse || result, videoId);
          if (availability !== "unknown") break;
        } catch { /* Continue to the timedtext probe when the response is malformed. */ }
      } catch { /* A transient player API failure is not proof of a YouTube block. */ }
    }
  }
  if (availability === "unknown") {
    try {
      const tracks = await fetch(`https://www.youtube.com/api/timedtext?type=list&v=${videoId}`, {
        signal: AbortSignal.timeout(3000),
      });
      const body = await tracks.text();
      const blocked = youtubeBlockReason(tracks.status, body, tracks.url);
      if (blocked) blockedReason = blocked;
      // An empty response can also mean throttling, so only trust positive evidence.
      if (tracks.ok && /<track\s[^>]*lang_code=/.test(body)) availability = "available";
    } catch { /* Preserve unknown when YouTube blocks either lookup. */ }
  }
  if (availability === "unknown" && blockedReason) {
    return jsonResponse({ ok: true, availability: "blocked", reason: blockedReason }, 200, request, env);
  }
  return jsonResponse({ ok: true, availability, ...(availability === "unknown" ? { reason: "metadata_missing" } : {}) }, 200, request, env);
}

async function redeploySite(request, env) {
  if (!isAllowedPagesOrigin(request, env) || !await hasOwnerSession(request, env)) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  if (!configuredForDispatch(env)) return jsonResponse({ ok: false, error: "bridge_not_configured" }, 503, request, env);
  const token = await createInstallationToken(env, { actions: "write" });
  const repo = `${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}`;
  const result = await fetch(`${GITHUB_API}/repos/${repo}/actions/workflows/publish-public-site.yml/dispatches`, {
    method: "POST",
    headers: githubHeaders(token),
    body: JSON.stringify({ ref: "main", inputs: { dry_run: "false" } }),
  });
  return result.ok
    ? jsonResponse({ ok: true }, 202, request, env)
    : jsonResponse({ ok: false, error: "publish_dispatch_failed" }, 502, request, env);
}

async function dispatchWorkflow(request, env) {
  const origin = request.headers.get("Origin") || "";
  if (origin !== env.PAGES_ORIGIN) return jsonResponse({ ok: false, error: "origin_not_allowed" }, 403, request, env);
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 415, request, env);
  }

  const authorization = request.headers.get("Authorization") || "";
  const match = /^Bearer ([A-Za-z0-9_.-]{20,4096})$/.exec(authorization);
  if (!match || !(await verifySessionToken(match[1], env))) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  if (!configuredForDispatch(env)) return jsonResponse({ ok: false, error: "bridge_not_configured" }, 503, request, env);

  let body;
  try {
    body = await readJsonLimited(request);
  } catch {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  let youtubeUrl;
  try {
    youtubeUrl = canonicalizeYouTubeUrl(body.youtube_url);
  } catch {
    return jsonResponse({ ok: false, error: "invalid_youtube_url" }, 400, request, env);
  }

  const requestId = body.request_id;
  if (typeof requestId !== "string" || !/^[a-f0-9]{32}$/.test(requestId)) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  const language = body.output_language ?? "en";
  if (!["en", "zh", "fr", "de", "it", "ja", "ko", "pt", "ru", "es"].includes(language)) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  const tts = body.tts_engine;
  const stt = body.stt_engine;
  if ((tts !== undefined && !["qwen-kaggle", "qwen-kaggle-batch", "qwen-cpu", "edge"].includes(tts)) ||
      (stt !== undefined && !STT_ENGINES.has(stt))) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  const speechEngines = tts !== undefined || stt !== undefined
    ? { speech_engines: `${tts ?? "qwen-kaggle"}:${stt ?? "disabled"}` }
    : {};
  const mode = body.mode ?? "auto";
  if (!["auto", "single", "chunked"].includes(mode)) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  const formats = body.formats ?? ["concise"];
  if (!Array.isArray(formats) || !formats.length || formats.length !== 1 ||
      formats.some((name) => typeof name !== "string" || name.startsWith("system:") || !Object.hasOwn(PROMPT_FILES, name)) ||
      new Set(formats).size !== formats.length) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  const promptOverrides = body.prompt_overrides ?? {};
  if (!promptOverrides || typeof promptOverrides !== "object" || Array.isArray(promptOverrides) ||
      Object.keys(promptOverrides).length > 7 ||
      Object.entries(promptOverrides).some(([name, value]) =>
        (!formats.includes(name) && !(name.startsWith("system:") && mode !== "single" && Object.hasOwn(PROMPT_FILES, name))) ||
        typeof value !== "string" || !isValidPromptTemplate(value)) ||
      JSON.stringify(promptOverrides).length > 20_000) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }

  const record = dispatchRecord(env, requestId);
  const existing = await record.fetch("https://dispatch.internal/");
  if (existing.ok) return requestAccessResponse(request, env, requestId, 202);
  if (existing.status !== 404) throw new Error("dispatch_record_unavailable");
  const installationToken = await createInstallationToken(env);
  const progressToken = await createProgressToken(requestId, env);
  const videoId = new URL(youtubeUrl).searchParams.get("v");
  // Keep the workflow input bounded while supplying the complete practical
  // vocabulary needed to avoid tag variants.
  const existingKeywords = (await listLibraryKeywords(env)).slice(0, 500);
  const reservation = await record.fetch("https://dispatch.internal/", { method: "POST" });
  if (reservation.status === 409) return requestAccessResponse(request, env, requestId, 202);
  if (reservation.status !== 201) throw new Error("dispatch_reservation_unavailable");
  const repo = `${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}`;
  const dispatchResponse = await fetch(`${GITHUB_API}/repos/${repo}/actions/workflows/${encodeURIComponent(env.WORKFLOW_FILE)}/dispatches`, {
    method: "POST",
    headers: githubHeaders(installationToken),
    body: JSON.stringify({
      ref: env.WORKFLOW_REF,
      inputs: {
        youtube_url: youtubeUrl,
        request_id: requestId,
        status_token: progressToken,
        summary_mode: mode,
        output_language: language,
        ...speechEngines,
        summary_formats: formats.join(","),
        existing_keywords: JSON.stringify(existingKeywords),
        prompt_overrides: JSON.stringify(promptOverrides),
      },
    }),
  });
  if (!dispatchResponse.ok) {
    // Definitive validation and authorization errors mean no run was created.
    if ([400, 401, 403, 404, 422, 429].includes(dispatchResponse.status)) {
      await record.fetch("https://dispatch.internal/", { method: "DELETE" });
    }
    const errors = {
      400: "workflow_dispatch_invalid",
      401: "workflow_dispatch_unauthenticated",
      403: "workflow_dispatch_forbidden",
      404: "workflow_dispatch_not_found",
      422: "workflow_dispatch_invalid",
      429: "workflow_dispatch_rate_limited",
    };
    return jsonResponse({
      ok: false, error: errors[dispatchResponse.status] || "workflow_dispatch_failed",
    }, 502, request, env);
  }

  return requestAccessResponse(request, env, requestId, 202);
}

async function cancelWorkflow(request, env, requestId) {
  if (!isAllowedPagesOrigin(request, env)) {
    return jsonResponse({ ok: false, error: "origin_not_allowed" }, 403, request, env);
  }
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 415, request, env);
  }
  if (!/^[a-f0-9]{32}$/.test(requestId)) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }

  const bearer = /^Bearer ([A-Za-z0-9_.-]{20,4096})$/.exec(request.headers.get("Authorization") || "");
  if (!bearer || !(await verifyRequestCancelToken(bearer[1], requestId, env))) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  if (!configuredForDispatch(env)) {
    return jsonResponse({ ok: false, error: "bridge_not_configured" }, 503, request, env);
  }

  const token = await createInstallationToken(env, { actions: "write" });
  const run = await findRun(requestId, token, env);
  if (!run) {
    return jsonResponse({ ok: false, error: "request_not_found_yet" }, 409, request, env);
  }
  if (run.status === "completed") {
    return jsonResponse({ ok: true, state: run.conclusion === "cancelled" ? "cancelled" : "already_finished" }, 200, request, env);
  }

  const repo = `${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}`;
  const cancelResponse = await fetch(`${GITHUB_API}/repos/${repo}/actions/runs/${encodeURIComponent(run.id)}/cancel`, {
    method: "POST",
    headers: githubHeaders(token),
  });
  if (cancelResponse.status === 202) {
    return jsonResponse({ ok: true, state: "cancelling" }, 202, request, env);
  }

  // A run can finish between the lookup and cancellation request. Report its
  // current terminal state instead of turning that harmless race into an error.
  if (cancelResponse.status === 409 || cancelResponse.status === 422) {
    const latestResponse = await fetch(`${GITHUB_API}/repos/${repo}/actions/runs/${encodeURIComponent(run.id)}`, {
      headers: githubHeaders(token),
    });
    if (latestResponse.ok) {
      const latest = await latestResponse.json().catch(() => ({}));
      if (latest.status === "completed") {
        return jsonResponse({ ok: true, state: latest.conclusion === "cancelled" ? "cancelled" : "already_finished" }, 200, request, env);
      }
    }
  }
  return jsonResponse({ ok: false, error: "workflow_cancel_failed" }, 502, request, env);
}

function isValidPromptTemplate(template) {
  if (!template.trim() || template.length > 6_000) return false;
  const normalized = template.replaceAll("{{", "").replaceAll("}}", "");
  const fields = [...normalized.matchAll(/\{([^{}]*)\}/g)].map((match) => match[1]);
  const remainder = normalized.replace(/\{([^{}]*)\}/g, "");
  const allowed = new Set([
    "video_title", "channel", "video_url", "transcript_language",
    "output_language", "transcript", "source_context",
  ]);
  return !/[{}]/.test(remainder) && fields.every((field) => allowed.has(field)) &&
    fields.includes("transcript") && fields.includes("output_language");
}

async function createInstallationToken(env, permissions = { actions: "write" }) {
  const appJwt = await createGitHubAppJwt(env);
  const response = await fetch(`${GITHUB_API}/app/installations/${encodeURIComponent(env.GITHUB_APP_INSTALLATION_ID)}/access_tokens`, {
    method: "POST",
    headers: githubHeaders(appJwt),
    body: JSON.stringify({
      repositories: [env.REPOSITORY_NAME],
      permissions,
    }),
  });
  if (!response.ok) {
    const error = new Error("installation_token_failed");
    error.status = response.status;
    throw error;
  }
  const result = await response.json().catch(() => ({}));
  if (typeof result.token !== "string" || !result.token) throw new Error("installation_token_failed");
  return result.token;
}

async function getPrompts(request, env) {
  if (!isAllowedPagesOrigin(request, env) || !(await hasOwnerSession(request, env))) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  const token = await createInstallationToken(env, { contents: "read" });
  const prompts = {};
  for (const [name, path] of Object.entries(PROMPT_FILES)) {
    prompts[name] = await readRepositoryText(path, token, env);
  }
  return jsonResponse({ ok: true, prompts }, 200, request, env);
}

async function getLibrary(request, env, ctx) {
  if (!isAllowedPagesOrigin(request, env) || !(await hasOwnerSession(request, env))) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  if (!env.SUMMARY_DB) return jsonResponse({ ok: false, error: "library_unavailable" }, 503, request, env);
  const url = new URL(request.url);
  const offset = Number(url.searchParams.get("offset") || "0");
  const limit = Number(url.searchParams.get("limit") || "50");
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100_000 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  try {
    const forceSync = url.searchParams.get("refresh") === "1";
    const syncNeeded = forceSync || await shouldSyncLibraryArchives(env);
    if (syncNeeded) {
      const syncArchives = async () => {
        let syncPending = true;
        while (syncPending) syncPending = await importMissingLibraryArchives(request, env);
        await markLibraryArchivesSynced(env);
      };
      if (forceSync || !ctx?.waitUntil) await syncArchives();
      else ctx.waitUntil(syncArchives().catch(() => {}));
    }
  } catch {
    // Never present a stale/empty D1 result as the complete archive when the
    // private GitHub archive could not be checked.
    return jsonResponse({ ok: false, error: "library_archive_sync_unavailable" }, 503, request, env);
  }
  const [rows, count] = await Promise.all([
    env.SUMMARY_DB.prepare(
      "SELECT video_id, title, video_url, summarized_at, keywords_json, channel_name, channel_url, video_language, upload_date, upload_datetime, duration_seconds FROM summaries ORDER BY summarized_at DESC LIMIT ? OFFSET ?",
    ).bind(limit, offset).all(),
    env.SUMMARY_DB.prepare("SELECT COUNT(*) AS total FROM summaries").first(),
  ]);
  const items = (rows.results || []).map((row) => ({
    video_id: row.video_id,
    title: row.title,
    url: row.video_url,
    summarized_at: row.summarized_at,
    keywords: parseJsonArray(row.keywords_json),
    channel: row.channel_name,
    channel_url: row.channel_url,
    video_language: row.video_language,
    upload_date: row.upload_date,
    upload_datetime: row.upload_datetime,
    duration_seconds: row.duration_seconds,
  }));
  const total = Number(count?.total || 0);
  return jsonResponse({ ok: true, items, total, next_offset: offset + items.length < total ? offset + items.length : null }, 200, request, env);
}

const LIBRARY_ARCHIVE_SYNC_INTERVAL_MS = 60_000;

async function shouldSyncLibraryArchives(env) {
  const row = await env.SUMMARY_DB.prepare(
    "SELECT checked_at FROM library_sync_state WHERE sync_key = ?",
  ).bind("archives").first();
  const checkedAt = row?.checked_at ? Date.parse(row.checked_at) : NaN;
  return !Number.isFinite(checkedAt) || Date.now() - checkedAt >= LIBRARY_ARCHIVE_SYNC_INTERVAL_MS;
}

async function markLibraryArchivesSynced(env) {
  const now = new Date().toISOString();
  await env.SUMMARY_DB.prepare(
    "INSERT INTO library_sync_state (sync_key, checked_at) VALUES (?, ?) ON CONFLICT(sync_key) DO UPDATE SET checked_at = excluded.checked_at",
  ).bind("archives", now).run();
}

async function readArchiveBytes(response, limit) {
  const size = Number(response.headers.get("Content-Length") || "0");
  if (size > limit || !response.body) throw new Error("archive_too_large_or_empty");
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error("archive_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(...chunks);
}

async function readRepositoryArchive(repo, path, ref, token, expected = {}) {
  if (Number(expected.size || 0) > MAX_ARCHIVE_COMPRESSED_BYTES) throw new Error("archive_too_large");
  const url = new URL(`${GITHUB_API}/repos/${repo}/contents/${path}`);
  url.searchParams.set("ref", ref);
  // Contents object responses omit inline base64 beyond 1 MiB.
  const response = await fetch(url, {
    headers: {...githubHeaders(token), Accept:"application/vnd.github.object+json"},
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error("archive_content_unavailable");
  const content = await readJsonLimited(response, 2 * 1024 * 1024);
  if (expected.sha && content.sha && expected.sha !== content.sha) throw new Error("archive_record_mismatch");
  const sha = content.sha || expected.sha || null;
  const size = content.size ?? expected.size;
  if (size != null && (!Number.isSafeInteger(size) || size <= 0 || size > MAX_ARCHIVE_COMPRESSED_BYTES)) throw new Error("archive_too_large");
  let compressed;
  if (content.encoding === "base64" && typeof content.content === "string" && content.content.trim()) {
    compressed = decodeBase64(content.content.replace(/\s/g, ""));
  } else {
    if (!/^[a-f0-9]{40}$/.test(sha || "")) throw new Error("archive_blob_sha_invalid");
    const blob = await fetch(`${GITHUB_API}/repos/${repo}/git/blobs/${sha}`, {
      headers: {...githubHeaders(token), Accept:"application/vnd.github.raw+json"},
      signal: AbortSignal.timeout(20000),
    });
    if (!blob.ok) throw new Error("archive_blob_unavailable");
    compressed = await readArchiveBytes(blob, MAX_ARCHIVE_COMPRESSED_BYTES);
    // Verify that the raw response is the exact immutable Git object requested.
    const gitHeader = encoder.encode(`blob ${compressed.byteLength}\0`);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", concatBytes(gitHeader, compressed)));
    const actualSha = [...digest].map(b => b.toString(16).padStart(2,"0")).join("");
    if (actualSha !== sha) throw new Error("archive_blob_sha_mismatch");
  }
  if (compressed.byteLength > MAX_ARCHIVE_COMPRESSED_BYTES ||
      (size != null && compressed.byteLength !== size)) throw new Error("archive_size_mismatch");
  const decompressed = new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip")));
  const bytes = await readArchiveBytes(decompressed, MAX_ARCHIVE_EXPANDED_BYTES);
  const record = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes));
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("archive_record_invalid");
  return {record, sha};
}

async function importMissingLibraryArchives(request, env) {
  const known = await env.SUMMARY_DB.prepare("SELECT video_id, archive_sha FROM summaries").all();
  const knownRecords = known.results || [];
  const knownIds = new Set(knownRecords.map((row) => row.video_id));
  const knownShas = new Map(knownRecords.map((row) => [row.video_id, row.archive_sha]));
  const token = await createInstallationToken(env, { contents: "read" });
  const repo = `${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}`;
  const listingUrl = new URL(`${GITHUB_API}/repos/${repo}/contents/learning-bank`);
  listingUrl.searchParams.set("ref", env.WORKFLOW_REF);
  const listingResponse = await fetch(listingUrl, { headers: githubHeaders(token), signal: AbortSignal.timeout(12000) });
  if (listingResponse.status === 404) {
    for (let index = 0; index < knownRecords.length; index += 20) {
      await removeLibraryRows(env,knownRecords.slice(index,index + 20).map((row) => row.video_id));
    }
    return false;
  }
  if (!listingResponse.ok) throw new Error("archive_listing_unavailable");
  const files = await listingResponse.json().catch(() => null);
  if (!Array.isArray(files) || files.length >= 1000) throw new Error("archive_listing_invalid_or_truncated");
  const archiveFiles = files
    .filter((file) => file?.type === "file" && /^([A-Za-z0-9_-]{11})\.json\.gz$/.test(file.name || ""));
  const archivedIds = new Set(archiveFiles.map((file) => file.name.slice(0,-8)));
  const staleIds = [...knownIds].filter((videoId) => !archivedIds.has(videoId));
  for (let index = 0; index < staleIds.length; index += 20) {
    await removeLibraryRows(env,staleIds.slice(index,index + 20));
  }
  const missing = archiveFiles
    .filter((file) => !knownIds.has(file.name.slice(0, -8)) || (file.sha && knownShas.get(file.name.slice(0, -8)) !== file.sha));
  const batch = missing.slice(0, 20);
  for (const file of batch) {
    const videoId = file.name.slice(0, -8);
    const {record, sha} = await readRepositoryArchive(repo, `learning-bank/${file.name}`, env.WORKFLOW_REF, token, file);
    if (record.video_id !== videoId) throw new Error("archive_record_mismatch");
    const saved = await persistLibraryRecord({
      video_id: videoId,
      title: record.title,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      output_language: record.output_language || "en",
      summaries: record.summaries,
      keywords: Array.isArray(record.keywords) ? record.keywords : [],
      channel: record.channel || null,
      channel_url: record.channel_url || null,
      video_language: record.video_language || null,
      upload_date: record.upload_date || null,
      upload_datetime: record.upload_datetime || null,
      duration_seconds: record.duration_seconds ?? null,
      transcript_language: record.transcript_language || null,
      transcript_type: record.transcript_type || null,
      transcript_is_auto_translated: record.transcript_is_auto_translated === true,
      summary_formats: Array.isArray(record.summary_formats) ? record.summary_formats : Object.keys(record.summaries || {}),
      transcript: typeof record.transcript === "string" ? record.transcript : "",
      reproducibility: record.reproducibility && typeof record.reproducibility === "object" ? record.reproducibility : {},
      summarized_at: record.summarized_at || null,
      knowledge: record.knowledge,
      archive_sha: sha,
    }, request, env);
    if (!saved.ok) throw new Error("archive_record_invalid");
  }
  return missing.length > batch.length;
}

const KNOWLEDGE_RELATIONS = new Set(["DUPLICATE", "REFINEMENT", "CONTRADICTION", "EVOLUTION", "RELATED"]);
const KNOWLEDGE_ID = /^[a-f0-9]{64}$/;

function validateKnowledge(payload, videoId, summaries) {
  if (payload == null) return null;
  if (payload.schema_version !== 1 || !KNOWLEDGE_ID.test(payload.fingerprint || "") ||
      !Array.isArray(payload.entries) || payload.entries.length > 100 ||
      !Array.isArray(payload.relations) || payload.relations.length > 800 ||
      JSON.stringify(payload).length > 500000) throw new Error("invalid_knowledge");
  const ids = new Set();
  for (const e of payload.entries) {
    if (!e || !KNOWLEDGE_ID.test(e.id || "") || ids.has(e.id) || e.video_id !== videoId ||
        !["claim", "event", "insight"].includes(e.kind) || !KNOWLEDGE_ID.test(e.source_hash || "") ||
        typeof e.text !== "string" || !e.text.trim() || e.text.length > 2000 ||
        typeof e.evidence !== "string" || !e.evidence.trim() ||
        typeof summaries[e.summary_format] !== "string" || !summaries[e.summary_format].includes(e.evidence) ||
        !Array.isArray(e.topics) || e.topics.length < 1 || e.topics.length > 10 ||
        e.topics.some(t => typeof t !== "string" || !t.trim() || t.length > 100)) throw new Error("invalid_entry");
    if (e.event_date != null || e.date_evidence != null) {
      if (!validBriefingDay(e.event_date) || typeof e.date_evidence !== "string" ||
          !e.evidence.includes(e.date_evidence) || explicitKnowledgeDate(e.date_evidence) !== e.event_date) throw Error("invalid_event_date");
    }
    ids.add(e.id);
  }
  for (const r of payload.relations) {
    if (!r || !ids.has(r.source) || !KNOWLEDGE_ID.test(r.target || "") || r.source === r.target ||
        !KNOWLEDGE_RELATIONS.has(r.relation)) throw new Error("invalid_relation");
  }
  return payload;
}

function explicitKnowledgeDate(value) {
  if (validBriefingDay(value)) return value;
  const months=["january","february","march","april","may","june","july","august","september","october","november","december"];
  const dmy=/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/.exec(value);
  const mdy=/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/.exec(value);
  if(!dmy&&!mdy)return null;
  const month=months.indexOf((dmy?dmy[2]:mdy[1]).toLowerCase())+1;
  const normalized=(dmy?dmy[3]:mdy[3])+"-"+String(month).padStart(2,"0")+"-"+String(Number(dmy?dmy[1]:mdy[2])).padStart(2,"0");
  return validBriefingDay(normalized)?normalized:null;
}

function validBriefingDay(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
}

async function requestBriefing(request, env) {
  if (!isAllowedPagesOrigin(request,env) || !await hasOwnerSession(request,env)) return jsonResponse({ok:false,error:"unauthorized"},401,request,env);
  const body=await readJsonLimited(request).catch(()=>null);
  if (!body || typeof body.topic!=="string" || !body.topic.trim() || body.topic.length>100 ||
      typeof body.language!=="string" || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(body.language) ||
      ![5,15,30].includes(body.minutes) || !["published","event"].includes(body.date_basis||"published") || typeof body.audio!=="boolean" || typeof body.related!=="boolean" ||
      (body.start && !validBriefingDay(body.start)) || (body.end && !validBriefingDay(body.end)) ||
      (body.start && body.end && body.start>body.end)) return jsonResponse({ok:false,error:"invalid_briefing"},400,request,env);
  const id=crypto.randomUUID().replaceAll("-","");
  const repo=env.REPOSITORY_OWNER+"/"+env.REPOSITORY_NAME;
  try {
    const token=await createInstallationToken(env,{actions:"write"});
    const result=await fetch(GITHUB_API+"/repos/"+repo+"/actions/workflows/knowledge-briefing.yml/dispatches",{
      method:"POST",headers:githubHeaders(token),signal:AbortSignal.timeout(12000),
      body:JSON.stringify({ref:env.WORKFLOW_REF,inputs:{request_id:id,topic:body.topic.trim(),language:body.language,
        minutes:String(body.minutes),start:body.start||"",end:body.end||"",date_basis:body.date_basis||"published",audio:String(body.audio),related:String(body.related)}})
    });
    if(!result.ok) return jsonResponse({ok:false,error:result.status===404?"briefing_workflow_unavailable":"briefing_dispatch_failed"},502,request,env);
    return jsonResponse({ok:true,request_id:id,state:"queued",actions_url:"https://github.com/"+repo+"/actions/workflows/knowledge-briefing.yml"},202,request,env);
  } catch {return jsonResponse({ok:false,error:"briefing_dispatch_unconfirmed"},502,request,env);}
}

async function getBriefingStatus(request,env,id) {
  if (!isAllowedPagesOrigin(request,env) || !await hasOwnerSession(request,env)) return jsonResponse({ok:false,error:"unauthorized"},401,request,env);
  if(!/^[a-f0-9]{32}$/.test(id))return jsonResponse({ok:false,error:"invalid_request"},400,request,env);
  const repo=env.REPOSITORY_OWNER+"/"+env.REPOSITORY_NAME;
  const actions=GITHUB_API+"/repos/"+repo+"/actions";
  try {
    const token=await createInstallationToken(env,{actions:"read"});
    const url=new URL(actions+"/workflows/knowledge-briefing.yml/runs");
    url.searchParams.set("branch",env.WORKFLOW_REF);url.searchParams.set("event","workflow_dispatch");url.searchParams.set("per_page","100");
    const result=await fetch(url,{headers:githubHeaders(token),signal:AbortSignal.timeout(10000)});
    if(!result.ok)throw Error("run_lookup_failed");
    const runs=(await result.json()).workflow_runs||[];
    const run=runs.find(r=>r.display_title==="Knowledge briefing request "+id && r.head_branch===env.WORKFLOW_REF);
    if(!run)return jsonResponse({ok:true,state:"queued"},200,request,env);
    if(!Number.isSafeInteger(run.id)||run.id<=0)throw Error("invalid_run");
    const actions_url="https://github.com/"+repo+"/actions/runs/"+run.id;
    if(run.status!=="completed")return jsonResponse({ok:true,state:run.status==="in_progress"?"running":"queued",actions_url},200,request,env);
    if(run.conclusion!=="success")return jsonResponse({ok:true,state:"failed",actions_url},200,request,env);
    const artifacts=await fetch(actions+"/runs/"+run.id+"/artifacts?per_page=100",{headers:githubHeaders(token),signal:AbortSignal.timeout(10000)});
    if(!artifacts.ok)throw Error("artifact_lookup_failed");
    const artifact=((await artifacts.json()).artifacts||[]).find(a=>a.name==="briefing-"+id&&!a.expired&&Number.isSafeInteger(a.id)&&a.id>0);
    return jsonResponse({ok:true,state:artifact?"completed":"unavailable",actions_url,
      ...(artifact?{download_url:actions_url+"/artifacts/"+artifact.id,expires_at:artifact.expires_at}:{})},200,request,env);
  } catch {return jsonResponse({ok:false,error:"briefing_status_unavailable"},503,request,env);}
}

async function getLibraryKnowledge(request, env) {
  if (!isAllowedPagesOrigin(request, env) || !(await hasOwnerSession(request, env))) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  if (!env.SUMMARY_DB) return jsonResponse({ ok: false, error: "library_unavailable" }, 503, request, env);
  const url = new URL(request.url);
  const topic = url.searchParams.get("topic") || "";
  const dateBasis = url.searchParams.get("date_basis") || "published";
  const start = url.searchParams.get("start") || "";
  const end = url.searchParams.get("end") || "";
  const offset = Number(url.searchParams.get("offset") || "0");
  const limit = Number(url.searchParams.get("limit") || "50");
  if (!["published","event"].includes(dateBasis) || (start && !validBriefingDay(start)) || (end && !validBriefingDay(end)) || (start && end && start>end) || topic.length > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 100000 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  // Read only: neither opening nor refreshing the map can initiate upstream
  // synchronization. Cron populates D1 from persisted repository knowledge.
  try {
    if (url.searchParams.get("view") === "topics") {
      const topicsSql = `WITH topic_rows AS (
        SELECT DISTINCT s.video_id, json_extract(e.value, '$.id') AS entry_id, t.value AS label
        FROM summaries s, json_each(s.knowledge_json, '$.entries') e, json_each(e.value, '$.topics') t
      )`;
      const result = await env.SUMMARY_DB.prepare(
        topicsSql + ` SELECT label, COUNT(*) AS entry_count, COUNT(DISTINCT video_id) AS video_count
         FROM topic_rows WHERE (? = '' OR instr(lower(label), lower(?)) > 0)
         GROUP BY label ORDER BY entry_count DESC, label LIMIT ? OFFSET ?`
      ).bind(topic, topic, limit + 1, offset).all();
      const topics = (result.results || []).slice(0, limit);
      const labels = JSON.stringify(topics.map(t => t.label));
      const edges = topics.length > 1 ? await env.SUMMARY_DB.prepare(
        topicsSql + ` SELECT a.label AS source, b.label AS target, COUNT(*) AS weight
         FROM topic_rows a JOIN topic_rows b ON a.entry_id = b.entry_id AND a.label < b.label
         WHERE a.label IN (SELECT value FROM json_each(?)) AND b.label IN (SELECT value FROM json_each(?))
         GROUP BY a.label, b.label ORDER BY weight DESC, source, target LIMIT 150`
      ).bind(labels, labels).all() : {results:[]};
      const coverage = await env.SUMMARY_DB.prepare(
        "SELECT COUNT(*) AS total, COUNT(CASE WHEN json_type(knowledge_json, '$.entries') = 'array' THEN 1 END) AS indexed FROM summaries"
      ).first();
      const sync = await env.SUMMARY_DB.prepare("SELECT checked_at FROM library_sync_state WHERE sync_key = ?").bind("archives").first();
      return jsonResponse({ok:true, topics, edges:edges.results || [], coverage, synced_at:sync?.checked_at || null,
        next_offset:(result.results || []).length > limit ? offset + limit : null}, 200, request, env);
    }
    const exact = url.searchParams.get("exact") === "1";
    const topicPredicate = exact ? "t.value = ?" : "instr(lower(t.value), lower(?)) > 0";
    const timelineDate = dateBasis==="event" ? "json_extract(e.value, '$.event_date')" : "COALESCE(s.upload_date, substr(s.upload_datetime,1,10))";
    const rows = await env.SUMMARY_DB.prepare(
       `SELECT s.video_id, s.title, s.video_url, COALESCE(s.upload_date, substr(s.upload_datetime,1,10)) AS published, e.value AS entry_json
       FROM summaries s, json_each(s.knowledge_json, '$.entries') e
       WHERE (? = '' OR EXISTS (SELECT 1 FROM json_each(e.value, '$.topics') t WHERE ${topicPredicate}))
         AND (? = '' OR ${timelineDate} >= ?)
         AND (? = '' OR ${timelineDate} <= ?)
       ORDER BY ${timelineDate} IS NULL, ${timelineDate}, s.video_id, json_extract(e.value, '$.id') LIMIT ? OFFSET ?`
    ).bind(topic, topic, start, start, end, end, limit + 1, offset).all();
    const items = (rows.results || []).slice(0, limit).map(row => ({
      ...JSON.parse(row.entry_json), title: row.title, url: row.video_url, published:row.published || null,
    }));
    // Filter both endpoints against currently indexed sources; deleted/replaced
    // archives cannot leave visible dangling edges.
    const ids = items.map(e => e.id);
    let relations = [];
    if (ids.length) {
      const result = await env.SUMMARY_DB.prepare(
        `WITH entries AS (SELECT json_extract(e.value,'$.id') AS id FROM summaries s, json_each(s.knowledge_json,'$.entries') e)
         SELECT DISTINCT r.value AS relation_json FROM summaries s, json_each(s.knowledge_json,'$.relations') r
         JOIN entries a ON a.id=json_extract(r.value,'$.source')
         JOIN entries b ON b.id=json_extract(r.value,'$.target')
         WHERE json_extract(r.value,'$.source') IN (SELECT value FROM json_each(?))
            OR json_extract(r.value,'$.target') IN (SELECT value FROM json_each(?))
         LIMIT 1000`
      ).bind(JSON.stringify(ids), JSON.stringify(ids)).all();
      relations = (result.results || []).map(row => JSON.parse(row.relation_json));
    }
    return jsonResponse({ ok: true, items, relations, next_offset: (rows.results || []).length > limit ? offset + limit : null }, 200, request, env);
  } catch {
    return jsonResponse({ ok: false, error: "knowledge_index_unavailable" }, 503, request, env);
  }
}

async function getLibraryKeywords(request, env) {
  if (!isAllowedPagesOrigin(request, env) || !(await hasOwnerSession(request, env))) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  try {
    return jsonResponse({ ok: true, keywords: await listLibraryKeywords(env) }, 200, request, env);
  } catch {
    return jsonResponse({ ok: false, error: "library_unavailable" }, 503, request, env);
  }
}

async function getLibraryVideo(request, env, videoId) {
  if (!isAllowedPagesOrigin(request, env) || !(await hasOwnerSession(request, env))) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  if (!env.SUMMARY_DB) return jsonResponse({ ok: false, error: "library_unavailable" }, 503, request, env);
  const row = await env.SUMMARY_DB.prepare(
    "SELECT video_id, title, video_url, summarized_at, output_language, summaries_json, keywords_json, channel_name, channel_url, video_language, upload_date, upload_datetime, duration_seconds, transcript_language, transcript_type, transcript_is_auto_translated, summary_formats_json, transcript, reproducibility_json, knowledge_json FROM summaries WHERE video_id = ?",
  ).bind(videoId).first();
  if (!row) return jsonResponse({ ok: false, error: "not_found" }, 404, request, env);
  const payload = parseJsonObject(row.knowledge_json);
  let knowledge = null;
  if (Array.isArray(payload?.entries)) {
    // All active edges in either direction, including links added by later videos.
    const result = await env.SUMMARY_DB.prepare(
      `WITH entries AS (
         SELECT s.video_id, s.title, json_extract(e.value,'$.id') AS id,
                json_extract(e.value,'$.text') AS text
         FROM summaries s, json_each(s.knowledge_json,'$.entries') e
       )
       SELECT DISTINCT json_extract(r.value,'$.source') AS source,
              json_extract(r.value,'$.target') AS target,
              json_extract(r.value,'$.relation') AS relation,
              a.video_id AS source_video_id, a.title AS source_title, a.text AS source_text,
              b.video_id AS target_video_id, b.title AS target_title, b.text AS target_text
       FROM summaries s, json_each(s.knowledge_json,'$.relations') r
       JOIN entries a ON a.id=json_extract(r.value,'$.source')
       JOIN entries b ON b.id=json_extract(r.value,'$.target')
       WHERE a.video_id=? OR b.video_id=?
       ORDER BY source, target, relation LIMIT 1001`
    ).bind(videoId,videoId).all();
    const rows = result.results || [];
    knowledge = {
      entries:payload.entries,
      topics:[...new Set(payload.entries.flatMap(e=>e.topics || []))].sort(),
      relations:rows.slice(0,1000).map(r=>({
        source:r.source,target:r.target,relation:r.relation,
        source_entry:{id:r.source,video_id:r.source_video_id,title:r.source_title,text:r.source_text},
        target_entry:{id:r.target,video_id:r.target_video_id,title:r.target_title,text:r.target_text},
      })),
      relations_truncated:rows.length>1000,
    };
  }
  return jsonResponse({
    ok: true,
    item: {
      video_id: row.video_id,
      title: row.title,
      url: row.video_url,
      summarized_at: row.summarized_at,
      output_language: row.output_language,
      summaries: parseJsonObject(row.summaries_json),
      keywords: parseJsonArray(row.keywords_json),
      channel: row.channel_name,
      channel_url: row.channel_url,
      video_language: row.video_language,
      upload_date: row.upload_date,
      upload_datetime: row.upload_datetime,
      duration_seconds: row.duration_seconds,
      transcript_language: row.transcript_language,
      transcript_type: row.transcript_type,
      transcript_is_auto_translated: Boolean(row.transcript_is_auto_translated),
      summary_formats: parseJsonArray(row.summary_formats_json),
      transcript: row.transcript || "",
      reproducibility: parseJsonObject(row.reproducibility_json),
      knowledge,
    },
  }, 200, request, env);
}

async function saveLibraryRecord(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  const bearer = /^Bearer ([A-Za-z0-9_.-]{20,4096})$/.exec(authorization);
  if (request.headers.has("Origin") || !bearer) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  let body;
  try {
    body = await readJsonLimited(request, MAX_LIBRARY_RECORD_BYTES);
  } catch {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  if (!/^[a-f0-9]{32}$/.test(body.request_id || "") ||
      !(await verifyArchiveWriteToken(bearer[1], body.request_id, body.video_id, env))) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  return persistLibraryRecord({ ...body, knowledge: undefined, archive_sha: null }, request, env);
}

async function syncLibraryRecord(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  const bearer = /^Bearer ([A-Za-z0-9_.-]{20,4096})$/.exec(authorization);
  if (request.headers.has("Origin") || !bearer) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  const body = await readJsonLimited(request).catch(() => null);
  if (!body || !/^\d+$/.test(String(body.run_id || "")) || !/^[a-f0-9]{32}$/.test(body.request_id || "")) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  const repo = `${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}`;
  let sourceRun;
  let appToken;
  try {
    // The calling workflow token is repo-scoped. The Worker App independently
    // confirms the completed summarization run and reads its private archive.
    const callerResponse = await fetch(`${GITHUB_API}/repos/${repo}`, {
      headers: githubHeaders(bearer[1]), signal: AbortSignal.timeout(8000),
    });
    if (!callerResponse.ok) return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);

    appToken = await createInstallationToken(env, { actions: "read", contents: "read", statuses: "write" });
    const runResponse = await fetch(`${GITHUB_API}/repos/${repo}/actions/runs/${encodeURIComponent(body.run_id)}`, {
      headers: githubHeaders(appToken), signal: AbortSignal.timeout(8000),
    });
    if (!runResponse.ok) return jsonResponse({ ok: false, error: "run_not_found" }, 404, request, env);
    const run = sourceRun = await runResponse.json().catch(() => ({}));
    const workflowResponse = await fetch(`${GITHUB_API}/repos/${repo}/actions/workflows/${encodeURIComponent(env.WORKFLOW_FILE)}`, {
      headers: githubHeaders(appToken), signal: AbortSignal.timeout(8000),
    });
    if (!workflowResponse.ok) throw new Error("workflow_lookup_failed");
    const workflow = await workflowResponse.json().catch(() => ({}));
    if (run.workflow_id !== workflow.id || run.event !== "workflow_dispatch" ||
        run.status !== "completed" || run.conclusion !== "success" || run.head_branch !== env.WORKFLOW_REF ||
        run.display_title !== `YouTube summary request ${body.request_id}`) {
      return jsonResponse({ ok: false, error: "run_not_allowed" }, 403, request, env);
    }

    const videoId = await findRunArchive(repo, run, body.request_id, appToken);
    const archivePath = `learning-bank/${videoId.videoId}.json.gz`;
    const commitResponse = await fetch(`${GITHUB_API}/repos/${repo}/commits/${videoId.commitSha}`, {
      headers: githubHeaders(appToken), signal: AbortSignal.timeout(8000),
    });
    if (!commitResponse.ok) throw new Error("archive_commit_unavailable");
    const commit = await commitResponse.json().catch(() => ({}));
    const archiveFile = Array.isArray(commit.files) && commit.files.find(file => file.filename === archivePath);
    if (!archiveFile) throw new Error("archive_commit_mismatch");
    const {record, sha} = await readRepositoryArchive(repo, archivePath, videoId.commitSha, appToken, archiveFile);
    if (record.video_id !== videoId.videoId ||
        (record.request_id && record.request_id !== body.request_id)) throw new Error("archive_record_mismatch");
    const saved = await persistLibraryRecord({
      video_id: record.video_id,
      title: record.title,
      url: `https://www.youtube.com/watch?v=${record.video_id}`,
      output_language: record.output_language || body.output_language || "en",
      summaries: record.summaries,
      keywords: Array.isArray(record.keywords) ? record.keywords : [],
      channel: record.channel || null,
      channel_url: record.channel_url || null,
      video_language: record.video_language || null,
      upload_date: record.upload_date || null,
      upload_datetime: record.upload_datetime || null,
      duration_seconds: record.duration_seconds ?? null,
      transcript_language: record.transcript_language || null,
      transcript_type: record.transcript_type || null,
      transcript_is_auto_translated: record.transcript_is_auto_translated === true,
      summary_formats: Array.isArray(record.summary_formats) ? record.summary_formats : Object.keys(record.summaries || {}),
      transcript: typeof record.transcript === "string" ? record.transcript : "",
      summarized_at: record.summarized_at || null,
      reproducibility: record.reproducibility && typeof record.reproducibility === "object" ? record.reproducibility : {},
      knowledge: record.knowledge,
      archive_sha: sha,
    }, request, env);
    if (!saved.ok) {
      await writeLibrarySyncStatus(run, body.request_id, "library_sync_failed", appToken, env).catch(() => {});
      return saved;
    }
    await writeLibrarySyncStatus(run, body.request_id, "library_archived", appToken, env).catch(() => {});
    return jsonResponse({ ok: true, video_id: record.video_id, archived: true }, 200, request, env);
  } catch {
    if (sourceRun?.head_sha && appToken) {
      await writeLibrarySyncStatus(sourceRun, body.request_id, "library_sync_failed", appToken, env).catch(() => {});
    }
    return jsonResponse({ ok: false, error: "library_sync_failed" }, 502, request, env);
  }
}

async function findRunArchive(repo, run, requestId, token) {
  const url = new URL(`${GITHUB_API}/repos/${repo}/commits`);
  url.searchParams.set("path", "learning-bank");
  url.searchParams.set("per_page", "100");
  const response = await fetch(url, { headers: githubHeaders(token), signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error("archive_history_unavailable");
  const commits = await response.json().catch(() => []);
  const start = Date.parse(run.run_started_at || run.created_at) - 5 * 60 * 1000;
  const end = Date.parse(run.updated_at) + 5 * 60 * 1000;
  const candidates = (Array.isArray(commits) ? commits : []).flatMap((item) => {
    const match = /^Archive summary ([A-Za-z0-9_-]{11})(?: request ([a-f0-9]{32}))?$/.exec(item.commit?.message || "");
    const created = Date.parse(item.commit?.author?.date || "");
    if (!match || !Number.isFinite(created) || created < start || created > end) return [];
    return [{ videoId: match[1], requestId: match[2] || "", commitSha: item.sha, created }];
  });
  const exact = candidates.filter((item) => item.requestId === requestId);
  const legacy = candidates.filter((item) => !item.requestId);
  const matches = exact.length ? exact : legacy;
  if (matches.length !== 1) throw new Error(matches.length ? "archive_commit_ambiguous" : "archive_commit_not_found");
  return matches[0];
}

async function persistLibraryRecord(body, request, env) {
  if (!env.SUMMARY_DB) return jsonResponse({ ok: false, error: "library_unavailable" }, 503, request, env);

  let canonicalUrl;
  try {
    canonicalUrl = canonicalizeYouTubeUrl(body.url);
  } catch {
    return jsonResponse({ ok: false, error: "invalid_record" }, 400, request, env);
  }
  const videoId = new URL(canonicalUrl).searchParams.get("v");
  const metadataStrings = ["channel", "channel_url", "video_language", "upload_date", "upload_datetime", "transcript_language", "transcript_type"];
  const summaryFormats = body.summary_formats ?? Object.keys(body.summaries || {});
  if (body.video_id !== videoId || typeof body.title !== "string" || !body.title.trim() || body.title.length > 1000 ||
      typeof body.output_language !== "string" || !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(body.output_language) ||
      !body.summaries || typeof body.summaries !== "object" || Array.isArray(body.summaries) ||
      Object.keys(body.summaries).some((name) => !["concise", "detailed", "key_takeaways", "critical"].includes(name)) ||
      Object.keys(body.summaries).length === 0 ||
      Object.values(body.summaries).some((summary) => typeof summary !== "string" || summary.length > 200_000) ||
      !Array.isArray(body.keywords) || body.keywords.length > 3 ||
      metadataStrings.some((field) => body[field] != null && (typeof body[field] !== "string" || body[field].length > 500)) ||
      (body.upload_date != null && !/^\d{4}-\d{2}-\d{2}$/.test(body.upload_date)) ||
      (body.upload_datetime != null && !Number.isFinite(Date.parse(body.upload_datetime))) ||
      (body.duration_seconds != null && (!Number.isFinite(body.duration_seconds) || body.duration_seconds < 0 || body.duration_seconds > 86400)) ||
      (body.transcript_is_auto_translated != null && typeof body.transcript_is_auto_translated !== "boolean") ||
      !Array.isArray(summaryFormats) || summaryFormats.length > 4 ||
      summaryFormats.some((name) => !["concise", "detailed", "key_takeaways", "critical"].includes(name)) ||
      (body.transcript != null && (typeof body.transcript !== "string" || body.transcript.length > 500_000))) {
    return jsonResponse({ ok: false, error: "invalid_record" }, 400, request, env);
  }
  const reproducibility = body.reproducibility == null ? {} : body.reproducibility;
  if (!reproducibility || typeof reproducibility !== "object" || Array.isArray(reproducibility) || JSON.stringify(reproducibility).length > 100_000) {
    return jsonResponse({ ok: false, error: "invalid_record" }, 400, request, env);
  }
  let knowledge;
  try { knowledge = validateKnowledge(body.knowledge, videoId, body.summaries); }
  catch { return jsonResponse({ ok: false, error: "invalid_knowledge" }, 400, request, env); }
  const archiveSha = /^[a-f0-9]{40}$/.test(body.archive_sha || "") ? body.archive_sha : null;
  const keywordRecords = normalizeKeywords(body.keywords);
  const keywords = keywordRecords.map((item) => item.keyword);
  const summarizedAt = typeof body.summarized_at === "string" && Number.isFinite(Date.parse(body.summarized_at))
    ? body.summarized_at : new Date().toISOString();
  const now = new Date().toISOString();
  const statements = [
    env.SUMMARY_DB.prepare(
      "INSERT INTO summaries (video_id, title, video_url, summarized_at, output_language, summaries_json, keywords_json, updated_at, channel_name, video_language, upload_date, upload_datetime, duration_seconds, transcript_language, transcript_type, transcript_is_auto_translated, summary_formats_json, transcript, channel_url, reproducibility_json, archive_sha, knowledge_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET title=excluded.title, video_url=excluded.video_url, summarized_at=excluded.summarized_at, output_language=excluded.output_language, summaries_json=excluded.summaries_json, keywords_json=excluded.keywords_json, updated_at=excluded.updated_at, channel_name=excluded.channel_name, video_language=excluded.video_language, upload_date=excluded.upload_date, upload_datetime=excluded.upload_datetime, duration_seconds=excluded.duration_seconds, transcript_language=excluded.transcript_language, transcript_type=excluded.transcript_type, transcript_is_auto_translated=excluded.transcript_is_auto_translated, summary_formats_json=excluded.summary_formats_json, transcript=excluded.transcript, channel_url=excluded.channel_url, reproducibility_json=excluded.reproducibility_json, archive_sha=excluded.archive_sha, knowledge_json=excluded.knowledge_json",
    ).bind(videoId, body.title.trim(), canonicalUrl, summarizedAt, body.output_language, JSON.stringify(body.summaries), JSON.stringify(keywords), now,
      body.channel || null, body.video_language || null, body.upload_date || null, body.upload_datetime || null,
      body.duration_seconds ?? null, body.transcript_language || null, body.transcript_type || null,
      body.transcript_is_auto_translated ? 1 : 0, JSON.stringify(summaryFormats), body.transcript || "", body.channel_url || null, JSON.stringify(reproducibility), archiveSha, JSON.stringify(knowledge)),
    ...keywordRecords.map(({ keyword, normalized }) => env.SUMMARY_DB.prepare(
      "INSERT OR IGNORE INTO library_keywords (normalized, keyword) VALUES (?, ?)",
    ).bind(normalized, keyword)),
  ];
  await env.SUMMARY_DB.batch(statements);
  return jsonResponse({ ok: true, video_id: videoId, keywords }, 201, request, env);
}

async function writeLibrarySyncStatus(run, requestId, stateName, token, env) {
  const [state, description] = PROGRESS_STATES[stateName];
  const response = await fetch(`${GITHUB_API}/repos/${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}/statuses/${encodeURIComponent(run.head_sha)}`, {
    method: "POST",
    headers: githubHeaders(token),
    body: JSON.stringify({
      state,
      context: `youtubesum/request/${requestId}`,
      description,
      target_url: run.html_url || OWNER_ACTIONS_URL,
    }),
  });
  if (!response.ok) throw new Error("library_status_write_failed");
}

async function listLibraryKeywords(env) {
  if (!env.SUMMARY_DB) throw new Error("library_unavailable");
  const result = await env.SUMMARY_DB.prepare(
    "SELECT keyword FROM library_keywords ORDER BY normalized",
  ).all();
  return (result.results || []).map((row) => row.keyword);
}

function normalizeKeywords(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const keyword = value.normalize("NFKC").trim().replace(/\s+/g, " ");
    const normalized = keyword.toLocaleLowerCase("en-US");
    if (!keyword || keyword.length > 60 || /[\r\n\u0000-\u001f]/.test(keyword) || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push({ keyword, normalized });
  }
  return result.slice(0, 3);
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseJsonObject(value) {
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function readRepositoryText(path, token, env) {
  const repo = `${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}`;
  const url = new URL(`${GITHUB_API}/repos/${repo}/contents/${path}`);
  url.searchParams.set("ref", env.WORKFLOW_REF);
  const response = await fetch(url, { headers: githubHeaders(token) });
  if (!response.ok) throw new Error("prompt_catalog_unavailable");
  const item = await response.json().catch(() => ({}));
  if (item.encoding !== "base64" || typeof item.content !== "string") {
    throw new Error("prompt_catalog_unavailable");
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64(item.content.replace(/\s/g, "")));
  if (!text.trim() || text.length > 20_000) throw new Error("prompt_catalog_unavailable");
  return text;
}

async function getStatus(request, env, requestId = "") {
  const bearer = /^Bearer ([A-Za-z0-9_.-]{20,4096})$/.exec(request.headers.get("Authorization") || "");
  const sessionValid = bearer && await verifySessionToken(bearer[1], env);
  const statusValid = bearer && await verifyStatusReadToken(bearer[1], requestId, env);
  if (!isAllowedPagesOrigin(request, env) || !(sessionValid || statusValid)) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  if (!/^[a-f0-9]{32}$/.test(requestId)) {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  const token = await createInstallationToken(env, { actions: "read", statuses: "read" });
  const run = await findRun(requestId, token, env);
  if (!run) {
    return jsonResponse({ ok: true, request_id: requestId, state: "queued", message: "Waiting for GitHub Actions to show this request. If it stays here, check private Actions." }, 200, request, env);
  }
  const statusUrl = `${GITHUB_API}/repos/${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}/commits/${encodeURIComponent(run.head_sha)}/statuses?per_page=100`;
  const response = await fetch(statusUrl, { headers: githubHeaders(token) });
  if (!response.ok) throw new Error("status_unavailable");
  const statuses = await response.json().catch(() => []);
  const latest = Array.isArray(statuses)
    ? statuses.find((item) => item.context === `youtubesum/request/${requestId}`)
    : null;
  const events = Array.isArray(statuses)
    ? statuses.filter((item) => item.context === `youtubesum/request/${requestId}`)
      .reverse()
      .map((item) => ({
        state: item.description === "Email sent (SMTP accepted)" ? "success" : item.state,
        message: safeProgressMessage(item.description, item.state),
        updated_at: item.updated_at,
      }))
    : [];
  let state = "queued";
  let message = "Request accepted; waiting for the Windows runner.";
  if (latest) {
    state = latest.state === "success" ? "complete" : latest.state === "failure" || latest.state === "error" ? "failed" : "running";
    message = safeProgressMessage(latest.description, state);
  } else if (run.status === "in_progress") {
    state = "running";
    message = "The Windows runner is online and processing the request.";
  }
  if (run.status === "completed" && run.conclusion !== "success") {
    if (run.conclusion === "cancelled") {
      state = "cancelled";
      message = "The request was cancelled.";
    } else {
      if (state !== "failed" || message === PROGRESS_STATES.failed[1]) {
        message = "The private workflow failed before completion. Check private Actions for details.";
      }
      state = "failed";
    }
  } else if (run.status === "completed" && run.conclusion === "success" && state !== "complete" &&
      ![PROGRESS_STATES.library_sync_pending[1], PROGRESS_STATES.library_sync_failed[1]].includes(latest?.description)) {
    state = "complete";
    message = "Processing completed successfully.";
  }
  return jsonResponse({
    ok: true,
    request_id: requestId,
    state,
    message,
    events,
    actions_url: `https://github.com/${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}/actions/runs/${run.id}`,
    updated_at: latest?.updated_at || run.updated_at || run.created_at,
  }, 200, request, env);
}

async function findRun(requestId, token, env) {
  const repo = `${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}`;
  const url = new URL(`${GITHUB_API}/repos/${repo}/actions/workflows/${encodeURIComponent(env.WORKFLOW_FILE)}/runs`);
  url.searchParams.set("event", "workflow_dispatch");
  url.searchParams.set("per_page", "50");
  const response = await fetch(url, { headers: githubHeaders(token) });
  if (!response.ok) throw new Error("workflow_status_unavailable");
  const result = await response.json().catch(() => ({}));
  const title = `YouTube summary request ${requestId}`;
  return (result.workflow_runs || []).find((run) => run.display_title === title) || null;
}

async function receiveProgress(request, env) {
  let body;
  try {
    body = await readJsonLimited(request);
  } catch {
    return jsonResponse({ ok: false, error: "invalid_request" }, 400, request, env);
  }
  const authorization = request.headers.get("Authorization") || "";
  const match = /^Bearer ([A-Za-z0-9_.-]{20,4096})$/.exec(authorization);
  if (!match || !(await verifyProgressToken(match[1], body.request_id, env)) ||
      !/^[a-f0-9]{32}$/.test(body.request_id || "") || !/^\d+$/.test(String(body.run_id || "")) ||
      !Object.hasOwn(PROGRESS_STATES, body.state)) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  const token = await createInstallationToken(env, { actions: "read", statuses: "write" });
  const repo = `${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}`;
  const runResponse = await fetch(`${GITHUB_API}/repos/${repo}/actions/runs/${encodeURIComponent(body.run_id)}`, {
    headers: githubHeaders(token),
  });
  if (!runResponse.ok) return jsonResponse({ ok: false, error: "run_not_found" }, 404, request, env);
  const run = await runResponse.json().catch(() => ({}));
  if (run.display_title !== `YouTube summary request ${body.request_id}` || !/^[a-f0-9]{40}$/.test(run.head_sha || "")) {
    return jsonResponse({ ok: false, error: "run_not_allowed" }, 403, request, env);
  }
  const [state, description] = PROGRESS_STATES[body.state];
  const statusResponse = await fetch(`${GITHUB_API}/repos/${repo}/statuses/${run.head_sha}`, {
    method: "POST",
    headers: githubHeaders(token),
    body: JSON.stringify({
      state,
      context: `youtubesum/request/${body.request_id}`,
      description,
      target_url: OWNER_ACTIONS_URL,
    }),
  });
  if (!statusResponse.ok) throw new Error("progress_write_failed");
  return jsonResponse({ ok: true }, 202, request, env);
}

function safeProgressMessage(description, state) {
  const allowed = new Set(Object.values(PROGRESS_STATES).map((item) => item[1]));
  if (allowed.has(description)) return description;
  if (state === "complete") return "Email sent successfully.";
  if (state === "failed") return "The private workflow failed. Check private Actions for details.";
  return "The private runner is processing the request.";
}

function isAllowedPagesOrigin(request, env) {
  return (request.headers.get("Origin") || "") === env.PAGES_ORIGIN;
}

async function hasOwnerSession(request, env) {
  const match = /^Bearer ([A-Za-z0-9_.-]{20,4096})$/.exec(request.headers.get("Authorization") || "");
  return Boolean(match && await verifySessionToken(match[1], env));
}

async function createProgressToken(requestId, env, now = Date.now()) {
  const encoded = encodeBase64Url(encoder.encode(JSON.stringify({
    exp: Math.floor(now / 1000) + 48 * 60 * 60,
    request_id: requestId,
    scope: "progress",
  })));
  return `${encoded}.${encodeBase64Url(await signHmac(encoded, env.SESSION_SIGNING_SECRET))}`;
}

async function createStatusReadToken(requestId, env, now = Date.now()) {
  const encoded = encodeBase64Url(encoder.encode(JSON.stringify({
    exp: Math.floor(now / 1000) + 48 * 60 * 60,
    request_id: requestId,
    scope: "status:read",
  })));
  return `${encoded}.${encodeBase64Url(await signHmac(encoded, env.SESSION_SIGNING_SECRET))}`;
}

async function createRequestCancelToken(requestId, env, now = Date.now()) {
  const encoded = encodeBase64Url(encoder.encode(JSON.stringify({
    exp: Math.floor(now / 1000) + 48 * 60 * 60,
    request_id: requestId,
    scope: "request:cancel",
  })));
  return `${encoded}.${encodeBase64Url(await signHmac(encoded, env.SESSION_SIGNING_SECRET))}`;
}

async function verifyStatusReadToken(token, requestId, env, now = Date.now()) {
  if (!isConfiguredValue(env.SESSION_SIGNING_SECRET)) return false;
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 2) return false;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await crypto.subtle.importKey("raw", encoder.encode(env.SESSION_SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]),
      decodeBase64Url(parts[1]),
      encoder.encode(parts[0]),
    );
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
    return valid && payload.scope === "status:read" && payload.request_id === requestId &&
      Number.isInteger(payload.exp) && payload.exp > Math.floor(now / 1000);
  } catch {
    return false;
  }
}

async function verifyRequestCancelToken(token, requestId, env, now = Date.now()) {
  if (!isConfiguredValue(env.SESSION_SIGNING_SECRET)) return false;
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 2) return false;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await crypto.subtle.importKey("raw", encoder.encode(env.SESSION_SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]),
      decodeBase64Url(parts[1]),
      encoder.encode(parts[0]),
    );
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
    return valid && payload.scope === "request:cancel" && payload.request_id === requestId &&
      Number.isInteger(payload.exp) && payload.exp > Math.floor(now / 1000);
  } catch {
    return false;
  }
}

async function verifyProgressToken(token, requestId, env, now = Date.now()) {
  if (!isConfiguredValue(env.SESSION_SIGNING_SECRET)) return false;
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 2) return false;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await crypto.subtle.importKey("raw", encoder.encode(env.SESSION_SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]),
      decodeBase64Url(parts[1]),
      encoder.encode(parts[0]),
    );
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
    return valid && payload.scope === "progress" && payload.request_id === requestId && Number.isInteger(payload.exp) && payload.exp > Math.floor(now / 1000);
  } catch {
    return false;
  }
}

async function verifyArchiveWriteToken(token, requestId, videoId, env, now = Date.now()) {
  if (!isConfiguredValue(env.SESSION_SIGNING_SECRET)) return false;
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 2) return false;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await crypto.subtle.importKey("raw", encoder.encode(env.SESSION_SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]),
      decodeBase64Url(parts[1]),
      encoder.encode(parts[0]),
    );
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
    return valid && payload.scope === "archive:write" && payload.request_id === requestId && payload.video_id === videoId &&
      Number.isInteger(payload.exp) && payload.exp > Math.floor(now / 1000);
  } catch {
    return false;
  }
}

async function createGitHubAppJwt(env, now = Date.now()) {
  const issuedAt = Math.floor(now / 1000) - 60;
  const header = encodeBase64Url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = encodeBase64Url(encoder.encode(JSON.stringify({
    exp: issuedAt + 9 * 60,
    iat: issuedAt,
    iss: String(env.GITHUB_APP_ID),
  })));
  const message = `${header}.${payload}`;
  const keyBytes = parsePrivateKey(env.GITHUB_APP_PRIVATE_KEY);
  const key = await crypto.subtle.importKey(
    "pkcs8",
    keyBytes,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(message));
  return `${message}.${encodeBase64Url(new Uint8Array(signature))}`;
}

async function verifySessionToken(token, env, now = Date.now()) {
  if (!env.SESSION_SIGNING_SECRET || new TextEncoder().encode(env.SESSION_SIGNING_SECRET).length < 32) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  let payload;
  let signature;
  try {
    payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
    signature = decodeBase64Url(parts[1]);
  } catch {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.SESSION_SIGNING_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify("HMAC", key, signature, encoder.encode(parts[0]));
  return valid && payload.aud === env.PAGES_ORIGIN &&
    payload.login === String(env.ALLOWED_GITHUB_LOGIN).toLowerCase() &&
    payload.user_id === String(env.ALLOWED_GITHUB_USER_ID) &&
    Number.isInteger(payload.exp) && payload.exp > Math.floor(now / 1000);
}

function configuredForDispatch(env) {
  return [
    env.GITHUB_APP_ID, env.GITHUB_APP_INSTALLATION_ID, env.GITHUB_APP_PRIVATE_KEY,
    env.SESSION_SIGNING_SECRET, env.PAGES_ORIGIN, env.ALLOWED_GITHUB_LOGIN,
    env.ALLOWED_GITHUB_USER_ID, env.REPOSITORY_OWNER, env.REPOSITORY_NAME,
    env.WORKFLOW_FILE, env.WORKFLOW_REF,
  ].every(isConfiguredValue);
}

function isConfiguredValue(value) {
  return typeof value === "string" && value.trim().length > 0 && value !== "CONFIGURE_ME";
}

async function readJsonLimited(request, maxBytes = MAX_BODY_BYTES) {
  const declaredLength = Number(request.headers.get("Content-Length") || "0");
  if (declaredLength > maxBytes) throw new Error("request_too_large");
  if (!request.body) throw new Error("empty_request");
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("request_too_large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_json");
  return parsed;
}

function preflight(request, env) {
  const origin = request.headers.get("Origin") || "";
  const requestedMethod = request.headers.get("Access-Control-Request-Method") || "";
  const requestedHeaders = (request.headers.get("Access-Control-Request-Headers") || "")
    .toLowerCase().split(",").map((header) => header.trim()).filter(Boolean);
  const allowedHeaders = new Set(["authorization", "content-type"]);
  if (origin !== env.PAGES_ORIGIN || !["GET", "POST"].includes(requestedMethod) || requestedHeaders.some((header) => !allowedHeaders.has(header))) {
    return jsonResponse({ ok: false, error: "origin_not_allowed" }, 403, request, env);
  }
  return new Response(null, {
    status: 204,
    headers: securityHeaders({
      ...corsHeaders(origin, request),
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "600",
      "Cache-Control": "no-store",
    }),
  });
}

function jsonResponse(value, status, request, env) {
  const origin = request.headers.get("Origin") || "";
  const cors = origin && origin === env.PAGES_ORIGIN ? corsHeaders(origin, request) : {};
  return new Response(JSON.stringify(value), {
    status,
    headers: securityHeaders({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors }),
  });
}

function corsHeaders(origin, request) {
  const sessionRoute = /^\/auth\/session\/(remember|renew|logout)$/.test(new URL(request.url).pathname);
  return { "Access-Control-Allow-Origin": origin, "Vary": "Origin", ...(sessionRoute ? {"Access-Control-Allow-Credentials":"true"} : {}) };
}

function securityHeaders(headers = {}) {
  return new Headers({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    ...Object.fromEntries(new Headers(headers)),
  });
}

function popupResponse(message, env, clearCookie = "") {
  const pagesOrigin = env.PAGES_ORIGIN || "https://leweex95.github.io";
  const pagesUrl = env.PAGES_URL || `${pagesOrigin}/youtubesum-pages/`;
  const nonce = encodeBase64Url(randomBytes(18));
  const safeMessage = JSON.stringify({ ...message, type: "youtubesum-auth" })
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
  const safeOrigin = JSON.stringify(pagesOrigin);
  const handoff = message.ok === true
    ? `${pagesUrl}#bridge_session=${encodeURIComponent(message.token)}&expires=${message.expiresAt}`
    : `${pagesUrl}#bridge_error=${encodeURIComponent(message.code || "sign_in_failed")}`;
  const safeHandoff = JSON.stringify(handoff).replaceAll("<", "\\u003c");
  const headers = securityHeaders({
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "Cross-Origin-Opener-Policy": "unsafe-none",
  });
  if (clearCookie) headers.append("Set-Cookie", clearCookie);
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><title>Sign-in complete</title></head><body><p>Sign-in complete. You can close this window.</p><script nonce="${nonce}">if (window.opener && !window.opener.closed) { window.opener.postMessage(${safeMessage}, ${safeOrigin}); window.close(); } else { window.location.replace(${safeHandoff}); }</script></body></html>`, { status: 200, headers });
}

function githubHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "youtubesum-pages-bridge",
    "Content-Type": "application/json",
  };
}

function getCookie(request, name) {
  const cookies = request.headers.get("Cookie") || "";
  for (const pair of cookies.split(";")) {
    const index = pair.indexOf("=");
    if (index >= 0 && pair.slice(0, index).trim() === name) return pair.slice(index + 1).trim();
  }
  return "";
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

function parsePrivateKey(pem) {
  if (typeof pem !== "string") throw new Error("private_key_invalid");
  const match = /-----BEGIN (PRIVATE KEY|RSA PRIVATE KEY)-----([\s\S]+?)-----END \1-----/.exec(pem.trim());
  if (!match) throw new Error("private_key_invalid");
  const bytes = decodeBase64(match[2].replace(/\s/g, ""));
  return match[1] === "PRIVATE KEY" ? bytes : wrapPkcs1AsPkcs8(bytes);
}

function wrapPkcs1AsPkcs8(pkcs1) {
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  const algorithm = Uint8Array.of(0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00);
  const privateKey = derValue(0x04, pkcs1);
  return derValue(0x30, concatBytes(version, algorithm, privateKey));
}

function derValue(tag, content) {
  const length = derLength(content.length);
  return concatBytes(Uint8Array.of(tag), length, content);
}

function derLength(length) {
  if (length < 0x80) return Uint8Array.of(length);
  const bytes = [];
  let rest = length;
  while (rest > 0) {
    bytes.unshift(rest & 0xff);
    rest >>>= 8;
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function concatBytes(...arrays) {
  const output = new Uint8Array(arrays.reduce((size, array) => size + array.length, 0));
  let offset = 0;
  for (const array of arrays) {
    output.set(array, offset);
    offset += array.length;
  }
  return output;
}

async function signHmac(message, secret) {
  if (typeof secret !== "string" || encoder.encode(secret).length < 32) throw new Error("session_secret_invalid");
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  return decodeBase64(base64 + "=".repeat((4 - base64.length % 4) % 4));
}

function decodeBase64(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function savePrompt(request, env) {
  if (!isAllowedPagesOrigin(request, env) || !await hasOwnerSession(request, env)) return jsonResponse({ok:false, error:"unauthorized"}, 401, request, env);
  const body = await readJsonLimited(request).catch(() => null);
  if (!body || !Object.hasOwn(PROMPT_FILES, body.name) || typeof body.text !== "string" || !isValidPromptTemplate(body.text) || body.text.length > 20000) return jsonResponse({ok:false, error:"invalid_prompt"},400,request,env);
  const token = await createInstallationToken(env, {contents:"write"});
  const url = `${GITHUB_API}/repos/${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}/contents/${PROMPT_FILES[body.name]}`;
  const current = await fetch(`${url}?ref=${encodeURIComponent(env.WORKFLOW_REF)}`, {headers:githubHeaders(token)});
  if (!current.ok) return jsonResponse({ok:false,error:"prompt_read_failed"},502,request,env);
  const item = await current.json();
  const content = btoa(Array.from(encoder.encode(body.text), byte => String.fromCharCode(byte)).join(""));
  const saved = await fetch(url, {method:"PUT", headers:githubHeaders(token), body:JSON.stringify({message:`Update ${body.name} prompt from owner dashboard`, content, sha:item.sha, branch:env.WORKFLOW_REF})});
  return jsonResponse({ok:saved.ok, ...(saved.ok ? {} : {error:"prompt_save_failed"})}, saved.ok ? 200 : 502, request, env);
}

async function resendLibrary(request, env) {
  if (!isAllowedPagesOrigin(request, env) || !await hasOwnerSession(request, env)) return jsonResponse({ok:false,error:"unauthorized"},401,request,env);
  const body = await readJsonLimited(request).catch(() => null);
  const ids = body?.video_ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 20 || ids.some(id => typeof id !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(id)) || new Set(ids).size !== ids.length) return jsonResponse({ok:false,error:"invalid_selection"},400,request,env);
  const token = await createInstallationToken(env, {actions:"write", contents:"read"});
  for (const id of ids) {
    const archived = await fetch(`${GITHUB_API}/repos/${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}/contents/learning-bank/${id}.json.gz?ref=main`, {headers:githubHeaders(token)});
    if (!archived.ok) return jsonResponse({ok:false,error:archived.status === 404 ? "audio_not_archived" : "archive_unavailable"},409,request,env);
  }
  const response = await fetch(`${GITHUB_API}/repos/${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}/actions/workflows/resend-library.yml/dispatches`, {method:"POST", headers:githubHeaders(token),body:JSON.stringify({ref:env.WORKFLOW_REF,inputs:{video_ids:JSON.stringify(ids)}})});
  return jsonResponse({ok:response.ok},response.ok ? 202 : 502,request,env);
}

async function deleteLibrary(request, env) {
  if (!isAllowedPagesOrigin(request, env) || !await hasOwnerSession(request, env)) {
    return jsonResponse({ok:false,error:"unauthorized"},401,request,env);
  }
  const body = await readJsonLimited(request).catch(() => null);
  const ids = body?.video_ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 20 ||
      ids.some(id => typeof id !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(id)) ||
      new Set(ids).size !== ids.length) {
    return jsonResponse({ok:false,error:"invalid_selection"},400,request,env);
  }
  if (!env.SUMMARY_DB) return jsonResponse({ok:false,error:"library_unavailable"},503,request,env);

  const requestId = crypto.randomUUID().replaceAll("-", "");
  let token;
  await env.SUMMARY_DB.prepare(
    "INSERT INTO pending_library_deletions (request_id, video_ids_json, created_at) VALUES (?, ?, ?)",
  ).bind(requestId,JSON.stringify(ids),new Date().toISOString()).run();
  try {
    // The GitHub App only needs Actions permission here. The private workflow
    // uses its repository GITHUB_TOKEN (contents:write) for the actual commit.
    token = await createInstallationToken(env, {actions:"write"});
  } catch {
    await env.SUMMARY_DB.prepare("DELETE FROM pending_library_deletions WHERE request_id = ?").bind(requestId).run();
    return jsonResponse({ok:false,error:"delete_workflow_unavailable"},502,request,env);
  }
  const repo = `${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}`;
  const response = await fetch(`${GITHUB_API}/repos/${repo}/actions/workflows/delete-library.yml/dispatches`, {
    method:"POST", headers:githubHeaders(token),
    body:JSON.stringify({ref:env.WORKFLOW_REF,inputs:{request_id:requestId,video_ids:JSON.stringify(ids)}}),
    signal:AbortSignal.timeout(12000),
  }).catch(() => null);
  if (!response?.ok) {
    await env.SUMMARY_DB.prepare("DELETE FROM pending_library_deletions WHERE request_id = ?").bind(requestId).run();
    return jsonResponse({ok:false,error:response?.status === 404 ? "delete_workflow_unavailable" : "delete_workflow_dispatch_failed"},502,request,env);
  }
  return jsonResponse({
    ok:true,state:"queued",request_id:requestId,
    actions_url:`https://github.com/${repo}/actions/workflows/delete-library.yml`,
  },202,request,env);
}

async function getLibraryDeleteStatus(request, env, requestId) {
  if (!isAllowedPagesOrigin(request, env) || !await hasOwnerSession(request, env)) {
    return jsonResponse({ok:false,error:"unauthorized"},401,request,env);
  }
  if (!/^[a-f0-9]{32}$/.test(requestId || "")) return jsonResponse({ok:false,error:"invalid_request"},400,request,env);
  if (!env.SUMMARY_DB) return jsonResponse({ok:false,error:"library_unavailable"},503,request,env);
  let run;
  try {
    const token = await createInstallationToken(env,{actions:"read"});
    const repo = `${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}`;
    const url = new URL(`${GITHUB_API}/repos/${repo}/actions/workflows/delete-library.yml/runs`);
    url.searchParams.set("event","workflow_dispatch");
    url.searchParams.set("branch",env.WORKFLOW_REF);
    url.searchParams.set("per_page","50");
    const response = await fetch(url,{headers:githubHeaders(token),signal:AbortSignal.timeout(10000)});
    if (!response.ok) throw new Error("delete_workflow_status_unavailable");
    const result = await response.json().catch(() => ({}));
    run = (result.workflow_runs || []).find((item) => item.display_title === `Learning bank deletion ${requestId}`);
  } catch {
    return jsonResponse({ok:false,error:"delete_workflow_status_unavailable"},503,request,env);
  }
  if (!run) return jsonResponse({ok:true,state:"queued"},200,request,env);
  const actionsUrl = `https://github.com/${env.REPOSITORY_OWNER}/${env.REPOSITORY_NAME}/actions/runs/${run.id}`;
  if (run.status !== "completed") return jsonResponse({ok:true,state:run.status === "in_progress" ? "in_progress" : "queued",actions_url:actionsUrl},200,request,env);
  if (run.conclusion !== "success") {
    await env.SUMMARY_DB.prepare("DELETE FROM pending_library_deletions WHERE request_id = ?").bind(requestId).run().catch(() => {});
    return jsonResponse({ok:false,state:"failed",error:"repository_delete_failed",actions_url:actionsUrl},200,request,env);
  }
  try {
    const pending = await env.SUMMARY_DB.prepare(
      "SELECT video_ids_json FROM pending_library_deletions WHERE request_id = ?",
    ).bind(requestId).first();
    if (pending?.video_ids_json) {
      await removeLibraryRows(env,JSON.parse(pending.video_ids_json));
      await env.SUMMARY_DB.prepare("DELETE FROM pending_library_deletions WHERE request_id = ?").bind(requestId).run();
    }
  } catch {
    return jsonResponse({ok:false,state:"failed",error:"library_index_update_failed",actions_url:actionsUrl},503,request,env);
  }
  return jsonResponse({ok:true,state:"completed",actions_url:actionsUrl},200,request,env);
}

async function removeLibraryRows(env, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 20 || ids.some((id) => !/^[A-Za-z0-9_-]{11}$/.test(id))) {
    throw new Error("invalid_delete_ids");
  }
  const placeholders = ids.map(() => "?").join(",");
  const remaining = await env.SUMMARY_DB.prepare(
    `SELECT keywords_json FROM summaries WHERE video_id NOT IN (${placeholders})`,
  ).bind(...ids).all();
  const vocabulary = new Map();
  for (const row of remaining.results || []) {
    for (const keyword of parseJsonArray(row.keywords_json)) {
      const item = normalizeKeywords([keyword])[0];
      if (item && !vocabulary.has(item.normalized)) vocabulary.set(item.normalized,item.keyword);
    }
  }
  const statements = [
    env.SUMMARY_DB.prepare(`DELETE FROM summaries WHERE video_id IN (${placeholders})`).bind(...ids),
    env.SUMMARY_DB.prepare("DELETE FROM library_keywords"),
    ...[...vocabulary].map(([normalized,keyword]) => env.SUMMARY_DB.prepare(
      "INSERT OR IGNORE INTO library_keywords (normalized, keyword) VALUES (?, ?)",
    ).bind(normalized,keyword)),
  ];
  await env.SUMMARY_DB.batch(statements);
}
