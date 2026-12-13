// Local unit tests — mocked provider fetch + fake KV, no keys, no network.
// Run: node --test
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  evaluateTopup,
  handleRequest,
  hashDeviceId,
  messageCostCents,
  parseGeminiSseLine,
  parseOpenAiSseLine,
  parseProviderOrder,
  pktDateString,
  pktResetAtIso,
  planHistory,
  quotaSnapshot,
  settingsFromEnv,
  validateAttachment,
} from "../src/index.js";

function fakeKv() {
  const store = new Map();
  const puts = [];
  return {
    store,
    puts,
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value, options) {
      puts.push({ key, options });
      store.set(key, value);
    },
  };
}

function sseResponse(lines, status = 200) {
  return new Response(lines.map((l) => `${l}\n`).join(""), {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}

const openAiChunk = (text) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}`;
const geminiChunk = (text) =>
  `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}`;

function chatRequest(deviceId = "device-test-1", content = "Assalam o alaikum", attachment) {
  return new Request("https://askkaro.example/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      device_id: deviceId,
      messages: [{ role: "user", content }],
      ...(attachment ? { attachment } : {}),
    }),
  });
}

function postJson(path, deviceId) {
  return new Request(`https://x${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device_id: deviceId }),
  });
}

async function seedBalance(kv, deviceId, balanceCents, topups = []) {
  const key = `bal:${await hashDeviceId(deviceId)}`;
  kv.store.set(
    key,
    JSON.stringify({
      balance_cents: balanceCents,
      free_grant_given: true,
      created_at: "2026-12-13T00:00:00.000Z",
      topups,
    }),
  );
  return key;
}

function parseSse(text) {
  return text
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => JSON.parse(l.slice(6)));
}

const doneEvent = (text) => parseSse(text).find((e) => e.type === "done");

test("provider order parsing", () => {
  assert.deepEqual(parseProviderOrder(""), ["gemini", "groq", "openrouter"]);
  assert.deepEqual(parseProviderOrder("groq, gemini, bogus, groq"), ["groq", "gemini"]);
  assert.deepEqual(parseProviderOrder("cerebras,github"), ["gemini", "groq", "openrouter"]);
});

test("settings defaults: credit tunables", () => {
  const s = settingsFromEnv({});
  assert.equal(s.geminiModel, "gemini-3.5-flash-lite");
  assert.equal(s.geminiVisionModel, "gemini-3.5-flash-lite");
  assert.equal(s.groqModel, "openai/gpt-oss-120b");
  assert.equal(s.openrouterModel, "meta-llama/llama-3.3-70b-instruct:free");
  assert.equal(s.freeGrantCents, 1000);
  assert.equal(s.baseCostCents, 5);
  assert.equal(s.imageBaseCostCents, 20);
  assert.equal(s.fileBaseCostCents, 10);
  assert.equal(s.videoBaseCostCents, 50);
  assert.equal(s.maxVideoCostCents, 75);
  assert.equal(s.maxMessageCostCents, 25);
  assert.equal(s.maxAttachmentCostCents, 45);
  assert.equal(s.topupCents, 50);
  assert.equal(s.topupMaxPerHour, 20);
  assert.equal(s.topupMinIntervalSeconds, 20);
  assert.equal(s.dailyAbuseCap, 500);
  assert.equal(settingsFromEnv({ FREE_GRANT_CENTS: "2000" }).freeGrantCents, 2000);
  assert.equal(settingsFromEnv({ FREE_GRANT_CENTS: "junk" }).freeGrantCents, 1000);
  assert.equal(
    settingsFromEnv({ TOPUP_MIN_INTERVAL_SECONDS: "0" }).topupMinIntervalSeconds,
    0,
  );
  assert.equal(
    settingsFromEnv({ GEMINI_VISION_MODEL: "gemini-x" }).geminiVisionModel,
    "gemini-x",
  );
});

test("PKT day + reset", () => {
  // 2026-12-13T20:00:00Z is 2026-12-14 01:00 PKT.
  const now = new Date("2026-12-13T20:00:00Z");
  assert.equal(pktDateString(now), "2026-12-14");
  assert.equal(pktResetAtIso(now), "2026-12-15T00:00:00+05:00");
});

