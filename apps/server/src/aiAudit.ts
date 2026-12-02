/**
 * Per-call audit of model use: one app.ai_calls row per request to the model
 * provider, written by a language-model middleware so every caller (agent
 * steps, translation passes, the designer's language detection) is covered
 * without each one remembering to log. Rows hold who, what feature, which
 * model and host, token counts, the cost OpenRouter reports, whether zero
 * data retention was requested, and the outcome. They never hold prompt or
 * response text; agent transcripts already live in app.agent_sessions.
 *
 * Who and what feature come from an AsyncLocalStorage context set around the
 * work (withAiContext), so nested calls inherit it.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import { LanguageModelMiddleware } from "ai"
import pg from "pg"

/** Who is calling the model, and for what. */
export interface AiCallContext {
  /** Signed-in user; null for CLI and background work */
  userId: string | null
  /** Feature or agent kind, e.g. designer, assistant, dashboard, catalog_translation */
  feature: string
  /** Agent session the call belongs to, when there is one */
  sessionId?: string | null
}

/** One model call as recorded. */
export interface AiCallRecord {
  /** Caller, from the context */
  userId: string | null
  /** Feature, from the context; "unattributed" when none was set */
  feature: string
  /** Agent session, when there is one */
  sessionId: string | null
  /** Provider kind: openrouter, anthropic or custom */
  provider: string
  /** Model id requested */
  model: string
  /** Host that served the call, as OpenRouter reports it (e.g. Amazon Bedrock); null when unknown */
  routedTo: string | null
  /** Input tokens; null when the provider reported none */
  inputTokens: number | null
  /** Output tokens; null when the provider reported none */
  outputTokens: number | null
  /** Input tokens read from a provider cache, when reported */
  cachedInputTokens: number | null
  /** Cost in USD as OpenRouter reports it (usage accounting); null otherwise */
  costUsd: number | null
  /** True when the request asked for zero-data-retention routing */
  zdr: boolean
  /** ok, or error when the call failed */
  outcome: "ok" | "error"
  /** Short failure reason (provider status and message), never prompt text */
  error: string | null
  /** Wall time of the call */
  durationMs: number
}

/** A recorded row as the admin API returns it. */
export interface AiCallRow extends Omit<AiCallRecord, "userId"> {
  /** Row id */
  id: number
  /** When the call finished, ISO 8601 */
  at: string
  /** Caller's user id; null for CLI and background work */
  userId: string | null
  /** Caller's email, when the user still exists */
  userEmail: string | null
}

/** Where finished calls go. */
export type AiCallSink = (record: AiCallRecord) => Promise<void>

/** Longest failure reason kept. */
const ERROR_MAX = 300

const contextStore = new AsyncLocalStorage<AiCallContext>()

/** Runs fn with model calls inside it attributed to the given user and feature. */
export function withAiContext<T>(context: AiCallContext, fn: () => T): T {
  return contextStore.run(context, fn)
}

/** The attribution in force, if any. */
export function currentAiContext(): AiCallContext | null {
  return contextStore.getStore() ?? null
}

/** Static facts about the configured model, fixed when the runtime applies settings. */
export interface AuditedModelInfo {
  /** Provider kind */
  provider: string
  /** Requested model id */
  model: string
  /** True when requests ask for zero data retention */
  zdr: boolean
}

/** Usage figures as the language-model layer reports them. */
interface CallUsage {
  inputTokens?: { total?: number | undefined; cacheRead?: number | undefined }
  outputTokens?: { total?: number | undefined }
}

/** Reads the OpenRouter host name and reported cost from provider metadata. */
function openRouterMetadata(metadata: unknown): { routedTo: string | null; costUsd: number | null } {
  const openrouter = (metadata as { openrouter?: { provider?: unknown; usage?: { cost?: unknown } } } | undefined)?.openrouter
  const routedTo = typeof openrouter?.provider === "string" && openrouter.provider !== "" ? openrouter.provider : null
  const cost = openrouter?.usage?.cost
  return { routedTo, costUsd: typeof cost === "number" && Number.isFinite(cost) ? cost : null }
}

/** Short, prompt-free failure reason. */
function failureReason(err: unknown): string {
  const status = (err as { statusCode?: unknown })?.statusCode
  const message = err instanceof Error ? err.message : String(err)
  const text = (typeof status === "number" ? `HTTP ${status}: ` : "") + message
  return text.length > ERROR_MAX ? text.slice(0, ERROR_MAX) + "…" : text
}

/**
 * Middleware that records each generate or stream call through the sink.
 * Recording never fails the call: a sink error is logged and dropped.
 */
