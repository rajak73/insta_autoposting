# instagram-reel-bot

A **personal, single-operator** Instagram Reel automation service. It uses only official Meta APIs for DMs and publishing.

```text
 Personal IG account ──DM (share Reel)──▶ Creator IG account
                                              │ Instagram Messaging webhook (signed)
                                              ▼
 ┌──────────────────────── instagram-reel-bot (Node.js / Express) ────────────────────────┐
 │ verify X-Hub-Signature-256 → sender allowlist → dedupe → job (MongoDB, state machine)  │
 │ VALIDATING: resolve Reel owner (public metadata) → ALLOWED_SOURCE_USERNAMES            │
 │ DOWNLOADING: Instaloader → yt-dlp → Meta CDN URL   (anonymous, public media only)      │
 │ PROCESSING: FFmpeg → 1080×1920 H.264/AAC MP4, subtle colour tweak, watermark, thumb    │
 │ UPLOADING_PREVIEW: Cloudflare R2 (presigned URL)                                       │
 │ AWAITING_CONFIRMATION ──DM "Preview ready ✅ … POST 4821 / CANCEL 4821"──▶ you          │
 │ POST 4821 → PUBLISHING: Content Publishing API (container → poll → media_publish)      │
 │ PUBLISHED → DM link → delete R2 + temp files                                           │
 └────────────────────────────────────────────────────────────────────────────────────────┘
```

**Guarantees built into the code, and covered by tests:**

- Nothing is published without an explicit `POST <code>` from an allowlisted sender. One code means exactly one publish (atomic state transitions, and a saved container ID is reused).
- Messages from senders outside the allowlist are dropped before any lookup, download or reply.
- Only Reels whose owner is in `ALLOWED_SOURCE_USERNAMES` are processed. Nothing is downloaded before that check.
- The bot never asks for or stores an Instagram password. It uses no cookies, browser profiles, CAPTCHA solving, proxies or rate-limit evasion. Instaloader and yt-dlp run anonymously, so they can only read public media.
- It never removes an existing watermark and never alters faces. The only changes are uniform scaling/padding, a small global colour tweak and your own watermark.
- `DRY_RUN=true` (the default) has no code path to `media_publish`.

---

## Contents

