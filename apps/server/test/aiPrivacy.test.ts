/**
 * OpenRouter data protection and the per-call audit, without a database or
 * network: OpenRouter is a mock fetch on openRouterTransport, and every
 * outgoing request body is inspected.
 */

import { test, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { generateObject, generateText } from "ai"
import { z } from "zod"
import {
  AiConfig,
  AiRuntime,
  buildModel,
  DEFAULT_AI_PRIVACY,
  DEFAULT_MODELS,
  parseAiConfig,
  parseAiPrivacy,
  promptCacheAllowed
} from "../src/aiSettings.js"
import { AiCallRecord, withAiContext } from "../src/aiAudit.js"
import { checkOpenRouterModel, endpointAllowed, openRouterTransport } from "../src/openRouterCatalog.js"

/** Request bodies OpenRouter received, newest last. */
let bodies: Record<string, any>[] = []
/** URLs OpenRouter received, newest last. */
let urls: string[] = []
/** Next chat answer: status and body. */
let reply: { status: number; body: unknown } = { status: 200, body: {} }
/** Listings served for GET /models and GET /endpoints/zdr; null fails the request. */
let listings: { models: unknown[] | null; zdr: unknown[] | null } = { models: [], zdr: [] }

const realFetch = openRouterTransport.fetch

/** An OpenRouter chat completion with usage accounting. */
function completion(text: string, extra: Record<string, unknown> = {}) {
  return {
    id: "gen-1",
    object: "chat.completion",
    created: 0,
    model: DEFAULT_MODELS.openrouter,
    provider: "Amazon Bedrock",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128, cost: 0.00032, prompt_tokens_details: { cached_tokens: 100 } },
    ...extra
  }
}

beforeEach(() => {
  bodies = []
  urls = []
  reply = { status: 200, body: completion("OK") }
  listings = { models: [], zdr: [] }
  openRouterTransport.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    urls.push(url)
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
    if (url.endsWith("/models")) return listings.models ? json(200, { data: listings.models }) : json(503, { error: "down" })
    if (url.endsWith("/endpoints/zdr")) return listings.zdr ? json(200, { data: listings.zdr }) : json(503, { error: "down" })
    bodies.push(JSON.parse(String(init?.body ?? "{}")))
    return json(reply.status, reply.body)
  }
})

afterEach(() => {
  openRouterTransport.fetch = realFetch
})

/** An OpenRouter configuration with the given privacy overrides. */
function openrouter(model: string | null, privacy: Partial<AiConfig["privacy"]> = {}): AiConfig {
  return { provider: "openrouter", model, baseUrl: null, apiKey: "sk-or-test", privacy: { ...DEFAULT_AI_PRIVACY, ...privacy } }
}

test("every OpenRouter request carries zdr, data_collection deny and require_parameters by default", async () => {
  await generateText({ model: buildModel(openrouter(null), null), prompt: "hello" })
  const body = bodies.at(-1)!
  assert.ok(urls.at(-1)!.startsWith(openRouterTransport.baseURL))
  assert.deepEqual(body.provider, { zdr: true, data_collection: "deny", require_parameters: true })
  assert.deepEqual(body.usage, { include: true })
  assert.equal(body.model, DEFAULT_MODELS.openrouter)
  // The default model is Anthropic, and under strict zero retention no cache directive goes out
  assert.ok(DEFAULT_MODELS.openrouter.startsWith("anthropic/"))
  assert.equal(body.cache_control, undefined)
  assert.equal(JSON.stringify(body).includes("cache_control"), false)
})

test("structured-output calls carry the same provider preferences", async () => {
  reply = { status: 200, body: completion('{"locale":"fr"}') }
  await generateObject({ model: buildModel(openrouter(null), null), schema: z.object({ locale: z.string() }), prompt: "Bonjour" })
  assert.deepEqual(bodies.at(-1)!.provider, { zdr: true, data_collection: "deny", require_parameters: true })
})

test("a provider allowlist goes out as provider.only", async () => {
  await generateText({ model: buildModel(openrouter(null, { providerOnly: ["amazon-bedrock", "google-vertex"] }), null), prompt: "hi" })
  assert.deepEqual(bodies.at(-1)!.provider.only, ["amazon-bedrock", "google-vertex"])
  assert.equal(bodies.at(-1)!.provider.zdr, true)
})

