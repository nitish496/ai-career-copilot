import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import handler, { config } from "../api/analyze.js";

const ANALYSIS = {
  ats_score: 72,
  summary: "Good fit.",
  strengths: ["Python project"],
  missing_keywords: ["Docker"],
  improvements: ["Add a metric"],
};
const VALID = { resume: "Built a Python app", jobDesc: "Python and Docker" };

const reply = (status, body) => new Response(JSON.stringify(body), { status });
const answer = (text, extra = {}) =>
  reply(200, { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP", ...extra }] });
const good = () => answer(JSON.stringify(ANALYSIS));

let calls;
let logs;

// Runs the handler. Each entry of `replies` answers one Gemini request; the last one repeats.
async function run(body, replies = [good], method = "POST") {
  calls = [];
  mock.method(globalThis, "fetch", async (url, options) => {
    const next = replies[Math.min(calls.length, replies.length - 1)];
    calls.push({ model: url.match(/models\/(.+):/)[1], options, body: JSON.parse(options.body) });
    return next(options);
  });
  const res = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.code = code; return this; },
    json(data) { this.data = data; return this; },
  };
  const req = { method };
  Object.defineProperty(req, "body", { get: typeof body === "function" ? body : () => body });
  await handler(req, res);
  return res;
}

beforeEach(() => {
  process.env.GEMINI_API_KEY = "test-key";
  logs = [];
  mock.method(console, "error", (line) => logs.push(line));
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

test("returns the analysis and asks Gemini for JSON", async () => {
  const res = await run(VALID);
  assert.equal(res.code, 200);
  assert.deepEqual(res.data, { analysis: ANALYSIS, model: "gemini-3.1-flash-lite" });
  const { text } = calls[0].body.generationConfig.responseFormat;
  assert.equal(text.mimeType, "APPLICATION_JSON");
  assert.deepEqual(text.schema.required, Object.keys(ANALYSIS));
  assert.equal(calls[0].options.headers["x-goog-api-key"], "test-key");
});

test("rejects other methods and a missing key", async () => {
  const res = await run(VALID, [good], "GET");
  assert.equal(res.code, 405);
  assert.equal(res.headers.Allow, "POST");
  delete process.env.GEMINI_API_KEY;
  assert.equal((await run(VALID)).code, 500);
});

test("rejects missing, blank, non-string and malformed input without calling Gemini", async () => {
  const badJson = () => { throw new Error("Invalid JSON"); };
  const bodies = [undefined, null, "text", {}, { resume: " ", jobDesc: "x" }, { resume: 5, jobDesc: "x" },
    { resume: "x", jobDesc: ["x"] }, badJson];
  for (const body of bodies) {
    assert.equal((await run(body)).code, 400);
    assert.equal(calls.length, 0);
  }
});

test("rejects input over the length limit", async () => {
  assert.equal((await run({ ...VALID, resume: "a".repeat(20000) })).code, 200);
  const res = await run({ ...VALID, jobDesc: "a".repeat(20001) });
  assert.equal(res.code, 413);
  assert.equal(calls.length, 0);
});

test("keeps a score of 0 and clamps scores outside 0-100", async () => {
  for (const [given, shown] of [[0, 0], [140, 100], [-5, 0], [61.6, 62]]) {
    const res = await run(VALID, [() => answer(JSON.stringify({ ...ANALYSIS, ats_score: given }))]);
    assert.equal(res.data.analysis.ats_score, shown);
  }
});

test("skips thinking parts and joins split text", async () => {
  const json = JSON.stringify(ANALYSIS);
  const parts = [{ text: "Let me think", thought: true }, { text: json.slice(0, 20) }, { text: json.slice(20) }];
  const res = await run(VALID, [() => reply(200, { candidates: [{ content: { parts } }] })]);
  assert.deepEqual(res.data.analysis, ANALYSIS);
});

test("tries the next model after an unusable answer", async () => {
  const unusable = [
    () => answer('{"ats_score": 7', { finishReason: "MAX_TOKENS" }),
    () => answer(JSON.stringify({ ...ANALYSIS, strengths: "not a list" })),
    () => reply(200, { promptFeedback: { blockReason: "SAFETY" } }),
    () => reply(200, null),
  ];
  for (const bad of unusable) {
    const res = await run(VALID, [bad, good]);
    assert.equal(res.code, 200);
    assert.equal(res.data.model, "gemini-3.5-flash-lite");
  }
});

test("a network failure moves on to the next model", async () => {
  const offline = () => { throw new TypeError("fetch failed"); };
  assert.equal((await run(VALID, [offline, good])).data.model, "gemini-3.5-flash-lite");
  const res = await run(VALID, [offline]);
  assert.equal(res.code, 503);
  assert.equal(calls.length, 3);
});

test("upstream error details are logged but not sent to the visitor", async () => {
  const res = await run(VALID, [() => reply(400, { error: { message: "secret project detail" } })]);
  assert.equal(res.code, 502);
  assert.doesNotMatch(JSON.stringify(res.data), /secret project detail/);
  assert.match(logs[0], /secret project detail/);
});

test("retries a busy model once, then falls back", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const pending = run(VALID, [() => reply(503, {}), () => reply(429, {}), good]);
  await new Promise(setImmediate);
  mock.timers.tick(2000);
  const res = await pending;
  assert.equal(res.code, 200);
  assert.deepEqual(calls.map((call) => call.model),
    ["gemini-3.1-flash-lite", "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"]);
});

test("stops before the serverless time limit when every request hangs", async () => {
  mock.timers.enable({ apis: ["Date"] });
  const waits = [];
  // Replace the real timer: record the wait, and let the fake clock jump by it.
  mock.method(AbortSignal, "timeout", (ms) => { waits.push(ms); return { ms }; });
  const hang = ({ signal }) => {
    mock.timers.tick(signal.ms);
    throw new DOMException("The operation timed out", "TimeoutError");
  };
  const res = await run(VALID, [hang]);
  assert.equal(res.code, 503);
  assert.deepEqual(waits, [20000, 20000, 10000]);
  assert.ok(waits.reduce((a, b) => a + b) < config.maxDuration * 1000);
});
