# YouTube Summary Desk

GitHub Pages serves the owner-only submission interface for the private YouTube summarizer. Sign in with the configured GitHub account to submit a video, follow its progress, or cancel its private Actions run. The Windows runner processes requests and emails the results.

## Where to make changes

- Edit the frontend and its source tests in [`youtubesum/public-site`](https://github.com/leweex95/youtubesum/tree/main/public-site). The private repository's publish workflow syncs the six HTML, CSS, and JavaScript files to this repository. GitHub Pages deploys the synced files from `main` via GitHub Actions.
- Edit the Cloudflare Worker in [`worker/`](worker/). Changes to the Worker on `main` deploy through GitHub Actions after the [one-time Cloudflare setup](worker/SETUP.md#automatic-production-deployment). The Worker verifies the owner and dispatches work using a repository-scoped GitHub App installation token.
- Edit processing and runner configuration in [`youtubesum`](https://github.com/leweex95/youtubesum). The runner needs an awake Windows PC and an interactive TextGenHub session.

The site receives coarse milestones and short-lived request credentials. This repository and the Pages deployment contain public configuration. GitHub App credentials and session signing secrets are configured in Cloudflare. Transcripts, summaries and SMTP credentials stay out of Pages.

## Learning bank

The owner-only bank reads indexed summaries from the Worker’s D1 database and checks the private repository for newly archived results at most once per minute. Use **Refresh learning bank** to check immediately. Selecting entries enables email resend and **Delete selected**; permanent deletion requires confirmation, commits removal of each compressed archive from `youtubesum/learning-bank/`, and removes its D1 row and orphaned keywords.
