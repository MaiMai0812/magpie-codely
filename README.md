# magpie-codely

把 [Codely（Unity 团结引擎）](https://codely.tuanjie.cn) 接入 Magpie 的 provider 插件。推理是标准 OpenAI Chat Completions；插件只补 Codely 的账号凭据、HMAC 签名、模型目录和积分卡。

## 三段鉴权

| 段 | 来源 | 用途 |
|---|---|---|
| `access_token` | 设备码登录拿到的 JWT | 平台读端点：`/auth/external/me`、`/api/model-status`、`/api/user/usage/summary`、换发 cli key |
| `cli_api_key` | `GET /api/api-token/cli-api-key` | 推理请求的 `Authorization: Bearer` |
| `X-Codely-Signature` | `HMAC(HMAC(secret, salt), cli_api_key)`，覆盖 pathname | 每次推理请求 |

签名值的格式是：

```
v1.<unix 秒>.<base64url(HMAC-SHA256(derivedKey, "v1\n<pathname>\n<ts>"))>
```

分隔符是 **LF**，不是 `|`、不是 `\r\n`。签名与 Bearer 必须来自**同一把** `cli_api_key`。

## 安装

从 GitHub 安装：

```powershell
magpie plugin add github:MaiMai0812/magpie-codely
magpie plugin autoupdate magpie-codely on
```

之后在 Providers 里会出现 **Codely (Unity)**，用插件自己的登录方式粘贴凭据；也可以直接把 DSH `codely.json` 的 `accounts[0].credential` 粘进去（`access_token` / `refresh_token` / `cli_api_key` 都在里面）。

## 登录

推荐粘贴 Codely 凭据 JSON：

```json
{
  "access_token": "eyJ...",
  "refresh_token": "eyJ...",
  "cli_api_key": "sk-...",
  "nickname": "HIBAYI",
  "expires_at": "2027-11-28T16:30:24.000Z"
}
```

也可以只粘 `access_token`：插件会调 `/auth/external/me` 验活，并自动换发 `cli_api_key`。

`access_token` 过期时插件用 `refresh_token` 调 `POST /auth/refresh`，再换发新的 `cli_api_key`。

## 模型

目录来自 `GET https://codely.tuanjie.cn/api/model-status`，取每条的 `modelGroup` 作为模型 id。远端读不到时用内置兜底表：

`codely-core`、`codely-basic`、`codely-flash`、`codely-air`、`codely-vl`、`DeepSeek-V4.1-Flash`、`GLM-5.3-FLASH`、`KIMI-K3`。

- 所有模型上下文窗口按网关实测上限 **1,048,568** 声明。
- `codely-core` / `codely-vl` 的思考档位只有 `low/high/max`；`codely-basic` / `codely-flash` / `codely-air` 是 `none/minimal/low/medium/high/xhigh/max`。
- 档位只有放在 `extra_body.reasoning_effort` 才生效；顶层 `reasoning_effort` 会被 LiteLLM 静默丢弃。
- 部分模型对某些团队无权（`team_model_access_denied`），目录里可能仍有条目；直接调用会如实报错。

## 账户卡

`auth.usage` 读 `GET /api/user/usage/summary`：

- `remaining_points` 是字符串；空串/非法值不当 0（读不到就是读不到）。
- `details[]` 逐桶展示（例如 `gift_credit` → 赠送积分），未知桶类型不编名字。

## 文件

```
magpie-codely/
  package.json
  index.mjs          # 插件入口：config / auth / provider
  lib/codely.mjs     # 凭据、签名、目录、余额、推理传输
  test-local.mjs     # 本地真凭据检查
  README.md
  LICENSE
```

## 本地检查

```powershell
cd "D:\IT\DSH工作区\反代\Fix\magpie-codely"
node test-local.mjs
```

覆盖：配置声明、目录、签名形状、文本 SSE、工具调用、额度卡。会真打 Codely 上游，消耗少量积分。

## 边界

- 签名只覆盖 pathname；查询串不参与签名。
- `x-litellm-session-id` 必须是 UUID 形态；插件每次请求生成/透传合法 UUID。
- 插件在 Magpie 里走 `fetch`；如果宿主另装了按 `-signature` 头名拦截的上下文压缩插件（DSH 的 billion-context），需要像 DSH lane 那样改用 `node:https`，本插件不绑定该环境。
- 没有把 DSH 的 `x-bili-plugin-bypass` 当作依赖；它在本链路无害，但 Magpie 不经过 bili 的 HTTP 代理入口。