test("message cost formula", () => {
  assert.equal(messageCostCents(0), 5);
  assert.equal(messageCostCents(1000), 5);
  assert.equal(messageCostCents(1001), 6);
  assert.equal(messageCostCents(1500), 6);
  assert.equal(messageCostCents(1501), 7);
  assert.equal(messageCostCents(2000), 7);
  assert.equal(messageCostCents(11000), 25); // 5 + 20 surcharge = cap
  assert.equal(messageCostCents(100000), 25); // capped
  // Attachment bases + 45c cap.
  assert.equal(messageCostCents(500, { baseCents: 20, capCents: 45 }), 20);
  assert.equal(messageCostCents(2000, { baseCents: 20, capCents: 45 }), 22);
  assert.equal(messageCostCents(100000, { baseCents: 20, capCents: 45 }), 45);
  assert.equal(messageCostCents(1001, { baseCents: 10, capCents: 45 }), 11);
});

test("quota snapshot maths (abuse cap + balance merged)", () => {
  const s = settingsFromEnv({});
  const q = quotaSnapshot(
    s,
    { used: 10, rewards_used: 2 },
    new Date("2026-12-13T00:00:00Z"),
    { balance_cents: 995, free_grant_given: true },
  );
  assert.equal(q.limit, 500);
  assert.equal(q.used, 10);
  assert.equal(q.remaining, 490);
  assert.equal(q.rewards_used_today, 2);
  assert.equal(q.balance, 9.95);
  assert.equal(q.balance_cents, 995);
  assert.equal(q.currency, "EUR-credit");
  assert.equal(q.topup_amount, 0.5);
  assert.equal(q.base_message_cost, 0.05);
  assert.match(q.reset_at, /T00:00:00\+05:00$/);
});

test("SSE line parsers", () => {
  assert.equal(parseOpenAiSseLine(openAiChunk("Salam")), "Salam");
  assert.equal(parseOpenAiSseLine("data: [DONE]"), null);
  assert.equal(parseOpenAiSseLine(": keep-alive"), null);
  assert.throws(() => parseOpenAiSseLine('data: {"error":{"message":"x"}}'));
  assert.equal(parseGeminiSseLine(geminiChunk("Walaikum")), "Walaikum");
  assert.equal(parseGeminiSseLine("data: {}"), null);
  assert.throws(() => parseGeminiSseLine('data: {"error":{"code":429}}'));
});

test("planHistory thresholds", () => {
  const s = settingsFromEnv({});
  const short = Array.from({ length: 5 }, () => ({ role: "user", content: "hi" }));
  assert.equal(planHistory(short, s), null);
  const long = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: "x".repeat(100),
  }));
  const plan = planHistory(long, s);
  assert.ok(plan);
  const [older, tail] = plan;
  assert.equal(older.length + tail.length, 40);
  assert.ok(tail.length >= s.summaryKeepRecentMessages);
});

test("health reports configured providers, no key values", async () => {
  const res = await handleRequest(new Request("https://x/health"), {
    GEMINI_API_KEY: "test-key-not-real",
  });
  const body = await res.json();
  assert.equal(body.status, "ok");
  assert.equal(body.ok, true);
  assert.equal(body.version, "1.0.3");
  assert.deepEqual(body.providers, { gemini: true, groq: false, openrouter: false });
  assert.ok(!JSON.stringify(body).includes("test-key-not-real"));
});

test("balance: new device granted 10.00 once, persistent (no TTL)", async () => {
  const kv = fakeKv();
  const env = { QUOTA_KV: kv };
  const get = () =>
    handleRequest(new Request("https://x/api/balance?device_id=dev-bal-1"), env).then(
      (r) => r.json(),
    );
  const first = await get();
  assert.deepEqual(first, {
    balance: 10,
    balance_cents: 1000,
    currency: "EUR-credit",
    free_grant_given: true,
    topup_amount: 0.5,
    topup_amount_cents: 50,
    base_message_cost: 0.05,
    base_message_cost_cents: 5,
  });
  // Second read: same balance, no second grant.
  assert.equal((await get()).balance_cents, 1000);
  // Balance write has no expirationTtl.
  const balPut = kv.puts.find((p) => p.key.startsWith("bal:"));
  assert.ok(balPut);
  assert.equal(balPut.options, undefined);
  // Existing zero-balance record is never re-granted.
  await seedBalance(kv, "dev-bal-1", 0);
  assert.equal((await get()).balance_cents, 0);
  // Invalid device id.
  const bad = await handleRequest(new Request("https://x/api/balance?device_id=!!"), env);
  assert.equal(bad.status, 422);
});