test("the Anthropic cache directive follows the settings and is held back under strict zero retention", async () => {
  const model = "anthropic/claude-sonnet-5.5"
  // Allowed explicitly while zero retention is on
  await generateText({ model: buildModel(openrouter(model, { allowCachingWithZdr: true }), null), prompt: "hi" })
  assert.deepEqual(bodies.at(-1)!.cache_control, { type: "ephemeral", ttl: "1h" })
  assert.equal(bodies.at(-1)!.provider.zdr, true)
  // Zero retention off: the directive goes out with the configured lifetime, and zdr is not sent
  await generateText({ model: buildModel(openrouter(model, { zdr: false, promptCache: "5m" }), null), prompt: "hi" })
  assert.deepEqual(bodies.at(-1)!.cache_control, { type: "ephemeral", ttl: "5m" })
  assert.equal(bodies.at(-1)!.provider.zdr, undefined)
  assert.equal(bodies.at(-1)!.provider.data_collection, "deny")
  // Cache off: never sent
  await generateText({ model: buildModel(openrouter(model, { zdr: false, promptCache: "off" }), null), prompt: "hi" })
  assert.equal(bodies.at(-1)!.cache_control, undefined)
  // Non-Anthropic models never get the directive
  await generateText({ model: buildModel(openrouter("openai/gpt-6.1-terra", { zdr: false }), null), prompt: "hi" })
  assert.equal(bodies.at(-1)!.cache_control, undefined)
  assert.equal(promptCacheAllowed(DEFAULT_AI_PRIVACY), false)
})

test("call-level options cannot weaken the provider preferences or add plugins", async () => {
  await generateText({
    model: buildModel(openrouter(null), null),
    prompt: "hi",
    providerOptions: {
      openrouter: {
        provider: { data_collection: "allow", zdr: false },
        plugins: [{ id: "web" }],
        models: ["some/other-model"],
        cacheControl: { type: "ephemeral", ttl: "1h" }
      }
    }
  })
  const body = bodies.at(-1)!
  assert.deepEqual(body.provider, { zdr: true, data_collection: "deny", require_parameters: true })
  assert.equal(body.plugins, undefined)
  assert.equal(body.models, undefined)
  assert.equal(body.cache_control, undefined)
})

test("parseAiPrivacy validates fields and keeps current values for omitted ones", () => {
  assert.deepEqual(parseAiPrivacy(undefined, DEFAULT_AI_PRIVACY), DEFAULT_AI_PRIVACY)
  const parsed = parseAiPrivacy({ providerOnly: "Amazon-Bedrock, google-vertex amazon-bedrock", promptCache: "5m" }, DEFAULT_AI_PRIVACY)
  assert.deepEqual(parsed.providerOnly, ["amazon-bedrock", "google-vertex"])
  assert.equal(parsed.promptCache, "5m")
  assert.equal(parsed.zdr, true)
  assert.throws(() => parseAiPrivacy({ zdr: "yes" }, DEFAULT_AI_PRIVACY), /zdr/)
  assert.throws(() => parseAiPrivacy({ promptCache: "2h" }, DEFAULT_AI_PRIVACY), /promptCache/)
  assert.throws(() => parseAiPrivacy({ providerOnly: ["bad slug!"] }, DEFAULT_AI_PRIVACY), /slugs/)
  assert.throws(() => parseAiPrivacy([], DEFAULT_AI_PRIVACY), /object/)
  // A save without privacy keeps what is stored, so an old client cannot switch protection off
  const current = openrouter(null, { providerOnly: ["azure"], zdr: true })
  const next = parseAiConfig({ provider: "openrouter", model: "x/y" }, current)
  assert.deepEqual(next.privacy, current.privacy)
  assert.equal(next.apiKey, "sk-or-test")
})

test("the audit records each call with user, feature, host, tokens and cost, and no prompt text", async () => {
  const records: AiCallRecord[] = []
  const runtime = new AiRuntime(null)
  runtime.setAuditSink(async r => void records.push(r))
  runtime.apply(openrouter(null))
  const secret = "district borehole yields for Gedo"
  await withAiContext({ userId: "00000000-0000-0000-0000-000000000001", feature: "assistant", sessionId: "00000000-0000-0000-0000-00000000000a" }, () =>
    generateText({ model: runtime.model, prompt: secret })
  )
  assert.equal(records.length, 1)
  const r = records[0]
  assert.equal(r.userId, "00000000-0000-0000-0000-000000000001")
  assert.equal(r.feature, "assistant")
  assert.equal(r.sessionId, "00000000-0000-0000-0000-00000000000a")
  assert.equal(r.provider, "openrouter")
  assert.equal(r.model, DEFAULT_MODELS.openrouter)
  assert.equal(r.routedTo, "Amazon Bedrock")
  assert.equal(r.inputTokens, 120)
  assert.equal(r.outputTokens, 8)
  assert.equal(r.cachedInputTokens, 100)
  assert.equal(r.costUsd, 0.00032)
  assert.equal(r.zdr, true)
  assert.equal(r.outcome, "ok")
  assert.ok(!JSON.stringify(r).includes(secret))
  assert.ok(!JSON.stringify(r).includes("OK"), "no response text either")

  // A failed call is recorded too, without context it is unattributed
  reply = { status: 500, body: { error: { message: "upstream failed", code: 500 } } }
  await assert.rejects(generateText({ model: runtime.model, prompt: secret, maxRetries: 0 }))
  assert.equal(records.length, 2)
  assert.equal(records[1].outcome, "error")
  assert.equal(records[1].feature, "unattributed")
  assert.ok(records[1].error && records[1].error.length <= 301)
  assert.ok(!JSON.stringify(records[1]).includes(secret))
})

