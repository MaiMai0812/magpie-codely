// Codely（Unity 团结引擎）的账号凭据、签名、目录、余额与推理传输。
//
// 三段鉴权：
//   ① access_token（设备码登录 JWT）→ 平台读端点（目录/余额/换发）
//   ② cli_api_key（GET /api/api-token/cli-api-key）→ 推理 Bearer
//   ③ X-Codely-Signature = HMAC 链式签名，覆盖 pathname
import crypto from "node:crypto";

export const PROVIDER = "codely";
export const DISPLAY_NAME = "Codely (Unity)";
export const API = "https://codely.tuanjie.cn";
export const CHAT_BASE = "https://codely-litellm.tuanjie.cn/v1";
export const CHAT_PATH = "/chat/completions";
export const MODEL_STATUS_PATH = "/api/model-status";
export const CLI_KEY_PATH = "/api/api-token/cli-api-key";
export const USAGE_PATH = "/api/user/usage/summary";
export const ME_PATH = "/auth/external/me";
export const REFRESH_PATH = "/auth/refresh";

const UA = "codely-vscode/4.3.0";
const CLI_UA = "codely-cli/1.0.0-release.57 (win32; x64)";
const SIGNING_SECRET = Buffer.from("406f00f74768ba0cb0cd30f097ec6c2bdacb89c61a38b7dd140838bbd0e98018", "hex");
const SIGNING_SALT = "codely-signing-v1";
const CONTEXT_WINDOW = 1_048_568;
const TIMEOUT_MS = 30_000;