test("topup grants 0.50, too-soon and hourly caps", async () => {
  const kv = fakeKv();
  const env = { QUOTA_KV: kv };
  const t0 = Date.parse("2026-12-13T00:00:00Z");
  const topup = (nowMs) =>
    handleRequest(postJson("/api/topup", "dev-top-1"), env, fetch, nowMs).then((r) =>
      r.json(),
    );
  const first = await topup(t0);
  assert.equal(first.granted, true);
  assert.equal(first.added, 0.5);
  assert.equal(first.added_cents, 50);
  assert.equal(first.balance, 10.5);
  assert.equal(first.balance_cents, 1050);
  assert.equal(first.currency, "EUR-credit");
  assert.ok(first.quota);

  // 5s later: too soon, retry after 15s, balance unchanged.
  const soon = await topup(t0 + 5000);
  assert.equal(soon.granted, false);
  assert.equal(soon.reason, "topup_too_soon");
  assert.equal(soon.retry_after_seconds, 15);
  assert.equal(soon.balance_cents, 1050);

  // 20s later: allowed again.
  const second = await topup(t0 + 20_000);
  assert.equal(second.granted, true);
  assert.equal(second.balance_cents, 1100);

  // Hourly cap via seeded timestamps: 20 top-ups in the last hour.
  const stamps = Array.from({ length: 20 }, (_, i) => t0 - 1800_000 + i * 60_000);
  await seedBalance(kv, "dev-top-1", 2000, stamps);
  const capped = await topup(t0);
  assert.equal(capped.granted, false);
  assert.equal(capped.reason, "topup_hourly_limit");
  assert.equal(capped.retry_after_seconds, 1800);
  assert.equal(capped.balance_cents, 2000);
});

test("evaluateTopup pure cap logic", () => {
  const s = settingsFromEnv({});
  const t0 = 1_000_000_000_000;
  assert.deepEqual(evaluateTopup(s, [], t0), { allowed: true });
  assert.equal(evaluateTopup(s, [t0 - 1000], t0).reason, "topup_too_soon");
  assert.equal(evaluateTopup(s, [t0 - 21_000], t0).allowed, true);
  // Timestamps older than an hour do not count.
  const old = Array.from({ length: 20 }, () => t0 - 3601_000);
  assert.equal(evaluateTopup(s, old, t0).allowed, true);
});

test("reward alias behaves as topup and includes quota snapshot", async () => {
  const env = { QUOTA_KV: fakeKv() };
  const t0 = Date.parse("2026-12-13T01:00:00Z");
  const res = await handleRequest(postJson("/api/reward", "dev-rew-1"), env, fetch, t0);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.granted, true);
  assert.equal(body.added, 0.5);
  assert.equal(body.added_cents, 50);
  assert.equal(body.balance_cents, 1050);
  assert.equal(body.quota.balance_cents, 1050);
  assert.equal(body.quota.limit, 500);
  assert.equal(body.quota.rewards_used_today, 1);
});

test("config exposes credit tunables", async () => {
  const body = await (await handleRequest(new Request("https://x/api/config"), {})).json();
  assert.equal(body.currency, "EUR-credit");
  assert.equal(body.free_grant, 10);
  assert.equal(body.base_message_cost, 0.05);
  assert.equal(body.image_base_cost, 0.2);
  assert.equal(body.file_base_cost, 0.1);
  assert.equal(body.topup_amount, 0.5);
  assert.equal(body.topup_max_per_hour, 20);
  assert.equal(body.daily_abuse_cap, 500);
});

test("quota endpoint merges balance fields", async () => {
  const env = { QUOTA_KV: fakeKv() };
  const q = await (
    await handleRequest(new Request("https://x/api/quota?device_id=dev-q-1"), env)
  ).json();
  assert.equal(q.limit, 500);
  assert.equal(q.used, 0);
  assert.equal(q.remaining, 500);
  assert.equal(q.balance, 10);
  assert.equal(q.balance_cents, 1000);
  assert.equal(q.free_grant_given, true);
});

test("chat streams tokens then done, deducts 0.05 on completion", async () => {
  const env = { QUOTA_KV: fakeKv(), GEMINI_API_KEY: "test-key-not-real" };
  const fetchImpl = async (url) => {
    assert.match(String(url), /generativelanguage\.googleapis\.com/);
    return sseResponse([geminiChunk("Walaikum "), geminiChunk("assalam!"), ""]);
  };
  const res = await handleRequest(chatRequest("device-chat-1"), env, fetchImpl);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  const text = await res.text();
  assert.ok(text.includes('"type":"token","text":"Walaikum "'));
  const done = doneEvent(text);
  assert.equal(done.provider, "gemini");
  assert.equal(done.cost, 0.05);
  assert.equal(done.cost_cents, 5);
  assert.equal(done.balance, 9.95);
  assert.equal(done.balance_cents, 995);
  assert.equal(done.quota.used, 1);
  assert.equal(done.quota.remaining, 499);
  assert.equal(done.quota.balance_cents, 995);
  // Persisted.
  const bal = await (
    await handleRequest(new Request("https://x/api/balance?device_id=device-chat-1"), env)
  ).json();
  assert.equal(bal.balance_cents, 995);
});