1. [Quick start (dry run, local)](#1-quick-start-dry-run-local)
2. [macOS setup with Homebrew](#2-macos-setup-with-homebrew)
3. [Docker Compose](#3-docker-compose)
4. [ngrok with a stable free domain](#4-ngrok-with-a-stable-free-domain)
5. [MongoDB Atlas M0 (optional)](#5-mongodb-atlas-m0-optional)
6. [Cloudflare R2](#6-cloudflare-r2)
7. [Meta Developer app](#7-meta-developer-app)
8. [Permissions and where they are used](#8-permissions-and-where-they-are-used)
9. [Access tokens and renewal](#9-access-tokens-and-renewal)
10. [Development mode vs production (App Review)](#10-development-mode-vs-production-app-review)
11. [DM commands](#11-dm-commands)
12. [How the Reel owner is verified](#12-how-the-reel-owner-is-verified)
13. [Manual end-to-end test checklist](#13-manual-end-to-end-test-checklist)
14. [Admin REST API (manual testing)](#14-admin-rest-api-manual-testing)
15. [Operations: cleanup, logs, shutdown](#15-operations-cleanup-logs-shutdown)
16. [Development: tests, lint, structure](#16-development-tests-lint-structure)
17. [Troubleshooting](#17-troubleshooting)
18. [Limitations](#18-limitations)

---

## 1. Quick start (dry run, local)

```bash
cp .env.example .env              # then fill in values (sections 5–9)
npm ci
python3 -m venv .venv && .venv/bin/pip install -r scripts/requirements.txt
npm run env:check                 # validates .env, ffmpeg/drawtext, python tools, MongoDB, R2, token
npm run dev                       # http://localhost:3000/health
```

`npm run env:check -- --offline` runs only the local checks (`.env`, FFmpeg, Python tools) and skips MongoDB, R2 and the Instagram token.

With `DRY_RUN=true` the whole flow runs, including the preview DM and `POST <code>`, but nothing is published.

## 2. macOS setup with Homebrew

```bash
brew install node@22 python@3.13
# FFmpeg: Homebrew's plain "ffmpeg" bottle has no drawtext filter (no libfreetype),
# which the text watermark needs. Install the keg-only full build instead:
brew install ffmpeg-full
# MongoDB (or use Docker Compose / Atlas instead)
brew tap mongodb/brew && brew install mongodb-community && brew services start mongodb-community
brew install ngrok
```

In `.env`:

```env
FFMPEG_PATH=/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg
FFPROBE_PATH=/opt/homebrew/opt/ffmpeg-full/bin/ffprobe
PYTHON_PATH=.venv/bin/python
YTDLP_PATH=.venv/bin/yt-dlp
MONGODB_URI=mongodb://127.0.0.1:27017/reelbot
WATERMARK_FONT_PATH=/System/Library/Fonts/Supplemental/Arial Bold.ttf   # optional
```

(Intel Macs: replace `/opt/homebrew` with `/usr/local`.) The server checks for `drawtext` at startup and logs a clear error if it's missing.

## 3. Docker Compose

The image includes Node 22, Python 3, FFmpeg (Debian's build has drawtext), Instaloader, yt-dlp and DejaVu fonts. Compose adds a local MongoDB.

```bash
cp .env.example .env     # fill in; MONGODB_URI and tool paths are overridden by compose
docker compose up --build
curl localhost:3000/health
```

The port is bound to `127.0.0.1`. Expose it to Meta with ngrok (next section). A logo can go in `./assets/logo.png`, which is mounted read-only; set `WATERMARK_LOGO_PATH=assets/logo.png`.

The image drops dev dependencies (so there is no `tsx`) and doesn't copy `scripts/*.ts`, so the `npm run` helpers below don't work inside it. Run their compiled versions with `node` instead. Arguments go straight after the file name, with no `--`:

```bash
docker compose exec app node dist/scripts/check-env.js            # npm run env:check
docker compose exec app node dist/scripts/cleanup.js              # npm run cleanup
docker compose exec app node dist/scripts/delete-data.js --username <name>   # npm run data:delete
docker compose exec app node dist/scripts/refresh-token.js        # npm run token:refresh
docker compose exec app node dist/scripts/instagram-setup.js whoami   # npm run ig:setup
docker compose exec app node dist/scripts/r2-check.js             # npm run r2:check
```

From cron, add `-T` (no terminal) and run it from the folder that holds `docker-compose.yml`: `cd <checkout> && docker compose exec -T app node dist/scripts/cleanup.js`.

## 4. ngrok with a stable free domain

Meta needs a public HTTPS callback URL. ngrok's free plan includes **one static dev domain**, so the URL survives restarts.

1. Sign up at <https://dashboard.ngrok.com>. Copy your authtoken from **Getting Started → Your Authtoken**, then run `ngrok config add-authtoken <token>`.
2. Open **Domains** in the ngrok dashboard (under _Universal Gateway_). Free accounts get one dev domain such as `something-random.ngrok-free.app`; create or claim it there.
3. Run:
   ```bash
   ngrok http --url=something-random.ngrok-free.app 3000
   # older ngrok agents: ngrok http --domain=something-random.ngrok-free.app 3000
   ```
4. Your webhook callback URL is `https://something-random.ngrok-free.app/webhooks/instagram`.

## 5. MongoDB Atlas M0 (optional)

Local MongoDB (Homebrew or Compose) is enough. For a free hosted database:

1. <https://cloud.mongodb.com> → **Create** → **M0 (Free)** → pick a region → Create deployment.
2. **Security → Database Access → Add New Database User**: set a username and a generated password, with role _Read and write to any database_.
3. **Security → Network Access → Add IP Address**: add your current IP. Only use `0.0.0.0/0` temporarily, because it exposes the cluster to the internet (it's still protected by the password).
4. **Database → Connect → Drivers** → copy the `mongodb+srv://…` string. Put it in `MONGODB_URI` with the database name added:
   `mongodb+srv://USER:PASSWORD@cluster0.xxxxx.mongodb.net/reelbot?retryWrites=true&w=majority`

## 6. Cloudflare R2

R2 holds the preview MP4 and thumbnail until you publish, cancel, or the job expires. Meta fetches the video from R2 when publishing. Egress is free, and the free tier (10 GB, 1M writes, 10M reads per month) is far above what this bot uses. Cloudflare may ask for a payment method to activate R2; staying within the free tier costs nothing.

1. Cloudflare dashboard → **R2 Object Storage** → **Create bucket**. Name it, e.g. `reel-bot-previews`, and use automatic location. Leave **public access disabled**; the bot uses presigned URLs.
2. On the **R2 overview** page, copy your **Account ID** → `R2_ACCOUNT_ID`.
3. **R2 → Manage R2 API Tokens → Create API token**:
   - Permissions: **Object Read & Write**
   - Specify bucket(s): only `reel-bot-previews`
   - After creating it, copy the **Access Key ID** → `R2_ACCESS_KEY_ID` and the **Secret Access Key** → `R2_SECRET_ACCESS_KEY` (shown once).
   - The S3 endpoint `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` is derived automatically. Set `R2_ENDPOINT` only for jurisdiction endpoints such as `…eu.r2.cloudflarestorage.com`.
4. `R2_BUCKET_NAME=reel-bot-previews`
5. Recommended safety net: bucket → **Settings → Object lifecycle rules → Add rule**, prefix `reel-bot/`, _delete objects 2 days after upload_.
6. Run `npm run env:check`; it should show "R2 bucket reachable".
7. Optional, a full round trip: `npm run r2:check` (needs only the `R2_*` variables and FFmpeg). It uploads a small text file and a short generated MP4 under `<R2_KEY_PREFIX>/smoke/`, fetches each through a presigned URL without credentials, checks the MP4 headers Meta relies on (`Content-Type: video/mp4`, `Content-Length`, `Accept-Ranges`, `206` for a Range request), then deletes them, even on failure.

Object keys look like `reel-bot/jobs/<random-uuid>/preview.mp4`. They contain no usernames or captions.

## 7. Meta Developer app

You need two Instagram accounts: your **personal account**, which sends Reels, and your **Creator account**, which receives DMs and publishes.

### 7.1 Prepare the Creator account

1. In the Instagram app on the Creator account: **Settings → Account type and tools → Switch to professional account → Creator**. Skip if it's already a Creator or Business account.
2. **Settings → Messages and story replies → Message controls → Connected tools → Allow access to messages → On.** Without this the Messaging API cannot read or send its DMs.

### 7.2 Create the app

1. <https://developers.facebook.com/apps> → **Create app**.
2. Use case: **Manage messaging & content on Instagram** (Instagram API). Choose a Business portfolio or none, then create the app.
3. **App settings → Basic**: copy **App secret** → `META_APP_SECRET`.
4. **Instagram → API setup with Instagram business login** (the "Instagram" product in the left menu): copy the **Instagram app secret** → `INSTAGRAM_APP_SECRET`. The bot accepts webhooks signed with either secret and logs which one Meta uses.

### 7.3 App roles (test users)

While the app has only Standard Access, it serves **only accounts that have a role on the app**.

1. **App roles → Roles → Add People → Instagram Tester**. Add **both** the Creator account username and your personal account username.
2. Accept each invite on the web: log in to <https://www.instagram.com> as that account → **Settings → Apps and websites → Tester invites → Accept**. Where available, the same list is in the mobile app under **Settings → Website permissions / Apps and websites**.

### 7.4 Access token and user ID

1. **Instagram → API setup with Instagram business login → 1. Generate access tokens → Add account**. Log in as the **Creator account** and grant the permissions from [section 8](#8-permissions-and-where-they-are-used).
2. Click **Generate token** next to the account and copy it → `INSTAGRAM_ACCESS_TOKEN`. Tokens generated here are long-lived (60 days).
3. Run `npm run ig:setup -- whoami` → set `INSTAGRAM_USER_ID` to the printed **`user_id`**, not the app-scoped `id`.

### 7.5 Webhooks

1. Start the bot (`npm run dev`) and ngrok (section 4).
2. **Instagram → API setup with Instagram business login → 2. Configure webhooks**:
   - **Callback URL**: `https://<your-ngrok-domain>/webhooks/instagram`
   - **Verify token**: exactly your `WEBHOOK_VERIFY_TOKEN`
   - Click **Verify and save**. The log shows `webhook verification succeeded`.
3. In the webhook fields list, **Subscribe** to **`messages`**.
4. Enable webhooks for the Creator account itself, either with the toggle next to the account under _Generate access tokens_ or from the CLI:
   ```bash
   npm run ig:setup -- subscribe        # POST /<IG_ID>/subscribed_apps?subscribed_fields=messages
   npm run ig:setup -- subscriptions    # confirm
   ```

### 7.6 Switch the app to Live (only if webhooks don't arrive in Development mode)

Meta's Instagram webhook docs state: "Your app must be set to Live in the App Dashboard for Meta to send webhook notifications." Try Development mode first. If no `messages` webhook arrives for a tester's DM, switch to Live. Live mode with Standard Access still serves only accounts that have app roles, which is exactly this setup, and it needs no App Review.

1. **App settings → Basic**:
   - **Privacy Policy URL**: `https://<your-ngrok-domain>/privacy` (the bot serves this page)
   - **User data deletion → Data deletion instructions URL**: `https://<your-ngrok-domain>/data-deletion`
   - **App icon** (1024×1024) and **Category**
   - Save changes.
2. Toggle **App Mode: Live** in the top bar.

### 7.7 Find your sender ID (IGSID)

Leave `ALLOWED_SENDER_IDS` empty for this step: the bot starts, rejects every DM and logs each sender's ID.

1. From your **personal account**, send any DM (e.g. `help`) to the Creator account.
2. The bot log shows `rejected message from non-allowlisted sender … "senderId":"1234…"`.
3. Put that number in `ALLOWED_SENDER_IDS` and restart. Send `help` again; you should get the command list back by DM.

## 8. Permissions and where they are used

| Permission                           | Used for                                                                                                                                  | Code                                             |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `instagram_business_basic`           | `GET /me` (user_id/username), token refresh, and a prerequisite for the others                                                            | `scripts/instagram-setup.ts`, `tokenProvider.ts` |
| `instagram_business_manage_messages` | `messages` webhooks, `POST /<IG_ID>/messages` replies, `subscribed_apps`                                                                  | `inboundHandler.ts`, `messenger.ts`              |
| `instagram_business_content_publish` | `POST /<IG_ID>/media` (REELS container), `GET /<container>?fields=status_code`, `POST /<IG_ID>/media_publish`, `content_publishing_limit` | `publisher.ts`                                   |

No Facebook Page, Facebook Login, password or cookie is involved.

**Authentication style.** Meta's examples send `Authorization: Bearer <token>` for `/messages`, `/media` and `/media_publish`, and show the `access_token` query parameter for `/me`, `subscribed_apps` and `refresh_access_token`. The bot uses the Bearer header everywhere except `refresh_access_token`, which follows the documented query-parameter form. Using Bearer on the other endpoints is a compatibility inference; `npm run ig:setup -- whoami` confirms it for your app.

**API version.** The code has no built-in version. Every Graph call goes to `INSTAGRAM_GRAPH_HOST/INSTAGRAM_API_VERSION/…`, and `INSTAGRAM_API_VERSION` is required. `.env.example` sets it to `v25.0`, the version Instagram Platform examples use (the Graph API changelog's latest is `v26.0`). Only `refresh_access_token` is called without a version.

## 9. Access tokens and renewal

- The dashboard-generated Instagram User token is **long-lived: 60 days**.
- It can be refreshed once it is **at least 24 hours old and not yet expired**. Each refresh gives 60 more days:
  ```bash
  # one-time: generate an encryption key for tokens at rest
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # → TOKEN_ENCRYPTION_KEY
  npm run token:refresh
  ```
  The refreshed token is stored in MongoDB **encrypted with AES-256-GCM** and used from then on. `INSTAGRAM_ACCESS_TOKEN` stays as the fallback. Plaintext tokens are never written to the database or logs; logs show only a fingerprint like `IGAA…9f2c (len 190)`.
- Set `TOKEN_AUTO_REFRESH=true` to have the server refresh weekly. You can also run `npm run token:refresh` from cron (with Docker Compose: `docker compose exec -T app node dist/scripts/refresh-token.js`).
- If the token expires anyway, generate a new one in the dashboard (7.4), update `.env`, and restart. A token stored by an earlier refresh is used only while it descends from the **current** `.env` token and hasn't expired, so replacing the `.env` token always takes effect.
- Rotate `ADMIN_API_TOKEN`, `WEBHOOK_VERIFY_TOKEN` and the R2 keys if they ever leak. Secrets live only in `.env`, which is git-ignored.

## 10. Development mode vs production (App Review)

|                               | Standard Access (this setup)                                                                | Advanced Access                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Whose DMs generate webhooks   | Only Instagram accounts with a **role on your app** (Instagram Testers, admins, developers) | Any Instagram user who messages the account                     |
| Whose content you can publish | Accounts with a role on your app                                                            | Accounts that authorize your app                                |
| Requirements                  | App Live for webhooks, testers accepted                                                     | **App Review** of each permission **and Business Verification** |

This project is designed for the Standard Access column. Your personal account and your Creator account both have roles, so nothing else is needed. **This is not a production setup for other people.** If you ever want messages from accounts without an app role, or want to operate this for anyone else, you must pass Meta App Review for the permissions above, including a screencast, and complete Business Verification. Messages from accounts without a role are simply never delivered to the webhook under Standard Access.

## 11. DM commands

Commands are case-insensitive and only work for the sender who owns the job.

| Send                               | Effect                                                                                                                                                    |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| _share a Reel_ / paste a Reel link | Starts a job. Replies `Reel received. I am preparing the preview.` then `Preview ready ✅ …` with `POST 4821` / `CANCEL 4821` buttons to tap              |
| `POST 4821`                        | Publishes (or simulates, with `DRY_RUN=true`). Only valid from `AWAITING_CONFIRMATION`, or `PUBLISH_FAILED` when a retry is safe. Repeats are idempotent. |
| `CANCEL 4821`                      | Cancels and deletes the R2 objects and local files. Idempotent. Not possible while publishing.                                                            |
| `STATUS 4821`                      | Current state, source, expiry, error summary                                                                                                              |
| `CAPTION 4821 <text>`              | Replaces the caption before publishing, checked against Instagram's limits: 2200 chars, 30 hashtags, 20 mentions                                          |
| `SOURCE 4821 @user`                | Confirms the Reel owner manually. Only when `ALLOW_MANUAL_SOURCE_CONFIRMATION=true`; still checked against the allowlist.                                 |
| _send an MP4_                      | After a failed download, the video is attached to your waiting job and processed                                                                          |
| `HELP`                             | Command list                                                                                                                                              |

Codes expire after `CONFIRMATION_CODE_EXPIRY_MINUTES` (default 60). Expired jobs are cleaned up automatically.

## 12. How the Reel owner is verified

Meta's `ig_reel` webhook documents only `payload.url`. The Messenger reference adds `title` and `reel_video_id`. **No documented field names the Reel's owner**, oEmbed no longer returns `author_name` (removed Nov 2025), and Business Discovery requires Facebook Login. So the bot checks ownership like this:

1. If a permalink (`instagram.com/reel/<code>`) is available, because you pasted a link or the ID can be safely mapped to one, it reads **public** metadata anonymously with Instaloader, then yt-dlp. The owner must be in `ALLOWED_SOURCE_USERNAMES`, otherwise the job is `REJECTED` and nothing is downloaded.
2. If the downloaded media also reports an owner, it must match (`OWNER_MISMATCH` otherwise).
3. If no owner can be determined, which is typical for a plain `ig_reel` share, the bot replies that the source cannot be verified and:
   - with `ALLOW_MANUAL_SOURCE_CONFIRMATION=false` (default), it rejects the job;
   - with `ALLOW_MANUAL_SOURCE_CONFIRMATION=true`, it waits for `SOURCE <code> @username`. The username must still be allowlisted. The download then uses the video URL Meta delivered in the webhook.

**Tip:** pasting the Reel **link** into the DM gives the best chance of automatic verification.

## 13. Manual end-to-end test checklist

Keep `DRY_RUN=true` until step 9.

- [ ] 1. `npm run env:check` → all ✓ (fix anything marked ✗)
- [ ] 2. `npm run dev` and `ngrok http --url=<domain> 3000`; `https://<domain>/health` returns `"status":"ok"`
- [ ] 3. Webhook **Verify and save** succeeds in the dashboard (7.5)
- [ ] 4. `npm run ig:setup -- subscriptions` lists `messages`
- [ ] 5. DM `help` from the personal account → log shows `rejected message from non-allowlisted sender` with your IGSID → set `ALLOWED_SENDER_IDS`, restart
- [ ] 6. DM `help` again → the command list arrives in Instagram (proves signature check, parsing and the Send API)
- [ ] 7. Paste a link to a public Reel from an account in `ALLOWED_SOURCE_USERNAMES` → `Reel received…` then `Preview ready ✅`. Open the preview link: 1080×1920, watermark visible, audio present
- [ ] 8. `STATUS <code>`, `CAPTION <code> test caption`, then `POST <code>` → `Dry run complete ✅`. R2 bucket empty again
- [ ] 9. Set `DRY_RUN_VALIDATE_CONTAINER=true` (still `DRY_RUN=true`), share again, `POST <code>` → Meta creates a real **unpublished** container and reports FINISHED. This proves Meta can fetch the R2 video
- [ ] 10. Share another Reel → `CANCEL <code>` → `Cancelled … Temporary files deleted.`; objects gone from R2
- [ ] 11. Share a Reel from a **non-allowlisted** account → rejected; nothing downloaded
- [ ] 12. DM from an account **not** in `ALLOWED_SENDER_IDS` → no reply, log line only
- [ ] 13. Share a Reel whose owner can't be verified → the "could not verify" DM; with manual confirmation on, `SOURCE <code> @user`
- [ ] 14. Wait past the expiry (or set `CONFIRMATION_CODE_EXPIRY_MINUTES=5`) → `POST <code>` → "expired"
- [ ] 15. Only when all the above pass: set `DRY_RUN=false`, restart, share a Reel **you are authorized to repost**, `POST <code>` → `Published successfully ✅ <link>`. Send `POST <code>` again → "already published", with no second post

**Local only (no Meta):** set `DM_DRY_RUN=true`, then run `npm run webhook:send-fixture -- --url https://www.instagram.com/reel/<code>/` and `npm run webhook:send-fixture -- --text "POST 1234"`. The script sends correctly signed webhooks to your local server, and replies appear in the log.

## 14. Admin REST API (manual testing)

Enabled only when `ADMIN_API_TOKEN` (≥24 chars) is set. DMs go to the first `ALLOWED_SENDER_IDS` entry.

```bash
T="Authorization: Bearer $ADMIN_API_TOKEN"
curl -X POST localhost:3000/admin/jobs -H "$T" -H 'content-type: application/json' \
     -d '{"url":"https://www.instagram.com/reel/<code>/"}'
curl localhost:3000/admin/jobs -H "$T"                      # recent jobs
curl localhost:3000/admin/jobs/<jobId> -H "$T"              # one job (state history, attempts, errors)
curl -X PATCH localhost:3000/admin/jobs/<jobId>/caption -H "$T" -H 'content-type: application/json' -d '{"caption":"…"}'
curl -X POST localhost:3000/admin/jobs/<jobId>/publish -H "$T"
curl -X POST localhost:3000/admin/jobs/<jobId>/cancel  -H "$T"
curl -X POST localhost:3000/admin/cleanup -H "$T"
```

## 15. Operations: cleanup, logs, shutdown

- **Cleanup** runs every `CLEANUP_INTERVAL_MINUTES`. It expires jobs with expired codes (deletes R2 and temp files and sends a DM), retries failed deletions, expires failed jobs older than `ABANDONED_JOB_HOURS`, and removes orphaned temp dirs and R2 objects. `npm run cleanup` runs one sweep (for cron, e.g. `0 * * * *`). With Docker Compose, use `docker compose exec -T app node dist/scripts/cleanup.js` instead (section 3).
- **Data deletion requests** (the `/data-deletion` page tells people to DM you): `npm run data:delete -- --username <their username>` or `-- --sender <instagram-scoped id>` deletes every job that names them, with its R2 and temp files. A job that is publishing right now, or whose files could not be deleted, is kept and counted in the report; run it again later. With Docker Compose: `docker compose exec app node dist/scripts/delete-data.js --username <name>` (section 3).
- **Restarts**: jobs that were mid-download or mid-FFmpeg are marked `PROCESSING_FAILED (INTERRUPTED)` and you get a DM; share the Reel again to start over. `PUBLISHING` jobs resume with their saved container, and a container that is already published is never published again.
- **Logs** are structured JSON (pino). Access tokens, secrets, signed URL query strings and message text are redacted or reduced to their length. Unknown webhook payloads are logged in sanitized form.
- **Shutdown**: SIGTERM/SIGINT stops accepting requests, waits up to `SHUTDOWN_TIMEOUT_SECONDS` for running work, then disconnects MongoDB.
- **Delivery guarantees**: the webhook answers `200` before handling the message (Meta expects a fast reply and does not redeliver after a `200`). Each message id is claimed in `ProcessedEvent` so duplicates are ignored. If handling throws, the claim is released and you get a DM asking you to send the message again. A hard crash (kill -9, out of memory, host loss) between the `200` and the claim being handled can still lose that one message: you get no reply, so just resend it. Graceful shutdown waits for in-flight webhook work, so normal restarts don't lose messages.
- **Rate limits** on the webhook, verification and admin routes are in-memory per instance, with a bounded table (old windows are swept; currently throttled clients are evicted last).
- Endpoints: `GET /health`, `GET|POST /webhooks/instagram`, `GET /privacy`, `GET /data-deletion`, and `/admin/*` (optional).

## 16. Development: tests, lint, structure

```bash
npm test               # all tests (downloads a throwaway mongod on first run)
npm run test:unit      # Vitest "unit" project: no MongoDB, no FFmpeg fixtures
npm run test:integration  # "integration" project: in-memory mongod + real FFmpeg
npm run typecheck && npm run lint && npm run format:check
npm run check          # all of the above
npm run secrets:scan   # scans every committable file for secrets (prints file:line only)
npm run build && npm start
```

CI (`.github/workflows/ci.yml`) runs typecheck, lint, format check, secret scan, unit and integration tests, and the build on every push to `main` and every pull request.

Tests never call Meta, R2 or Instagram. Graph API, S3/R2, CDN downloads and downloader subprocesses are all faked. FFmpeg tests use real FFmpeg on synthetic clips generated at test time. Set `FFMPEG_PATH`/`FFPROBE_PATH` if FFmpeg isn't on `PATH` or in `/opt/homebrew/opt/ffmpeg-full`.

```text
src/
  app.ts, server.ts, container.ts     Express app, bootstrap/shutdown, dependency wiring
  config/                             zod-validated environment → typed AppConfig
  controllers/ routes/ middleware/    webhook (verify/receive), health/privacy, admin API, signature, auth
  models/                             Job, ProcessedEvent (dedupe, TTL), StoredToken (encrypted)
  services/
    instagram/  webhookParser (payload adapter), inboundHandler, graphClient, messenger,
                publisher (real + dry run), tokenProvider, messages
    downloaders/ instaloader, yt-dlp, direct (Meta CDN), downloaderChain (fallback)
    video/       ffprobe, filterGraph (pure), ffmpegService, escape
    storage/     R2 (S3-compatible)
    jobs/        stateMachine, jobRepository (atomic CAS), jobService (pipeline + commands),
                 jobRunner (in-process queue), sourceVerifier, commandParser, caption
    cleanup/     cleanupService
  utils/         subprocess (no shell), urlSafety (SSRF), httpDownload, redact, crypto, …
scripts/         instaloader_helper.py, instagram-setup, refresh-token, cleanup, delete-data, check-env, r2-check,
                 send-test-webhook, secret-scan
tests/           unit/, integration/, fixtures/webhooks/*.json, helpers/
docs/CHECKLIST.md
```

## 17. Troubleshooting

| Symptom                                               | Cause / fix                                                                                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ffmpeg lacks the drawtext filter`                    | Use `ffmpeg-full` on macOS (section 2) or clear `WATERMARK_TEXT`                                                                                 |
| Dashboard "Verify and save" fails                     | Bot not reachable via ngrok, wrong path (`/webhooks/instagram`), or verify token mismatch                                                        |
| Webhooks verified but no messages arrive              | App not **Live**; sender has no app role / invite not accepted; account not subscribed (`ig:setup -- subscribe`); _Allow access to messages_ off |
| `rejected webhook with invalid signature`             | Set `INSTAGRAM_APP_SECRET` as well as `META_APP_SECRET`; both are tried                                                                          |
| `message addressed to a different account`            | `INSTAGRAM_USER_ID` must be `user_id` from `ig:setup -- whoami`                                                                                  |
| DM replies fail (`lastDm.status: failed`)             | Token expired or missing `instagram_business_manage_messages`; the 24-hour window after your last message has passed                             |
| `INSTALOADER_LOGIN_REQUIRED` / `YTDLP_LOGIN_REQUIRED` | Instagram refused anonymous access. The bot never logs in. Use manual source confirmation and the webhook video, or send the MP4                 |
| `CONTAINER_ERROR` on publish                          | Meta could not fetch or accept the video: check R2 credentials, and try `DRY_RUN_VALIDATE_CONTAINER=true`                                        |
| `PUBLISH_QUOTA_EXCEEDED`                              | Instagram's rolling 24-hour API publishing limit; `npm run ig:setup -- limit` shows the current usage. Try again later                           |

## 18. Limitations

- **Owner verification depends on public metadata.** Anonymous Instaloader/yt-dlp access is frequently rate-limited or login-walled by Instagram, and the bot will never log in. When it fails, manual `SOURCE` confirmation (opt-in) or sending the MP4 are the only options.
- The `ig_reel` payload format (`title`, `reel_video_id`) comes from the Messenger reference, and its URL is Meta's CDN link. Both could change. The parser is isolated in `webhookParser.ts`, and unknown shapes are logged sanitized.
- Standard Access only: DMs from accounts without an app role never reach the bot (see section 10).
- The job queue is in-process, with no Redis. Durable state is in MongoDB, and interrupted jobs are recovered or failed on restart. One instance only.
- The preview is delivered as a link (presigned R2 URL). Sending it as a DM video attachment (`SEND_PREVIEW_VIDEO_ATTACHMENT=true`, ≤25 MB) is best-effort.
- The watermark is a static overlay; the colour tweak is global. No per-face or content-aware edits (by design).
- Instagram's API publishing quota (a rolling 24h limit, read at runtime from `content_publishing_limit`) applies.
