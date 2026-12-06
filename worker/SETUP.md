# Configure the authenticated submission bridge

The Pages site is static and cannot safely hold a credential for the private repository. This Cloudflare Worker verifies the owner's GitHub sign-in, then uses short-lived GitHub App installation tokens server-side to dispatch and cancel private workflows in `leweex95/youtubesum`, read the explicitly allowlisted prompt templates, and publish/read request-scoped commit-status milestones. Permanent Learning bank deletion runs through a repository workflow whose scoped `GITHUB_TOKEN` commits archive removals; the Worker removes matching D1 rows only after Actions confirms success. The Worker does not accept arbitrary recipients or return job output. The canonical URL is passed to the private workflow but is not retained by the Worker. The GitHub OAuth token used to identify the owner is discarded after the account check.

The Worker source is public in this repository. Keep all private keys and client secrets in Cloudflare Worker secrets. Never add them to GitHub Pages, this repository, browser JavaScript, or Actions logs.

## Prerequisites

- A Cloudflare account with Workers enabled. This uses `workers.dev`; it does not use Cloudflare Tunnel or Access and does not require a VPS or home server.
- A GitHub App owned by `leweex95`, installed only on the private `youtubesum` repository.
- Node.js and npm on the setup computer.
- The private workflow must be available on `main`, and the self-hosted runner must be configured. The runner must have Kaggle credentials accessible to its interactive Windows account before real requests can succeed.

## 1. Deploy the Worker skeleton

From `worker/`, install/run Wrangler and authenticate to Cloudflare:

```powershell
npx wrangler@4 login
npx wrangler@4 deploy
```

Copy the resulting `workers.dev` URL. For a new installation, configure the App identifiers and secrets in the steps below before testing sign-in or dispatch.

## 2. Create the GitHub App

Create an app under the owner's GitHub account in **Settings → Developer settings → GitHub Apps → New GitHub App**.

- Homepage URL: `https://leweex95.github.io/youtubesum-pages/`
- User authorization callback URL: `<Worker URL>/auth/callback`.
- Enable the user-authorization flow so the Worker can verify the signed-in owner.
- Account permissions: **Profile: Read-only**, so the Worker can verify the GitHub numeric user ID and login.
- Repository permissions: **Actions: Read and write**, **Repository administration: Read**, **Contents: Read-only**, and **Commit statuses: Read and write**. The Worker reads GitHub's runner inventory to report online, busy, and offline accurately; this permission is read-only and does not allow runner or repository changes. The Worker dispatches permanent archive deletion to a private workflow; that workflow uses its own `GITHUB_TOKEN` with Contents write, so the App does not need Contents write. Leave other permissions at their minimum/default; GitHub's required Metadata read permission is fine. Update the App installation after changing permissions.
- Subscribe to no webhook events.
- Install it only on the private `leweex95/youtubesum` repository.

Record the App ID, Client ID, Client Secret, private key, and installation ID. The App ID, Client ID, and installation ID are identifiers; the Client Secret and private key are credentials. Do not commit the private key or Client Secret.

Set the three non-secret identifiers in `worker/wrangler.toml` under `[vars]`:

- `GITHUB_APP_ID`
- `GITHUB_APP_CLIENT_ID`
- `GITHUB_APP_INSTALLATION_ID`

Create a fresh random session-signing secret locally and enter it only at the Wrangler prompt:

```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
npx wrangler@4 secret put GITHUB_APP_CLIENT_SECRET
npx wrangler@4 secret put GITHUB_APP_PRIVATE_KEY
npx wrangler@4 secret put SESSION_SIGNING_SECRET
```

Paste the GitHub App Client Secret, the full PEM private key, and the generated random value at their respective prompts. Do not put any of these values into `wrangler.toml`. Deploy again after updating variables/secrets:

```powershell
npx wrangler@4 deploy
```

The Worker URL is public configuration, not a secret. It may be added to `BRIDGE_URL` for owner sign-in verification while `SUBMISSIONS_ENABLED` remains `false`. Run the site and Worker tests and review the public Pages diff before pushing. The Pages deployment workflow publishes `index.html`, `how-it-works.html`, `styles.css`, `theme.css`, `app.js`, and `theme.js`; it does not publish Worker source or setup notes as site assets.

Also narrow the `connect-src` entry in the Content-Security-Policy meta tag in `index.html` from `https://*.workers.dev` to the exact Worker origin.

## 3. Verify before enabling public submissions

1. Run `node --test worker/test/index.test.js` and `node --check app.js`.
2. Check `https://<worker-host>/health`; it should return only `{"ok":true}`.
3. Grant/update the GitHub App permissions above, deploy the Worker, configure `BRIDGE_URL`, and push the Pages changes. Keep `SUBMISSIONS_ENABLED` false until the private processing and email flow passes end-to-end verification.
4. In a private browser session, verify a non-owner GitHub account is denied. Do not enter or log any GitHub token in the page.
5. Sign in as `leweex95` and verify prompt catalog and status access. Do not enable submission until you have approved a test request and full processing-to-email checks can be performed.
6. Verify the Windows runner has Kaggle credentials, processing completes, and the owner receives the MP3 attachment. Confirm the page shows only coarse milestones (runner, summary, narration, email) and a link to private Actions—not the video URL, summary, transcript, logs, or credentials.
7. Test invalid URLs, playlist links, expired sessions, and a request from an unapproved account; none should dispatch a workflow.