test("long reply costs base + surcharge", async () => {
  const env = { QUOTA_KV: fakeKv(), GEMINI_API_KEY: "test-key-not-real" };
  const fetchImpl = async () => sseResponse([geminiChunk("x".repeat(2000))]);
  const res = await handleRequest(chatRequest("device-chat-2"), env, fetchImpl);
  const done = doneEvent(await res.text());
  assert.equal(done.cost_cents, 7); // 5 + ceil(1000/500)
  assert.equal(done.balance_cents, 993);
});

test("insufficient balance -> HTTP 402 insufficient_credit, no provider call", async () => {
  const kv = fakeKv();
  await seedBalance(kv, "device-poor-1", 4);
  const env = { QUOTA_KV: kv, GEMINI_API_KEY: "test-key-not-real" };
  const res = await handleRequest(chatRequest("device-poor-1"), env, async () => {
    throw new Error("must not be called");
  });
  assert.equal(res.status, 402);
  const body = await res.json();
  assert.equal(body.error, "insufficient_credit");
  assert.equal(body.balance, 0.04);
  assert.equal(body.balance_cents, 4);
  assert.match(body.message, /top-up/);
  assert.match(body.message, /out of credit/);
});

test("failover: gemini 429 before first token -> groq answers, deducts once", async () => {
  const env = {
    QUOTA_KV: fakeKv(),
    GEMINI_API_KEY: "test-key-not-real",
    GROQ_API_KEY: "test-key-not-real",
  };
  const fetchImpl = async (url) => {
    if (String(url).includes("googleapis")) return sseResponse(["nope"], 429);
    return sseResponse([openAiChunk("Groq jawab"), "data: [DONE]"]);
  };
  const res = await handleRequest(chatRequest("device-chat-3"), env, fetchImpl);
  const text = await res.text();
  assert.ok(text.includes('"text":"Groq jawab"'));
  const done = doneEvent(text);
  assert.equal(done.provider, "groq");
  assert.equal(done.balance_cents, 995);
});

test("all providers fail -> honest SSE error, no deduction, no count", async () => {
  const env = { QUOTA_KV: fakeKv(), GEMINI_API_KEY: "test-key-not-real" };
  const fetchImpl = async () => sseResponse(["nope"], 503);
  const res = await handleRequest(chatRequest("device-chat-4"), env, fetchImpl);
  const text = await res.text();
  assert.ok(text.includes('"type":"error"'));
  assert.ok(text.includes("Thori dair baad"));
  const q = await (
    await handleRequest(new Request("https://x/api/quota?device_id=device-chat-4"), env)
  ).json();
  assert.equal(q.used, 0);
  assert.equal(q.balance_cents, 1000);
});

test("mid-stream failure -> error event, no deduction", async () => {
  const env = { QUOTA_KV: fakeKv(), GEMINI_API_KEY: "test-key-not-real" };
  const fetchImpl = async () =>
    sseResponse([geminiChunk("partial "), 'data: {"error":{"code":500}}']);
  const res = await handleRequest(chatRequest("device-chat-5"), env, fetchImpl);
  const events = parseSse(await res.text());
  assert.equal(events.at(-1).type, "error");
  assert.equal(events.at(-1).balance_cents, 1000);
  const bal = await (
    await handleRequest(new Request("https://x/api/balance?device_id=device-chat-5"), env)
  ).json();
  assert.equal(bal.balance_cents, 1000);
});

test("no keys configured -> busy error event, never fake text, no deduction", async () => {
  const env = { QUOTA_KV: fakeKv() };
  const res = await handleRequest(chatRequest("device-chat-6"), env, async () => {
    throw new Error("must not be called");
  });
  const text = await res.text();
  assert.ok(text.includes('"type":"error"'));
  assert.ok(!text.includes('"type":"token"'));
});

test("daily abuse cap -> HTTP 429 quota_exhausted JSON", async () => {
  const kv = fakeKv();
  const env = { QUOTA_KV: kv, GEMINI_API_KEY: "test-key-not-real", DAILY_ABUSE_CAP: "1" };
  const fetchImpl = async () => sseResponse([geminiChunk("ok")]);
  const first = await handleRequest(chatRequest("device-abuse-1"), env, fetchImpl);
  await first.text();
  const second = await handleRequest(chatRequest("device-abuse-1"), env, fetchImpl);
  assert.equal(second.status, 429);
  const body = await second.json();
  assert.equal(body.error, "quota_exhausted");
  assert.equal(body.quota.limit, 1);
  assert.equal(body.quota.remaining, 0);
  assert.equal(body.quota.balance_cents, 995);
});

