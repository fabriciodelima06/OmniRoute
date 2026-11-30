/**
 * MyHUB.IA (myhub.ia.br) web-subscription executor.
 *
 * Auth: MyHub signs users in with Clerk (`clerk.myhub.ia.br`). The session JWT
 * it sends as `Authorization: Bearer` lives only 60 seconds, so — like
 * adapta-web — we keep the durable `__client` cookie and mint a fresh session
 * JWT through the Clerk Frontend API:
 *   GET  /v1/client                         → active session id
 *   POST /v1/client/sessions/{sid}/tokens   → { jwt }
 *
 * Chat: `POST https://myhub.ia.br/api/chats/{chatId}` with
 *   { userId, message: { id, role, parts }, selectedModelKey, memoryEnabled, timezone }
 * where `userId` is the `externalId` claim of the session JWT and both ids are
 * KSUIDs (27-char base62 — the upstream rejects UUIDs with VALIDATION_ERROR).
 * The response is a Vercel AI SDK UI-message SSE stream
 * (`text-delta`, `reasoning-delta`, `error`, `finish`, `[DONE]`).
 *
 * Every request opens a brand-new chat with the flattened conversation (same
 * approach as inner-ai) and deletes it afterwards (best effort) so the user's
 * MyHub history does not fill up with proxy traffic.
 */
import { createHash } from "node:crypto";
import { BaseExecutor, type ExecuteInput } from "./base.ts";
import { prepareToolMessages, buildToolAwareResult } from "../translator/webTools.ts";
import { sanitizeErrorMessage } from "../utils/error.ts";

const MYHUB_APP_URL = "https://myhub.ia.br";
const MYHUB_CLERK_URL = "https://clerk.myhub.ia.br";
const MYHUB_CHATS_URL = `${MYHUB_APP_URL}/api/chats`;
const CLERK_JS_VERSION = "5";

const MYHUB_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

const DEFAULT_MODEL_KEY = "GPT_6_LUNA";
const DEFAULT_TIMEZONE = "America/Sao_Paulo";

/** OmniRoute model ids whose MyHub key is not the plain upper-snake form. */
const MODEL_KEY_OVERRIDES: Record<string, string> = {
  "perplexity-sonar": "SONAR",
  "alibaba-qwen-3-7-plus": "QWEN_3_7_PLUS",
  "alibaba-qwen-3-8-max": "QWEN_3_8_MAX",
};

// ── Session cache ─────────────────────────────────────────────────────────────

interface CachedSession {
  sessionId: string;
  jwt: string;
  userId: string;
  jwtExpiresAt: number; // unix ms
}

const CACHE_MAX_ENTRIES = 200;
const JWT_EXPIRY_BUFFER_MS = 10_000;
const sessionCache = new Map<string, CachedSession>();

// Keyed by sha256(__client) — a prefix slice collides across Clerk JWTs, which
// all share the same header bytes. This is a process-local cache key, not
// password storage (same rationale as inner-ai's tokenCacheKey).
function cacheKey(clientCookie: string): string {
  return createHash("sha256").update(clientCookie).digest("hex");
}

function cacheSet(key: string, value: CachedSession): void {
  if (sessionCache.has(key)) sessionCache.delete(key);
  sessionCache.set(key, value);
  while (sessionCache.size > CACHE_MAX_ENTRIES) {
    const oldest = sessionCache.keys().next().value;
    if (oldest === undefined) break;
    sessionCache.delete(oldest);
  }
}