test("a failing audit sink never fails the model call", async () => {
  const runtime = new AiRuntime(null)
  const logs: string[] = []
  runtime.apply(openrouter(null))
  runtime.setAuditSink(async () => {
    throw new Error("database down")
  })
  // The default log goes to console.warn; silence it for the test
  const warn = console.warn
  console.warn = (m: string) => void logs.push(m)
  try {
    const result = await generateText({ model: runtime.model, prompt: "hi" })
    assert.equal(result.text, "OK")
  } finally {
    console.warn = warn
  }
  assert.ok(logs.some(m => m.includes("database down")))
})

test("checkOpenRouterModel: unknown ids, no tool use, and no zero-retention host are refused with a clear message", async () => {
  listings.models = [
    { id: "anthropic/claude-sonnet-5.5", supported_parameters: ["tools", "reasoning"] },
    { id: "vendor/no-tools", supported_parameters: ["temperature"] },
    { id: "vendor/no-zdr", supported_parameters: ["tools"] }
  ]
  listings.zdr = [
    { model_id: "anthropic/claude-sonnet-5.5", provider_name: "Amazon Bedrock", tag: "amazon-bedrock", supported_parameters: ["tools"] },
    { model_id: "anthropic/claude-sonnet-5.5", provider_name: "Google", tag: "google-vertex/global", supported_parameters: ["tools"] }
  ]
  const zdr = { zdr: true, providerOnly: [] as string[] }

  const unknown = await checkOpenRouterModel("openai/gpt-9-imaginary", zdr)
  assert.equal(unknown.ok, false)
  assert.match((unknown as { message: string }).message, /does not list the model "openai\/gpt-9-imaginary"/)

  const noTools = await checkOpenRouterModel("vendor/no-tools", zdr)
  assert.equal(noTools.ok, false)
  assert.match((noTools as { message: string }).message, /tool calling/)

  const noZdr = await checkOpenRouterModel("vendor/no-zdr", zdr)
  assert.equal(noZdr.ok, false)
  assert.match((noZdr as { message: string }).message, /no zero-data-retention endpoint/)
  // Without strict zero retention the same model passes
  assert.equal((await checkOpenRouterModel("vendor/no-zdr", { zdr: false, providerOnly: [] })).ok, true)

  const good = await checkOpenRouterModel("anthropic/claude-sonnet-5.5", zdr)
  assert.deepEqual(good, { ok: true, zdrProviders: ["Amazon Bedrock", "Google"] })

  const onlyVertex = await checkOpenRouterModel("anthropic/claude-sonnet-5.5", { zdr: true, providerOnly: ["google-vertex"] })
  assert.deepEqual(onlyVertex, { ok: true, zdrProviders: ["Google"] })

  const onlyAzure = await checkOpenRouterModel("anthropic/claude-sonnet-5.5", { zdr: true, providerOnly: ["azure"] })
  assert.equal(onlyAzure.ok, false)
  assert.match((onlyAzure as { message: string }).message, /amazon-bedrock, google-vertex/)

  // An unreachable listing does not block the save; the test request decides
  listings.models = null
  const down = await checkOpenRouterModel("anthropic/claude-sonnet-5.5", zdr)
  assert.equal(down.ok, null)
})

test("endpointAllowed matches slugs with or without a region", () => {
  assert.equal(endpointAllowed({ tag: "google-vertex/global" }, ["google-vertex"]), true)
  assert.equal(endpointAllowed({ tag: "google-vertex/global" }, ["google-vertex/global"]), true)
  assert.equal(endpointAllowed({ tag: "amazon-bedrock" }, ["azure"]), false)
  assert.equal(endpointAllowed({ tag: "azure" }, []), true)
})