test("attachment validation", () => {
  assert.deepEqual(validateAttachment(undefined), { attachment: null });
  assert.equal(
    validateAttachment({ kind: "image", mime: "image/gif", data_base64: "AAAA" }).error,
    "unsupported_attachment",
  );
  assert.equal(
    validateAttachment({ kind: "image", mime: "image/png", data_base64: "not!b64" }).error,
    "unsupported_attachment",
  );
  assert.equal(validateAttachment({ kind: "video" }).error, "unsupported_attachment");
  // ~4MB+ decoded: base64 length for 4MiB+3 bytes.
  const big = "A".repeat(Math.ceil(((4 * 1024 * 1024 + 3) * 4) / 3));
  assert.equal(
    validateAttachment({ kind: "image", mime: "image/jpeg", data_base64: big }).error,
    "attachment_too_large",
  );
  assert.equal(
    validateAttachment({ kind: "file", name: "a.txt", text: "x".repeat(100_001) }).error,
    "attachment_too_large",
  );
  assert.equal(
    validateAttachment({ kind: "file", name: "a.txt", text: "" }).error,
    "unsupported_attachment",
  );
  const ok = validateAttachment({ kind: "image", mime: "image/webp", data_base64: "AAAA" });
  assert.equal(ok.attachment.kind, "image");
});

test("image attachment: Gemini vision inlineData, 0.20 base cost", async () => {
  const env = {
    QUOTA_KV: fakeKv(),
    GEMINI_API_KEY: "test-key-not-real",
    GROQ_API_KEY: "test-key-not-real",
  };
  let seenUrl = "";
  let seenBody = null;
  const fetchImpl = async (url, init) => {
    seenUrl = String(url);
    seenBody = JSON.parse(init.body);
    return sseResponse([geminiChunk("Yeh ek billi hai.")]);
  };
  const attachment = { kind: "image", mime: "image/jpeg", data_base64: "aGVsbG8=" };
  const res = await handleRequest(
    chatRequest("device-img-1", "Yeh kya hai?", attachment),
    env,
    fetchImpl,
  );
  const done = doneEvent(await res.text());
  assert.match(seenUrl, /models\/gemini-3\.5-flash-lite:streamGenerateContent/);
  const parts = seenBody.contents.at(-1).parts;
  assert.ok(parts.some((p) => p.text === "Yeh kya hai?"));
  assert.deepEqual(parts.find((p) => p.inlineData).inlineData, {
    mimeType: "image/jpeg",
    data: "aGVsbG8=",
  });
  assert.equal(done.cost_cents, 20);
  assert.equal(done.cost, 0.2);
  assert.equal(done.balance_cents, 980);
});

test("image attachment: Gemini failure -> busy error, image never sent elsewhere", async () => {
  const env = {
    QUOTA_KV: fakeKv(),
    GEMINI_API_KEY: "test-key-not-real",
    GROQ_API_KEY: "test-key-not-real",
    OPENROUTER_API_KEY: "test-key-not-real",
  };
  const calledUrls = [];
  const fetchImpl = async (url) => {
    calledUrls.push(String(url));
    return sseResponse(["nope"], 503);
  };
  const attachment = { kind: "image", mime: "image/png", data_base64: "aGVsbG8=" };
  const res = await handleRequest(
    chatRequest("device-img-2", "Yeh kya hai?", attachment),
    env,
    fetchImpl,
  );
  const text = await res.text();
  assert.ok(text.includes('"type":"error"'));
  assert.ok(!text.includes('"type":"token"'));
  assert.equal(calledUrls.length, 1);
  assert.match(calledUrls[0], /googleapis/);
  // No deduction.
  const bal = await (
    await handleRequest(new Request("https://x/api/balance?device_id=device-img-2"), env)
  ).json();
  assert.equal(bal.balance_cents, 1000);
});

test("image attachment: balance below 0.20 -> 402 before provider call", async () => {
  const kv = fakeKv();
  await seedBalance(kv, "device-img-3", 19);
  const env = { QUOTA_KV: kv, GEMINI_API_KEY: "test-key-not-real" };
  const attachment = { kind: "image", mime: "image/png", data_base64: "aGVsbG8=" };
  const res = await handleRequest(
    chatRequest("device-img-3", "Yeh kya hai?", attachment),
    env,
    async () => {
      throw new Error("must not be called");
    },
  );
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, "insufficient_credit");
});