export function auditMiddleware(
  info: AuditedModelInfo,
  sink: AiCallSink,
  log: (message: string) => void = message => console.warn(message)
): LanguageModelMiddleware {
  const write = async (started: number, fields: Partial<AiCallRecord> & Pick<AiCallRecord, "outcome">): Promise<void> => {
    const context = currentAiContext()
    const record: AiCallRecord = {
      userId: context?.userId ?? null,
      feature: context?.feature ?? "unattributed",
      sessionId: context?.sessionId ?? null,
      provider: info.provider,
      model: info.model,
      routedTo: null,
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      costUsd: null,
      zdr: info.zdr,
      error: null,
      durationMs: Date.now() - started,
      ...fields
    }
    try {
      await sink(record)
    } catch (err) {
      log(`AI call audit row not written: ${err instanceof Error ? err.message : err}`)
    }
  }
  const usageFields = (usage: CallUsage | undefined, metadata: unknown): Partial<AiCallRecord> => ({
    inputTokens: usage?.inputTokens?.total ?? null,
    outputTokens: usage?.outputTokens?.total ?? null,
    cachedInputTokens: usage?.inputTokens?.cacheRead ?? null,
    ...openRouterMetadata(metadata)
  })
  return {
    specificationVersion: "v4",
    wrapGenerate: async ({ doGenerate }) => {
      const started = Date.now()
      try {
        const result = await doGenerate()
        await write(started, { outcome: "ok", ...usageFields(result.usage, result.providerMetadata) })
        return result
      } catch (err) {
        await write(started, { outcome: "error", error: failureReason(err) })
        throw err
      }
    },
    wrapStream: async ({ doStream }) => {
      const started = Date.now()
      let result
      try {
        result = await doStream()
      } catch (err) {
        await write(started, { outcome: "error", error: failureReason(err) })
        throw err
      }
      let done = false
      const audit = new TransformStream({
        async transform(part, controller) {
          if (!done && part.type === "finish") {
            done = true
            await write(started, { outcome: "ok", ...usageFields(part.usage, part.providerMetadata) })
          } else if (!done && part.type === "error") {
            done = true
            await write(started, { outcome: "error", error: failureReason(part.error) })
          }
          controller.enqueue(part)
        },
        async flush() {
          if (!done) await write(started, { outcome: "error", error: "The stream ended without a finish event" })
        }
      })
      return { ...result, stream: result.stream.pipeThrough(audit) }
    }
  }
}

/** A sink that writes rows to app.ai_calls. */
export function aiCallsTable(pool: pg.Pool): AiCallSink {
  return record => recordAiCall(pool, record)
}

/** Inserts one audit row. */
export async function recordAiCall(pool: pg.Pool, r: AiCallRecord): Promise<void> {
  await pool.query(
    `INSERT INTO app.ai_calls
       (user_id, feature, session_id, provider, model, routed_to, input_tokens, output_tokens,
        cached_input_tokens, cost_usd, zdr, outcome, error, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      r.userId,
      r.feature,
      r.sessionId,
      r.provider,
      r.model,
      r.routedTo,
      r.inputTokens,
      r.outputTokens,
      r.cachedInputTokens,
      r.costUsd,
      r.zdr,
      r.outcome,
      r.error,
      Math.max(0, Math.round(r.durationMs))
    ]
  )
}

/** Most calls one listing returns. */
export const AI_CALLS_MAX = 500

/** Totals since midnight UTC. */
export interface AiCallTotals {
  /** Calls made */
  calls: number
  /** Calls that failed */
  failed: number
  /** Input plus output tokens */
  tokens: number
  /** Sum of reported cost in USD; calls without a reported cost add nothing */
  costUsd: number
}

/** Newest calls first, with the caller's email; limit is clamped to 1..AI_CALLS_MAX. */
export async function listAiCalls(pool: pg.Pool, limit = 100): Promise<AiCallRow[]> {
  const n = Math.min(Math.max(Math.trunc(Number.isFinite(limit) ? limit : 100), 1), AI_CALLS_MAX)
  const result = await pool.query(
    `SELECT c.*, u.email AS user_email FROM app.ai_calls c
     LEFT JOIN app.users u ON u.id = c.user_id
     ORDER BY c.created_at DESC, c.id DESC LIMIT $1`,
    [n]
  )
  return result.rows.map(row => ({
    id: Number(row.id),
    at: (row.created_at as Date).toISOString(),
    userId: row.user_id ?? null,
    userEmail: row.user_email ?? null,
    feature: row.feature,
    sessionId: row.session_id ?? null,
    provider: row.provider,
    model: row.model,
    routedTo: row.routed_to ?? null,
    inputTokens: row.input_tokens === null ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens === null ? null : Number(row.output_tokens),
    cachedInputTokens: row.cached_input_tokens === null ? null : Number(row.cached_input_tokens),
    costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
    zdr: row.zdr,
    outcome: row.outcome,
    error: row.error ?? null,
    durationMs: Number(row.duration_ms)
  }))
}

/** Calls, failures, tokens and reported cost since midnight UTC. */
export async function aiCallTotalsToday(pool: pg.Pool): Promise<AiCallTotals> {
  const result = await pool.query(
    `SELECT count(*)::bigint AS calls,
            count(*) FILTER (WHERE outcome = 'error')::bigint AS failed,
            coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)), 0)::bigint AS tokens,
            coalesce(sum(cost_usd), 0)::float8 AS cost
     FROM app.ai_calls WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`
  )
  const row = result.rows[0]
  return { calls: Number(row.calls), failed: Number(row.failed), tokens: Number(row.tokens), costUsd: Number(row.cost) }
}