Keep `SUBMISSIONS_ENABLED` false until all end-to-end steps above pass. The private Actions form remains available as a fallback. A queued run is not durable: the Windows PC must be online, and an offline runner's queued job may expire after about 24 hours.

## Security notes

- GitHub OAuth happens in a popup. The Worker checks both the GitHub numeric user ID and login against `worker/wrangler.toml`; the GitHub OAuth access token never reaches the browser. The browser receives a short-lived, dispatch-only bridge session token; if popup messaging is unavailable, it is handed off in a URL fragment that `app.js` immediately removes. URL fragments are not sent to the site server or in referrers.
- The bridge access token is HMAC-signed, expires after 10 minutes, and stays in page memory. Remember this device (default on) creates a 30-day absolute-lifetime, revocable session with a hashed opaque credential in D1 and a Secure, HttpOnly, SameSite=None, Partitioned Worker cookie scoped to /auth/session/. The frontend verifies cookie acceptance, keeps only a non-secret remembered-device flag in localStorage, and renews access automatically. Sign-out deletes the D1 device record and cookie; already issued access tokens can remain valid until their 10-minute expiry. Browsers blocking partitioned cookies fall back to temporary sign-in. All apps under the same Pages origin must be trusted; origin checks cannot isolate project paths. Deploy the Worker and its D1 migration before publishing the updated frontend. Separate request-scoped status-read and cancel-only tokens expire after 48 hours and are held only in page memory; the private workflow receives a distinct progress-only token. The cancel token can only request cancellation of the single run tied to its request ID.
- Cancellation is an asynchronous request to GitHub Actions. The page continues polling until GitHub reports the run as cancelled; a cancellation request cannot retract an email or other side effect that completed before GitHub stopped the job.
- The Worker accepts POSTs only from the exact Pages origin, validates/canonicalizes one YouTube video URL, and strips query parameters before dispatch.
- Each Worker GitHub API operation receives a fresh installation token scoped to the private `youtubesum` repository and the minimum operation permissions. Installation tokens and workflow progress tokens are never returned to the page.
- The prompt catalogue endpoint requires an owner session and reads only the seven allowlisted prompt files. Prompt edits are validated, passed only to that private run, and do not modify repository files.
- Progress is limited to fixed milestone descriptions stored as private-repository commit statuses. No user URL, prompt text, transcript, summary, email address, or log content is included in those statuses.
- The Worker has no endpoint for logs, artifacts, transcripts, summaries, SMTP configuration, or runner details.
- Keep production deployments on trusted `main`. Pull-request and feature-branch jobs must never receive the Cloudflare deployment credential.

## Automatic production deployment

In Cloudflare, create an API token using the **Edit Cloudflare Workers** template, scoped to the account that owns `youtubesum-submit`. In [this repository's GitHub Actions settings](https://github.com/leweex95/youtubesum-pages/settings/secrets/actions), save the token as the Actions secret `CLOUDFLARE_API_TOKEN` and save the Cloudflare account ID as the Actions variable `CLOUDFLARE_ACCOUNT_ID`.

The [Deploy Cloudflare Worker workflow](../.github/workflows/worker.yml) runs after changes to `worker/` or the deployment workflow reach `main`. It can also be run manually from `main` in Actions. It tests and deploys the Worker, then checks the live health endpoint and caption preflight without submitting a video. Existing GitHub App and session secrets remain in Cloudflare.

## Rollout and request recovery

For a coordinated release, put the matching workflow inputs on the private repository’s `main` before exposing new request fields to the deployed Worker. Deploy the Worker before publishing frontend changes that require new Worker endpoints.

When the owner enters a valid video link, the front end sends the video ID to the Worker. The Worker checks YouTube's public player metadata and returns only caption availability. A consent page, network error, or incomplete response produces an unknown result. The Windows runner always checks for eligible captions before starting Whisper.

Wrangler applies the `RequestDispatch` Durable Object migration. The object reserves each request ID for up to 48 hours and stores no submitted URL or prompt. On an ambiguous dispatch failure, the reservation prevents a repeat dispatch while the original request is checked in private Actions. The browser remembers only the most recent opaque request ID and expiration. After owner sign-in it exchanges that reference for fresh tracking and cancellation tokens.

For an end-to-end rollout check, use a short captioned video in the current runner configuration. Confirm queued and running milestones, completion, and a playable emailed MP3. Verify that refreshing and signing in restores tracking. Use a separate queued request to verify cancellation.
