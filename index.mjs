// Codely (Unity) 接入 Magpie 的 provider 插件。
// 推理是标准 OpenAI Chat Completions；本插件只补 Codely 的三段鉴权与目录/余额。
import {
  API,
  CHAT_BASE,
  CHAT_PATH,
  CodelyError,
  PROVIDER,
  authOf,
  createCodelyFetch,
  decodeModels,
  expiresAtOf,
  fetchCliKey,
  fetchMe,
  fetchModels,
  fetchUsage,
  refreshTokens,
  withAbilities,
  FALLBACK_MODELS,
  parseCredential,
} from "./lib/codely.mjs"

const NAME = "Codely (Unity)"
const NPM = "@ai-sdk/openai-compatible"
const DEFAULT_MODELS = FALLBACK_MODELS.map(withAbilities)

function configModel(m) {
  return {
    name: m.name ?? m.id,
    limit: { context: m.contextWindow ?? 0, output: 0 },
    tool_call: true,
    attachment: m.image === true,
    reasoning: Array.isArray(m.efforts) && m.efforts.length > 0,
  }
}

function runtimeModel(m) {
  return {
    id: m.id,
    providerID: PROVIDER,
    name: m.name || m.id,
    api: { id: m.id, url: CHAT_BASE, npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.contextWindow ?? 0, output: 0 },
    capabilities: {
      temperature: true,
      reasoning: Array.isArray(m.efforts) && m.efforts.length > 0,
      attachment: m.image === true,
      toolcall: true,
      input: { text: true, image: m.image === true, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: {},
    free: false,
  }
}

const isTokenExpiring = (credential) => {
  const at = expiresAtOf(credential)
  return at > 0 && at - Date.now() < 10 * 60_000
}

export const CodelyPlugin = async ({ client } = {}, options = {}) => {
  const log = async (level, message) => {
    try {
      await client?.app?.log?.({ body: { service: PROVIDER, level, message } })
    } catch {}
  }

  // 续期 access_token 并换发新的 cli_api_key；返回可直接用的一对。
  const renew = async (credential, fetchImpl = fetch) => {
    if (!credential?.refresh_token) throw new CodelyError("Codely: access token expired and there is no refresh token", 401);
    const next = await refreshTokens(credential.refresh_token, fetchImpl)
    const cli = await fetchCliKey(next.access_token, fetchImpl)
    const updated = { ...credential, ...next, cli_api_key: cli }
    try {
      await client?.auth?.set?.({
        path: { id: PROVIDER },
        body: {
          type: "api",
          access_token: next.access_token,
          refresh_token: next.refresh_token,
          cli_api_key: cli,
          nickname: credential.nickname ?? "",
          expires_at: new Date(expiresAtOf(next)).toISOString(),
          metadata: {
            access_token: next.access_token,
            refresh_token: next.refresh_token,
            cli_api_key: cli,
            nickname: credential.nickname ?? "",
            expires_at: new Date(expiresAtOf(next)).toISOString(),
          },
        },
      })
    } catch {}
    return updated
  }

  // 拿到一个可用的 cli_api_key：先用凭据里的；401 时续期一次再换发。
  const ensureCliKey = async (credential, fetchImpl = fetch) => {
    if (credential.cli_api_key) return credential.cli_api_key
    try {
      return await fetchCliKey(credential.access_token, fetchImpl)
    } catch (error) {
      if (error?.status !== 401 && error?.status !== 403) throw error
      const renewed = await renew(credential, fetchImpl)
      return renewed.cli_api_key
    }
  }

  const usage = async (getAuth) => {
    let credential = authOf(await getAuth())
    if (!credential) return { windows: [], error: "not signed in" }
    try {
      if (isTokenExpiring(credential)) credential = await renew(credential)
      return await fetchUsage(credential.access_token)
    } catch (error) {
      return { windows: [], error: error?.message ?? String(error) }
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      cfg.provider[PROVIDER] = {
        name: NAME,
        npm: NPM,
        api: CHAT_BASE,
        ...was,
        models: {
          ...Object.fromEntries(DEFAULT_MODELS.map((m) => [m.id, configModel(m)])),
          ...(was.models ?? {}),
        },
      }
    },

    auth: {
      provider: PROVIDER,
      usage,

      methods: [
        {
          type: "api",
          label: "Codely credential (access_token + refresh_token, or the whole DSH codely.json credential)",
          prompts: [
            {
              type: "password",
              key: "credential",
              message: "Paste the Codely credential JSON (access_token / refresh_token / cli_api_key), or just the access_token",
              placeholder: "eyJhbGciOiJIUzI1NiIs...",
              validate: (v) => (String(v ?? "").trim() ? undefined : "credential is required"),
            },
          ],
          async authorize(inputs) {
            const rawValue = String(inputs?.credential ?? "").trim()
            const parsed = parseCredential(rawValue) ?? authOf({ key: rawValue })
            if (!parsed) return { type: "failed", error: "could not read an access_token from that value" }
            let me
            let cli
            try {
              me = await fetchMe(parsed.access_token)
              cli = parsed.cli_api_key || (await fetchCliKey(parsed.access_token))
            } catch (e) {
              return { type: "failed", error: e?.message ?? String(e) }
            }
            const userId = me?.id ?? me?.account_id ?? parsed.user_id
            const username = String(me?.username ?? me?.full_name ?? parsed.nickname ?? "").trim()
            const expiresAt = expiresAtOf(parsed)
            const stored = {
              access_token: parsed.access_token,
              refresh_token: parsed.refresh_token,
              cli_api_key: cli,
              nickname: username,
              user_id: userId,
              ...(expiresAt > 0 ? { expires_at: new Date(expiresAt).toISOString() } : {}),
            }
            return {
              type: "success",
              key: parsed.access_token,
              access_token: parsed.access_token,
              refresh_token: parsed.refresh_token,
              cli_api_key: cli,
              accountId: `codely-${userId ?? username ?? "account"}`,
              username,
              source: "codely",
              metadata: stored,
            }
          },
        },
      ],

      async refresh(auth) {
        const credential = authOf(auth)
        if (!credential?.refresh_token) return undefined
        const next = await refreshTokens(credential.refresh_token)
        const cli = await fetchCliKey(next.access_token)
        return {
          access_token: next.access_token,
          refresh_token: next.refresh_token,
          cli_api_key: cli,
          expires_at: new Date(expiresAtOf(next)).toISOString(),
        }
      },

      async loader(getAuth) {
        let credential = authOf(await getAuth())
        if (!credential) return {}
        if (isTokenExpiring(credential)) {
          try {
            credential = await renew(credential)
          } catch (e) {
            await log("warn", `codely: token renewal failed (${e?.message ?? e})`)
          }
        }
        let cli
        try {
          cli = await ensureCliKey(credential)
        } catch (e) {
          await log("error", `codely: no cli_api_key (${e?.message ?? e})`)
          return {}
        }
        return {
          baseURL: CHAT_BASE,
          apiKey: cli,
          fetch: createCodelyFetch({ cliApiKey: cli, log }),
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, context = {}) {
        const have = provider?.models ?? {}
        const credential = authOf(context?.auth)
        // 目录是公开运行状态页；带 access_token 更稳，空 token 也要能读。
        let rows = []
        try {
          rows = await fetchModels(credential?.access_token ?? "")
        } catch {}
        if (!rows.length) return have
        return Object.fromEntries(rows.map((m) => [m.id, runtimeModel(m)]))
      },
    },
  }
}

export const _internal = { DEFAULT_MODELS, decodeModels, runtimeModel, configModel, CHAT_BASE, CHAT_PATH, API }

export default { id: PROVIDER, server: CodelyPlugin }