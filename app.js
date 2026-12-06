(() => {
  "use strict";

  // Enable owner-only dispatch after the private processing-to-email flow passed
  // end-to-end verification. The Worker still enforces owner authentication.
  const BRIDGE_URL = "https://youtubesum-submit.csibi-levente14.workers.dev";
  const SUBMISSIONS_ENABLED = true;
  const OWNER_ACTIONS_URL = "https://github.com/leweex95/youtubesum/actions/workflows/summarize.yml";

  const form = document.getElementById("request-form");
  const input = document.getElementById("video-url");
  const signInButton = document.getElementById("sign-in");
  const signOutButton = document.getElementById("sign-out");
  const submitButton = document.getElementById("submit-request");
  const note = document.getElementById("setup-note");
  const badge = document.getElementById("bridge-badge");
  const languageSelect = document.getElementById("output-language");
  const ttsSelect = document.getElementById("tts-engine");
  const sttSelect = document.getElementById("stt-engine");
  const captionStatus = document.getElementById("caption-status");
  const redeployButton = document.getElementById("redeploy-site");
  const formats = document.getElementById("summary-formats");
  const formatOptions = document.getElementById("summary-format-options");
  const dispatchRecovery = document.getElementById("dispatch-recovery");
  const progressPanel = document.getElementById("progress-panel");
  const progressSpinner = document.getElementById("progress-spinner");
  const progressTitle = document.getElementById("progress-title");
  const progressFeed = document.getElementById("progress-feed");
  const cancelButton = document.getElementById("cancel-request");
  const actionsLink = document.getElementById("actions-link");

  function setSummaryFormatsDisabled(disabled) {
    formatOptions.disabled = disabled;
    formats.dataset.disabled = String(disabled);
  }

  let bridgeOrigin = null;
  let sessionToken = null;
  let sessionExpiresAt = 0;
  let authEpoch = 0;
  let renewTimer = null;
  let renewal = null;
  let rememberedDevice = false;
  const ownerTokens = new Set();
  const deviceStorageKey = "youtubesum-remembered-device";
  const preferenceStorageKey = "youtubesum-remember-device-preference";
  const rememberDevice = document.getElementById("remember-device");
  try { rememberDevice.checked = window.localStorage.getItem(preferenceStorageKey) !== "no"; } catch {}
  let trackingRecoveryAttempted = null;
  let authPopup = null;
  let popupMonitor = null;
  let busy = false;
  let redeploying = false;
  let elapsedTimer = null;
  let startedAt = null;
  // Reference from one successful Actions run, including queue time.
  const referenceSeconds = 8 * 60 + 35;
  let trackingJob = false;
  let cancelToken = null;
  let activeStatusToken = null;
  let cancellationRequested = false;

  let activeRequestId = null;
  let rememberedRequest = null;
  const requestStorageKey = "youtubesum-recent-request";
  const requestLifetime = 48 * 60 * 60 * 1000;

  try {
    const saved = JSON.parse(window.localStorage.getItem(requestStorageKey));
    if (saved && /^[a-f0-9]{32}$/.test(saved.id) && saved.expires > Date.now()) {
      rememberedRequest = saved;
    }
  } catch {
    // Tracking still works for the open page when storage is unavailable.
  }

  function updateRetryControls() {
    document.getElementById("start-new-request").hidden = !rememberedRequest || busy || trackingJob || !sessionToken;
    submitButton.textContent = rememberedRequest && !trackingJob ? "Retry original request" : "Send for summary";
  }

  function rememberRequest(requestId, fingerprint = rememberedRequest?.fingerprint, accepted = false) {
    rememberedRequest = requestId ? { id: requestId, expires: Date.now() + requestLifetime, fingerprint, accepted, startedAt: startedAt ?? rememberedRequest?.startedAt ?? Date.now() } : null;
    updateRetryControls();
    try {
      if (rememberedRequest) window.localStorage.setItem(requestStorageKey, JSON.stringify(rememberedRequest));
      else window.localStorage.removeItem(requestStorageKey);
    } catch {
      // The reference remains available in memory.
    }
  }
  let pollTimer = null;
  let captionTimer = null;
  let captionRequest = null;
  let captionUrl = null;
  let captionAvailability = "unknown";
  let captionChecking = false;
  let sttPreference = "local-tiny";
  let speechControlsLocked = true;
  const seenProgress = new Set();

  try {
    if (BRIDGE_URL) {
      const bridge = new URL(BRIDGE_URL);
      if (bridge.protocol === "https:" && bridge.pathname === "/" && !bridge.search && !bridge.hash) {
        bridgeOrigin = bridge.origin;
      }
    }
  } catch {
    bridgeOrigin = null;
  }

  function showBackendError(message) {
    const toast = document.createElement("aside");
    toast.className = "error-toast"; toast.setAttribute("role", "alert");
    const text = document.createElement("p"); text.textContent = message;
    const close = document.createElement("button"); close.className = "error-toast-close"; close.type = "button"; close.textContent = "×"; close.setAttribute("aria-label", "Dismiss error");
    const expand = document.createElement("button"); expand.type = "button"; expand.textContent = "Full details";
    const timer = window.setTimeout(() => toast.remove(), 15000);
    close.addEventListener("click", () => { window.clearTimeout(timer); toast.remove(); });
    expand.addEventListener("click", () => {
      window.clearTimeout(timer);
      const dialog = document.createElement("dialog");
      const heading = document.createElement("h2"); heading.textContent = "Backend error details";
      const details = document.createElement("pre"); details.textContent = message;
      const done = document.createElement("button"); done.className = "dialog-close"; done.setAttribute("aria-label", "Close error details"); done.textContent = "×";
      done.addEventListener("click", () => dialog.close());
      dialog.addEventListener("close", () => dialog.remove());
      dialog.append(heading, details, done); document.body.append(dialog); dialog.showModal(); toast.remove();
    });
    toast.append(text, expand, close); document.body.append(toast);
  }
  const nativeFetch = fetch;
  function setRememberedDevice(value) {
    rememberedDevice = value;
    try {
      if (value) window.localStorage.setItem(deviceStorageKey, "yes");
      else window.localStorage.removeItem(deviceStorageKey);
    } catch {}
  }

  function cancelRenewal() {
    if (renewTimer !== null) window.clearTimeout(renewTimer);
    renewTimer = null;
    renewal = null;
  }

  function scheduleRenewal(delay = Math.max(1000, sessionExpiresAt - Date.now() - 60_000)) {
    if (renewTimer !== null) window.clearTimeout(renewTimer);
    if (!rememberedDevice) return;
    renewTimer = window.setTimeout(() => { renewTimer = null; void renewOwnerSession(); }, delay);
  }

  function deviceFetch(action, token = null) {
    return nativeFetch(`${bridgeOrigin}/auth/session/${action}`, {
      method: "POST", credentials: "include", cache: "no-store", redirect: "error",
      signal: AbortSignal.timeout(8000), ...(action === "logout" ? {keepalive:true} : {}),
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    });
  }

  function validSession(data) {
    return data?.ok === true && typeof data.token === "string" && data.token.length > 0 &&
      data.token.length < 4096 && Number.isSafeInteger(data.expiresAt) && data.expiresAt > Date.now();
  }

  async function acceptLogin(token, expiresAt) {
    const epoch = ++authEpoch;
    const hadRememberedDevice = rememberedDevice;
    signInButton.disabled = true;
    cancelRenewal();
    ownerTokens.clear();
    setRememberedDevice(false);
    // Keep an ordinary in-memory sign-in available even when cookies are disabled.
    let warning = "";
    if (rememberDevice.checked === true) {
      try {
        const response = await deviceFetch("remember", token);
        if (!response.ok) throw new Error("remember_failed");
        if (epoch !== authEpoch) return;
        // Verify that the browser accepted the HttpOnly cookie rather than
        // claiming persistence when its cookie settings block it.
        const verification = await deviceFetch("renew");
        const data = await verification.json().catch(() => ({}));
        if (!verification.ok || !validSession(data)) throw new Error("remember_unavailable");
        if (epoch !== authEpoch) return;
        setRememberedDevice(true);
        token = data.token;
        expiresAt = data.expiresAt;
      } catch {
        warning = "Signed in, but this browser or the bridge could not remember your device. This session is temporary.";
      }
    } else if (hadRememberedDevice) {
      try { await deviceFetch("logout"); } catch { warning = "Signed in temporarily, but the previous remembered device could not be revoked."; }
    }
    if (epoch !== authEpoch) return;
    setAuthenticated(token, expiresAt);
    if (warning) setMessage(warning);
    scheduleRenewal();
  }

  function renewOwnerSession() {
    if (!rememberedDevice) return Promise.resolve(false);
    if (renewal) return renewal;
    const epoch = authEpoch;
    const attempt = (async () => {
      try {
        const response = await deviceFetch("renew");
        if (epoch !== authEpoch) return false;
        if (response.status === 401) {
          const message = sessionToken ? "Your remembered sign-in expired. Sign in again." : "";
          clearSession(message, Boolean(message));
          return false;
        }
        const data = await response.json().catch(() => ({}));
        if (epoch !== authEpoch) return false;
        if (!response.ok || !validSession(data)) throw new Error("renew_unavailable");
        if (!sessionToken) setAuthenticated(data.token, data.expiresAt);
        else {
          sessionToken = data.token;
          sessionExpiresAt = data.expiresAt;
          ownerTokens.add(data.token);
        }
        scheduleRenewal();
        return true;
      } catch {
        if (epoch === authEpoch) {
          if (!sessionToken) {
            signInButton.disabled = false;
            setMessage("Restoring your remembered sign-in; the bridge is temporarily unavailable.");
          }
          scheduleRenewal(5000);
        }
        return false;
      }
    })();
    renewal = attempt;
    void attempt.finally(() => { if (renewal === attempt) renewal = null; });
    return attempt;
  }

  function isCurrentOwnerToken(token) {
    return Boolean(sessionToken && ownerTokens.has(token));
  }

  async function ownerFetch(url, options = {}) {
    const authorization = options.headers?.Authorization;
    const token = typeof authorization === "string" && authorization.startsWith("Bearer ") ? authorization.slice(7) : null;
    const path = new URL(String(url)).pathname;
    if (!token || /^\/api\/(status|cancel)\//.test(path)) return nativeFetch(url, options);
    if (!isCurrentOwnerToken(token)) throw new Error("owner_session_changed");
    const epoch = authEpoch;
    const send = () => {
      if (epoch !== authEpoch || !sessionToken) throw new Error("owner_session_changed");
      return nativeFetch(url, {...options, headers: {...options.headers, Authorization: `Bearer ${sessionToken}`}});
    };
    if (rememberedDevice && Date.now() >= sessionExpiresAt - 30_000) {
      await renewOwnerSession();
      if (epoch !== authEpoch || Date.now() >= sessionExpiresAt) throw new Error("owner_session_temporarily_unavailable");
    }
    let response = await send();
    if (response.status === 401 && rememberedDevice && epoch === authEpoch) {
      // Only retry a definitive authorization rejection, never an ambiguous
      // network failure or a request-scoped tracking/cancellation credential.
      if (!await renewOwnerSession()) throw new Error("owner_session_temporarily_unavailable");
      response = await send();
      if (response.status === 401) throw new Error("owner_endpoint_rejected_valid_session");
    }
    return response;
  }

  const backendFetch = async (...args) => {
    try {
      const response = await ownerFetch(...args);
      if (!response.ok) {
        const body = await response.clone().json().catch(() => ({}));
        const code = typeof body.error === "string" && /^[A-Za-z0-9_]{1,100}$/.test(body.error) ? body.error : "unspecified_backend_error";
        const requestPath = new URL(String(args[0])).pathname;
        if (response.status === 401 && !/^\/api\/(status|cancel)\//.test(requestPath)) showBackendError(`Your sign-in session expired or is no longer valid. Sign in again before continuing.\nBackend request: ${requestPath}\nHTTP 401 ${response.statusText}`);
        else if (response.status !== 401) showBackendError(`Error code: ${code}\nBackend request failed: ${requestPath}\nHTTP ${response.status} ${response.statusText}\nCheck the corresponding private Actions run for server logs.`);
      }
      return response;
    } catch (error) {
      if (error.name !== "AbortError") showBackendError(`Backend connection failed: ${new URL(String(args[0])).pathname}\n${error.name}: ${error.message}`);
      throw error;
    }
  };
  function setMessage(message, state = "", errorActionsUrl = "") {
    note.replaceChildren(document.createTextNode(message));
    note.dataset.state = state;
    const actionsUrl = errorActionsUrl || (trackingJob ? actionsLink?.href : "");
    if (state === "error" && message.trim() && !document.querySelector(".error-toast")) showBackendError(`${message}${actionsUrl ? `\n\nActions run: ${actionsUrl}` : ""}`);
  }

  function setBadge(message, state = "") {
    badge.replaceChildren(document.createTextNode(message));
    badge.dataset.state = state;
    badge.hidden = !sessionToken && !trackingJob;
  }

  function updateSpeechControls() {
    ttsSelect.disabled = speechControlsLocked;
    const checkPending = Boolean(captionUrl) && captionChecking;
    const captionsAvailable = Boolean(captionUrl) && !captionChecking && captionAvailability === "available";
    if (!captionUrl || checkPending || captionsAvailable) sttSelect.value = "disabled";
    else if (sttSelect.value === "disabled" && sttPreference !== "disabled") sttSelect.value = sttPreference;
    sttSelect.disabled = speechControlsLocked || !captionUrl || captionChecking || captionAvailability === "available";
    sttSelect.title = speechControlsLocked
      ? "Sign in to use the request form."
      : !captionUrl
        ? "Enter a YouTube video link to check captions before choosing a speech-to-text model."
        : captionChecking
          ? "Speech-to-text choices unlock when the caption check finishes."
          : captionAvailability === "available"
            ? "YouTube captions are available, so speech recognition is unnecessary for this video."
            : "Choose a speech-to-text model if the runner cannot use captions.";
  }

  function updateSubmitControl(locked = false) {
    submitButton.disabled = !SUBMISSIONS_ENABLED || locked || captionChecking || busy || trackingJob || !sessionToken;
  }

  function cancelCaptionCheck() {
    if (captionTimer !== null) window.clearTimeout(captionTimer);
    captionTimer = null;
    captionRequest?.abort();
    captionRequest = null;
    captionChecking = false;
  }

  function scheduleCaptionCheck() {
    cancelCaptionCheck();
    captionUrl = null;
    captionAvailability = "unknown";
    captionStatus.textContent = "";
    try {
      if (sessionToken && SUBMISSIONS_ENABLED) captionUrl = normalizeVideoUrl(input.value.trim());
    } catch {
      // The form validates the link on submission.
    }
    if (!captionUrl) {
      sttSelect.value = "disabled";
      updateSpeechControls();
      updateSubmitControl();
      return;
    }

    captionChecking = true;
    captionStatus.textContent = "Checking YouTube captions…";
    updateSpeechControls();
    updateSubmitControl();
    const url = captionUrl;
    const token = sessionToken;
    const controller = new AbortController();
    captionRequest = controller;
    captionTimer = window.setTimeout(async () => {
      captionTimer = null;
      let state = "lookup_failed";
      let reason = "";
      try {
        const response = await backendFetch(`${bridgeOrigin}/api/captions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ video_id: new URL(url).searchParams.get("v") }),
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        });
        if (response.ok) {
          const result = await response.json();
          if (result.ok && ["available", "unavailable", "blocked", "unknown"].includes(result.availability)) {
            state = result.availability;
            reason = typeof result.reason === "string" ? result.reason : "";
          }
        }
      } catch {
        // A bridge/network failure is distinct from YouTube blocking its lookup.
      }
      if (captionRequest !== controller || !isCurrentOwnerToken(token)) return;
      captionRequest = null;
      captionChecking = false;
      captionAvailability = state;
      captionStatus.dataset.state = state === "unknown" ? "warning" : ["blocked", "lookup_failed"].includes(state) ? "error" : "";
      const blockReasons = {
        http_401: "HTTP 401 authentication required",
        http_403: "HTTP 403 access denied",
        http_429: "HTTP 429 rate limited",
        access_denied: "YouTube denied access to the caption lookup",
        consent_required: "YouTube consent page",
        bot_check: "YouTube automated-traffic check",
      };
      if (state === "blocked") showBackendError(`YouTube blocked the caption lookup (${blockReasons[reason] || "access was denied"}). The runner will check captions again before transcribing.`);
      if (state === "lookup_failed") showBackendError("The caption lookup request failed before it could confirm a result. This does not indicate that YouTube blocked the check. The runner will check captions before transcribing.");
      captionStatus.textContent = {
        available: "YouTube captions found. Speech recognition is disabled for this video.",
        unavailable: "No captions found in the quick check. The runner will check again before transcribing.",
        blocked: `YouTube blocked the caption check (${blockReasons[reason] || "access denied"}). The runner will check again before transcribing.`,
        unknown: "Caption availability could not be confirmed. YouTube did not explicitly block the check; the runner will retry before transcribing.",
        lookup_failed: "Caption lookup could not reach a result. This is not a confirmed YouTube block; the runner will verify before transcribing.",
      }[state];
      updateSpeechControls();
      updateSubmitControl();
    }, 350);
  }

  function setAuthenticated(token, expiresAt) {
    sessionToken = token;
    ownerTokens.add(token);
    document.getElementById("library-tab").disabled = false;
    document.getElementById("knowledge-tab").disabled = false;
    sessionExpiresAt = expiresAt;
    signInButton.hidden = true;
    document.getElementById("sign-in-note").hidden = true;
    signOutButton.hidden = false;
    input.disabled = !SUBMISSIONS_ENABLED;
    redeployButton.disabled = redeploying;
    redeployButton.title = "Redeploy site";
    languageSelect.disabled = !SUBMISSIONS_ENABLED;
    setSummaryFormatsDisabled(!SUBMISSIONS_ENABLED);
    updateSubmitControl();
    setBadge("Owner signed in", "ready");
    setMessage(SUBMISSIONS_ENABLED ? "" : "GitHub sign-in verified. Submissions remain paused until private processing and MP3 email delivery pass an end-to-end check.", SUBMISSIONS_ENABLED ? "" : "success");
    if (SUBMISSIONS_ENABLED) void checkRunnerStatus(token);
    if (SUBMISSIONS_ENABLED) void loadPrompts({ quiet: true }).catch(() => {});
    speechControlsLocked = !SUBMISSIONS_ENABLED || busy || trackingJob;
    scheduleCaptionCheck();
    updateRetryControls();
    if (rememberedRequest && !trackingJob) void recoverRequest(token);
  }

  async function checkRunnerStatus(token) {
    const status = document.getElementById("runner-status");
    const runnerInfoLink = document.getElementById("runner-info-link");
    status.hidden = false; status.textContent = "Windows runner: checking…";
    status.dataset.state = "checking";
    status.title = "Checking whether the Windows runner accepts GitHub Actions jobs.";
    runnerInfoLink.hidden = true;
    try {
      const headers = {Authorization:`Bearer ${token}`};
      const started = await ownerFetch(`${bridgeOrigin}/api/runner-status`, {method:"POST",headers,cache:"no-store"});
      const result = await started.json().catch(() => ({}));
      if (!started.ok || !result.ok) throw new Error(`HTTP ${started.status}: ${result.error || ""} ${result.message || started.statusText}`.trim());
      if (!isCurrentOwnerToken(token)) return;
      if (!["online", "busy", "offline"].includes(result.state)) throw new Error("Invalid runner status response");
      const checkedAt = result.checked_at ? new Date(result.checked_at).toLocaleTimeString() : "just now";
      if (result.state === "online") {
        status.textContent = "Windows runner: online";
        status.dataset.state = "ready";
        status.title = `GitHub reports the self-hosted runner online and available. Checked ${checkedAt}.`;
        return;
      }
      if (result.state === "busy") {
        status.textContent = "Windows runner: busy";
        status.dataset.state = "checking";
        status.title = `GitHub reports the self-hosted runner online but running a job. Checked ${checkedAt}.`;
      } else {
        status.textContent = "Windows runner: offline";
        status.dataset.state = "error";
        status.title = `GitHub reports no online runner with the youtube-summarizer label. Checked ${checkedAt}.`;
      }
      runnerInfoLink.hidden = false;
    } catch (error) {
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      status.textContent = "Windows runner: status check failed";
      status.dataset.state = "error";
      status.title = "Runner availability could not be fetched. See the error details.";
      showBackendError(`Windows runner status could not be fetched. Your owner sign-in remains active.\nBackend request: /api/runner-status\n${detail}`);
    }
  }

  function clearSession(message = "", showAsError = false) {
    authEpoch++;
    cancelRenewal();
    setRememberedDevice(false);
    ownerTokens.clear();
    sessionToken = null;
    sessionExpiresAt = 0;
    document.getElementById("recover-tracking").hidden = true;
    resetKnowledge();
    libraryDetailEpoch++;
    document.getElementById("library-video-knowledge").replaceChildren();
    if(libraryDetail.open)libraryDetail.close();
    document.getElementById("knowledge-tab").disabled = true;
    document.getElementById("library-tab").disabled = true;
    activateDashboardTab(requestTab);
    setFormLocked(trackingJob);
    updateRetryControls();
    speechControlsLocked = true;
    scheduleCaptionCheck();
    signInButton.disabled = busy;
    signInButton.hidden = false;
    document.getElementById("sign-in-note").hidden = false;
    signOutButton.hidden = true;
    document.getElementById("runner-status").hidden = true;
    document.getElementById("runner-info-link").hidden = true;
    input.disabled = true;
    redeployButton.disabled = true;
    redeployButton.title = "Sign in to redeploy the site";
    document.getElementById("redeploy-feedback").hidden = true;
    languageSelect.disabled = true;
    setSummaryFormatsDisabled(true);
    submitButton.disabled = true;
    dispatchRecovery.hidden = true;
    if (bridgeOrigin) {
      badge.hidden = true;
      setMessage(showAsError ? "" : message);
      if (showAsError && message && !document.querySelector(".error-toast")) showBackendError(message);
    }
  }

  function ensureSession() {
    if (sessionToken && (rememberedDevice || Date.now() < sessionExpiresAt)) return true;
    if (rememberedDevice) { void renewOwnerSession(); return false; }
    clearSession("Your sign-in session expired. Sign in again before submitting.", true);
    return false;
  }

  function normalizeVideoUrl(value) {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const videoHosts = new Set([
      "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com",
      "youtube-nocookie.com", "www.youtube-nocookie.com", "youtu.be", "www.youtu.be",
    ]);
    if (!videoHosts.has(host) || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash) {
      throw new Error("Enter a standard YouTube video URL.");
    }
    if (url.port && !((url.protocol === "https:" && url.port === "443") || (url.protocol === "http:" && url.port === "80"))) {
      throw new Error("Enter a YouTube URL using a standard web port.");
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
    if (!videoId) throw new Error("Enter one supported video link; playlists are not accepted.");
    return `https://www.youtube.com/watch?v=${videoId}`;
  }

  function finishPopupMonitor() {
    if (popupMonitor !== null) window.clearInterval(popupMonitor);
    popupMonitor = null;
    authPopup = null;
  }

  function onAuthMessage(event) {
    if (!bridgeOrigin || event.origin !== bridgeOrigin || event.source !== authPopup) return;
    const data = event.data;
    window.removeEventListener("message", onAuthMessage);
    finishPopupMonitor();
    if (!data || data.type !== "youtubesum-auth") return;
    if (data.ok === true && typeof data.token === "string" && data.token.length < 4096 &&
        Number.isSafeInteger(data.expiresAt) && data.expiresAt > Date.now()) {
      void acceptLogin(data.token, data.expiresAt);
      return;
    }
    clearSession("GitHub sign-in did not complete. Please try again.");
  }

  function startSignIn() {
    if (!bridgeOrigin || busy || signInButton.disabled) return;
    authEpoch++;
    cancelRenewal();
    try { window.localStorage.setItem(preferenceStorageKey, rememberDevice.checked === true ? "yes" : "no"); } catch {}
    const signInUrl = new URL("/auth/start", bridgeOrigin);
    authPopup = window.open(signInUrl.href, "youtubesum-github-signin", "popup,width=520,height=680");
    if (!authPopup) {
      setMessage("Your browser blocked the sign-in window. Allow popups for this site and try again.", "error");
      return;
    }
    window.addEventListener("message", onAuthMessage);
    setMessage("Complete the GitHub sign-in in the new window…");
    popupMonitor = window.setInterval(() => {
      if (authPopup && authPopup.closed) {
        window.removeEventListener("message", onAuthMessage);
        finishPopupMonitor();
        if (!sessionToken) setMessage("Sign-in window closed. Sign in to submit a request.");
      }
    }, 500);
  }

  function renderElapsed(finalState) {
    if (startedAt === null) return;
    const timing = document.getElementById("progress-timing");
    const elapsed = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    const format = (seconds) => `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, "0")} sec`;
    timing.hidden = false;
    document.getElementById("elapsed-time").textContent = `${format(elapsed)} elapsed`;
    const estimate = document.getElementById("time-estimate");
    const bar = document.getElementById("time-progress");
    estimate.hidden = Boolean(finalState);
    bar.hidden = Boolean(finalState);
    estimate.textContent = elapsed >= referenceSeconds
      ? "Past the reference time (8 min 35 sec)"
      : "Reference time: 8 min 35 sec (one prior run)";
    bar.value = Math.min(99, elapsed / referenceSeconds * 100);
    if (!finalState) elapsedTimer = window.setTimeout(renderElapsed, 1000);
  }

  function stopElapsed(state) {
    window.clearTimeout(elapsedTimer);
    renderElapsed(state);
    startedAt = null;
  }

  function showAccepted() {
    window.clearTimeout(elapsedTimer);
    renderElapsed();
    progressPanel.dataset.state = "running";
    setMessage("", "");
    setBadge("REQUEST QUEUED", "ready");
    progressPanel.hidden = false;
    progressSpinner.hidden = false;
    progressTitle.textContent = "Request is in progress";
    cancelButton.hidden = !cancelToken;
    cancelButton.disabled = false;
    cancelButton.textContent = "Cancel request";
    actionsLink.href = OWNER_ACTIONS_URL;
    addProgress("Request accepted by GitHub Actions.", "pending");
  }

  function setFormLocked(locked) {
    form.inert = locked;
    document.getElementById("form-lock-note").hidden = !locked;
  }

  function setRequestControlsDisabled(disabled) {
    setFormLocked(disabled && Boolean(sessionToken));
    const paused = !SUBMISSIONS_ENABLED;
    input.disabled = paused || disabled || !sessionToken;
    languageSelect.disabled = input.disabled;
    speechControlsLocked = input.disabled;
    updateSpeechControls();
    setSummaryFormatsDisabled(paused || disabled || !sessionToken);
    updateSubmitControl(disabled);
  }

  function addProgress(message, state = "pending") {
    const key = message.trim();
    if (seenProgress.has(key)) return;
    seenProgress.add(key);
    const item = document.createElement("li");
    item.dataset.state = state;
    item.textContent = message;
    progressFeed.append(item);
  }

  function finishTracking(state, message) {
    trackingJob = false;
    stopElapsed(state);
    progressPanel.dataset.state = state;
    rememberRequest(null);
    cancellationRequested = false;
    cancelToken = null;
    activeStatusToken = null;
    activeRequestId = null;
    progressSpinner.hidden = true;
    cancelButton.hidden = true;
    cancelButton.disabled = false;
    cancelButton.textContent = "Cancel request";
    progressTitle.textContent = state === "complete" ? "Request complete" : state === "cancelled" ? "Request cancelled" : "Request failed";
    const isSuccessful = state === "complete" || state === "cancelled";
    setBadge(state === "complete" ? "COMPLETE" : state === "cancelled" ? "CANCELLED" : "FAILED", isSuccessful ? "ready" : "error");
    addProgress(message, state);
    setMessage(message, isSuccessful ? "success" : "error", isSuccessful ? "" : actionsLink?.href);
    if (sessionToken && (rememberedDevice || Date.now() < sessionExpiresAt)) setRequestControlsDisabled(false);
    else setFormLocked(false);
  }

  async function pollStatus(requestId, readToken) {
    if (activeRequestId !== requestId) return;
    try {
      const response = await backendFetch(`${bridgeOrigin}/api/status/${encodeURIComponent(requestId)}`, {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        headers: { Authorization: `Bearer ${readToken}` },
      });
      if (activeRequestId !== requestId) return;
      if (response.status === 401) {
        trackingJob = false;
        stopElapsed("expired");
        progressPanel.dataset.state = "expired";
        activeRequestId = null;
        activeStatusToken = null;
        cancelToken = null;
        cancellationRequested = false;
        progressSpinner.hidden = true;
        cancelButton.hidden = true;
        progressTitle.textContent = "Tracking expired";
        setRequestControlsDisabled(!sessionToken);
        updateRetryControls();
        setBadge("TRACKING EXPIRED");
        document.getElementById("recover-tracking").hidden = !sessionToken;
        if (sessionToken && trackingRecoveryAttempted !== requestId) {
          trackingRecoveryAttempted = requestId;
          pollTimer = window.setTimeout(() => {
            if (sessionToken && rememberedRequest?.id === requestId && !trackingJob && !busy) void recoverRequest(sessionToken);
          }, 1000);
        }
        return;
      }
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.ok !== true || result.request_id !== requestId) throw new Error("status_unavailable");
      trackingRecoveryAttempted = null;
      const privateRun = /^https:\/\/github\.com\/leweex95\/youtubesum\/actions\/runs\/\d+$/;
      if (privateRun.test(result.actions_url)) actionsLink.href = result.actions_url;
      for (const event of Array.isArray(result.events) ? result.events : []) {
        if (event && typeof event.message === "string") addProgress(event.message, event.state || "pending");
      }
      if (["complete", "failed", "cancelled"].includes(result.state)) {
        finishTracking(result.state, result.message || (result.state === "complete" ? "Processing completed." : result.state === "cancelled" ? "The request was cancelled." : "Processing failed."));
        return;
      }
      setBadge(result.state === "running" ? "PROCESSING" : "REQUEST QUEUED", "ready");
      if (cancellationRequested) {
        progressTitle.textContent = "Cancelling request";
        setBadge("CANCELLING", "ready");
        setMessage("Cancellation requested. Waiting for GitHub Actions to stop the workflow…", "success");
      } else {
        setMessage("", "");
      }
      progressSpinner.hidden = false;
    } catch {
      setMessage("Status check temporarily unavailable; retrying automatically…", "error");
    }
    if (activeRequestId === requestId) pollTimer = window.setTimeout(() => pollStatus(requestId, readToken), 10_000);
  }

  async function cancelRequest() {
    if (!trackingJob || !activeRequestId || !cancelToken || cancelButton.disabled) return;
    cancelButton.disabled = true;
    cancelButton.textContent = "Cancelling…";
    try {
      const response = await backendFetch(`${bridgeOrigin}/api/cancel/${encodeURIComponent(activeRequestId)}`, {
        method: "POST",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        headers: {
          "Authorization": `Bearer ${cancelToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok && result.ok === true && ["cancelling", "cancelled"].includes(result.state)) {
        cancellationRequested = true;
        cancelButton.textContent = "Cancelling…";
        addProgress("Cancellation requested; waiting for GitHub Actions to stop the run.", "pending");
        progressTitle.textContent = "Cancelling request";
        setMessage("Cancellation requested. Waiting for GitHub Actions to stop the workflow…", "success");
        return;
      }
      if (response.ok && result.ok === true && result.state === "already_finished") {
        await pollStatus(activeRequestId, activeStatusToken);
        return;
      }
      cancelButton.disabled = false;
      cancelButton.textContent = "Cancel request";
      if (result.error === "request_not_found_yet") {
        setMessage("GitHub is still registering the workflow. Wait a few seconds, then try cancelling again.", "error");
      } else {
        setMessage("The request could not be cancelled. Check private Actions status and try again if it is still running.", "error");
      }
    } catch {
      cancelButton.disabled = false;
      cancelButton.textContent = "Cancel request";
      setMessage("The cancellation could not be confirmed. Check private Actions status before retrying.", "error");
    }
  }

  function submissionOptions() {
    const selectedFormats = Array.from(formats.querySelectorAll('input[name="format"]:checked')).map((item) => item.value);
    if (selectedFormats.length !== 1) throw new Error("Select exactly one summary format.");
    return {
      mode: "auto", output_language: languageSelect.value || "en",
      tts_engine: ttsSelect.value || "qwen-kaggle",
      stt_engine: captionAvailability === "available" ? "disabled" : (sttSelect.value || "disabled"),
      formats: selectedFormats,
      prompt_overrides: Object.fromEntries(Object.entries(requestPrompts).filter(([name]) => selectedFormats.includes(name) || name.startsWith("system:"))),
    };
  }

  function consumeAuthHandoff() {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const token = params.get("bridge_session");
    const expiresAt = Number(params.get("expires"));
    const error = params.get("bridge_error");
    if (!token && !error) return false;

    // The fragment is never sent to GitHub Pages or included in a referrer.
    // Remove it from the address bar/history immediately after reading it.
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    if (token && token.length < 4096 && Number.isSafeInteger(expiresAt) && expiresAt > Date.now()) {
      void acceptLogin(token, expiresAt);
    } else if (error === "account_not_allowed") {
      setMessage("Sign in with the owner’s GitHub account to submit a request.", "error");
    } else {
        setMessage("GitHub sign-in did not complete. Please try again.", "error");
    }
    return true;
  }

  function startTracking(requestId, result) {
    if (result.request_id !== requestId || typeof result.status_token !== "string" ||
        result.status_token.length > 4096) return false;
    document.getElementById("recover-tracking").hidden = true;
    activeStatusToken = result.status_token;
    cancelToken = typeof result.cancel_token === "string" && result.cancel_token.length <= 4096
      ? result.cancel_token : null;
    activeRequestId = requestId;
    trackingJob = true;
    startedAt = rememberedRequest?.startedAt ?? Date.now();
    rememberRequest(requestId, rememberedRequest?.fingerprint, true);
    progressFeed.replaceChildren();
    seenProgress.clear();
    showAccepted();
    setRequestControlsDisabled(true);
    void pollStatus(requestId, activeStatusToken);
    return true;
  }

  async function recoverRequest(token) {
    if (!rememberedRequest || busy || trackingJob) return;
    const requestId = rememberedRequest.id;
    busy = true;
    setRequestControlsDisabled(true);
    try {
      const response = await backendFetch(`${bridgeOrigin}/api/request/${requestId}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
        redirect: "error",
      });
      const result = await response.json().catch(() => ({}));
      if (!isCurrentOwnerToken(token) || rememberedRequest?.id !== requestId) return;
      if (response.ok && result.ok && startTracking(requestId, result)) return;
      if (response.status === 404) return;
      if (response.status === 401) {
        clearSession("Your sign-in session expired. Sign in again to check request status.", true);
        return;
      }
      dispatchRecovery.hidden = false;
    } catch {
      if (isCurrentOwnerToken(token)) dispatchRecovery.hidden = false;
    } finally {
      busy = false;
      setRequestControlsDisabled(trackingJob || !sessionToken);
      updateRetryControls();
    }
  }

  async function submitRequest(event) {
    event.preventDefault();
    if (!SUBMISSIONS_ENABLED) {
      setMessage("Submissions are paused until the private processing and email flow is verified.", "error");
      return;
    }
    if (!ensureSession() || busy || trackingJob) return;
    if (captionChecking) {
      setMessage("Wait for the YouTube caption check to finish before submitting.", "error");
      return;
    }

    let youtubeUrl;
    let options;
    try {
      youtubeUrl = normalizeVideoUrl(input.value.trim());
      options = submissionOptions();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Enter a valid YouTube video URL.", "error");
      input.focus();
      return;
    }

    busy = true;
    activeStatusToken = null;
    cancelToken = null;
    cancellationRequested = false;
    submitButton.disabled = true;
    signInButton.disabled = true;
    updateRetryControls();
    progressPanel.hidden = false;
    progressSpinner.hidden = false;
    progressTitle.textContent = "Submitting request";
    progressPanel.dataset.state = "running";
    startedAt = rememberedRequest?.startedAt ?? Date.now();
    renderElapsed();
    setRequestControlsDisabled(true);
    dispatchRecovery.hidden = true;
    setMessage("Sending a private workflow request…");
    try {
      const payload = JSON.stringify({ youtube_url: youtubeUrl, ...options });
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
      const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      if (!ensureSession()) return;
      if (rememberedRequest && (rememberedRequest.accepted || rememberedRequest.fingerprint !== fingerprint)) {
        dispatchRecovery.hidden = false;
        setMessage("Restore the original video and options to retry, or check Actions before starting a new request.", "error");
        return;
      }
      const requestId = rememberedRequest?.id || crypto.randomUUID().replaceAll("-", "").toLowerCase();
      if (!rememberedRequest) rememberRequest(requestId, fingerprint);
      const response = await backendFetch(`${bridgeOrigin}/api/dispatch`, {
        method: "POST",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        headers: {
          "Authorization": `Bearer ${sessionToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ youtube_url: youtubeUrl, request_id: requestId, ...options }),
      });
      const result = await response.json().catch(() => ({}));
      if (response.status === 401) {
        clearSession("Your sign-in session expired. Sign in again before submitting.", true);
      } else if (response.status === 429) {
        setMessage("A request was submitted recently. Wait a moment before trying again.", "error");
      } else if (!response.ok || result.ok !== true) {
        if (response.status === 400 || response.status === 415) rememberRequest(null);
        dispatchRecovery.hidden = false;
        const code = typeof result.error === "string" && /^[a-z_]{1,48}$/.test(result.error)
          ? ` · ${result.error}` : "";
        setMessage(`The bridge could not confirm submission (HTTP ${response.status}${code}). Check Actions before retrying or running it manually.`, "error");
      } else if (startTracking(requestId, result)) {
        input.value = "";
        for (const name of Object.keys(requestPrompts)) delete requestPrompts[name];
        scheduleCaptionCheck();
      } else {
        dispatchRecovery.hidden = false;
        setMessage("The bridge returned no usable tracking details. Check private Actions before retrying.", "error");
      }
    } catch {
      dispatchRecovery.hidden = false;
      setMessage("The bridge could not confirm whether the request was accepted. Check private Actions before retrying.", "error");
      progressSpinner.hidden = true;
      progressPanel.hidden = true;
    } finally {
      busy = false;
      signInButton.disabled = false;
      if (!trackingJob) setRequestControlsDisabled(!ensureSession());
      else submitButton.disabled = true;
      updateRetryControls();
      if (!trackingJob) {
        stopElapsed("unconfirmed");
        progressSpinner.hidden = true;
        progressPanel.hidden = true;
      }
    }
  }

  document.getElementById("start-new-request").addEventListener("click", () => {
    if (busy || trackingJob || !ensureSession()) return;
    if (!window.confirm("The previous request may already be running. Start a separate request?")) return;
    rememberRequest(null);
    dispatchRecovery.hidden = true;
    setMessage("Ready to submit a new request.");
    input.focus();
  });
  redeployButton.addEventListener("click", async () => {
    if (redeploying || !ensureSession()) return;
    redeploying = true;
    redeployButton.disabled = true;
    const token = sessionToken;
    const status = document.getElementById("redeploy-status");
    document.getElementById("redeploy-feedback").hidden = false;
    status.textContent = "Requesting site publish…";
    try {
      const response = await backendFetch(`${bridgeOrigin}/api/redeploy`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
      });
      if (!isCurrentOwnerToken(token)) return;
      if (response.status === 401) clearSession("Your sign-in session expired. Sign in again to redeploy the site.", true);
      status.textContent = response.ok
        ? "Publish requested. Check Publish Actions for the result."
        : "Publish could not be confirmed. Check Publish Actions before retrying.";
    } catch {
      status.textContent = "Publish could not be confirmed. Check Publish Actions before retrying.";
    } finally {
      redeploying = false;
      redeployButton.disabled = !sessionToken;
    }
  });
  signInButton.addEventListener("click", startSignIn);
  const selectedHistory = new Set();
  let libraryItems = [];
  let libraryKeywordsLoaded = false;
  let libraryLoadedAt = 0;
  let libraryHasLoaded = false;
  let libraryLoading = false;
  let librarySort = "summarized_at";
  let librarySortDirection = "desc";
  const libraryPanel = document.getElementById("library-panel");
  const libraryFeedback = document.getElementById("library-feedback");
  const resendLibrary = document.getElementById("resend-library");
  const deleteLibraryButton = document.getElementById("delete-library");
  const refreshLibraryButton = document.getElementById("refresh-library");
  const libraryDeleteDialog = document.getElementById("library-delete-confirm");
  const confirmLibraryDelete = document.getElementById("confirm-library-delete");
  const libraryRows = document.getElementById("library-items");
  const librarySearch = document.getElementById("library-search");
  const libraryKeywordFilter = document.getElementById("library-keyword-options");
  const libraryKeywordToggle = document.getElementById("library-keyword-toggle");
  const selectedLibraryKeywords = new Set();
  const libraryDetail = document.getElementById("library-detail");

  function updateLibrarySelectionControls() {
    const count = selectedHistory.size;
    resendLibrary.disabled = !count || libraryLoading;
    deleteLibraryButton.disabled = !count || libraryLoading;
    deleteLibraryButton.textContent = count ? `Delete selected (${count})` : "Delete selected";
  }

  function showLibraryDeleteProgress(message, actionsUrl = "", loading = false) {
    libraryFeedback.replaceChildren();
    if (loading) {
      const spinner = document.createElement("span");
      spinner.className = "spinner";
      spinner.setAttribute("aria-hidden", "true");
      libraryFeedback.append(spinner, document.createTextNode(" "));
    }
    libraryFeedback.append(document.createTextNode(message));
    if (actionsUrl) {
      try {
        const url = new URL(actionsUrl);
        if (url.protocol === "https:" && url.hostname === "github.com") {
          const link = document.createElement("a");
          link.href = url.href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = " Open Actions";
          libraryFeedback.append(link);
        }
      } catch { /* Keep the status visible when a malformed Actions URL is returned. */ }
    }
  }

  function displayDate(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(undefined, {year:"numeric",month:"short",day:"numeric",timeZone:"UTC"}).format(date);
  }
  function exactTime(value) { if (!value) return ""; const date = new Date(value); return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(undefined, {dateStyle:"full",timeStyle:"long",timeZone:"UTC"}).format(date) + " (UTC)"; }
  function languageName(value) {
    if (!value) return "—";
    try { return new Intl.DisplayNames([navigator.language || "en"], {type:"language"}).of(value.split("-")[0]) || value; } catch { return value; }
  }
  function dateCell(value) {
    const cell = document.createElement("td");
    if (!value) { cell.textContent = "—"; return cell; }
    const date = document.createElement("time"); date.dateTime = value; date.textContent = displayDate(value); date.title = exactTime(value); cell.append(date); return cell;
  }
  function displayDuration(seconds) {
    if (!Number.isFinite(seconds)) return "—";
    const minutes = Math.floor(seconds / 60);
    const remainder = Math.floor(seconds % 60);
    return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2,"0")}m` : `${minutes}m ${String(remainder).padStart(2,"0")}s`;
  }
  function libraryValue(item, field) {
    if (field === "keywords") return (item.keywords || []).join(", ");
    if (field === "upload_datetime") return item.upload_datetime || item.upload_date || "";
    return item[field] ?? "";
  }
  function renderLibrary() {
    const query = librarySearch.value.trim().toLocaleLowerCase();
    const keywords = [...selectedLibraryKeywords];
    const visible = libraryItems.filter((item) => {
      if (keywords.length && !keywords.every((keyword) => (item.keywords || []).includes(keyword))) return false;
      if (!query) return true;
      return [item.title,item.channel,item.video_language,item.transcript_language,...(item.keywords || [])]
        .some((value) => String(value || "").toLocaleLowerCase().includes(query));
    }).sort((left,right) => {
      const a = libraryValue(left, librarySort); const b = libraryValue(right, librarySort);
      if (a === "" || a == null) return b === "" || b == null ? 0 : 1;
      if (b === "" || b == null) return -1;
      const comparison = typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b), undefined, {numeric:true,sensitivity:"base"});
      return comparison * (librarySortDirection === "asc" ? 1 : -1);
    });
    libraryRows.replaceChildren();
    for (const item of visible) {
      const row = document.createElement("tr");
      row.tabIndex = 0;
      row.setAttribute("aria-label", `Open ${item.title}`);
      row.addEventListener("click", (event) => {
        if (event.target.closest("input,button,a")) return;
        openLibraryDetail(item.video_id);
      });
      row.addEventListener("keydown", (event) => {
        if ((event.key === "Enter" || event.key === " ") && !event.target.closest("input,button,a")) {
          event.preventDefault(); openLibraryDetail(item.video_id);
        }
      });
      const selectCell = document.createElement("td");
      const check = document.createElement("input"); check.type = "checkbox";
      check.checked = selectedHistory.has(item.video_id);
      check.setAttribute("aria-label", `Select ${item.title} for resend`);
      check.addEventListener("change", () => {
        if (check.checked) selectedHistory.add(item.video_id); else selectedHistory.delete(item.video_id);
        updateLibrarySelectionControls();
      });
      selectCell.append(check); row.append(selectCell);
      const thumbCell = document.createElement("td");
      const videoLink = document.createElement("a"); videoLink.href = item.url || `https://www.youtube.com/watch?v=${encodeURIComponent(item.video_id)}`; videoLink.target = "_blank"; videoLink.rel = "noopener noreferrer"; videoLink.setAttribute("aria-label", `Watch ${item.title} on YouTube`);
      const thumb = document.createElement("img"); thumb.className = "library-thumbnail"; thumb.loading = "lazy"; thumb.width = 120; thumb.height = 68; thumb.referrerPolicy = "no-referrer"; thumb.alt = "";
      const thumbnailId = encodeURIComponent(item.video_id);
      thumb.dataset.thumbnailSources = JSON.stringify([
        `${bridgeOrigin}/api/library/thumbnail/${thumbnailId}`,
        `https://img.youtube.com/vi/${thumbnailId}/mqdefault.jpg`,
        `https://img.youtube.com/vi/${thumbnailId}/hqdefault.jpg`,
        `https://i.ytimg.com/vi/${thumbnailId}/hqdefault.jpg`,
        `https://img.youtube.com/vi/${thumbnailId}/default.jpg`,
      ]);
      thumb.dataset.thumbnailAttempt = "0";
      thumb.src = JSON.parse(thumb.dataset.thumbnailSources)[0];
      thumb.addEventListener("error", () => {
        const sources = JSON.parse(thumb.dataset.thumbnailSources);
        const next = Number(thumb.dataset.thumbnailAttempt) + 1;
        if (next < sources.length) { thumb.dataset.thumbnailAttempt = String(next); thumb.src = sources[next]; return; }
        thumb.classList.add("library-thumbnail-unavailable");
        thumb.src = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 240 136'%3E%3Crect width='240' height='136' rx='12' fill='%23242d34'/%3E%3Ccircle cx='120' cy='68' r='25' fill='%233b4852'/%3E%3Cpath d='M114 54v28l23-14z' fill='%23cbd5dc'/%3E%3C/svg%3E";
        thumb.title = "YouTube did not provide a thumbnail for this video";
      });
      videoLink.append(thumb); thumbCell.append(videoLink); row.append(thumbCell);
      const titleCell = document.createElement("td");
      const open = document.createElement("a"); open.className = "library-title-button"; open.textContent = item.title; open.href = item.url || `https://www.youtube.com/watch?v=${encodeURIComponent(item.video_id)}`; open.target = "_blank"; open.rel = "noopener noreferrer"; open.setAttribute("aria-label", `Watch ${item.title} on YouTube`); titleCell.append(open); row.append(titleCell);
      const channelCell = document.createElement("td");
      if (item.channel) { const channel = document.createElement("a"); channel.textContent = item.channel; channel.href = safeChannelUrl(item.channel_url) || `https://www.youtube.com/results?search_query=${encodeURIComponent(item.channel)}`; channel.target = "_blank"; channel.rel = "noopener noreferrer"; channelCell.append(channel); } else channelCell.textContent = "—";
      row.append(channelCell);
      const langCell = document.createElement("td"); langCell.textContent = languageName(item.video_language); row.append(langCell);
      row.append(dateCell(item.upload_datetime || item.upload_date));
      const durationCell = document.createElement("td"); durationCell.textContent = displayDuration(item.duration_seconds); row.append(durationCell);
      row.append(dateCell(item.summarized_at));
      const keywordsCell = document.createElement("td");
      for (const value of item.keywords || []) { const chip = document.createElement("span"); chip.className = "library-keyword-chip"; chip.textContent = value; keywordsCell.append(chip); }
      if (!(item.keywords || []).length) keywordsCell.textContent = "—";
      row.append(keywordsCell); libraryRows.append(row);
    }
    libraryFeedback.textContent = !libraryItems.length ? "No summaries have been archived yet."
      : visible.length ? `${visible.length} of ${libraryItems.length} saved videos`
      : "No videos match these filters.";
    for (const button of document.querySelectorAll("#library-table [data-library-sort]")) {
      const header = button.closest("th");
      if (!header) continue;
      header.setAttribute("aria-sort", button.dataset.librarySort === librarySort ? (librarySortDirection === "asc" ? "ascending" : "descending") : "none");
    }
  }
  async function loadLibraryKeywords() {
    const response = await backendFetch(`${bridgeOrigin}/api/library/keywords`, {headers:{Authorization:`Bearer ${sessionToken}`},cache:"no-store"});
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || "library_keywords_unavailable");
    libraryKeywordFilter.replaceChildren();
    const filterHead = document.createElement("div"); filterHead.className = "library-keyword-options-head";
    const selectedCount = document.createElement("span"); selectedCount.textContent = "Videos must match every selected keyword";
    const clear = document.createElement("button"); clear.type = "button"; clear.className = "library-keyword-clear"; clear.textContent = "Clear"; clear.disabled = selectedLibraryKeywords.size === 0;
    clear.addEventListener("click", () => { selectedLibraryKeywords.clear(); libraryKeywordFilter.querySelectorAll('input[type="checkbox"]').forEach((input) => { input.checked = false; }); libraryKeywordToggle.textContent = "All keywords"; clear.disabled = true; renderLibrary(); });
    filterHead.append(selectedCount, clear); libraryKeywordFilter.append(filterHead);
    for (const keyword of result.keywords || []) {
      const label = document.createElement("label"); const check = document.createElement("input"); check.type = "checkbox"; check.value = keyword; check.checked = selectedLibraryKeywords.has(keyword);
      check.addEventListener("change", () => { if (check.checked) selectedLibraryKeywords.add(keyword); else selectedLibraryKeywords.delete(keyword); libraryKeywordToggle.textContent = selectedLibraryKeywords.size ? `${selectedLibraryKeywords.size} selected` : "All keywords"; clear.disabled = selectedLibraryKeywords.size === 0; renderLibrary(); });
      label.append(check, document.createTextNode(keyword)); libraryKeywordFilter.append(label);
    }
    libraryKeywordsLoaded = true;
    libraryKeywordToggle.textContent = selectedLibraryKeywords.size ? `${selectedLibraryKeywords.size} selected` : "All keywords";
  }
  let libraryDetailEpoch = 0;
  async function openLibraryDetail(videoId) {
    const epoch = ++libraryDetailEpoch, token = sessionToken;
    selectLibraryDetailTab("library-notes-tab");
    document.getElementById("library-video-knowledge").textContent = "Loading saved knowledge…";
    const title = document.getElementById("library-detail-title");
    title.textContent = "Loading video…";
    document.getElementById("library-transcript").textContent = "";
    document.getElementById("library-metadata").replaceChildren();
    document.getElementById("library-summaries").replaceChildren();
    document.getElementById("library-reproducibility").replaceChildren();
    document.getElementById("library-detail-keywords").replaceChildren();
    libraryDetail.showModal();
    try {
      const response = await backendFetch(`${bridgeOrigin}/api/library/video/${encodeURIComponent(videoId)}`, {headers:{Authorization:`Bearer ${sessionToken}`},cache:"no-store"});
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || "library_video_unavailable");
      if (epoch !== libraryDetailEpoch || !isCurrentOwnerToken(token) || !libraryDetail.open) return;
      const item = result.item;
      title.textContent = item.title;
      const watch = document.getElementById("library-watch-link"); watch.href = item.url;
      const transcript = document.getElementById("library-transcript");
      transcript.textContent = item.transcript || "A transcript was not archived for this older video.";
      document.getElementById("library-transcript-language").textContent = item.transcript_language ? `Transcript language: ${item.transcript_language}${item.transcript_is_auto_translated ? " · auto-translated" : ""}` : "";
      const metadata = [
        ["Channel",item.channel], ["Video language",languageName(item.video_language)], ["Uploaded",displayDate(item.upload_datetime || item.upload_date)],
        ["Duration",displayDuration(item.duration_seconds)], ["Transcript language",item.transcript_language],
        ["Caption source",item.transcript_type ? `${item.transcript_type}${item.transcript_is_auto_translated ? " · auto-translated" : ""}` : ""],
        ["Output language",item.output_language], ["Summary formats",(item.summary_formats || Object.keys(item.summaries || {})).join(", ")], ["Summarized",displayDate(item.summarized_at)],
      ];
      const list = document.getElementById("library-metadata");
      for (const [label,value] of metadata) if (value) {
        const term = document.createElement("dt"); term.textContent = label;
        const detail = document.createElement("dd");
        if (label === "Channel" && item.channel_url) { const link = document.createElement("a"); link.href = safeChannelUrl(item.channel_url) || `https://www.youtube.com/results?search_query=${encodeURIComponent(value)}`; link.textContent = value; link.target = "_blank"; link.rel = "noopener noreferrer"; detail.append(link); }
        else if (label === "Channel") { const link = document.createElement("a"); link.href = `https://www.youtube.com/results?search_query=${encodeURIComponent(value)}`; link.textContent = value; link.target = "_blank"; link.rel = "noopener noreferrer"; detail.append(link); }
        else detail.textContent = value;
        list.append(term,detail);
      }
      const tags = document.getElementById("library-detail-keywords");
      for (const value of item.keywords || []) { const chip = document.createElement("span"); chip.className = "library-keyword-chip"; chip.textContent = value; tags.append(chip); }
      const summaries = document.getElementById("library-summaries");
      for (const [format,text] of Object.entries(item.summaries || {})) {
        const section = document.createElement("details"); if (!summaries.children.length) section.open = true;
        const heading = document.createElement("summary"); heading.textContent = format.replaceAll("_"," ").replace(/\b\w/g,letter => letter.toLocaleUpperCase());
        const content = document.createElement("p"); content.className = "library-summary-text"; content.textContent = text;
        section.append(heading,content); summaries.append(section);
      }
      renderReproducibility(item.reproducibility || {});
      renderVideoKnowledge(item.knowledge);
    } catch {
      if (epoch !== libraryDetailEpoch || !isCurrentOwnerToken(token) || !libraryDetail.open) return;
      document.getElementById("library-video-knowledge").textContent = "Could not load saved knowledge.";
      title.textContent = "Could not load this video";
      document.getElementById("library-transcript").textContent = "Reopen the Learning bank and try again.";
    }
  }
  function safeChannelUrl(value) {
    if (!value) return null;
    try { const url = new URL(value); return url.protocol === "https:" && ["youtube.com","www.youtube.com"].includes(url.hostname) && /^\/(?:@[^/]+|channel\/UC[A-Za-z0-9_-]+|user\/[^/]+|c\/[^/]+)/.test(url.pathname) ? url.href : null; }
    catch { return null; }
  }
  function renderReproducibility(trace) {
    const root = document.getElementById("library-reproducibility");
    const rows = [];
    const flatten = (value, prefix = "") => {
      if (value == null || value === "") return;
      if (Array.isArray(value)) { value.forEach((entry,index) => flatten(entry, `${prefix} ${index + 1}`)); return; }
      if (typeof value === "object") { for (const [key,entry] of Object.entries(value)) flatten(entry, prefix ? `${prefix} · ${key.replaceAll("_"," ")}` : key.replaceAll("_"," ")); return; }
      rows.push([prefix, String(value)]);
    };
    flatten(trace);
    const list = document.createElement("dl"); list.className = "library-metadata library-trace-list";
    for (const [label,value] of rows) {
      const term = document.createElement("dt"); term.textContent = label;
      const detail = document.createElement("dd");
      const urls = value.match(/https?:\/\/[^\s,]+/g);
      if (urls?.length === 1 && urls[0] === value) { const link = document.createElement("a"); link.href = value; link.textContent = value; link.target = "_blank"; link.rel = "noopener noreferrer"; detail.append(link); }
      else detail.textContent = value;
      list.append(term,detail);
    }
    if (!rows.length) { const empty = document.createElement("p"); empty.textContent = "This older archive does not contain a run trace. New archives record request inputs, source revision, deployments, STT/TTS execution details, Kaggle links, and cost comparison assumptions."; root.append(empty); return; }
    root.append(list);
  }
  document.getElementById("close-library-detail").addEventListener("click", () => libraryDetail.close());
  libraryDetail.addEventListener("close",()=>{libraryDetailEpoch++;document.getElementById("library-video-knowledge").replaceChildren();});
  librarySearch.addEventListener("input", renderLibrary);
  libraryKeywordToggle.addEventListener("click", () => { const opened = libraryKeywordToggle.getAttribute("aria-expanded") === "true"; libraryKeywordToggle.setAttribute("aria-expanded", String(!opened)); libraryKeywordFilter.hidden = opened; });
  document.addEventListener("click", (event) => { if (!event.target.closest(".library-keyword-control")) { libraryKeywordToggle.setAttribute("aria-expanded","false"); libraryKeywordFilter.hidden = true; } });
  const libraryDetailTabs = [["library-notes-tab","library-notes-panel"],["library-trace-tab","library-trace-panel"],["library-knowledge-tab","library-knowledge-panel"]];
  function selectLibraryDetailTab(tabId) {
    for (const [otherTab,otherPanel] of libraryDetailTabs) {
      const selected = otherTab === tabId;
      document.getElementById(otherTab).setAttribute("aria-selected",String(selected));
      document.getElementById(otherTab).tabIndex = selected ? 0 : -1;
      document.getElementById(otherPanel).hidden = !selected;
    }
  }
  for (const [tabId] of libraryDetailTabs) {
    const button=document.getElementById(tabId);
    button.addEventListener("click",()=>selectLibraryDetailTab(tabId));
    button.addEventListener("keydown",event=>{
      if(!["ArrowLeft","ArrowRight","Home","End"].includes(event.key))return;
      event.preventDefault();
      const index=libraryDetailTabs.findIndex(([id])=>id===tabId);
      const next=event.key==="Home"?0:event.key==="End"?libraryDetailTabs.length-1:(index+(event.key==="ArrowRight"?1:-1)+libraryDetailTabs.length)%libraryDetailTabs.length;
      const target=libraryDetailTabs[next][0];
      selectLibraryDetailTab(target);document.getElementById(target).focus();
    });
  }
  function renderVideoKnowledge(knowledge) {
    const root=document.getElementById("library-video-knowledge");
    root.replaceChildren();
    if(!knowledge || !Array.isArray(knowledge.entries)){
      root.textContent="This archive has not been enriched yet. Knowledge is prepared during summarization or historical backfill, never when you open this tab.";
      return;
    }
    const add=(parent,tag,text,className="")=>{
      const element=document.createElement(tag);element.textContent=text;
      if(className)element.className=className;
      parent.append(element);return element;
    };
    add(root,"h3","Canonical topics ("+(knowledge.topics||[]).length+")");
    const chips=add(root,"div","","library-detail-keywords");
    for(const topic of knowledge.topics||[])add(chips,"span",topic,"library-keyword-chip");
    if(!knowledge.topics?.length)add(chips,"span","No topics extracted.");
    for(const [kind,label] of [["claim","Claims"],["event","Events"],["insight","Insights"]]){
      const entries=knowledge.entries.filter(entry=>entry.kind===kind);
      add(root,"h3",label+" ("+entries.length+")");
      if(!entries.length){add(root,"p","None extracted.","knowledge-caption");continue;}
      for(const entry of entries){
        const article=add(root,"article","","knowledge-entry");
        add(article,"strong",entry.text);
        add(article,"p",(entry.topics||[]).join(" · "),"knowledge-caption");
        if(entry.event_date)add(article,"p","Event date: "+entry.event_date,"knowledge-caption");
        add(article,"blockquote",entry.evidence||"");
        add(article,"p","Source summary: "+(entry.summary_format||"unknown"),"knowledge-caption");
      }
    }
    const relations=knowledge.relations||[];
    add(root,"h3","Cross-video relationships ("+relations.length+(knowledge.relations_truncated?"+":"")+")");
    if(!relations.length)add(root,"p","No active cross-video links yet.","knowledge-caption");
    for(const edge of relations){
      const article=add(root,"article","","knowledge-entry");
      add(article,"strong",edge.relation);
      for(const [label,entry] of [["Source",edge.source_entry],["Target",edge.target_entry]]){
        if(!entry)continue;
        add(article,"p",label+": "+(entry.text||""));
        if(/^[A-Za-z0-9_-]{11}$/.test(entry.video_id||"")){
          const link=add(article,"a",entry.title||entry.video_id);
          link.href="https://www.youtube.com/watch?v="+entry.video_id;link.target="_blank";link.rel="noopener noreferrer";
        }
      }
    }
  }
  for (const button of document.querySelectorAll("[data-library-sort]")) {
    const header = button.closest("th"); header.dataset.sortField = button.dataset.librarySort;
    button.addEventListener("click", () => {
      if (librarySort === button.dataset.librarySort) librarySortDirection = librarySortDirection === "asc" ? "desc" : "asc";
      else { librarySort = button.dataset.librarySort; librarySortDirection = "asc"; }
      for (const sortButton of document.querySelectorAll("#library-table [data-library-sort]")) {
        const sortHeader = sortButton.closest("th");
        if (sortHeader) sortHeader.setAttribute("aria-sort", sortButton.dataset.librarySort === librarySort ? (librarySortDirection === "asc" ? "ascending" : "descending") : "none");
      }
      renderLibrary();
    });
  }
  async function loadLibrary(reset = false, forceSync = false) {
    if (!ensureSession()) return;
    if (libraryLoading) return;
    if (reset) { selectedHistory.clear(); updateLibrarySelectionControls(); }
    libraryLoading = true;
    refreshLibraryButton.disabled = true;
    updateLibrarySelectionControls();
    libraryFeedback.textContent = libraryItems.length ? "Refreshing saved videos…" : "Loading saved videos…";
    try {
      const updatedItems = [];
      const fetchItems = async () => {
        let nextOffset = 0;
        while (nextOffset !== null) {
          const syncParam = forceSync && nextOffset === 0 ? "&refresh=1" : "";
          const response = await backendFetch(`${bridgeOrigin}/api/library?offset=${nextOffset}&limit=100${syncParam}`, {headers:{Authorization:`Bearer ${sessionToken}`},cache:"no-store"});
          const result = await response.json();
          if (!response.ok || !result.ok) throw new Error(result.error || "library_unavailable");
          updatedItems.push(...result.items);
          nextOffset = result.next_offset;
        }
      };
      const keywordPromise = (!libraryKeywordsLoaded || forceSync) ? loadLibraryKeywords().catch(() => {}) : Promise.resolve();
      await Promise.all([fetchItems(), keywordPromise]);
      libraryItems = updatedItems;
      libraryLoadedAt = Date.now();
      libraryHasLoaded = true;
      renderLibrary();
      document.getElementById("library-more").hidden = true;
    } catch (error) {
      libraryFeedback.textContent = error.message === "library_archive_sync_unavailable"
        ? "Could not check the saved summaries in the private repository. The bank may be incomplete; reopen this tab to retry."
        : "Could not load your bank. Reopen this tab to retry.";
    } finally {
      libraryLoading = false;
      refreshLibraryButton.disabled = false;
      updateLibrarySelectionControls();
    }
  }
  const libraryTab = document.getElementById("library-tab");
  const requestTab = document.getElementById("request-tab");
  const requestPanel = document.getElementById("request-panel");
  const knowledgeTab = document.getElementById("knowledge-tab");
  const knowledgePanel = document.getElementById("knowledge-panel");
  function activateDashboardTab(tab) {
    for (const [button, panel] of [[requestTab, requestPanel], [libraryTab, libraryPanel], [knowledgeTab, knowledgePanel]]) {
      const selected = button === tab;
      panel.hidden = !selected;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
  }

  const knowledge = {
    topicOffset: 0, nextTopic: null, query: "", selected: "", nextEntry: null,
    topics: [], edges: [], entries: [], relations: [], overviewEpoch: 0, detailEpoch: 0,
  };
  const knowledgeEl = id => document.getElementById(id);
  const topicPageSize = 16;
  let briefingId = null, briefingEpoch = 0, briefingBusy = false;
  function resetKnowledge() {
    briefingEpoch++; briefingId=null; briefingBusy=false;
    knowledgeEl("briefing-status").replaceChildren(); knowledgeEl("briefing-check").hidden=true; knowledgeEl("briefing-submit").disabled=false;
    knowledgeEl("knowledge-start").value=""; knowledgeEl("knowledge-end").value=""; knowledgeEl("knowledge-date-basis").value="published";
    knowledge.overviewEpoch++;
    knowledge.detailEpoch++;
    Object.assign(knowledge, {topicOffset:0,nextTopic:null,query:"",selected:"",nextEntry:null,topics:[],edges:[],entries:[],relations:[]});
    for (const id of ["knowledge-graph","knowledge-topics","knowledge-entries","knowledge-relations","knowledge-feedback","knowledge-coverage","knowledge-detail-heading","knowledge-detail-status"]) knowledgeEl(id).replaceChildren();
    knowledgeEl("knowledge-search").value = "";
    knowledgeEl("knowledge-detail").hidden = true;
    knowledgeEl("knowledge-more").hidden = true;
    knowledgeEl("knowledge-prev").disabled = true;
    knowledgeEl("knowledge-next").disabled = true;
    knowledgeEl("refresh-knowledge").disabled = false;
  }
  async function knowledgeRequest(params, token) {
    const url = new URL(bridgeOrigin + "/api/library/knowledge");
    for (const [key,value] of Object.entries(params)) url.searchParams.set(key, String(value));
    const response = await backendFetch(url.href, {headers:{Authorization:"Bearer " + token},cache:"no-store"});
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || "knowledge_index_unavailable");
    return result;
  }
  function svgNode(name, attrs, value) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key,val] of Object.entries(attrs)) el.setAttribute(key, String(val));
    if (value !== undefined) el.textContent = value;
    return el;
  }
  function renderKnowledgeTopics() {
    const graph = knowledgeEl("knowledge-graph"), list = knowledgeEl("knowledge-topics");
    graph.replaceChildren(); list.replaceChildren();
    const positions = new Map(), count = knowledge.topics.length;
    knowledge.topics.forEach((topic,i) => {
      const angle = 2 * Math.PI * i / Math.max(count,1) - Math.PI / 2;
      positions.set(topic.label, count === 1 ? [380,255] : [380+260*Math.cos(angle),255+190*Math.sin(angle)]);
    });
    for (const edge of knowledge.edges) {
      const a=positions.get(edge.source), b=positions.get(edge.target);
      if (!a || !b) continue;
      graph.append(svgNode("line",{x1:a[0],y1:a[1],x2:b[0],y2:b[1],class:"knowledge-edge","stroke-width":Math.min(5,1+Math.log2(Math.max(1,edge.weight)))}));
    }
    for (const topic of knowledge.topics) {
      const [x,y]=positions.get(topic.label);
      const active=topic.label===knowledge.selected;
      const group=svgNode("g",{class:"knowledge-node"+(active?" active":""),role:"button",tabindex:0,"aria-label":topic.label+", "+topic.entry_count+" entries","aria-pressed":String(active)});
      group.append(svgNode("title",{},topic.label+" — "+topic.entry_count+" entries"));
      group.append(svgNode("circle",{cx:x,cy:y,r:Math.min(23,10+Math.sqrt(topic.entry_count)*2)}));
      group.append(svgNode("text",{x,y:y+38,"text-anchor":"middle"},topic.label.length>20?topic.label.slice(0,19)+"…":topic.label));
      group.addEventListener("click",()=>void selectKnowledgeTopic(topic.label));
      group.addEventListener("keydown",event=>{if(event.key==="Enter"||event.key===" "){event.preventDefault();void selectKnowledgeTopic(topic.label);}});
      graph.append(group);
      const button=document.createElement("button");
      button.type="button"; button.className="knowledge-topic";
      button.setAttribute("aria-pressed",String(active));
      button.textContent=topic.label+" · "+topic.entry_count+" entries";
      button.addEventListener("click",()=>void selectKnowledgeTopic(topic.label));
      list.append(button);
    }
    knowledgeEl("knowledge-prev").disabled=knowledge.topicOffset===0;
    knowledgeEl("knowledge-next").disabled=knowledge.nextTopic===null;
  }
  async function loadKnowledgeOverview(offset=0, refresh=false) {
    if (!ensureSession()) return;
    const token=sessionToken, epoch=++knowledge.overviewEpoch;
    knowledgeEl("knowledge-feedback").textContent="Loading knowledge topics…";
    knowledgeEl("refresh-knowledge").disabled=true;
    try {
      const result=await knowledgeRequest({view:"topics",topic:knowledge.query,offset,limit:topicPageSize,refresh:refresh?1:0},token);
      if(!isCurrentOwnerToken(token)||epoch!==knowledge.overviewEpoch)return;
      knowledge.topics=result.topics; knowledge.edges=result.edges;
      knowledge.topicOffset=offset; knowledge.nextTopic=result.next_offset;
      const coverage=result.coverage||{};
      knowledgeEl("knowledge-coverage").textContent=String(coverage.indexed??0)+" of "+String(coverage.total??0)+" archived videos indexed.";
      renderKnowledgeTopics();
      knowledgeEl("knowledge-feedback").textContent=result.topics.length?"":"No matching topics. Knowledge appears after archives are enriched.";
    } catch(error) {
      if(isCurrentOwnerToken(token)&&epoch===knowledge.overviewEpoch){
        knowledgeEl("knowledge-feedback").textContent="Knowledge map could not be loaded ("+error.message+"). Refresh to retry.";
      }
    } finally {if(isCurrentOwnerToken(token)&&epoch===knowledge.overviewEpoch)knowledgeEl("refresh-knowledge").disabled=false;}
  }
  function renderKnowledgeEntries() {
    const container=knowledgeEl("knowledge-entries");
    container.replaceChildren();
    for(const entry of knowledge.entries){
      const article=document.createElement("article");article.className="knowledge-entry";
      const heading=document.createElement("strong");heading.textContent=entry.kind.toUpperCase()+" — "+entry.text;
      const evidence=document.createElement("blockquote");evidence.textContent=entry.evidence;
      const source=document.createElement("a");
      source.textContent=entry.title||entry.video_id;source.target="_blank";source.rel="noopener noreferrer";
      if(/^[A-Za-z0-9_-]{11}$/.test(entry.video_id))source.href="https://www.youtube.com/watch?v="+entry.video_id;
      const published=document.createElement("p");published.className="knowledge-caption";published.textContent="Source published: "+(entry.published||"Unknown")+" · Event date: "+(entry.event_date||"Unknown");
      article.append(heading,published,evidence,source);
      container.append(article);
    }
    const names=new Map(knowledge.entries.map(e=>[e.id,e.text]));
    const relations=knowledgeEl("knowledge-relations");relations.replaceChildren();
    for(const edge of knowledge.relations){
      const line=document.createElement("p");
      line.textContent=(names.get(edge.source)||"Entry outside loaded page")+" — "+edge.relation+" — "+(names.get(edge.target)||"Entry outside loaded page");
      relations.append(line);
    }
    if(!knowledge.relations.length)relations.textContent="No linked entries in this selection.";
    knowledgeEl("knowledge-detail-status").textContent=knowledge.entries.length+" entries loaded.";
    knowledgeEl("knowledge-more").hidden=knowledge.nextEntry===null;
  }
  async function loadKnowledgeEntries(offset=0) {
    if(!ensureSession()||!knowledge.selected)return;
    const token=sessionToken, topic=knowledge.selected, epoch=++knowledge.detailEpoch;
    knowledgeEl("knowledge-detail-status").textContent="Loading entries…";
    knowledgeEl("knowledge-more").disabled=true;
    try {
      const result=await knowledgeRequest({topic,exact:1,offset,limit:50,start:knowledgeEl("knowledge-start").value,end:knowledgeEl("knowledge-end").value,date_basis:knowledgeEl("knowledge-date-basis").value},token);
      if(!isCurrentOwnerToken(token)||epoch!==knowledge.detailEpoch)return;
      const entries=new Map((offset?knowledge.entries:[]).map(e=>[e.id,e]));
      for(const entry of result.items)entries.set(entry.id,entry);
      knowledge.entries=[...entries.values()];
      const edges=new Map((offset?knowledge.relations:[]).map(e=>[e.source+":"+e.target+":"+e.relation,e]));
      for(const edge of result.relations)edges.set(edge.source+":"+edge.target+":"+edge.relation,edge);
      knowledge.relations=[...edges.values()];
      knowledge.nextEntry=result.next_offset;
      renderKnowledgeEntries();
    }catch(error){if(isCurrentOwnerToken(token)&&epoch===knowledge.detailEpoch)knowledgeEl("knowledge-detail-status").textContent="Could not load entries. Select the topic again to retry.";}
    finally{if(isCurrentOwnerToken(token)&&epoch===knowledge.detailEpoch)knowledgeEl("knowledge-more").disabled=false;}
  }
  async function selectKnowledgeTopic(topic) {
    knowledge.selected=topic;knowledge.entries=[];knowledge.relations=[];knowledge.nextEntry=null;
    knowledgeEl("knowledge-detail").hidden=false;
    knowledgeEl("knowledge-detail-heading").textContent=topic;
    knowledgeEl("knowledge-entries").replaceChildren();knowledgeEl("knowledge-relations").replaceChildren();
    knowledgeEl("knowledge-more").hidden=true;
    renderKnowledgeTopics();
    await loadKnowledgeEntries();
  }
  knowledgeTab.addEventListener("click",()=>{if(!ensureSession())return;activateDashboardTab(knowledgeTab);void loadKnowledgeOverview(knowledge.topicOffset);});
  knowledgeEl("knowledge-search-form").addEventListener("submit",event=>{event.preventDefault();knowledge.query=knowledgeEl("knowledge-search").value.trim();void loadKnowledgeOverview();});
  knowledgeEl("refresh-knowledge").addEventListener("click",async()=>{await loadKnowledgeOverview(0,true);if(knowledge.selected)await selectKnowledgeTopic(knowledge.selected);});
  knowledgeEl("knowledge-prev").addEventListener("click",()=>void loadKnowledgeOverview(Math.max(0,knowledge.topicOffset-topicPageSize)));
  knowledgeEl("knowledge-next").addEventListener("click",()=>{if(knowledge.nextTopic!==null)void loadKnowledgeOverview(knowledge.nextTopic);});
  knowledgeEl("knowledge-more").addEventListener("click",()=>{if(knowledge.nextEntry!==null)void loadKnowledgeEntries(knowledge.nextEntry);});
  knowledgeEl("knowledge-apply-dates").addEventListener("click",()=>{if(knowledge.selected)void selectKnowledgeTopic(knowledge.selected);});
  knowledgeEl("knowledge-semantic-query").addEventListener("click",()=>{
    if(!ensureSession())return;
    const query=knowledgeEl("knowledge-search").value.trim();
    if(!query||query.length>100){knowledgeEl("knowledge-feedback").textContent="Enter a search query of 1–100 characters.";return;}
    knowledge.detailEpoch++;
    knowledge.selected=query;knowledge.entries=[];knowledge.relations=[];knowledge.nextEntry=null;
    knowledgeEl("knowledge-detail").hidden=false;
    knowledgeEl("knowledge-detail-heading").textContent=query;
    knowledgeEl("knowledge-detail-status").textContent="Semantic scope will be resolved by the Windows runner when generating the briefing.";
    knowledgeEl("knowledge-entries").replaceChildren();knowledgeEl("knowledge-relations").replaceChildren();
    knowledgeEl("knowledge-more").hidden=true;
    knowledgeEl("briefing-related").checked=true;
    renderKnowledgeTopics();
  });
  function briefingMessage(message, link, label) {
    const status=knowledgeEl("briefing-status");
    status.replaceChildren(document.createTextNode(message));
    if(link){
      try{
        const url=new URL(link);
        if(url.protocol==="https:"&&url.hostname==="github.com"&&url.pathname.startsWith("/leweex95/youtubesum/actions/")){
          const a=document.createElement("a");a.href=url.href;a.target="_blank";a.rel="noopener noreferrer";a.textContent=label||"Open Actions";status.append(document.createTextNode(" "),a);
        }
      }catch{}
    }
  }
  async function checkBriefing() {
    if(!ensureSession()||!briefingId)return;
    const token=sessionToken, id=briefingId, epoch=++briefingEpoch;
    knowledgeEl("briefing-check").disabled=true;
    try{
      const response=await backendFetch(bridgeOrigin+"/api/library/briefing/"+id,{headers:{Authorization:"Bearer "+token},cache:"no-store"});
      const result=await response.json();
      if(!isCurrentOwnerToken(token)||epoch!==briefingEpoch)return;
      if(!response.ok||!result.ok)throw Error(result.error||"status unavailable");
      if(result.state==="completed"){
        briefingMessage("Briefing ready. Private ZIP contains the summary, source manifest and MP3 if requested.",result.download_url,"Download briefing");
        knowledgeEl("briefing-check").hidden=true;briefingBusy=false;
      }else if(["failed","unavailable"].includes(result.state)){
        briefingMessage("Briefing "+result.state+".",result.actions_url);knowledgeEl("briefing-check").hidden=true;briefingBusy=false;
      }else{
        briefingMessage("Briefing "+result.state+". Check status after the runner has processed it.",result.actions_url);knowledgeEl("briefing-check").hidden=false;
      }
    }catch(error){if(isCurrentOwnerToken(token)&&epoch===briefingEpoch)briefingMessage("Could not verify briefing status: "+error.message);}
    finally{if(isCurrentOwnerToken(token)&&epoch===briefingEpoch){knowledgeEl("briefing-check").disabled=false;knowledgeEl("briefing-submit").disabled=briefingBusy;}}
  }
  knowledgeEl("briefing-check").addEventListener("click",()=>void checkBriefing());
  knowledgeEl("briefing-form").addEventListener("submit",async event=>{
    event.preventDefault();
    if(!ensureSession()||!knowledge.selected||briefingBusy)return;
    const token=sessionToken, epoch=++briefingEpoch;
    const body={topic:knowledge.selected,start:knowledgeEl("knowledge-start").value,end:knowledgeEl("knowledge-end").value,
      date_basis:knowledgeEl("knowledge-date-basis").value,minutes:Number(knowledgeEl("briefing-minutes").value),language:knowledgeEl("briefing-language").value,
      related:knowledgeEl("briefing-related").checked,audio:knowledgeEl("briefing-audio").checked};
    if(body.start&&body.end&&body.start>body.end){briefingMessage("Invalid date range.");return;}
    briefingBusy=true;knowledgeEl("briefing-submit").disabled=true;knowledgeEl("briefing-check").hidden=true;briefingId=null;
    briefingMessage("Submitting briefing request…");
    try{
      const response=await backendFetch(bridgeOrigin+"/api/library/briefing",{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify(body)});
      const result=await response.json();
      if(!isCurrentOwnerToken(token)||epoch!==briefingEpoch)return;
      if(!response.ok||!result.ok||!(/^[a-f0-9]{32}$/).test(result.request_id))throw Error(result.error||"dispatch unconfirmed");
      briefingId=result.request_id;knowledgeEl("briefing-check").hidden=false;
      briefingMessage("Briefing queued on Windows runner.",result.actions_url);
    }catch(error){if(isCurrentOwnerToken(token)&&epoch===briefingEpoch){briefingBusy=false;knowledgeEl("briefing-submit").disabled=false;briefingMessage("Briefing submission could not be confirmed: "+error.message+". Check Actions before retrying.");}}
  });
  document.querySelector(".dashboard-tabs")?.addEventListener("keydown",event=>{
    if(!["ArrowLeft","ArrowRight","Home","End"].includes(event.key))return;
    const tabs=[requestTab,libraryTab,knowledgeTab].filter(tab=>!tab.disabled);
    const index=tabs.indexOf(event.target);if(index<0)return;
    event.preventDefault();
    const next=event.key==="Home"?0:event.key==="End"?tabs.length-1:(index+(event.key==="ArrowRight"?1:-1)+tabs.length)%tabs.length;
    tabs[next].focus();tabs[next].click();
  });
  libraryTab.addEventListener("click", () => {
    if (!ensureSession()) return;
    activateDashboardTab(libraryTab);
    if (!libraryHasLoaded || Date.now() - libraryLoadedAt > 45_000) loadLibrary(true);
    else renderLibrary();
  });
  requestTab.addEventListener("click", () => activateDashboardTab(requestTab));
  document.getElementById("library-more").addEventListener("click", () => loadLibrary());
  refreshLibraryButton.addEventListener("click", () => loadLibrary(true, true));
  deleteLibraryButton.addEventListener("click", () => {
    if (!ensureSession() || !selectedHistory.size) return;
    const count = selectedHistory.size;
    document.getElementById("library-delete-count").textContent = `You are about to delete ${count} ${count === 1 ? "video" : "videos"} from your Learning bank.`;
    libraryDeleteDialog.showModal();
  });
  confirmLibraryDelete.addEventListener("click", async () => {
    if (!ensureSession() || !selectedHistory.size || libraryLoading) return;
    const ids = [...selectedHistory];
    confirmLibraryDelete.disabled = true;
    libraryLoading = true;
    updateLibrarySelectionControls();
    libraryFeedback.textContent = `Deleting ${ids.length} ${ids.length === 1 ? "video" : "videos"} permanently…`;
    let actionsUrl = "";
    try {
      const response = await backendFetch(`${bridgeOrigin}/api/library/delete`, {
        method:"POST", headers:{Authorization:`Bearer ${sessionToken}`,"Content-Type":"application/json"},
        body:JSON.stringify({video_ids:ids}),
      });
      const result = await response.json();
      actionsUrl = result.actions_url || "";
      if (!response.ok || !result.request_id) throw new Error(result.error || "delete_workflow_dispatch_failed");
      libraryDeleteDialog.close();
      showLibraryDeleteProgress("Deletion accepted by GitHub Actions. Waiting for the repository commit…", actionsUrl, true);
      let completed = false;
      for (let attempt = 0; attempt < 90; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2000));
        const statusResponse = await backendFetch(`${bridgeOrigin}/api/library/delete/${encodeURIComponent(result.request_id)}`, {
          headers:{Authorization:`Bearer ${sessionToken}`},
        });
        const status = await statusResponse.json();
        actionsUrl = status.actions_url || actionsUrl;
        if (!statusResponse.ok || status.state === "failed") throw new Error(status.error || "repository_delete_failed");
        if (status.state === "completed") { completed = true; break; }
        showLibraryDeleteProgress(status.state === "in_progress"
          ? "GitHub is committing the permanent deletion…"
          : "Deletion is queued in private Actions…", actionsUrl, true);
      }
      if (!completed) throw new Error("delete_workflow_timeout");
      resetKnowledge();
      const deletedIds = new Set(ids);
      libraryItems = libraryItems.filter((item) => !deletedIds.has(item.video_id));
      for (const id of deletedIds) selectedHistory.delete(id);
      renderLibrary();
      showLibraryDeleteProgress(`${ids.length} ${ids.length === 1 ? "video" : "videos"} permanently deleted from the repository and Learning bank.`, actionsUrl);
      try { await loadLibraryKeywords(); } catch { /* Deletion is complete even if filters need a reload. */ }
    } catch (error) {
      const message = error.message === "unauthorized"
        ? "Your sign-in expired. Sign in again before deleting."
        : error.message === "delete_workflow_unavailable"
          ? "The permanent deletion workflow is not available on the repository’s default branch yet. No entry was removed."
        : error.message === "delete_workflow_timeout" || error.message === "delete_workflow_status_unavailable"
          ? "GitHub accepted the deletion, but the page could not confirm its final status. Check Actions before retrying; the repository may already have been updated."
          : `Deletion failed (${error.message || "unknown_error"}). Check Actions to confirm whether the repository commit completed.`;
      showLibraryDeleteProgress(message, actionsUrl);
    } finally {
      libraryLoading = false;
      confirmLibraryDelete.disabled = false;
      updateLibrarySelectionControls();
    }
  });
  resendLibrary.addEventListener("click", async () => {
    if (!ensureSession() || !selectedHistory.size) return;
    resendLibrary.disabled = true;
    try {
      const response = await backendFetch(`${bridgeOrigin}/api/library/resend`, {method:"POST",headers:{Authorization:`Bearer ${sessionToken}`,"Content-Type":"application/json"},body:JSON.stringify({video_ids:[...selectedHistory]})});
      const result = await response.json();
      if (!response.ok) {
        if (result.error === "audio_not_archived") { libraryFeedback.textContent = "A selected video predates audio archival. Its audio must be recovered from the Windows runner before it can be resent."; resendLibrary.disabled = false; return; }
        throw new Error();
      }
      libraryFeedback.textContent = "Resend queued. The private workflow will email your saved results.";
    } catch { libraryFeedback.textContent = "Resend could not be confirmed. Check Actions before retrying."; }
    finally { updateLibrarySelectionControls(); }
  });
  const requestPrompts = {};
  let defaultPrompts = {};
  const promptPanel = document.getElementById("prompt-panel");
  const promptName = document.getElementById("prompt-name");
  const promptText = document.getElementById("prompt-text");
  const promptFeedback = document.getElementById("prompt-feedback");
  const promptValidation = document.getElementById("prompt-validation");
  const promptTokenCount = document.getElementById("prompt-token-count");
  const requestPromptButton = document.getElementById("save-request-prompt");
  const defaultPromptButton = document.getElementById("save-default-prompt");
  let promptLoadPromise = null;
  let promptsLoaded = false;
  let protectedPlaceholderAttempt = false;

  function requiredPromptTokens(name = promptName.value) {
    return new Set((defaultPrompts[name]?.match(/\{[a-z][a-z0-9_]*\}/g) || []));
  }

  function validatePrompt() {
    const text = promptText.value;
    const required = requiredPromptTokens();
    const present = new Set(text.match(/\{[a-z][a-z0-9_]*\}/g) || []);
    const missing = [...required].filter(token => !present.has(token));
    const unsupported = [...present].filter(token => !required.has(token));
    const problem = protectedPlaceholderAttempt
      ? "Required placeholders are protected. Edit the instruction text around them instead."
      : !text.trim()
      ? "Instructions cannot be empty."
      : text.length > 6000
        ? "Instructions must be 6,000 characters or fewer."
      : missing.length
        ? `Required placeholder${missing.length === 1 ? "" : "s"} missing: ${missing.join(", ")}. Restore the exact token${missing.length === 1 ? "" : "s"} before saving.`
        : unsupported.length
          ? `Unknown placeholder${unsupported.length === 1 ? "" : "s"}: ${unsupported.join(", ")}. Use only the placeholders supplied to this prompt.`
          : "";
    const valid = promptsLoaded && !problem;
    promptValidation.textContent = problem;
    promptValidation.hidden = !problem;
    promptText.setAttribute("aria-invalid", String(Boolean(problem)));
    requestPromptButton.disabled = !valid;
    defaultPromptButton.disabled = !valid;
    const characterCount = text.length;
    const tokenEstimate = Math.ceil(characterCount / 4);
    promptTokenCount.textContent = `≈ ${tokenEstimate.toLocaleString()} tokens · ${characterCount.toLocaleString()} characters`;
    return valid;
  }

  function showPrompt() {
    promptText.value = requestPrompts[promptName.value] ?? defaultPrompts[promptName.value] ?? "";
    protectedPlaceholderAttempt = false;
    promptFeedback.textContent = "";
    validatePrompt();
  }

  promptText.addEventListener("beforeinput", (event) => {
    const start = promptText.selectionStart;
    const end = promptText.selectionEnd;
    const inputType = event.inputType || "";
    let editStart = start;
    let editEnd = end;
    if (start === end && inputType === "deleteContentBackward") editStart = Math.max(0, start - 1);
    else if (start === end && inputType === "deleteContentForward") editEnd = Math.min(promptText.value.length, end + 1);
    const touchesRequiredToken = [...requiredPromptTokens()].some((token) => {
      const index = promptText.value.indexOf(token);
      if (index < 0) return false;
      const tokenEnd = index + token.length;
      if (start === end && !inputType.startsWith("delete")) return start > index && start < tokenEnd;
      return editStart < tokenEnd && editEnd > index;
    });
    if (!touchesRequiredToken) return;
    event.preventDefault();
    protectedPlaceholderAttempt = true;
    validatePrompt();
  });

  async function loadPrompts({ quiet = false } = {}) {
    if (promptsLoaded) return defaultPrompts;
    if (promptLoadPromise) return promptLoadPromise;
    if (!sessionToken || !bridgeOrigin) throw new Error("Prompt settings need an active owner session.");
    promptLoadPromise = (async () => {
      const requestFetch = quiet ? ownerFetch : backendFetch;
      const response = await requestFetch(`${bridgeOrigin}/api/prompts`, {headers:{Authorization:`Bearer ${sessionToken}`}, cache:"no-store"});
      const result = await response.json();
      if (!response.ok || !result.ok || !result.prompts || typeof result.prompts !== "object") throw new Error("Prompt lookup failed.");
      defaultPrompts = result.prompts;
      promptsLoaded = true;
      showPrompt();
      return defaultPrompts;
    })();
    try { return await promptLoadPromise; }
    finally { promptLoadPromise = null; }
  }

  document.getElementById("open-prompts").addEventListener("click", async () => {
    if (!ensureSession() || busy || trackingJob) return;
    promptPanel.show();
    document.body.classList.add("prompt-open");
    promptFeedback.textContent = promptsLoaded ? "" : "Loading prompts…";
    if (promptsLoaded) { showPrompt(); return; }
    try {
      await loadPrompts();
      promptFeedback.textContent = "";
    } catch { promptFeedback.textContent = "Could not load prompts. Close and reopen to retry."; }
  });
  promptPanel.addEventListener("close", () => document.body.classList.remove("prompt-open"));
  promptPanel.addEventListener("cancel", () => promptPanel.close());
  document.getElementById("close-prompts").addEventListener("click", () => promptPanel.close());
  promptName.addEventListener("change", showPrompt);
  promptText.addEventListener("input", () => { protectedPlaceholderAttempt = false; promptFeedback.textContent = ""; validatePrompt(); });
  requestPromptButton.addEventListener("click", () => {
    if (!validatePrompt()) return;
    requestPrompts[promptName.value] = promptText.value;
    promptFeedback.textContent = "Saved for the next accepted request only.";
  });
  defaultPromptButton.addEventListener("click", async () => {
    if (!ensureSession() || !validatePrompt()) return;
    defaultPromptButton.disabled = true;
    try {
      const response = await backendFetch(`${bridgeOrigin}/api/prompts`, {method:"POST", headers:{Authorization:`Bearer ${sessionToken}`, "Content-Type":"application/json"}, body:JSON.stringify({name:promptName.value,text:promptText.value})});
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error();
      defaultPrompts[promptName.value] = promptText.value;
      delete requestPrompts[promptName.value];
      promptFeedback.textContent = "Default committed to the private repository.";
    } catch { promptFeedback.textContent = "Default was not saved. Your text is preserved; retry when the bridge is available."; }
    finally { validatePrompt(); }
  });
  document.getElementById("recover-tracking").addEventListener("click", () => {
    if (ensureSession() && rememberedRequest && !busy && !trackingJob) void recoverRequest(sessionToken);
  });
  signOutButton.addEventListener("click", () => {
    const revoke = rememberedDevice;
    clearSession("Signed out. Sign in again to submit another request.");
    if (revoke) {
      const epoch = authEpoch;
      signInButton.disabled = true;
      void deviceFetch("logout").then(response => {
        if (!response.ok) throw new Error("revoke_failed");
      }).catch(() => {
        if (epoch === authEpoch) setMessage("Signed out locally, but the bridge could not revoke the remembered device. Sign in and sign out again when it is available.", "error");
      }).finally(() => { if (epoch === authEpoch) signInButton.disabled = false; });
    }
    document.getElementById("recover-tracking").hidden = true;
    libraryTab.disabled = true;
    activateDashboardTab(requestTab);
    libraryPanel.hidden = true;
    document.getElementById("library-items").replaceChildren();
    selectedHistory.clear();
    for (const name of Object.keys(requestPrompts)) delete requestPrompts[name];
    defaultPrompts = {}; promptsLoaded = false; promptText.value = ""; promptPanel.close(); validatePrompt();
  });
  input.addEventListener("input", scheduleCaptionCheck);
  sttSelect.addEventListener("change", () => { sttPreference = sttSelect.value; });
  form.addEventListener("submit", submitRequest);
  cancelButton.addEventListener("click", cancelRequest);

  function initializeOwnerSession() {
    if (consumeAuthHandoff()) return;
    let restore = false;
    try { restore = window.localStorage.getItem(deviceStorageKey) === "yes"; } catch {}
    if (restore) {
      signInButton.disabled = true;
      setRememberedDevice(true);
      void renewOwnerSession();
    } else clearSession();
  }

  if (!bridgeOrigin) {
    signInButton.disabled = true;
    input.disabled = true;
    submitButton.disabled = true;
    setBadge("SUBMISSIONS PAUSED");
    setMessage("Sign-in is available for verification. Submissions are paused until the private processing and email flow passes an end-to-end check.");
  } else {
    signInButton.disabled = false;
    initializeOwnerSession();
  }
})();
