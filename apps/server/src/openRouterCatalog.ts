/**
 * Checks an OpenRouter model id against OpenRouter's public listings before
 * an admin's settings are saved: the model must exist, support tool calling
 * (the agents need it), and, when strict zero data retention is on, have at
 * least one zero-retention endpoint among the allowed providers. Both
 * listings are public and need no key, so no credential leaves the server.
 */

/** OpenRouter's API base; tests point the transport elsewhere. */
export const OPENROUTER_API = "https://openrouter.ai/api/v1"

/**
 * Where OpenRouter requests go. Model calls and listing checks both read it,
 * so tests can swap in a mock fetch without network access.
 */
export const openRouterTransport: { baseURL: string; fetch: typeof fetch } = {
  baseURL: OPENROUTER_API,
  fetch: (input, init) => globalThis.fetch(input, init)
}

/** How long a listing request may take. */
const LISTING_TIMEOUT_MS = 15_000

/** One model in GET /models. */
interface ListedModel {
  id: string
  supported_parameters?: string[]
}

/** One endpoint in GET /endpoints/zdr. */
interface ZdrEndpoint {
  model_id: string
  provider_name?: string
  /** Provider slug, sometimes with a region or variant: amazon-bedrock, google-vertex/global */
  tag?: string
  supported_parameters?: string[]
}

/** Result of checking a model id. */
export type ModelCheck =
  | { ok: true; zdrProviders: string[] }
  | { ok: false; message: string }
  /** The listings could not be read; the save goes on and the test request decides */
  | { ok: null; message: string }

/** What the check needs from the privacy settings. */
export interface ModelCheckOptions {
  /** Strict zero data retention requested */
  zdr: boolean
  /** Provider slugs allowed; empty allows any */
  providerOnly: string[]
}

/** Reads one listing's data array. */
async function listing<T>(path: string): Promise<T[]> {
  const res = await openRouterTransport.fetch(`${openRouterTransport.baseURL}${path}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(LISTING_TIMEOUT_MS)
  })
  if (!res.ok) throw new Error(`OpenRouter answered ${res.status} for ${path}`)
  const body = (await res.json()) as { data?: unknown }
  if (!Array.isArray(body.data)) throw new Error(`OpenRouter's ${path} listing has no data array`)
  return body.data as T[]
}

/** True when an endpoint's provider slug is in the allowlist (any slug when the list is empty). */
export function endpointAllowed(endpoint: { tag?: string; provider_name?: string }, providerOnly: string[]): boolean {
  if (providerOnly.length === 0) return true
  const tag = (endpoint.tag ?? "").toLowerCase()
  const slug = tag.split("/")[0]
  const name = (endpoint.provider_name ?? "").toLowerCase()
  return providerOnly.some(p => {
    const want = p.toLowerCase()
    return want === tag || want === slug || want === name
  })
}

/**
 * Checks a model id against GET /models and, with zdr on, GET /endpoints/zdr.
 * Never throws: an unreachable listing returns ok null so a network hiccup
 * does not block a save that the test request can still validate.
 */
export async function checkOpenRouterModel(modelId: string, options: ModelCheckOptions): Promise<ModelCheck> {
  let models: ListedModel[]
  try {
    models = await listing<ListedModel>("/models")
  } catch (err) {
    return { ok: null, message: `OpenRouter's model list could not be read (${err instanceof Error ? err.message : err})` }
  }
  const model = models.find(m => m.id === modelId)
  if (!model) {
    return {
      ok: false,
      message: `OpenRouter does not list the model "${modelId}". Check the id at openrouter.ai/models (ids look like anthropic/claude-sonnet-5.5), or leave the field blank for the default.`
    }
  }
  if (model.supported_parameters && !model.supported_parameters.includes("tools")) {
    return { ok: false, message: `The model "${modelId}" does not support tool calling, which the AI features need. Choose another model.` }
  }
  if (!options.zdr) return { ok: true, zdrProviders: [] }
  let endpoints: ZdrEndpoint[]
  try {
    endpoints = await listing<ZdrEndpoint>("/endpoints/zdr")
  } catch (err) {
    return { ok: null, message: `OpenRouter's zero-retention endpoint list could not be read (${err instanceof Error ? err.message : err})` }
  }
  const forModel = endpoints.filter(e => e.model_id === modelId)
  const usable = forModel.filter(e => endpointAllowed(e, options.providerOnly) && (!e.supported_parameters || e.supported_parameters.includes("tools")))
  if (usable.length === 0) {
    const allowed = options.providerOnly.length > 0 ? ` among the allowed providers (${options.providerOnly.join(", ")})` : ""
    const others = forModel.length > 0 && options.providerOnly.length > 0
      ? ` It is offered with zero retention by: ${[...new Set(forModel.map(e => (e.tag ?? "").split("/")[0]))].join(", ")}.`
      : ""
    return {
      ok: false,
      message: `"${modelId}" has no zero-data-retention endpoint with tool calling${allowed}, so requests would be refused.${others} Choose another model or change the allowed providers.`
    }
  }
  return { ok: true, zdrProviders: [...new Set(usable.map(e => e.provider_name ?? e.tag ?? ""))].filter(Boolean) }
}
