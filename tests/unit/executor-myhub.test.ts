import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

const mod = await import("../../open-sse/executors/myhub.ts");
const {
  MyHubExecutor,
  extractClientCookie,
  toModelKey,
  ksuid,
  buildMessageContent,
  parseMyHubEvent,
} = mod;

function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

function fakeJwt(claims: Record<string, unknown>): string {
  return `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url(claims)}.sig`;
}

const SESSION_JWT = fakeJwt({
  sub: "user_abc",
  externalId: "3Mp2eXkzrMMs1jaAU9FjrKXvcEp",
  exp: Math.floor(Date.now() / 1000) + 60,
});

function sse(events: Array<Record<string, unknown> | string>): ReadableStream<Uint8Array> {
  const text = events
    .map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`)
    .join("");
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };

function installFetch(
  chatResponse: () => Response,
  opts: { clientStatus?: number; sessions?: Array<Record<string, unknown>> } = {}
) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? {}).forEach((v, k) => (headers[k] = v));
    calls.push({ url, method: init?.method ?? "GET", headers, body: init?.body as string });
    if (url.startsWith("https://clerk.myhub.ia.br/v1/client/sessions/")) {
      return Response.json({ object: "token", jwt: SESSION_JWT });
    }
    if (url.startsWith("https://clerk.myhub.ia.br/v1/client")) {
      if (opts.clientStatus && opts.clientStatus !== 200) {
        return new Response("{}", { status: opts.clientStatus });
      }
      return Response.json({
        response: {
          last_active_session_id: "sess_1",
          sessions: opts.sessions ?? [{ id: "sess_1", status: "active" }],
        },
      });
    }
    if (url.startsWith("https://myhub.ia.br/api/chats/") && init?.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    if (url.startsWith("https://myhub.ia.br/api/chats/")) return chatResponse();
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  return calls;
}

const OK_STREAM = () =>
  new Response(
    sse([
      { type: "message-metadata", messageMetadata: { languageModelKey: "GPT_6_LUNA" } },
      { type: "start", messageId: "m1" },
      { type: "start-step" },
      { type: "text-start", id: "t1" },
      { type: "reasoning-delta", id: "r1", delta: "thinking" },
      { type: "text-delta", id: "t1", delta: "o" },
      { type: "text-delta", id: "t1", delta: "k" },
      { type: "text-end", id: "t1" },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" },
      { type: "data-chatTitle", data: "Título" },
      "[DONE]",
    ]),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );

const flush = () => new Promise((r) => setTimeout(r, 10));

describe("MyHub helpers", () => {
  it("extractClientCookie accepts raw value, name=value and full Cookie header", () => {
    assert.equal(extractClientCookie("eyJabc.def.ghi"), "eyJabc.def.ghi");
    assert.equal(extractClientCookie("__client=eyJabc.def.ghi"), "eyJabc.def.ghi");
    assert.equal(
      extractClientCookie("__cf_bm=x; __client=eyJabc.def.ghi; __client_uat=1"),
      "eyJabc.def.ghi"
    );
    assert.equal(extractClientCookie("   "), "");
  });

  it("toModelKey maps OmniRoute ids to MyHub keys", () => {
    assert.equal(toModelKey("gpt-6-luna"), "GPT_6_LUNA");
    assert.equal(toModelKey("claude-opus-5.5"), "CLAUDE_OPUS_5_5");
    assert.equal(toModelKey("myhub/gpt-6-1-sol"), "GPT_6_1_SOL");
    assert.equal(toModelKey("perplexity-sonar"), "SONAR");
    assert.equal(toModelKey("GROK_4_FAST"), "GROK_4_FAST");
    assert.equal(toModelKey(""), "GPT_6_LUNA");
  });

  it("ksuid produces 27-char base62 ids", () => {
    const id = ksuid();
    assert.match(id, /^[0-9A-Za-z]{27}$/);
    assert.notEqual(id, ksuid());
  });

  it("buildMessageContent sends a lone user turn verbatim and labels multi-turn history", () => {
    assert.equal(buildMessageContent([{ role: "user", content: "oi" }]), "oi");
    const multi = buildMessageContent([
      { role: "system", content: "be brief" },
      { role: "user", content: "a" },
      { role: "assistant", content: [{ type: "text", text: "b" }] },
      { role: "user", content: "c" },
    ]);
    assert.equal(multi, "[Instructions]\nbe brief\n\n[User]\na\n\n[Assistant]\nb\n\n[User]\nc");
  });

  it("parseMyHubEvent understands the AI SDK stream events", () => {
    assert.deepEqual(parseMyHubEvent('data: {"type":"text-delta","delta":"x"}'), {
      kind: "text",
      text: "x",
    });
    assert.deepEqual(parseMyHubEvent('data: {"type":"error","errorText":"boom"}'), {
      kind: "error",
      message: "boom",
    });
    assert.deepEqual(parseMyHubEvent("data: [DONE]"), { kind: "done" });
    assert.deepEqual(parseMyHubEvent('data: {"type":"start-step"}'), { kind: "ignore" });
  });
});

describe("MyHubExecutor", () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => mod.__resetMyHubSessionCache());
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns 401 when the __client cookie is missing", async () => {
    const result = await new MyHubExecutor().execute({
      model: "gpt-6-luna",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: {},
      signal: null,
    });
    assert.equal(result.response.status, 401);
    const json = await result.response.json();
    assert.match(json.error.message, /__client/);
  });

  it("returns 401 when Clerk has no active session", async () => {
    installFetch(OK_STREAM, { sessions: [] });
    const result = await new MyHubExecutor().execute({
      model: "gpt-6-luna",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: "__client=fake" },
      signal: null,
    });
    assert.equal(result.response.status, 401);
  });

  it("mints a Clerk JWT and sends the MyHub chat payload (non-stream)", async () => {
    const calls = installFetch(OK_STREAM);
    const result = await new MyHubExecutor().execute({
      model: "claude-opus-5-5",
      body: { messages: [{ role: "user", content: "Responda apenas: ok" }] },
      stream: false,
      credentials: { apiKey: "__client=fake-client" },
      signal: null,
    });
    assert.equal(result.response.status, 200);
    const json = await result.response.json();
    assert.equal(json.choices[0].message.content, "ok");
    assert.equal(json.choices[0].message.reasoning_content, "thinking");
    assert.equal(json.model, "claude-opus-5-5");

    const clerk = calls.find((c) => c.url.includes("/v1/client/sessions/sess_1/tokens"));
    assert.ok(clerk, "token mint called");
    assert.equal(clerk.headers.cookie, "__client=fake-client");

    const chat = calls.find((c) => c.method === "POST" && c.url.includes("/api/chats/"));
    assert.ok(chat);
    assert.match(chat.url, /\/api\/chats\/[0-9A-Za-z]{27}$/);
    assert.equal(chat.headers.authorization, `Bearer ${SESSION_JWT}`);
    const sent = JSON.parse(chat.body!);
    assert.equal(sent.userId, "3Mp2eXkzrMMs1jaAU9FjrKXvcEp");
    assert.equal(sent.selectedModelKey, "CLAUDE_OPUS_5_5");
    assert.equal(sent.memoryEnabled, false);
    assert.deepEqual(sent.message.parts, [{ type: "text", text: "Responda apenas: ok" }]);
    assert.match(sent.message.id, /^[0-9A-Za-z]{27}$/);

    await flush();
    const del = calls.find((c) => c.method === "DELETE");
    assert.ok(del, "throwaway chat is deleted");
    assert.equal(del.url, chat.url);
  });

  it("reuses the cached JWT on the next request", async () => {
    const calls = installFetch(OK_STREAM);
    const exec = new MyHubExecutor();
    const req = {
      model: "gpt-6-luna",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: "fake-client-2", providerSpecificData: { keepHistory: true } },
      signal: null,
    };
    await exec.execute(req);
    await exec.execute(req);
    assert.equal(calls.filter((c) => c.url.includes("/tokens")).length, 1);
    assert.equal(calls.filter((c) => c.method === "DELETE").length, 0);
  });

  it("translates the stream into OpenAI chunks", async () => {
    installFetch(OK_STREAM);
    const result = await new MyHubExecutor().execute({
      model: "gpt-6-luna",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: true,
      credentials: { apiKey: "fake-client-3" },
      signal: null,
    });
    assert.equal(result.response.headers.get("Content-Type"), "text/event-stream");
    const text = await result.response.text();
    const payloads = text
      .split("\n\n")
      .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
      .map((l) => JSON.parse(l.slice(6)));
    const content = payloads.map((p) => p.choices[0].delta.content ?? "").join("");
    assert.equal(content, "ok");
    assert.ok(payloads.some((p) => p.choices[0].delta.reasoning_content === "thinking"));
    assert.equal(payloads.at(-1).choices[0].finish_reason, "stop");
    assert.ok(text.trimEnd().endsWith("data: [DONE]"));
  });

  it("surfaces credit errors in the stream as 429 (non-stream)", async () => {
    installFetch(
      () =>
        new Response(
          sse([{ type: "start" }, { type: "error", errorText: "Créditos insuficientes" }]),
          {
            status: 200,
          }
        )
    );
    const result = await new MyHubExecutor().execute({
      model: "gpt-6-luna",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: "fake-client-4" },
      signal: null,
    });
    assert.equal(result.response.status, 429);
  });

  it("maps 'Unsupported model' validation errors to a clear 400", async () => {
    installFetch(() =>
      Response.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: { errors: [{ path: "selectedModelKey", message: "Unsupported model" }] },
          },
        },
        { status: 400 }
      )
    );
    const result = await new MyHubExecutor().execute({
      model: "nope-model",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: "fake-client-5" },
      signal: null,
    });
    assert.equal(result.response.status, 400);
    const json = await result.response.json();
    assert.match(json.error.message, /does not support model/);
  });

  it("evicts the session on upstream 401", async () => {
    const calls = installFetch(() => new Response("{}", { status: 401 }));
    const exec = new MyHubExecutor();
    const req = {
      model: "gpt-6-luna",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: "fake-client-6" },
      signal: null,
    };
    assert.equal((await exec.execute(req)).response.status, 401);
    await exec.execute(req);
    assert.equal(calls.filter((c) => c.url.includes("/tokens")).length, 2);
  });

  it("testConnection reflects Clerk session state", async () => {
    installFetch(OK_STREAM);
    assert.equal(await new MyHubExecutor().testConnection({ apiKey: "fake-client-7" }), true);
    mod.__resetMyHubSessionCache();
    installFetch(OK_STREAM, { clientStatus: 401 });
    assert.equal(await new MyHubExecutor().testConnection({ apiKey: "fake-client-8" }), false);
    assert.equal(await new MyHubExecutor().testConnection({ apiKey: "" }), false);
  });
});
