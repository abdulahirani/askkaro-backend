# AskKaro — backend (Cloudflare Worker)

Free AI chatbot backend (Urdu + English + Roman Urdu) for the AskKaro
Flutter app. Streaming replies (SSE), image/file attachments, long-chat
auto-summarisation, and rotation across legit free providers:

**Gemini → Groq → OpenRouter**

> Why Cloudflare? Hugging Face no longer gives free Docker Spaces to new
> accounts, so the original FastAPI backend was ported to a Cloudflare
> Worker (free tier: 100k requests/day).

## € credits (in-app only)

Chat runs on a server-side **€-credit balance** per device:

- **New device: 10.00€ free grant, once.** Stored in KV (binding
  `QUOTA_KV`), keyed by the sha256 hash of `device_id`, persistent (no
  TTL), tracked internally as integer cents. An existing record is never
  re-granted, even at zero balance.
- **These are in-app credits only — not real money.** They cannot be
  withdrawn, exchanged, transferred or refunded, and there is **no
  in-app purchase**. The only top-up is a rewarded ad: **+0.50€** per
  top-up, max 20 top-ups/hour/device, at least 20 seconds between
  top-ups (abuse caps).
- **Exact cost formula** (deducted only when a reply completes — never
  on provider failure/busy):

  ```
  cost_cents = min(cap, base + ceil(max(0, reply_chars - 1000) / 500))
  ```

  i.e. base **0.05€** per message (image message **0.20€**, file/PDF
  message **0.10€**, video-frames message **0.50€**), plus **0.01€ per
  started 500 characters** of reply beyond the first 1000 characters,
  capped at **0.25€** per message (**0.45€** with an image/file
  attachment, **0.75€** for video frames). **Honest charging only:**
  credit is deducted only when the reply/analysis actually completes —
  a genuine busy/provider failure deducts nothing and says so honestly.
  Reply length is the reply string length. If the
  balance covers the base but not the full length surcharge, the
  deduction is clamped at the remaining balance (never negative) and the
  `done` event reports the amount actually deducted.
- Balance below the base cost before chat → HTTP 402
  `{error:"insufficient_credit", balance, balance_cents, message}`.
- A high daily abuse backstop remains: **500 completed messages/day/
  device** (`DAILY_ABUSE_CAP`, PKT day) → HTTP 429 `quota_exhausted`.
  This replaces the old user-facing 150/day quota.

## Attachments

`POST /api/chat` accepts an optional `attachment` alongside
`device_id`/`messages`:

- `{kind:"image", mime:"image/jpeg"|"image/png"|"image/webp",
  data_base64:"..."}` — image analysis via **Gemini vision** using the
  same `GEMINI_API_KEY`, sent as an `inlineData` part plus the user
  text, streamed back in the same SSE format. Model env
  `GEMINI_VISION_MODEL`, default **`gemini-3.5-flash-lite`**: that model
  accepts image input (multimodal), so no separate vision model is
  needed; `gemini-2.5-flash` was shut down on 1 Dec 2026. If Gemini
  vision fails, the honest SSE busy error is sent — the image is
  **never** sent to Groq/OpenRouter (text models).
- `{kind:"file", name:"...", text:"..."}` — file name + text are
  included in the prompt context (text truncated to 48,000 chars for
  the prompt) and answered through the normal provider chain.
- `{kind:"video_frames", frames:[{mime, data_base64}, ...]}` — **real
  frame-based video analysis**: the app extracts up to 5 frames from
  the video and the worker analyses them as images via Gemini vision
  (frames sent in order, with a note that they are video frames). The
  0.50€ video fee is deducted **only on successful delivery** of the
  analysis; on provider failure the honest busy error is sent and
  nothing is charged. There is no fake "server busy" fee.
- Caps (server-side): image ≤ 4MB decoded, mime allowlist above; video
  ≤ 5 frames, each ≤ 4MB decoded, ≤ 10MB total; file text ≤ 100,000
  chars. Violations → HTTP 422 JSON with
  `error:"attachment_too_large"` or `"unsupported_attachment"` and a
  Roman Urdu + English message.