test("file attachment: name+text in prompt, normal chain, 0.10 base cost", async () => {
  const env = { QUOTA_KV: fakeKv(), GROQ_API_KEY: "test-key-not-real" };
  let seenBody = null;
  const fetchImpl = async (url, init) => {
    seenBody = JSON.parse(init.body);
    return sseResponse([openAiChunk("File ka khulasa yeh hai."), "data: [DONE]"]);
  };
  const attachment = {
    kind: "file",
    name: "notes.txt",
    text: "Aloo 2 kilo, tamatar 1 kilo.",
  };
  const res = await handleRequest(
    chatRequest("device-file-1", "Is file ka khulasa karen", attachment),
    env,
    fetchImpl,
  );
  const done = doneEvent(await res.text());
  const lastMessage = seenBody.messages.at(-1).content;
  assert.ok(lastMessage.includes("[Attached file: notes.txt]"));
  assert.ok(lastMessage.includes("Aloo 2 kilo, tamatar 1 kilo."));
  assert.ok(lastMessage.includes("Is file ka khulasa karen"));
  assert.equal(done.provider, "groq");
  assert.equal(done.cost_cents, 10);
  assert.equal(done.balance_cents, 990);
});

test("video_frames: validation", () => {
  const frame = { mime: "image/jpeg", data_base64: "aGVsbG8=" };
  assert.equal(validateAttachment({ kind: "video_frames", frames: [] }).error, "unsupported_attachment");
  assert.equal(
    validateAttachment({ kind: "video_frames", frames: Array(6).fill(frame) }).error,
    "attachment_too_large",
  );
  assert.equal(
    validateAttachment({ kind: "video_frames", frames: [{ mime: "image/gif", data_base64: "AAAA" }] }).error,
    "unsupported_attachment",
  );
  const ok = validateAttachment({ kind: "video_frames", frames: [frame, frame] });
  assert.equal(ok.attachment.kind, "video_frames");
  assert.equal(ok.attachment.frames.length, 2);
});

test("video_frames: Gemini frame analysis, 0.50 base only on success", async () => {
  const env = {
    QUOTA_KV: fakeKv(),
    GEMINI_API_KEY: "test-key-not-real",
    GROQ_API_KEY: "test-key-not-real",
  };
  let seenBody = null;
  const fetchImpl = async (url, init) => {
    assert.match(String(url), /googleapis/);
    seenBody = JSON.parse(init.body);
    return sseResponse([geminiChunk("Video mein ek billi khel rahi hai.")]);
  };
  const frame = { mime: "image/jpeg", data_base64: "aGVsbG8=" };
  const res = await handleRequest(
    chatRequest("device-vid-1", "Is video mein kya hai?", {
      kind: "video_frames",
      frames: [frame, frame, frame],
    }),
    env,
    fetchImpl,
  );
  const done = doneEvent(await res.text());
  const parts = seenBody.contents.at(-1).parts;
  assert.equal(parts.filter((p) => p.inlineData).length, 3);
  assert.ok(parts.some((p) => p.text?.includes("frames from a video")));
  assert.equal(done.cost_cents, 50);
  assert.equal(done.cost, 0.5);
  assert.equal(done.balance_cents, 950);
});

test("video_frames: Gemini failure -> busy error, NO deduction, frames not sent elsewhere", async () => {
  const env = {
    QUOTA_KV: fakeKv(),
    GEMINI_API_KEY: "test-key-not-real",
    GROQ_API_KEY: "test-key-not-real",
    OPENROUTER_API_KEY: "test-key-not-real",
  };
  const calledUrls = [];
  const fetchImpl = async (url) => {
    calledUrls.push(String(url));
    return sseResponse(["nope"], 503);
  };
  const frame = { mime: "image/jpeg", data_base64: "aGVsbG8=" };
  const res = await handleRequest(
    chatRequest("device-vid-2", "Is video mein kya hai?", {
      kind: "video_frames",
      frames: [frame],
    }),
    env,
    fetchImpl,
  );
  const text = await res.text();
  assert.ok(text.includes('"type":"error"'));
  assert.equal(calledUrls.length, 1);
  assert.match(calledUrls[0], /googleapis/);
  const bal = await (
    await handleRequest(new Request("https://x/api/balance?device_id=device-vid-2"), env)
  ).json();
  assert.equal(bal.balance_cents, 1000);
});