const ABILITIES = {
  "codely-basic": { image: true, efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  "codely-flash": { image: true, efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  "codely-air": { image: true, efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  "codely-core": { image: false, efforts: ["low", "high", "max"] },
  "codely-vl": { image: false, efforts: ["low", "high", "max"] },
};

export const FALLBACK_MODELS = [
  { id: "codely-core", name: "codely-core" },
  { id: "codely-basic", name: "codely-basic" },
  { id: "codely-flash", name: "codely-flash" },
  { id: "codely-air", name: "codely-air" },
  { id: "codely-vl", name: "codely-vl" },
  { id: "DeepSeek-V4.1-Flash", name: "DeepSeek-V4.1-Flash" },
  { id: "GLM-5.3-FLASH", name: "GLM-5.3-FLASH" },
  { id: "KIMI-K3", name: "KIMI-K3" },
];

const DETAIL_LABELS = { gift_credit: "赠送积分" };

export class CodelyError extends Error {
  constructor(message, status = 502, code = "") {
    super(message);
    this.name = "CodelyError";
    this.status = status;
    this.code = code;
  }
}

const parseJson = (v) => {
  if (typeof v !== "string" || !v.trim()) return undefined;
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
};

const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

const readPoints = (value) => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : undefined;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
};

// ---- credential -------------------------------------------------------------

export function parseCredential(raw) {
  let value = raw;
  if (typeof value === "string") value = parseJson(value) ?? value;
  // 兼容登录信封 {credential:{...}}（历史坏记录就是这一层）。
  for (let depth = 0; depth < 2 && isRecord(value); depth += 1) {
    if (typeof value.access_token === "string" && value.access_token) break;
    if (isRecord(value.credential)) value = value.credential;
    else if (typeof value.credential === "string") value = parseJson(value.credential) ?? value;
    else break;
  }
  if (!isRecord(value) || typeof value.access_token !== "string" || !value.access_token) return undefined;
  return {
    ...value,
    access_token: value.access_token,
    refresh_token: typeof value.refresh_token === "string" ? value.refresh_token : "",
    cli_api_key: typeof value.cli_api_key === "string" ? value.cli_api_key : "",
    nickname: typeof value.nickname === "string" ? value.nickname : "",
  };
}

export function authOf(auth) {
  if (!auth) return undefined;
  for (const candidate of [auth, auth.metadata, auth.credential]) {
    if (!candidate) continue;
    const parsed = parseCredential(candidate);
    if (parsed) return parsed;
  }
  // Magpie 的 api 方法可能只存了 key（纯 access token）。
  for (const token of [auth.key, auth.access, auth.access_token]) {
    if (typeof token === "string" && token.trim()) {
      return { access_token: token.trim(), refresh_token: "", cli_api_key: "", nickname: "" };
    }
  }
  return undefined;
}

export function expiresAtOf(credential) {
  const raw = credential?.expires_at;
  if (typeof raw === "number" && raw > 0) return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === "string" && raw.trim()) {
    const t = Date.parse(raw);
    if (Number.isFinite(t)) return t;
  }
  const token = credential?.access_token;
  if (typeof token === "string") {
    const parts = token.split(".");
    if (parts.length === 3) {
      try {
        const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        if (Number.isFinite(payload?.exp)) return payload.exp * 1000;
      } catch {}
    }
  }
  return 0;
}

// ---- signing ----------------------------------------------------------------

export function signatureHeader(cliApiKey, target, timestampMs = Date.now()) {
  const stage1 = crypto.createHmac("sha256", SIGNING_SECRET).update(SIGNING_SALT).digest();
  const stage2 = crypto.createHmac("sha256", stage1).update(String(cliApiKey)).digest();
  const ts = String(Math.floor(timestampMs / 1000));
  const msg = ["v1", new URL(String(target)).pathname, ts].join("\n");
  const sig = crypto.createHmac("sha256", stage2).update(msg).digest("base64url");
  return `v1.${ts}.${sig}`;
}

// ---- platform endpoints -----------------------------------------------------

async function jsonCall(url, init = {}, fetchImpl = fetch) {
  const res = await fetchImpl(url, { ...init, signal: init.signal ?? AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text().catch(() => "");
  return { res, text, body: parseJson(text) };
}

const platformHeaders = (accessToken, extra = {}) => ({
  accept: "application/json",
  "x-user-agent": UA,
  ...(typeof accessToken === "string" && accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
  ...extra,
});

export async function fetchMe(accessToken, fetchImpl = fetch) {
  const { res, text, body } = await jsonCall(`${API}${ME_PATH}`, { headers: platformHeaders(accessToken) }, fetchImpl);
  if (!res.ok) throw new CodelyError(`Codely me: HTTP ${res.status} ${text.slice(0, 300)}`, res.status);
  return body ?? {};
}

export async function fetchCliKey(accessToken, fetchImpl = fetch) {
  const { res, text, body } = await jsonCall(`${API}${CLI_KEY_PATH}`, { headers: platformHeaders(accessToken) }, fetchImpl);
  if (!res.ok) throw new CodelyError(`Codely cli key: HTTP ${res.status} ${text.slice(0, 300)}`, res.status);
  const key = body?.cli_api_key;
  if (typeof key !== "string" || !key) throw new CodelyError("Codely cli key: response has no cli_api_key", 502);
  return key;
}

export async function refreshTokens(refreshToken, fetchImpl = fetch) {
  const { res, text, body } = await jsonCall(
    `${API}${REFRESH_PATH}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "x-user-agent": UA },
      body: JSON.stringify({ refresh_token: refreshToken }),
    },
    fetchImpl,
  );
  if (!res.ok) throw new CodelyError(`Codely refresh: HTTP ${res.status} ${text.slice(0, 300)}`, res.status);
  const access = body?.access_token;
  if (typeof access !== "string" || !access) throw new CodelyError("Codely refresh: response has no access_token", 502);
  return { access_token: access, refresh_token: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : refreshToken };
}

// ---- catalog ----------------------------------------------------------------

export function withAbilities(model) {
  const ability = ABILITIES[model.id];
  return {
    id: model.id,
    name: model.name || model.id,
    image: ability?.image === true,
    efforts: ability?.efforts ? [...ability.efforts] : [],
    contextWindow: CONTEXT_WINDOW,
    status: typeof model.status === "string" ? model.status : "",
  };
}

export function decodeModels(body) {
  if (!isRecord(body) || !Array.isArray(body.models)) return [];
  const seen = new Set();
  const out = [];
  for (const item of body.models) {
    if (!isRecord(item) || typeof item.modelGroup !== "string" || !item.modelGroup.trim()) continue;
    const id = item.modelGroup.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(withAbilities({ id, status: item.status }));
  }
  return out;
}

export async function fetchModels(accessToken, fetchImpl = fetch) {
  const { res, body } = await jsonCall(`${API}${MODEL_STATUS_PATH}`, { headers: platformHeaders(accessToken) }, fetchImpl);
  if (!res.ok) return [];
  return decodeModels(body);
}

// ---- usage ------------------------------------------------------------------

export async function fetchUsage(accessToken, fetchImpl = fetch) {
  const { res, text, body } = await jsonCall(`${API}${USAGE_PATH}`, { headers: platformHeaders(accessToken) }, fetchImpl);
  if (!res.ok) throw new CodelyError(`Codely usage: HTTP ${res.status} ${text.slice(0, 300)}`, res.status);
  const details = Array.isArray(body?.details) ? body.details : [];
  const packages = [];
  let sum = 0;
  for (const detail of details) {
    if (!isRecord(detail)) continue;
    const remaining = readPoints(detail.remaining_points);
    if (remaining === undefined) continue;
    const type = typeof detail.type === "string" ? detail.type : "";
    packages.push({
      name: DETAIL_LABELS[type] ?? (type || "Codely 积分"),
      total: remaining,
      used: 0,
      remaining,
      unit: "credit",
      active: detail.exhausted !== true,
    });
    sum += remaining;
  }
  const top = readPoints(body?.remaining_points);
  const total = top ?? sum;
  if (top === undefined && packages.length === 0) throw new CodelyError("Codely usage: no readable points", 502);
  return {
    plan: "Codely",
    balance: `${total} credits`,
    windows: packages.map((p) => ({
      name: p.name,
      used: 0,
      display: `${p.remaining} credits`,
      remaining: p.remaining,
      limit: p.total,
      text: p.active === false,
      aside: true,
    })),
    extra: { codely: { isExhausted: body?.is_exhausted === true, details } },
  };
}

// ---- inference transport ----------------------------------------------------

const sessionUuid = (seed) => {
  if (typeof seed === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seed)) return seed;
  const bytes = crypto.createHash("sha256").update(String(seed ?? "")).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = bytes.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

async function bodyText(input, init) {
  if (typeof init?.body === "string") return init.body;
  if (init?.body instanceof Uint8Array) return new TextDecoder().decode(init.body);
  if (input instanceof Request) return input.clone().text();
  return "";
}

export function createCodelyFetch({ cliApiKey, log = () => {} }) {
  return async function codelyFetch(input, init = {}) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      return new Response(JSON.stringify({ error: { message: "Codely: bad URL", type: "transport_error" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })
    }
    if (!parsed.pathname.endsWith(CHAT_PATH)) {
      return new Response(JSON.stringify({ error: { message: `Codely: only ${CHAT_PATH} is served`, type: "not_found" } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      })
    }
    const headers = new Headers(init.headers)
    let body = await bodyText(input, init)
    let parsedBody = null
    try {
      parsedBody = body ? JSON.parse(body) : null
    } catch {}
    if (parsedBody && typeof parsedBody === "object") {
      // Codely/LiteLLM 只认 extra_body.reasoning_effort；顶层会被静默丢弃。
      if (parsedBody.reasoning_effort !== undefined) {
        parsedBody.extra_body = { ...(parsedBody.extra_body ?? {}), reasoning_effort: parsedBody.reasoning_effort }
        delete parsedBody.reasoning_effort
      }
      body = JSON.stringify(parsedBody)
    }
    headers.set("content-type", "application/json")
    headers.set("accept", "text/event-stream")
    headers.set("authorization", `Bearer ${cliApiKey}`)
    headers.set("user-agent", CLI_UA)
    headers.set("x-codely-signature", signatureHeader(cliApiKey, url))
    headers.set("x-litellm-session-id", sessionUuid(init.headers?.get?.("x-magpie-session") ?? crypto.randomUUID()))
    headers.set("x-bili-plugin-bypass", "1")
    headers.delete("content-length")
    headers.delete("host")
    try {
      return await fetch(parsed.toString(), { ...init, method: init.method ?? "POST", headers, body })
    } catch (error) {
      await log("error", `codely: ${error?.message ?? error}`)
      return new Response(JSON.stringify({ error: { message: String(error?.message ?? error), type: "transport_error" } }), {
        status: 502,
        headers: { "content-type": "application/json" },
      })
    }
  }
}