- Cost: image base 0.20€, file base 0.10€, video-frames base 0.50€,
  plus the normal reply-length surcharge, total capped at 0.45€
  (0.75€ video). The pre-chat balance check requires at least the
  attachment base cost (else the same 402 shape).
- **Privacy: attachments are never stored or logged server-side.** They
  exist only in memory for the duration of the request and are sent
  only to the provider answering that message (image: Gemini only).

## API contract (the app is built against exactly this)

| Endpoint | Response |
|---|---|
| `GET /health` | `{status:"ok", ok:true, version, providers:{gemini,groq,openrouter}}` — booleans only, never key values; providers are not called |
| `GET /api/balance?device_id=` | `{balance, balance_cents, currency:"EUR-credit", free_grant_given:true, topup_amount:0.5, topup_amount_cents:50, base_message_cost:0.05}` (new device is granted 10.00€) |
| `POST /api/topup` `{device_id}` | `{granted:true, added:0.5, added_cents:50, balance, balance_cents, currency:"EUR-credit", quota}` or `{granted:false, reason:"topup_hourly_limit"\|"topup_too_soon", retry_after_seconds, balance, balance_cents}` (HTTP 200) |
| `POST /api/reward` `{device_id}` | Backward-compatible alias of `/api/topup` (same shape, includes `quota` snapshot) |
| `GET /api/quota?device_id=` | `{limit, used, remaining, reset_at, ...balance fields}` — limit is the daily abuse cap (PKT day) |
| `POST /api/chat` `{device_id, messages:[{role,content}], attachment?, system_context?}` | SSE `data: {"type":"token","text":…}` … `data: {"type":"done","provider":…,"balance":…,"balance_cents":…,"cost":…,"cost_cents":…,"quota":{…}}`; insufficient credit → HTTP 402 `{error:"insufficient_credit",balance,balance_cents,message}`; abuse cap → HTTP 429 `{error:"quota_exhausted",message,quota}`; all providers busy → SSE `{"type":"error","message":"Thori dair baad…"}` (never a fake reply, no deduction) |
| `GET /api/config` | Non-secret tunables for app display (credit amounts/caps, abuse cap) |

