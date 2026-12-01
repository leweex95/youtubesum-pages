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
  const sttControl = document.getElementById("stt-control");
  const sttTooltip = document.getElementById("stt-tooltip");
  const captionStatus = document.getElementById("caption-status");
  const redeployButton = document.getElementById("redeploy-site");
  const formats = document.getElementById("summary-formats");
  const promptEditor = document.getElementById("prompt-editor");
  const promptList = document.getElementById("prompt-list");
  const promptChoice = document.getElementById("prompt-choice");
  const promptHint = document.getElementById("prompt-hint");
  const promptStatus = document.getElementById("prompt-status");
  const promptRecovery = document.getElementById("prompt-recovery");
  const retryPrompts = document.getElementById("retry-prompts");
  const dispatchRecovery = document.getElementById("dispatch-recovery");
  const progressPanel = document.getElementById("progress-panel");
  const progressSpinner = document.getElementById("progress-spinner");
  const progressTitle = document.getElementById("progress-title");
  const progressFeed = document.getElementById("progress-feed");
  const cancelButton = document.getElementById("cancel-request");
  const actionsLink = document.getElementById("actions-link");

  let bridgeOrigin = null;
  let sessionToken = null;
  let sessionExpiresAt = 0;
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
  let captionState = "idle";
  let captionUrl = null;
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

  function setMessage(message, state = "") {
    note.replaceChildren(document.createTextNode(message));
    note.dataset.state = state;
  }

  function setBadge(message, state = "") {
    badge.replaceChildren(document.createTextNode("● " + message));
    badge.dataset.state = state;
  }

  function updateSpeechControls() {
    ttsSelect.disabled = speechControlsLocked;
    sttSelect.disabled = speechControlsLocked;
    sttControl.tabIndex = sttSelect.disabled ? 0 : -1;
    if (!sessionToken) {
      sttTooltip.textContent = "Sign in to choose a fallback.";
    } else {
      sttTooltip.textContent = captionState === "available"
        ? "This video has YouTube captions. Whisper only runs if the runner can’t use them."
        : "Whisper only runs if the Windows runner can’t use captions.";
    }
  }

  function cancelCaptionCheck() {
    if (captionTimer !== null) window.clearTimeout(captionTimer);
    captionTimer = null;
    captionRequest?.abort();
    captionRequest = null;
  }

  function scheduleCaptionCheck() {
    cancelCaptionCheck();
    captionUrl = null;
    captionState = "idle";
    captionStatus.textContent = "";
    try {
      if (sessionToken && SUBMISSIONS_ENABLED) captionUrl = normalizeVideoUrl(input.value.trim());
    } catch {
      // The form validates the link on submission.
    }
    updateSpeechControls();
    if (!captionUrl) return;

    captionStatus.textContent = "Checking YouTube captions…";
    const url = captionUrl;
    const token = sessionToken;
    const controller = new AbortController();
    captionRequest = controller;
    captionTimer = window.setTimeout(async () => {
      captionTimer = null;
      let state = "unknown";
      try {
        const response = await fetch(`${bridgeOrigin}/api/captions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ video_id: new URL(url).searchParams.get("v") }),
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        });
        if (response.ok) {
          const result = await response.json();
          if (result.ok && ["available", "unavailable"].includes(result.availability)) state = result.availability;
        }
      } catch {
        // An unavailable check leaves the fallback selectable.
      }
      if (captionRequest !== controller || sessionToken !== token) return;
      captionRequest = null;
      captionState = state;
      captionStatus.textContent = {
        available: "YouTube captions found. Whisper is used only if the runner can’t use them.",
        unavailable: "No captions found in the quick check.",
        unknown: "",
      }[state];
      updateSpeechControls();
    }, 350);
  }

  function setAuthenticated(token, expiresAt) {
    sessionToken = token;
    sessionExpiresAt = expiresAt;
    signInButton.hidden = true;
    signOutButton.hidden = false;
    input.disabled = !SUBMISSIONS_ENABLED;
    redeployButton.disabled = redeploying;
    redeployButton.title = "Redeploy site";
    languageSelect.disabled = !SUBMISSIONS_ENABLED;
    formats.disabled = !SUBMISSIONS_ENABLED;
    submitButton.disabled = !SUBMISSIONS_ENABLED || busy || trackingJob;
    setBadge("OWNER SIGNED IN", "ready");
    setMessage(SUBMISSIONS_ENABLED
      ? "Signed in for this browser session. The Windows runner must be online; queued jobs may expire after about 24 hours."
      : "GitHub sign-in verified. Submissions remain paused until private processing and MP3 email delivery pass an end-to-end check.", "success");
    speechControlsLocked = !SUBMISSIONS_ENABLED || busy || trackingJob;
    scheduleCaptionCheck();
    promptEditor.hidden = false;
    updateRetryControls();
    if (rememberedRequest && !trackingJob) void recoverRequest(token);
  }

  function clearSession(message = "Sign in with the owner’s GitHub account to submit a request.") {
    sessionToken = null;
    sessionExpiresAt = 0;
    setFormLocked(trackingJob);
    updateRetryControls();
    speechControlsLocked = true;
    scheduleCaptionCheck();
    signInButton.disabled = busy;
    signInButton.hidden = false;
    signOutButton.hidden = true;
    input.disabled = true;
    redeployButton.disabled = true;
    redeployButton.title = "Sign in to redeploy the site";
    document.getElementById("redeploy-feedback").hidden = true;
    languageSelect.disabled = true;
    formats.disabled = true;
    submitButton.disabled = true;
    promptStatus.textContent = "";
    promptRecovery.hidden = true;
    dispatchRecovery.hidden = true;
    promptList.replaceChildren();
    promptChoice.replaceChildren();
    promptChoice.hidden = true;
    promptHint.hidden = true;
    promptEditor.hidden = true;
    promptEditor.open = false;
    if (bridgeOrigin) {
      setBadge("SIGN IN REQUIRED");
      setMessage(message);
    }
  }

  function ensureSession() {
    if (sessionToken && Date.now() < sessionExpiresAt) return true;
    clearSession("Your short-lived sign-in expired. Sign in again before submitting.");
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
      setAuthenticated(data.token, data.expiresAt);
      return;
    }
    clearSession("GitHub sign-in did not complete. Please try again.");
    setBadge("SIGN IN FAILED", "error");
  }

  function startSignIn() {
    if (!bridgeOrigin || busy) return;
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
    setMessage("Request accepted. Waiting for the private Windows runner; an offline queued job may expire after about 24 hours.", "success");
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
    formats.disabled = paused || disabled || !sessionToken;
    submitButton.disabled = paused || disabled || busy || trackingJob || !sessionToken;
    for (const textarea of promptList.querySelectorAll("textarea")) textarea.disabled = disabled || !sessionToken;
  }

  function showSelectedPrompt() {
    for (const textarea of promptList.querySelectorAll("textarea[data-preset]")) {
      textarea.hidden = textarea.dataset.preset !== promptChoice.value;
    }
  }

  async function loadPromptTemplates() {
    if (!bridgeOrigin || !sessionToken) return;
    const sessionAtRequest = sessionToken;
    promptEditor.hidden = false;
    promptRecovery.hidden = true;
    promptStatus.textContent = "Loading prompt previews…";
    let status;
    try {
      const response = await fetch(`${bridgeOrigin}/api/prompts`, {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        headers: { Authorization: `Bearer ${sessionAtRequest}` },
      });
      status = response.status;
      const result = await response.json().catch(() => ({}));
      if (sessionToken !== sessionAtRequest) return;
      if (response.status === 401) {
        clearSession("Your sign-in expired. Sign in again to load prompt previews.");
        return;
      }
      if (!response.ok || result.ok !== true || !result.prompts ||
          !Object.values(result.prompts).some((template) => typeof template === "string" && template.trim())) {
        throw new Error("prompt_catalog_unavailable");
      }
      const labels = {
        concise: "Concise", detailed: "Detailed", key_takeaways: "Key takeaways",
        critical: "Critical analysis", "system:chunk_summary.md": "Chunk summary",
        "system:chunk_reduction.md": "Chunk reduction",
        "system:final_synthesis.md": "Final synthesis",
      };
      promptList.replaceChildren();
      promptChoice.replaceChildren();
      for (const [name, title] of Object.entries(labels)) {
        const template = result.prompts[name];
        if (typeof template !== "string" || !template.trim()) continue;
        const option = document.createElement("option");
        option.value = name;
        option.textContent = title;
        promptChoice.append(option);
        const textarea = document.createElement("textarea");
        textarea.dataset.preset = name;
        textarea.dataset.original = template;
        textarea.setAttribute("aria-label", `${title} prompt`);
        textarea.rows = 7;
        textarea.value = template;
        textarea.disabled = busy || trackingJob || !sessionToken;
        promptList.append(textarea);
      }
      showSelectedPrompt();
      promptChoice.hidden = false;
      promptHint.hidden = false;
      promptStatus.textContent = "";
    } catch {
      if (sessionToken !== sessionAtRequest) return;
      const diagnostic = status ? ` (HTTP ${status})` : "";
      promptStatus.textContent = `The preview service didn’t return templates${diagnostic}. You can still use the default prompts.`;
      promptRecovery.hidden = false;
    }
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
    setMessage(message, isSuccessful ? "success" : "error");
    if (sessionToken && Date.now() < sessionExpiresAt) setRequestControlsDisabled(false);
    else setFormLocked(false);
  }

  async function pollStatus(requestId, readToken) {
    if (activeRequestId !== requestId) return;
    try {
      const response = await fetch(`${bridgeOrigin}/api/status/${encodeURIComponent(requestId)}`, {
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
        clearSession("Sign in again to recover tracking for this request.");
        setBadge("TRACKING EXPIRED");
        return;
      }
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.ok !== true || result.request_id !== requestId) throw new Error("status_unavailable");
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
        setMessage(result.message || "Waiting for a status update…", "success");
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
      const response = await fetch(`${bridgeOrigin}/api/cancel/${encodeURIComponent(activeRequestId)}`, {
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
    if (!selectedFormats.includes("concise")) throw new Error("Keep Concise selected because MP3 narration uses that format.");
    const promptOverrides = {};
    for (const textarea of promptList.querySelectorAll("textarea[data-preset]")) {
      const name = textarea.dataset.preset;
      const applicable = selectedFormats.includes(name) || name.startsWith("system:");
      if (applicable && textarea.value !== textarea.dataset.original) {
        promptOverrides[name] = textarea.value;
      }
    }
    return {
      mode: "auto", output_language: languageSelect.value || "en",
      tts_engine: ttsSelect.value || "qwen-kaggle",
      stt_engine: sttSelect.value || "disabled",
      formats: selectedFormats, prompt_overrides: promptOverrides,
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
      setAuthenticated(token, expiresAt);
    } else if (error === "account_not_allowed") {
      setBadge("ACCOUNT NOT ALLOWED", "error");
      setMessage("Sign in with the owner’s GitHub account to submit a request.", "error");
    } else {
      setBadge("SIGN IN FAILED", "error");
      setMessage("GitHub sign-in did not complete. Please try again.", "error");
    }
    return true;
  }

  function startTracking(requestId, result) {
    if (result.request_id !== requestId || typeof result.status_token !== "string" ||
        result.status_token.length > 4096) return false;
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
    const requestId = rememberedRequest.id;
    busy = true;
    setRequestControlsDisabled(true);
    try {
      const response = await fetch(`${bridgeOrigin}/api/request/${requestId}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
        redirect: "error",
      });
      const result = await response.json().catch(() => ({}));
      if (sessionToken !== token || rememberedRequest?.id !== requestId) return;
      if (response.ok && result.ok && startTracking(requestId, result)) return;
      if (response.status === 404) return;
      if (response.status === 401) {
        clearSession("Sign in again to check request status.");
        return;
      }
      dispatchRecovery.hidden = false;
    } catch {
      if (sessionToken === token) dispatchRecovery.hidden = false;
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
      const response = await fetch(`${bridgeOrigin}/api/dispatch`, {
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
        clearSession("Your sign-in expired. Sign in again before submitting.");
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
      const response = await fetch(`${bridgeOrigin}/api/redeploy`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
      });
      if (sessionToken !== token) return;
      if (response.status === 401) clearSession("Sign in again to redeploy the site.");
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
  signOutButton.addEventListener("click", () => {
    clearSession("Signed out. Sign in again to submit another request.");
    for (const textarea of promptList.querySelectorAll("textarea")) textarea.disabled = true;
  });
  promptEditor.addEventListener("toggle", () => {
    if (promptEditor.open && !promptList.children.length && ensureSession()) void loadPromptTemplates();
  });
  promptChoice.addEventListener("change", showSelectedPrompt);
  retryPrompts.addEventListener("click", () => {
    if (ensureSession()) void loadPromptTemplates();
  });
  input.addEventListener("input", scheduleCaptionCheck);
  form.addEventListener("submit", submitRequest);
  cancelButton.addEventListener("click", cancelRequest);

  if (!bridgeOrigin) {
    signInButton.disabled = true;
    input.disabled = true;
    submitButton.disabled = true;
    setBadge("SUBMISSIONS PAUSED");
    setMessage("Sign-in is available for verification. Submissions are paused until the private processing and email flow passes an end-to-end check.");
  } else {
    signInButton.disabled = false;
    if (!consumeAuthHandoff()) clearSession();
  }
})();