/** Test hook — clears the in-memory session cache. */
export function __resetMyHubSessionCache(): void {
  sessionCache.clear();
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Accepts the raw `__client` value, `__client=<value>`, or a full Cookie header. */
export function extractClientCookie(rawApiKey: string): string {
  const trimmed = String(rawApiKey ?? "").trim();
  if (!trimmed) return "";
  const match = trimmed.match(/(?:^|;\s*)__client=([^;\s]+)/);
  if (match) return match[1].trim();
  const eqIdx = trimmed.indexOf("=");
  if (eqIdx > 0 && !trimmed.startsWith("eyJ") && !trimmed.includes(";")) {
    return trimmed.slice(eqIdx + 1).trim();
  }
  return trimmed;
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(atob(padded)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Map an OmniRoute model id (e.g. `gpt-6-luna`, `claude-opus-5.5`) to a MyHub key. */
export function toModelKey(model: string): string {
  const raw = String(model ?? "").trim();
  if (!raw) return DEFAULT_MODEL_KEY;
  const id = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  const lower = id.toLowerCase();
  if (MODEL_KEY_OVERRIDES[lower]) return MODEL_KEY_OVERRIDES[lower];
  return id
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const KSUID_EPOCH = 1_400_000_000;

/** KSUID: 4-byte timestamp (custom epoch) + 16 random bytes, base62, 27 chars. */
export function ksuid(): string {
  const bytes = new Uint8Array(20);
  const ts = Math.max(0, Math.floor(Date.now() / 1000) - KSUID_EPOCH);
  bytes[0] = (ts >>> 24) & 0xff;
  bytes[1] = (ts >>> 16) & 0xff;
  bytes[2] = (ts >>> 8) & 0xff;
  bytes[3] = ts & 0xff;
  crypto.getRandomValues(bytes.subarray(4));
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = BASE62[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out.padStart(27, "0");
}

function errorResult(status: number, message: string, body: unknown, url = MYHUB_CHATS_URL) {
  return {
    response: new Response(
      JSON.stringify({
        error: {
          message: sanitizeErrorMessage(message),
          type: status === 429 ? "rate_limit_error" : "upstream_error",
          code: `HTTP_${status}`,
        },
      }),
      { status, headers: { "Content-Type": "application/json" } }
    ),
    url,
    headers: {} as Record<string, string>,
    transformedBody: body,
  };
}

class MyHubAuthError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "MyHubAuthError";
  }
}

// ── Clerk auth flow ───────────────────────────────────────────────────────────

function clerkHeaders(clientCookie: string): Record<string, string> {
  return {
    Cookie: `__client=${clientCookie}`,
    "User-Agent": MYHUB_USER_AGENT,
    Origin: MYHUB_APP_URL,
    Referer: `${MYHUB_APP_URL}/`,
  };
}

async function fetchActiveSessionId(
  clientCookie: string,
  signal?: AbortSignal | null
): Promise<string> {
  const resp = await fetch(`${MYHUB_CLERK_URL}/v1/client?_clerk_js_version=${CLERK_JS_VERSION}`, {
    headers: clerkHeaders(clientCookie),
    signal: signal ?? undefined,
  });
  if (resp.status === 401 || resp.status === 403) {
    throw new MyHubAuthError(401, "MyHub __client cookie rejected — re-paste it from DevTools");
  }
  if (!resp.ok) {
    throw new MyHubAuthError(502, `MyHub Clerk /v1/client returned HTTP ${resp.status}`);
  }
  const body = (await resp.json().catch(() => null)) as {
    response?: {
      last_active_session_id?: string | null;
      sessions?: Array<{ id?: string; status?: string }>;
    };
  } | null;
  const sessions = body?.response?.sessions ?? [];
  const lastActive = body?.response?.last_active_session_id;
  const active =
    sessions.find((s) => s.id === lastActive && s.status === "active") ??
    sessions.find((s) => s.status === "active");
  if (!active?.id) {
    throw new MyHubAuthError(
      401,
      "No active MyHub session — log in at myhub.ia.br and re-paste the __client cookie"
    );
  }
  return active.id;
}

async function mintSessionJwt(
  clientCookie: string,
  sessionId: string,
  signal?: AbortSignal | null
): Promise<string> {
  const resp = await fetch(
    `${MYHUB_CLERK_URL}/v1/client/sessions/${encodeURIComponent(sessionId)}/tokens?_clerk_js_version=${CLERK_JS_VERSION}`,
    {
      method: "POST",
      headers: {
        ...clerkHeaders(clientCookie),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      signal: signal ?? undefined,
    }
  );
  if (resp.status === 401 || resp.status === 403 || resp.status === 404) {
    throw new MyHubAuthError(401, "MyHub session expired — re-paste the __client cookie");
  }
  if (!resp.ok) {
    throw new MyHubAuthError(502, `MyHub Clerk token mint returned HTTP ${resp.status}`);
  }
  const body = (await resp.json().catch(() => null)) as { jwt?: unknown } | null;
  const jwt = body?.jwt;
  if (typeof jwt !== "string" || !jwt.startsWith("eyJ")) {
    throw new MyHubAuthError(502, "MyHub Clerk token mint did not return a JWT");
  }
  return jwt;
}

/** Returns a valid session (JWT + MyHub user id), minting a new JWT when needed. */
export async function getMyHubSession(
  clientCookie: string,
  signal?: AbortSignal | null
): Promise<CachedSession> {
  const key = cacheKey(clientCookie);
  const cached = sessionCache.get(key);
  if (cached && Date.now() < cached.jwtExpiresAt - JWT_EXPIRY_BUFFER_MS) return cached;

  let sessionId = cached?.sessionId ?? "";
  let jwt: string;
  try {
    if (!sessionId) sessionId = await fetchActiveSessionId(clientCookie, signal);
    jwt = await mintSessionJwt(clientCookie, sessionId, signal);
  } catch (err) {
    // A cached session id may have been revoked — retry once from /v1/client.
    if (!cached?.sessionId || !(err instanceof MyHubAuthError) || err.status !== 401) throw err;
    sessionId = await fetchActiveSessionId(clientCookie, signal);
    jwt = await mintSessionJwt(clientCookie, sessionId, signal);
  }

  const payload = decodeJwtPayload(jwt);
  const userId = String(payload?.externalId ?? payload?.external_id ?? "").trim();
  if (!userId) {
    throw new MyHubAuthError(502, "MyHub session token has no externalId claim");
  }
  const expMs = typeof payload?.exp === "number" ? payload.exp * 1000 : Date.now() + 55_000;
  const session: CachedSession = { sessionId, jwt, userId, jwtExpiresAt: expMs };
  cacheSet(key, session);
  return session;
}

// ── Message building ──────────────────────────────────────────────────────────

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return (content as Array<Record<string, unknown>>)
      .filter((c) => c?.type === "text" || c?.type === "input_text")
      .map((c) => String(c.text ?? ""))
      .join("");
  }
  return "";
}

/** Flatten an OpenAI messages array into the single user message MyHub accepts. */
export function buildMessageContent(messages: Array<Record<string, unknown>>): string {
  const turns = messages.filter((m) => extractText(m.content).trim());
  const nonSystem = turns.filter((m) => m.role !== "system" && m.role !== "developer");
  // Single user turn (+ optional system prompt) → send the text without labels.
  const singleTurn = nonSystem.length === 1 && nonSystem[0].role === "user";

  const parts: string[] = [];
  for (const msg of turns) {
    const text = extractText(msg.content);
    if (msg.role === "system" || msg.role === "developer") {
      parts.push(`[Instructions]\n${text}`);
    } else if (msg.role === "assistant") {
      parts.push(`[Assistant]\n${text}`);
    } else if (msg.role === "tool") {
      parts.push(`[Tool result]\n${text}`);
    } else {
      parts.push(singleTurn ? text : `[User]\n${text}`);
    }
  }
  return parts.join("\n\n");
}

// ── SSE parsing ───────────────────────────────────────────────────────────────

type MyHubEvent =
  | { kind: "text"; text: string }
  | { kind: "reasoning"; text: string }
  | { kind: "error"; message: string }
  | { kind: "finish"; reason: string }
  | { kind: "done" }
  | { kind: "ignore" };

export function parseMyHubEvent(line: string): MyHubEvent {
  if (!line.startsWith("data:")) return { kind: "ignore" };
  const payload = line.slice(5).trim();
  if (!payload) return { kind: "ignore" };
  if (payload === "[DONE]") return { kind: "done" };
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return { kind: "ignore" };
  }
  switch (ev.type) {
    case "text-delta":
      return typeof ev.delta === "string" && ev.delta
        ? { kind: "text", text: ev.delta }
        : { kind: "ignore" };
    case "reasoning-delta":
      return typeof ev.delta === "string" && ev.delta
        ? { kind: "reasoning", text: ev.delta }
        : { kind: "ignore" };
    case "error":
      return {
        kind: "error",
        message: String(ev.errorText ?? ev.message ?? "MyHub upstream error"),
      };
    case "finish":
      return { kind: "finish", reason: String(ev.finishReason ?? "stop") };
    default:
      return { kind: "ignore" };
  }
}

/** Upstream stream errors about credits / limits become 429s. */
function classifyStreamError(message: string): { status: number; message: string } {
  if (/cr[eé]dit|limit|quota|saldo|rate/i.test(message)) {
    return { status: 429, message: `MyHub: ${message}` };
  }
  return { status: 502, message: `MyHub upstream error: ${message}` };
}

function mapFinishReason(reason: string): string {
  if (reason === "length") return "length";
  if (reason === "content-filter") return "content_filter";
  return "stop";
}

function transformMyHubSSE(
  upstream: ReadableStream<Uint8Array>,
  model: string,
  onDone: () => void
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const id = `chatcmpl-myhub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const created = Math.floor(Date.now() / 1000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let buffer = "";
      let roleEmitted = false;
      let finishReason = "stop";
      let closed = false;

      const emit = (obj: unknown) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
        emit({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        });
      const ensureRole = () => {
        if (!roleEmitted) {
          roleEmitted = true;
          chunk({ role: "assistant", content: "" });
        }
      };
      const finish = () => {
        if (closed) return;
        closed = true;
        ensureRole();
        chunk({}, finishReason);
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
        onDone();
      };
      const fail = (message: string) => {
        if (closed) return;
        closed = true;
        const { message: msg } = classifyStreamError(message);
        emit({ error: { message: sanitizeErrorMessage(msg), type: "upstream_error" } });
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
        onDone();
      };

      reader = upstream.getReader();
      try {
        while (!closed) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const ev = parseMyHubEvent(line.trim());
            if (ev.kind === "text") {
              ensureRole();
              chunk({ content: ev.text });
            } else if (ev.kind === "reasoning") {
              ensureRole();
              chunk({ reasoning_content: ev.text });
            } else if (ev.kind === "finish") {
              finishReason = mapFinishReason(ev.reason);
            } else if (ev.kind === "error") {
              fail(ev.message);
              break;
            } else if (ev.kind === "done") {
              finish();
              break;
            }
          }
        }
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err || "Stream error"));
        return;
      }
      finish();
    },
    cancel(reason) {
      void reader?.cancel(reason).catch(() => undefined);
      onDone();
    },
  });
}

async function collectMyHubContent(
  upstream: ReadableStream<Uint8Array>
): Promise<{ content: string; reasoning: string; finishReason: string }> {
  const decoder = new TextDecoder();
  const reader = upstream.getReader();
  let buffer = "";
  let content = "";
  let reasoning = "";
  let finishReason = "stop";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const ev = parseMyHubEvent(line.trim());
        if (ev.kind === "text") content += ev.text;
        else if (ev.kind === "reasoning") reasoning += ev.text;
        else if (ev.kind === "finish") finishReason = mapFinishReason(ev.reason);
        else if (ev.kind === "error") throw new MyHubStreamError(ev.message);
        else if (ev.kind === "done") return { content, reasoning, finishReason };
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { content, reasoning, finishReason };
}

class MyHubStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MyHubStreamError";
  }
}

// ── Executor ──────────────────────────────────────────────────────────────────

export class MyHubExecutor extends BaseExecutor {
  constructor() {
    super("myhub", { id: "myhub", baseUrl: MYHUB_CHATS_URL });
  }

  async testConnection(credentials: Record<string, unknown>, signal?: AbortSignal) {
    try {
      const clientCookie = extractClientCookie(String(credentials?.apiKey ?? ""));
      if (!clientCookie) return false;
      await getMyHubSession(clientCookie, signal);
      return true;
    } catch {
      return false;
    }
  }

  /** Best-effort removal of the throwaway chat created for this request. */
  private deleteChat(clientCookie: string, chatId: string, log?: ExecuteInput["log"]): void {
    void (async () => {
      try {
        const session = await getMyHubSession(clientCookie);
        await fetch(`${MYHUB_CHATS_URL}/${chatId}`, {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${session.jwt}`,
            "User-Agent": MYHUB_USER_AGENT,
            Origin: MYHUB_APP_URL,
            Referer: `${MYHUB_APP_URL}/chat`,
          },
        });
      } catch (err) {
        log?.debug?.(
          "MYHUB",
          `Chat cleanup failed: ${sanitizeErrorMessage(err instanceof Error ? err.message : String(err))}`
        );
      }
    })();
  }

  async execute(input: ExecuteInput) {
    const { body, credentials, signal, log, stream: wantStream } = input;
    const bodyObj = (body || {}) as Record<string, unknown>;

    const clientCookie = extractClientCookie(String(credentials?.apiKey ?? ""));
    if (!clientCookie) {
      return errorResult(
        401,
        "Missing MyHub credentials — paste the __client cookie from clerk.myhub.ia.br (DevTools → Application → Cookies)",
        body
      );
    }

    // 1. Session JWT (60s) via Clerk
    let session: CachedSession;
    try {
      session = await getMyHubSession(clientCookie, signal);
    } catch (err) {
      sessionCache.delete(cacheKey(clientCookie));
      const status = err instanceof MyHubAuthError ? err.status : 502;
      const message = err instanceof Error ? err.message : "MyHub authentication failed";
      log?.warn?.("MYHUB", `Auth failed: ${sanitizeErrorMessage(message)}`);
      return errorResult(status, message, body);
    }

    // 2. Build the upstream request
    const requestedModel = String(input.model || bodyObj.model || "").trim();
    const modelKey = toModelKey(requestedModel);
    const rawMessages = Array.isArray(bodyObj.messages) ? bodyObj.messages : [];
    const { hasTools, requestedTools, effectiveMessages } = prepareToolMessages(
      bodyObj,
      rawMessages
    );
    const text = buildMessageContent(effectiveMessages as Array<Record<string, unknown>>);
    if (!text.trim()) {
      return errorResult(400, "No message content to send", body);
    }

    const chatId = ksuid();
    const chatUrl = `${MYHUB_CHATS_URL}/${chatId}`;
    const providerData = (credentials?.providerSpecificData ?? {}) as Record<string, unknown>;
    const timezone =
      typeof providerData.timezone === "string" && providerData.timezone
        ? providerData.timezone
        : DEFAULT_TIMEZONE;
    const keepHistory = providerData.keepHistory === true;

    const myhubBody = {
      userId: session.userId,
      message: { id: ksuid(), role: "user", parts: [{ type: "text", text }] },
      selectedModelKey: modelKey,
      memoryEnabled: false,
      timezone,
    };

    const reqHeaders: Record<string, string> = {
      Authorization: `Bearer ${session.jwt}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "x-chat-attempt-id": ksuid(),
      "User-Agent": MYHUB_USER_AGENT,
      Origin: MYHUB_APP_URL,
      Referer: `${MYHUB_APP_URL}/chat`,
    };

    log?.info?.("MYHUB", `POST /api/chats/{id} | model=${requestedModel} key=${modelKey}`);

    // 3. Fire request
    let upstream: Response;
    try {
      upstream = await fetch(chatUrl, {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify(myhubBody),
        signal: signal ?? undefined,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Request failed";
      return errorResult(502, `MyHub request failed: ${message}`, myhubBody, chatUrl);
    }

    const cleanup = keepHistory
      ? () => undefined
      : () => this.deleteChat(clientCookie, chatId, log);

    if (upstream.status === 401 || upstream.status === 403) {
      sessionCache.delete(cacheKey(clientCookie));
      return errorResult(
        upstream.status,
        "MyHub authentication failed — re-paste the __client cookie",
        myhubBody,
        chatUrl
      );
    }

    if (!upstream.ok) {
      const errText = await upstream.text().catch(() => "");
      let status = upstream.status;
      let message = `MyHub returned HTTP ${upstream.status}`;
      if (/unsupported model/i.test(errText)) {
        status = 400;
        message = `MyHub does not support model "${requestedModel}" (key ${modelKey})`;
      } else if (upstream.status === 402 || /cr[eé]dit/i.test(errText)) {
        status = 429;
        message = "MyHub: not enough credits";
      } else if (upstream.status === 429) {
        message = "MyHub rate limit reached — try again later";
      }
      return errorResult(status, message, myhubBody, chatUrl);
    }

    if (!upstream.body) {
      cleanup();
      return errorResult(502, "MyHub returned an empty response", myhubBody, chatUrl);
    }

    // 4. Stream
    if (wantStream !== false) {
      let cleaned = false;
      return {
        response: new Response(
          transformMyHubSSE(upstream.body, requestedModel || modelKey, () => {
            if (cleaned) return;
            cleaned = true;
            cleanup();
          }),
          {
            headers: {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            },
          }
        ),
        url: chatUrl,
        headers: reqHeaders,
        transformedBody: myhubBody,
      };
    }

    // 5. Non-streaming
    let collected: { content: string; reasoning: string; finishReason: string };
    try {
      collected = await collectMyHubContent(upstream.body);
    } catch (err) {
      cleanup();
      if (err instanceof MyHubStreamError) {
        const { status, message } = classifyStreamError(err.message);
        return errorResult(status, message, myhubBody, chatUrl);
      }
      const message = err instanceof Error ? err.message : "Stream error";
      return errorResult(502, `MyHub stream failed: ${message}`, myhubBody, chatUrl);
    }
    cleanup();

    const completionId = `chatcmpl-myhub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const created = Math.floor(Date.now() / 1000);
    const resolvedModel = requestedModel || modelKey;
    const json = (message: Record<string, unknown>, finishReason: string) =>
      new Response(
        JSON.stringify({
          id: completionId,
          object: "chat.completion",
          created,
          model: resolvedModel,
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );

    let content = collected.content;
    if (hasTools) {
      const {
        content: cleanedContent,
        toolCalls,
        finishReason,
      } = buildToolAwareResult(content, requestedTools, "myhub");
      if (toolCalls) {
        return {
          response: json({ role: "assistant", content: null, tool_calls: toolCalls }, finishReason),
          url: chatUrl,
          headers: reqHeaders,
          transformedBody: myhubBody,
        };
      }
      content = cleanedContent;
    }

    const message: Record<string, unknown> = { role: "assistant", content };
    if (collected.reasoning) message.reasoning_content = collected.reasoning;
    return {
      response: json(message, collected.finishReason),
      url: chatUrl,
      headers: reqHeaders,
      transformedBody: myhubBody,
    };
  }
}