test("video_frames: balance below 0.50 -> 402 before provider call", async () => {
  const kv = fakeKv();
  await seedBalance(kv, "device-vid-3", 49);
  const env = { QUOTA_KV: kv, GEMINI_API_KEY: "test-key-not-real" };
  const res = await handleRequest(
    chatRequest("device-vid-3", "Video?", {
      kind: "video_frames",
      frames: [{ mime: "image/jpeg", data_base64: "aGVsbG8=" }],
    }),
    env,
    async () => {
      throw new Error("must not be called");
    },
  );
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, "insufficient_credit");
});

test("invalid attachment -> 422 JSON error codes", async () => {
  const env = { QUOTA_KV: fakeKv(), GEMINI_API_KEY: "test-key-not-real" };
  const bad = await handleRequest(
    chatRequest("device-att-1", "hi", { kind: "image", mime: "image/gif", data_base64: "AAAA" }),
    env,
    async () => sseResponse([]),
  );
  assert.equal(bad.status, 422);
  assert.equal((await bad.json()).error, "unsupported_attachment");
  const big = await handleRequest(
    chatRequest("device-att-1", "hi", {
      kind: "file",
      name: "big.txt",
      text: "x".repeat(100_001),
    }),
    env,
    async () => sseResponse([]),
  );
  assert.equal(big.status, 422);
  assert.equal((await big.json()).error, "attachment_too_large");
});

test("validation errors", async () => {
  const env = { QUOTA_KV: fakeKv() };
  const badQuota = await handleRequest(new Request("https://x/api/quota?device_id=!!"), env);
  assert.equal(badQuota.status, 422);
  const longMsg = await handleRequest(
    chatRequest("device-val-1", "x".repeat(4001)),
    env,
    async () => sseResponse([]),
  );
  assert.equal(longMsg.status, 422);
  assert.equal((await longMsg.json()).error, "message_too_long");
  const notFound = await handleRequest(new Request("https://x/nope"), env);
  assert.equal(notFound.status, 404);
});

test("CORS preflight", async () => {
  const res = await handleRequest(
    new Request("https://x/api/chat", { method: "OPTIONS" }),
    {},
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
});

test("system_context is appended to the provider system prompt, capped", async () => {
  const env = { QUOTA_KV: fakeKv(), GROQ_API_KEY: "test-key-not-real" };
  let seenBody = null;
  const fetchImpl = async (url, opts) => {
    seenBody = JSON.parse(opts.body);
    return sseResponse([openAiChunk("Hello Gund!"), "data: [DONE]"]);
  };
  const req = new Request("https://askkaro.example/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      device_id: "device-ctx-1",
      messages: [{ role: "user", content: "Hi" }],
      system_context:
        'The user would like to be called "Gund".\nAlways reply in English.',
    }),
  });
  const res = await handleRequest(req, env, fetchImpl);
  assert.equal(res.status, 200);
  await res.text();
  const sys = seenBody.messages[0];
  assert.equal(sys.role, "system");
  assert.ok(sys.content.includes('called "Gund"'));
  assert.ok(sys.content.includes("Always reply in English."));
  // Without system_context the prompt is the plain default.
  seenBody = null;
  const res2 = await handleRequest(chatRequest("device-ctx-2", "Hi"), env, fetchImpl);
  await res2.text();
  assert.ok(!seenBody.messages[0].content.includes("User preferences"));
});

test("referral: code, redeem pending, first paid chat pays BOTH +5.00", async () => {
  const env = { QUOTA_KV: fakeKv(), GEMINI_API_KEY: "test-key-not-real" };
  const fetchImpl = async () => sseResponse([geminiChunk("Hello!"), ""]);
  const inviter = await (
    await handleRequest(new Request("https://x/api/referral?device_id=inviter-1"), env)
  ).json();
  assert.match(inviter.code, /^AK-[A-Z2-9]{6}$/);
  assert.equal(inviter.reward_cents, 500);
  assert.equal(inviter.state, "none");
  // Friend redeems -> pending, no money yet.
  const redeem = await (
    await handleRequest(
      new Request("https://x/api/referral/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_id: "friend-1", code: inviter.code.toLowerCase() }),
      }),
      env,
    )
  ).json();
  assert.equal(redeem.ok, true);
  assert.equal(redeem.state, "pending");
  // Friend's first paid chat: -0.05 cost +5.00 referral = 14.95.
  const chat = await handleRequest(chatRequest("friend-1", "Hi"), env, fetchImpl);
  const done = doneEvent(await chat.text());
  assert.equal(done.referral_reward_cents, 500);
  assert.equal(done.balance_cents, 1495);
  // Inviter: 10.00 grant + 5.00 = 15.00, history rewarded.
  const inviterAfter = await (
    await handleRequest(new Request("https://x/api/referral?device_id=inviter-1"), env)
  ).json();
  assert.equal(inviterAfter.balance_cents, 1500);
  assert.equal(inviterAfter.rewarded_count, 1);
  assert.equal(inviterAfter.pending_count, 0);
  assert.equal(inviterAfter.total_earned_cents, 500);
  // Second chat pays nothing more.
  const chat2 = await handleRequest(chatRequest("friend-1", "Again"), env, fetchImpl);
  const done2 = doneEvent(await chat2.text());
  assert.equal(done2.referral_reward_cents, undefined);
  assert.equal(done2.balance_cents, 1490);
});

