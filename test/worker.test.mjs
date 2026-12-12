// Local unit tests — mocked provider fetch + fake KV, no keys, no network.
// Run: node --test
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  handleRequest,
  parseGeminiSseLine,
  parseOpenAiSseLine,
  parseProviderOrder,
  pktDateString,
  pktResetAtIso,
  planHistory,
  quotaSnapshot,
  settingsFromEnv,
} from "../src/index.js";

function fakeKv() {
  const store = new Map();
  return {
    store,
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value) {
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

function chatRequest(deviceId = "device-test-1", content = "Assalam o alaikum") {
  return new Request("https://askkaro.example/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      device_id: deviceId,
      messages: [{ role: "user", content }],
    }),
  });
}

test("provider order parsing", () => {
  assert.deepEqual(parseProviderOrder(""), ["gemini", "groq", "openrouter"]);
  assert.deepEqual(parseProviderOrder("groq, gemini, bogus, groq"), ["groq", "gemini"]);
  assert.deepEqual(parseProviderOrder("cerebras,github"), ["gemini", "groq", "openrouter"]);
});

test("settings defaults match the Python backend", () => {
  const s = settingsFromEnv({});
  assert.equal(s.geminiModel, "gemini-3.5-flash-lite");
  assert.equal(s.groqModel, "openai/gpt-oss-120b");
  assert.equal(s.openrouterModel, "meta-llama/llama-3.3-70b-instruct:free");
  assert.equal(s.freeDailyLimit, 150);
  assert.equal(s.rewardMessages, 30);
  assert.equal(s.rewardMaxPerDay, 3);
  assert.equal(settingsFromEnv({ FREE_DAILY_LIMIT: "200" }).freeDailyLimit, 200);
  assert.equal(settingsFromEnv({ FREE_DAILY_LIMIT: "junk" }).freeDailyLimit, 150);
});

test("PKT day + reset", () => {
  // 2026-12-13T20:00:00Z is 2026-12-14 01:00 PKT.
  const now = new Date("2026-12-13T20:00:00Z");
  assert.equal(pktDateString(now), "2026-12-14");
  assert.equal(pktResetAtIso(now), "2026-12-15T00:00:00+05:00");
});

test("quota snapshot maths", () => {
  const s = settingsFromEnv({});
  const q = quotaSnapshot(s, { used: 10, rewards_used: 2 }, new Date("2026-12-13T00:00:00Z"));
  assert.equal(q.limit, 210);
  assert.equal(q.used, 10);
  assert.equal(q.remaining, 200);
  assert.equal(q.rewards_used_today, 2);
  assert.equal(q.rewards_max_per_day, 3);
  assert.equal(q.reward_amount, 30);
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
  assert.deepEqual(body.providers, { gemini: true, groq: false, openrouter: false });
  assert.ok(!JSON.stringify(body).includes("test-key-not-real"));
});

test("quota + reward flow on fake KV", async () => {
  const env = { QUOTA_KV: fakeKv() };
  const get = async () =>
    (await handleRequest(new Request("https://x/api/quota?device_id=dev-1"), env)).json();
  let q = await get();
  assert.equal(q.limit, 150);
  assert.equal(q.remaining, 150);

  const reward = () =>
    handleRequest(
      new Request("https://x/api/reward", {
        method: "POST",
        body: JSON.stringify({ device_id: "dev-1" }),
      }),
      env,
    ).then((r) => r.json());
  for (let i = 0; i < 3; i++) {
    const r = await reward();
    assert.equal(r.granted, true);
    assert.equal(r.added, 30);
  }
  const denied = await reward();
  assert.equal(denied.granted, false);
  assert.equal(denied.reason, "daily_reward_limit");
  q = await get();
  assert.equal(q.limit, 240);
  assert.equal(q.rewards_used_today, 3);
});

test("chat streams tokens then done, counts quota once", async () => {
  const env = { QUOTA_KV: fakeKv(), GEMINI_API_KEY: "test-key-not-real" };
  const fetchImpl = async (url) => {
    assert.match(String(url), /generativelanguage\.googleapis\.com/);
    return sseResponse([geminiChunk("Walaikum "), geminiChunk("assalam!"), ""]);
  };
  const res = await handleRequest(chatRequest(), env, fetchImpl);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  const text = await res.text();
  assert.ok(text.includes('"type":"token","text":"Walaikum "'));
  assert.ok(text.includes('"type":"token","text":"assalam!"'));
  assert.ok(text.includes('"type":"done","provider":"gemini"'));
  assert.ok(text.includes('"used":1'));
  assert.ok(text.includes('"remaining":149'));
});

test("failover: gemini 429 before first token -> groq answers", async () => {
  const env = {
    QUOTA_KV: fakeKv(),
    GEMINI_API_KEY: "test-key-not-real",
    GROQ_API_KEY: "test-key-not-real",
  };
  const fetchImpl = async (url) => {
    if (String(url).includes("googleapis")) return sseResponse(["nope"], 429);
    return sseResponse([openAiChunk("Groq jawab"), "data: [DONE]"]);
  };
  const res = await handleRequest(chatRequest("device-test-2"), env, fetchImpl);
  const text = await res.text();
  assert.ok(text.includes('"text":"Groq jawab"'));
  assert.ok(text.includes('"provider":"groq"'));
});

test("all providers fail -> honest SSE error, quota not counted", async () => {
  const env = { QUOTA_KV: fakeKv(), GEMINI_API_KEY: "test-key-not-real" };
  const fetchImpl = async () => sseResponse(["nope"], 503);
  const res = await handleRequest(chatRequest("device-test-3"), env, fetchImpl);
  const text = await res.text();
  assert.ok(text.includes('"type":"error"'));
  assert.ok(text.includes("Thori dair baad"));
  const q = await (
    await handleRequest(new Request("https://x/api/quota?device_id=device-test-3"), env)
  ).json();
  assert.equal(q.used, 0);
});

test("no keys configured -> busy error event, never fake text", async () => {
  const env = { QUOTA_KV: fakeKv() };
  const res = await handleRequest(chatRequest("device-test-4"), env, async () => {
    throw new Error("must not be called");
  });
  const text = await res.text();
  assert.ok(text.includes('"type":"error"'));
  assert.ok(!text.includes('"type":"token"'));
});

test("quota exhausted -> HTTP 429 quota_exhausted JSON", async () => {
  const kv = fakeKv();
  const env = { QUOTA_KV: kv, GEMINI_API_KEY: "test-key-not-real", FREE_DAILY_LIMIT: "1" };
  const fetchImpl = async () => sseResponse([geminiChunk("ok")]);
  const first = await handleRequest(chatRequest("device-test-5"), env, fetchImpl);
  await first.text();
  const second = await handleRequest(chatRequest("device-test-5"), env, fetchImpl);
  assert.equal(second.status, 429);
  const body = await second.json();
  assert.equal(body.error, "quota_exhausted");
  assert.equal(body.quota.remaining, 0);
});

test("validation errors", async () => {
  const env = { QUOTA_KV: fakeKv() };
  const badQuota = await handleRequest(new Request("https://x/api/quota?device_id=!!"), env);
  assert.equal(badQuota.status, 422);
  const longMsg = await handleRequest(
    chatRequest("device-test-6", "x".repeat(4001)),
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