Refer & Earn (v1.0.3): `GET /api/referral?device_id=` returns the
device's code (`AK-XXXXXX`), state and counts; `POST
/api/referral/redeem {device_id, code}` marks pending (once per
device, no self-referral, honest error codes). After the friend's
first successful paid chat message both sides get
`REFERRAL_REWARD_CENTS` (default 500 = 5.00€ virtual credit),
inviter capped at `REFERRAL_DAILY_CAP` (default 10) rewarded
referrals per PKT day — extra pending invites pay on a later day.
`/api/config` also returns the server ads config (`ads` object,
env `ADS_*`).

Optional `system_context` (v1.0.3, max 2000 chars): per-user
customisation from app Settings (name, custom instructions, reply
language), appended to the system prompt for that request only —
never stored or logged. Older workers ignore the field, so the app
degrades gracefully until deploy. Worker `VERSION` is 1.0.3; deploy
still pending parent/GitHub verification — `/health` on the live
Worker showed 1.0.0 at last check, which is why balance/attachments
did not work on the phone yet.

## Behaviour

- **Provider rotation:** on 429/5xx/timeout before the first token, the
  next provider answers the same message seamlessly (text/file only;
  images stay on Gemini). Provider names are never shown in the app.
  One key per provider, Gund's own accounts only — no multi-account key
  farming.
- **Long chat:** history past 30 messages / 24k chars has older turns
  summarised via the same chain (not charged); summary + recent turns
  are sent instead, so one task can continue very long.
- **Storage:** Workers KV binding `QUOTA_KV`. Balance: one persistent
  key per device (integer cents, recent top-up timestamps for the caps).
  Daily abuse counter: one key per device+PKT-date, 3-day TTL. Device
  ids stored only as sha256 hashes. KV is eventually consistent, so
  counts are best-effort under parallel requests.
- **Secrets** live only in Worker secrets. They are never in the APK,
  never in git, and never sent in chat. Message content and attachments
  are never logged or stored.

## Secrets and variables

Secrets (dashboard → Worker → Settings → Variables and Secrets → **Secret**,
or `wrangler secret put <NAME>`):

| Secret | Where to get it |
|---|---|
| `GEMINI_API_KEY` | Google AI Studio (aistudio.google.com → *Get API key*), signed in as `gundkatira007@gmail.com`, separate **AskKaro** project/key so chatbot traffic cannot starve ScanDeepFake's quota |
| `GROQ_API_KEY` | console.groq.com → *API Keys* → *Create API Key* (Google sign-in, same account) |
| `OPENROUTER_API_KEY` | openrouter.ai → *Keys* → *Create Key* (account on Rani's email ID) |

Optional variables (defaults): `GEMINI_MODEL=gemini-3.5-flash-lite`,
`GEMINI_VISION_MODEL=gemini-3.5-flash-lite`,
`GROQ_MODEL=openai/gpt-oss-120b`,
`OPENROUTER_MODEL=meta-llama/llama-3.3-70b-instruct:free`,
`PROVIDER_ORDER=gemini,groq,openrouter`,
`FREE_GRANT_CENTS=1000`, `BASE_COST_CENTS=5`, `IMAGE_BASE_COST_CENTS=20`,
`FILE_BASE_COST_CENTS=10`, `VIDEO_BASE_COST_CENTS=50`,
`MAX_MESSAGE_COST_CENTS=25`, `MAX_ATTACHMENT_COST_CENTS=45`,
`MAX_VIDEO_COST_CENTS=75`, `TOPUP_CENTS=50`,
`TOPUP_MAX_PER_HOUR=20`, `TOPUP_MIN_INTERVAL_SECONDS=20`,
`DAILY_ABUSE_CAP=500`, `MAX_OUTPUT_TOKENS=2048`,
`APP_URL` (OpenRouter attribution referer).

With no keys at all, health/balance/topup/quota still answer and chat
returns the honest busy error — never a fake reply, and no deduction.

## Deploy

### Route A — Cloudflare dashboard + Git (no local tools)

1. Cloudflare dashboard → **Workers & Pages → KV → Create namespace**,
   name `askkaro-quota`. Copy its ID.
2. In this repo's `wrangler.toml`, replace `REPLACE_WITH_KV_ID` with that
   ID and push.
3. **Workers & Pages → Create → Workers → Import a repository** → select
   `abdulahirani/askkaro-backend`. Worker name `askkaro`, deploy command
   `npx wrangler deploy`. Deploy.
4. Worker → **Settings → Variables and Secrets** → add the three secrets
   above (paste each key directly there — never in chat or git).
5. Open `https://askkaro.<account-subdomain>.workers.dev/health` — expect
   `"status":"ok"` and provider booleans `true` for keys you added.
6. Point the app at it: set `backend_url` in the `askkaro` entry of
   `apps.json` to the workers.dev URL (no APK rebuild needed).

### Route B — Wrangler CLI

```bash
npm install -g wrangler   # or use npx wrangler
wrangler login
wrangler kv namespace create QUOTA_KV   # paste the id into wrangler.toml
wrangler deploy
wrangler secret put GEMINI_API_KEY
wrangler secret put GROQ_API_KEY
wrangler secret put OPENROUTER_API_KEY
curl https://askkaro.<account-subdomain>.workers.dev/health
```

## Tests

```bash
node --test        # mocked provider fetch + fake KV; no keys, no network
node --check src/index.js
```

## Notes / honest limits

- Free provider tiers have their own daily limits; the chain + credit
  costs keep normal users from ever seeing a limit. If users grow, a
  paid Gemini tier is cheap and the tunables can be raised server-side.
- OpenRouter `:free` models are tightly capped (~50 requests/day on an
  account with no credits) and the free catalogue rotates — if it 404s,
  pick another `:free` model at openrouter.ai/models and change
  `OPENROUTER_MODEL`.
- KV eventual consistency: balance/counts are best-effort under parallel
  requests. Fine for in-app credits; not a billing meter for real money
  (and these credits are explicitly not real money).