test("referral: self, invalid and double redeem are refused honestly", async () => {
  const env = { QUOTA_KV: fakeKv() };
  const mine = await (
    await handleRequest(new Request("https://x/api/referral?device_id=self-1"), env)
  ).json();
  const post = (device, code) =>
    handleRequest(
      new Request("https://x/api/referral/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_id: device, code }),
      }),
      env,
    ).then((r) => r.json());
  assert.equal((await post("self-1", mine.code)).error, "self_referral");
  assert.equal((await post("self-1", "AK-ZZZZZZ")).error, "invalid_code");
  assert.equal((await post("self-1", "nonsense")).error, "invalid_code");
  assert.equal((await post("friend-9", mine.code)).ok, true);
  assert.equal((await post("friend-9", mine.code)).error, "already_redeemed");
});

test("referral: inviter daily cap keeps reward pending", async () => {
  const env = {
    QUOTA_KV: fakeKv(),
    GEMINI_API_KEY: "test-key-not-real",
    REFERRAL_DAILY_CAP: "1",
  };
  const fetchImpl = async () => sseResponse([geminiChunk("Hi"), ""]);
  const inviter = await (
    await handleRequest(new Request("https://x/api/referral?device_id=cap-inviter"), env)
  ).json();
  for (const friend of ["cap-friend-1", "cap-friend-2"]) {
    await handleRequest(
      new Request("https://x/api/referral/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_id: friend, code: inviter.code }),
      }),
      env,
    );
    const done = doneEvent(
      await (await handleRequest(chatRequest(friend, "Hi"), env, fetchImpl)).text(),
    );
    if (friend === "cap-friend-1") assert.equal(done.referral_reward_cents, 500);
    else assert.equal(done.referral_reward_cents, undefined); // cap: pending
  }
  const after = await (
    await handleRequest(new Request("https://x/api/referral?device_id=cap-inviter"), env)
  ).json();
  assert.equal(after.rewarded_today, 1);
  assert.equal(after.pending_count, 1);
  // Config exposes referral + ads server config.
  const cfg = await (await handleRequest(new Request("https://x/api/config"), env)).json();
  assert.equal(cfg.referral_reward_cents, 500);
  assert.equal(cfg.ads.enabled, true);
  assert.equal(cfg.ads.interstitial_every_messages, 8);
});

test("identity: system prompt credits Gund Katira with projects link", async () => {
  const env = { QUOTA_KV: fakeKv(), GROQ_API_KEY: "test-key-not-real" };
  let seenBody = null;
  const fetchImpl = async (url, opts) => {
    seenBody = JSON.parse(opts.body);
    return sseResponse([openAiChunk("AskKaro was made by Gund Katira."), "data: [DONE]"]);
  };
  const res = await handleRequest(
    chatRequest("device-identity-1", "Who made you?"),
    env,
    fetchImpl,
  );
  await res.text();
  const sys = seenBody.messages[0].content;
  assert.ok(sys.includes("made by Gund Katira"));
  assert.ok(sys.includes("Kharian"));
  assert.ok(sys.includes("https://tinyurl.com/gundkatira"));
  assert.ok(sys.includes("powered by AI models"));
});

test("device migrate: balance moves to stable id, old tombstoned, no double grant", async () => {
  const env = { QUOTA_KV: fakeKv() };
  const bal = async (id) => (await (await handleRequest(new Request(`https://x/api/balance?device_id=${id}`), env)).json()).balance_cents;
  assert.equal(await bal("legacy-random-1"), 1000);
  // spend simulation: topup then migrate
  const mig = await (await handleRequest(new Request("https://x/api/device/migrate", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({old_device_id:"legacy-random-1",new_device_id:"aid-stable-1"})}), env)).json();
  assert.equal(mig.ok, true); assert.equal(mig.balance_cents, 1000);
  assert.equal(await bal("aid-stable-1"), 1000);
  assert.equal(await bal("legacy-random-1"), 0); // tombstone, no re-grant
  // reinstall: same stable id, same balance (no fresh 1000 added)
  assert.equal(await bal("aid-stable-1"), 1000);
});
