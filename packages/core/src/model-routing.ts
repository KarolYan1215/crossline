/**
 * Routing rules shared by the account's own Codex route (`packages/codex/src/model-policy.ts`) and the provider route (the developer's
 * model, `sponsor.ts`, and a person's own provider), so one rule holds on both.
 */

/**
 * Skills whose tier is set relative to another Skill's: exactly one tier below it, on every route (the owner, 2026-11-30: 「小帮手比访谈低一个
 * 档位」). On the Codex route that is the tier table's next tier down; on the developer's model it is the next cheaper candidate
 * (`sponsorModelForSkill`), since the Codex tiers too are ordered by price.
 */
export const ONE_TIER_BELOW: Readonly<Record<string, string>> = { "crossline-concierge": "crossline-onboarding" };

/**
 * Endpoints whose Chat Completions take `response_format: {type: "json_schema", …}` and enforce the schema, by host, with the models that
 * do where it is per model (`"*"`: every model the host serves). Read from each provider's own documentation on 2026-11-30; the research
 * table with links and prices is docs/model-providers.md §3.8. Left out on purpose: DeepSeek's own API, Zhipu and MiniMax (JSON mode
 * only, or no `response_format`), Volcengine Ark (beta, its docs say the output may still be wrong) and OpenRouter (per endpoint).
 */
const STRICT_SCHEMA_HOSTS: ReadonlyArray<{ host: string; models: "*" | readonly string[] }> = [
  // 「Structured Outputs 可以确保模型始终生成符合你提供的 JSON Schema 的响应」, for 「目前线上提供的大语言类模型」.
  { host: "api.siliconflow.cn", models: "*" },
  { host: "api.siliconflow.com", models: "*" },
  { host: "api.openai.com", models: "*" },
  // The OpenAI SDK compatibility layer accepts only `json_schema` with `strict: true`; `json_object` is answered 400.
  { host: "api.anthropic.com", models: "*" },
  { host: "dashscope.aliyuncs.com", models: ["qwen3.7-flash", "qwen3.8-flash", "qwen3.7-plus", "qwen3.7-max", "qwen3.8-max", "qwen4-max", "deepseek-v4.1-flash", "deepseek-v4-pro"] },
  { host: "api.moonshot.cn", models: ["kimi-k3", "kimi-k3.1-pro"] }
];

/** Whether this endpoint enforces a JSON schema for this model (a thinking suffix, `@think:…`, is not part of the name). */
export function strictSchemaModel(baseUrl: string, model: string): boolean {
  let host: string;
  try { host = new URL(baseUrl).hostname.toLowerCase(); } catch { return false; }
  const name = model.replace(/@think:.*$/, "");
  return STRICT_SCHEMA_HOSTS.some((entry) => entry.host === host && (entry.models === "*" || entry.models.includes(name)));
}

/**
 * How much more a run may cost on a model that enforces the schema before the cheaper JSON-mode one is kept (the owner, 2026-11-30:
 * 「是否只用支持严格格式的服务商？调研，贵太多就不用」): at most twice the expected cost per run of the model the Skill would otherwise use.
 * Twice, because a JSON-mode run that needs a repair already costs about two runs (`skillYuanPerRun`).
 */
export const STRICT_PRICE_RATIO = 2;
