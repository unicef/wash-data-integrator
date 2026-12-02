/**
 * The Clone action: a copy of an installed source or a library entry, made
 * for another area or country and installed as a new source owned by the
 * person who cloned it.
 *
 * The copy keeps the original's code, settings, file slots, inputs and the
 * names of its secrets; it never receives secret values (they are set again
 * on the copy) or uploaded files. Its schedule is off and it lands paused, so
 * nothing runs until someone runs it by hand; enabling it then needs a
 * successful run of the current version (see cloneReadyToEnable).
 *
 * Destination tables and layers belong to exactly one source, so the copy
 * stores under new ids. Hand-written code names its destinations itself, so
 * the copy records the mapping (clonedFrom.destinations) and the executor
 * translates the code's output through it (renameClonedOutputs): the copied
 * code runs unchanged. A builder source is rebuilt from its recipe under the
 * new id instead, since its connector writes to the source's own id.
 */

import pg from "pg"
import {
  Aoi,
  ClonedFrom,
  Destination,
  IntegrationDefinition,
  LocalizedString,
  SettingValue,
  SUPPORTED_LOCALES,
  toLocalizedString
} from "@data-integrator/definitions"
import { ID_PATTERN, installIntegration, IntegrationExistsError, validateDefinition } from "./install.js"
import { parseAoi } from "./settings.js"
import { buildDefinition, PLACES_INPUT } from "./builder/buildDefinition.js"
import { LibraryError, loadBuiltEntry, loadLibraryEntry } from "./library.js"

/** Where the Clone action reads the original from: the library, or an installed source. */
export type CloneFrom = "library" | "source"

/** What the person asked for in the Clone form, validated. */
export interface CloneRequest {
  /** Id of the new source */
  id: string
  /** Display name of the new source, in the person's language */
  name: string
  /** Language the name is written in */
  locale: string
  /** The area or country the copy is for */
  area: string
  /** Area of interest: absent keeps the original's; null is the source's full extent */
  aoi?: Aoi | null
  /** Values for the original's declared settings, by setting id */
  settingValues?: Record<string, SettingValue>
  /** Input id to the table or layer id the copy reads instead */
  inputs?: Record<string, string>
  /** Original destination id to the id the copy stores under; absent ids take proposeDestinationId */
  destinations?: Record<string, string>
}

/** The original as loaded for cloning. */
export interface CloneOriginal {
  /** Full definition, code included */
  definition: IntegrationDefinition
  /** Library entry kind, or an installed source */
  origin: ClonedFrom["origin"]
  /** Installed or built entry version; null for shipped entries */
  version: number | null
}

/** A refusal of a clone request, with the HTTP status to answer it with. */
export class CloneError extends Error {
  readonly status: number

  /** Creates a refusal answered with the given status. */
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** Longest area label kept on the copy. */
const AREA_MAX_LENGTH = 120

/** Longest display name accepted. */
const NAME_MAX_LENGTH = 200

/** A plain JSON object (not null, not an array). */
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** The id the request body field must follow, with the reason spelled out. */
function checkId(value: unknown, what: string): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw new CloneError(
      400,
      `${what} "${String(value ?? "")}" is not valid: use lowercase letters, digits and underscores, starting with a letter (at most 63).`
    )
  }
  return value
}

/** A map of ids to ids from the request body, every key and value checked. */
function idMap(value: unknown, what: string): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined
  if (!isObject(value)) throw new CloneError(400, `${what} must be an object of ids.`)
  const out: Record<string, string> = {}
  for (const [key, id] of Object.entries(value)) {
    checkId(key, what)
    out[key] = checkId(id, what)
  }
  return out
}

/**
 * Validates the Clone form's body. Refuses secret values outright: a copy
 * takes the names of the original's secrets only, and its values are set on
 * the copy afterwards.
 */
export function parseCloneRequest(body: unknown): CloneRequest {
  if (!isObject(body)) throw new CloneError(400, "Expected the clone form as a JSON object.")
  if (body.secrets !== undefined || body.secretValues !== undefined) {
    throw new CloneError(400, "Secret values are never cloned. Set them on the copy after it is made.")
  }
  const id = checkId(body.id, "The new id")
  const name = typeof body.name === "string" ? body.name.trim() : ""
  if (!name) throw new CloneError(400, "The copy needs a name.")
  if (name.length > NAME_MAX_LENGTH) throw new CloneError(400, `The name must be at most ${NAME_MAX_LENGTH} characters.`)
  const area = typeof body.area === "string" ? body.area.trim() : ""
  if (!area) throw new CloneError(400, "Say which area or country the copy is for.")
  if (area.length > AREA_MAX_LENGTH) throw new CloneError(400, `The area must be at most ${AREA_MAX_LENGTH} characters.`)
  const locale = typeof body.locale === "string" && SUPPORTED_LOCALES.some(l => l.code === body.locale) ? body.locale : "en"

  const request: CloneRequest = { id, name, locale, area }
  if (body.aoi === null) request.aoi = null
  else if (body.aoi !== undefined) {
    try {
      request.aoi = parseAoi(body.aoi)
    } catch (err) {
      throw new CloneError(400, `Area of interest: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (body.settingValues !== undefined && body.settingValues !== null) {
    if (!isObject(body.settingValues)) throw new CloneError(400, "settingValues must be an object keyed by setting id.")
    request.settingValues = body.settingValues as Record<string, SettingValue>
  }
  const inputs = idMap(body.inputs, "An input table or layer id")
  if (inputs) request.inputs = inputs
  const destinations = idMap(body.destinations, "A destination id")
  if (destinations) request.destinations = destinations
  return request
}

/**
 * The id a copy stores a destination under, before the person changes it:
 * the original's id prefix swapped for the new id ("worldpop_population" to
 * "worldpop_mw_population" when "worldpop" becomes "worldpop_mw"), otherwise
 * the new id in front ("population" to "worldpop_mw_population"). Cut to the
 * 63-character id limit.
 */
export function proposeDestinationId(originalId: string, destinationId: string, newId: string): string {
  let proposed: string
  if (destinationId === originalId) proposed = newId
  else if (destinationId.startsWith(`${originalId}_`)) proposed = newId + destinationId.slice(originalId.length)
  else proposed = `${newId}_${destinationId}`
  return proposed.slice(0, 63).replace(/_+$/, "")
}

/** A destination's table or layer id. */
function destinationId(dest: Destination): string {
  return dest.kind === "table" ? dest.tableId : dest.layerId
}

/**
 * The copy's definition, ready to install. A builder source is rebuilt from
 * its recipe under the new id (its places table follows the "places" input
 * override); any other source keeps its code and stores under renamed
 * destinations. The schedule is off either way, the area of interest and
 * setting values are the request's when it gives them, and secrets travel as
 * names only. Throws CloneError(400) when the result is not a valid definition.
 */
export async function cloneDefinition(
  original: CloneOriginal,
  request: CloneRequest,
  libraryPath: string | null,
  now: Date = new Date()
): Promise<IntegrationDefinition> {
  const source = original.definition
  if (request.id === source.id) throw new CloneError(400, "The copy needs a new id, different from the original's.")
  const name: LocalizedString = toLocalizedString(request.name, request.locale)
  const clonedFrom: ClonedFrom = {
    id: source.id,
    origin: original.origin,
    version: original.version,
    area: request.area,
    at: now.toISOString(),
    destinations: {}
  }

  for (const inputId of Object.keys(request.inputs ?? {})) {
    if (!source.inputs?.[inputId]) throw new CloneError(400, `The original has no input "${inputId}".`)
  }

  let copy: IntegrationDefinition
  if (source.recipe) {
    if (request.destinations && Object.keys(request.destinations).length > 0) {
      throw new CloneError(400, "A source made with the builder stores under its own id; its table cannot be renamed separately.")
    }
    if (!libraryPath) throw new CloneError(503, "No library on this server, so builder connectors cannot be loaded.")
    const recipe = structuredClone(source.recipe)
    const placesTable = request.inputs?.[PLACES_INPUT]
    if (placesTable && recipe.config.places) recipe.config.places.table = placesTable
    try {
      copy = await buildDefinition(
        {
          id: request.id,
          name,
          source: source.source ?? { name },
          trigger: {},
          recipe,
          ...(recipe.config.places ? { places: { inputId: PLACES_INPUT, tableId: recipe.config.places.table } } : {})
        },
        libraryPath
      )
    } catch (err) {
      throw new CloneError(400, err instanceof Error ? err.message : String(err))
    }
    if (source.description) copy.description = source.description
    if (source.limits) copy.limits = source.limits
  } else {
    const originalIds = source.destinations.map(destinationId)
    for (const key of Object.keys(request.destinations ?? {})) {
      if (!originalIds.includes(key)) throw new CloneError(400, `The original has no destination "${key}".`)
    }
    const renamed: Record<string, string> = {}
    for (const id of originalIds) {
      renamed[id] = request.destinations?.[id] ?? proposeDestinationId(source.id, id, request.id)
      checkId(renamed[id], "A destination id")
      if (renamed[id] === id) {
        throw new CloneError(400, `The copy needs its own id for "${id}": a table or layer belongs to one source only.`)
      }
    }
    const newIds = Object.values(renamed)
    if (new Set(newIds).size !== newIds.length) throw new CloneError(400, "Each destination of the copy needs a different id.")
    // A copy of a copy: the code still writes the first original's ids, so the maps compose
    const inherited = source.clonedFrom?.destinations ?? {}
    clonedFrom.destinations = Object.keys(inherited).length > 0
      ? Object.fromEntries(Object.entries(inherited).map(([codeId, storedId]) => [codeId, renamed[storedId] ?? storedId]))
      : renamed

    const { settingValues: _values, aoi: _aoi, ...rest } = structuredClone(source)
    void _values
    void _aoi
    copy = {
      ...rest,
      id: request.id,
      name,
      destinations: rest.destinations.map(dest =>
        dest.kind === "table" ? { ...dest, tableId: renamed[dest.tableId] } : { ...dest, layerId: renamed[dest.layerId] }
      )
    }
    if (copy.validation?.ranges) {
      copy.validation.ranges = copy.validation.ranges.map(rule => ({
        ...rule,
        destinationId: renamed[rule.destinationId] ?? rule.destinationId
      }))
    }
    for (const [inputId, ref] of Object.entries(copy.inputs ?? {})) {
      const target = request.inputs?.[inputId]
      if (!target) continue
      copy.inputs![inputId] = ref.kind === "table" ? { ...ref, tableId: target } : { ...ref, layerId: target }
    }
    // The schedule is the copy owner's to set; a webhook flag is how the source receives data, so it stays
    copy.trigger = source.trigger?.webhook
      ? { webhook: true, ...(source.trigger.webhookDelaySeconds !== undefined ? { webhookDelaySeconds: source.trigger.webhookDelaySeconds } : {}) }
      : {}
  }

  // Area of interest: the request's, else the original's own (absent inherits the deployment default)
  delete copy.aoi
  if (request.aoi !== undefined) copy.aoi = request.aoi
  else if (source.aoi !== undefined) copy.aoi = source.aoi

  // Setting values: the original's, then the request's, for settings the copy declares
  const values: Record<string, SettingValue> = { ...(source.recipe ? {} : (source.settingValues ?? {})) }
  for (const [key, value] of Object.entries(request.settingValues ?? {})) {
    if (!copy.settings?.[key]) throw new CloneError(400, `The original has no setting "${key}".`)
    values[key] = value
  }
  delete copy.settingValues
  if (Object.keys(values).length > 0) copy.settingValues = values

  copy.clonedFrom = clonedFrom
  try {
    validateDefinition(copy)
  } catch (err) {
    throw new CloneError(400, err instanceof Error ? err.message : String(err))
  }
  return copy
}

/**
 * The copy's destination ids that already name a table or a layer of another
 * source, with the owner. Both kinds are checked whatever the destination's
 * kind: tables and layers share the data catalog, where one id naming two
 * things would be ambiguous.
 */
export async function claimedDestinations(
  pool: pg.Pool,
  definition: IntegrationDefinition
): Promise<{ id: string; owner: string }[]> {
  const ids = definition.destinations.map(destinationId)
  const rows = await pool.query(
    `SELECT id, integration_id AS owner FROM app.data_tables WHERE id = ANY($1)
     UNION ALL
     SELECT id, integration_id AS owner FROM app.raster_layers WHERE id = ANY($1) AND session_id IS NULL`,
    [ids]
  )
  return rows.rows.map(row => ({ id: row.id as string, owner: row.owner as string }))
}

/** The output fields the executor reads destination ids from. */
interface ClonableOutput {
  data?: Record<string, Record<string, unknown>[]>
  tables?: { tableId: string }[]
  rasters?: { layerId: string }[]
}

/**
 * A run's output with the code's destination ids translated to the copy's,
 * per clonedFrom.destinations. Unmapped ids pass through (the executor then
 * refuses undeclared ones as for any source). Returns the output unchanged
 * for a definition that is not a clone.
 */
export function renameClonedOutputs<T extends ClonableOutput>(output: T, definition: IntegrationDefinition): T {
  const map = definition.clonedFrom?.destinations
  if (!map || Object.keys(map).length === 0 || !output) return output
  const to = (id: string) => (Object.prototype.hasOwnProperty.call(map, id) ? map[id] : id)
  return {
    ...output,
    ...(output.data ? { data: Object.fromEntries(Object.entries(output.data).map(([id, rows]) => [to(id), rows])) } : {}),
    ...(output.tables ? { tables: output.tables.map(t => ({ ...t, tableId: to(t.tableId) })) } : {}),
    ...(output.rasters ? { rasters: output.rasters.map(r => ({ ...r, layerId: to(r.layerId) })) } : {})
  }
}

/**
 * Whether a cloned source may be switched on: it needs a successful run of
 * its current version that started from nothing (a rebuild, or its first
 * successful run, which has no previous state or /work to lean on). Sources
 * that are not clones are never held back here.
 */
export async function cloneReadyToEnable(pool: pg.Pool, integrationId: string): Promise<boolean> {
  const result = await pool.query(
    `SELECT i.definition ? 'clonedFrom' AS clone,
            EXISTS (
              SELECT 1 FROM app.runs r
              WHERE r.integration_id = i.id AND r.status = 'succeeded' AND r.definition_version = i.version
                AND (r.trigger = 'rebuild' OR NOT EXISTS (
                  SELECT 1 FROM app.runs p
                  WHERE p.integration_id = i.id AND p.status = 'succeeded' AND p.started_at < r.started_at
                ))
            ) AS certified
     FROM app.integrations i WHERE i.id = $1`,
    [integrationId]
  )
  if (result.rows.length === 0) return true
  return !result.rows[0].clone || result.rows[0].certified
}

/**
 * Loads what the Clone action copies: a library entry (shipped first, then an
 * approved built one, as installs resolve it) or an installed source. Null
 * when there is none.
 */
export async function loadCloneOriginal(
  pool: pg.Pool,
  libraryPath: string | null,
  from: CloneFrom,
  id: string
): Promise<CloneOriginal | null> {
  if (!ID_PATTERN.test(id)) return null
  if (from === "source") {
    const row = await pool.query("SELECT definition, version FROM app.integrations WHERE id = $1", [id])
    if (row.rows.length === 0) return null
    return { definition: row.rows[0].definition as IntegrationDefinition, origin: "source", version: row.rows[0].version as number }
  }
  if (!libraryPath) return null
  const shipped = await loadLibraryEntry(libraryPath, id)
  if (shipped && shipped.id === id) return { definition: shipped, origin: "shipped", version: null }
  let built: IntegrationDefinition | null
  try {
    built = await loadBuiltEntry(pool, libraryPath, id)
  } catch (err) {
    if (err instanceof LibraryError) throw new CloneError(err.status, err.message)
    throw err
  }
  if (!built) return null
  const version = await pool.query("SELECT version FROM app.built_library_entries WHERE id = $1", [id])
  return { definition: built, origin: "built", version: (version.rows[0]?.version as number | undefined) ?? null }
}

/** What a finished clone reports back. */
export interface CloneResult {
  /** The copy's id */
  id: string
  /** Its first version */
  version: number
  /** Always false: the copy lands paused */
  enabled: false
  /** Secret names declared by the copy; each needs a value set on the copy */
  secretsToSet: string[]
  /** Original destination id to the copy's (empty for builder sources) */
  destinations: Record<string, string>
}

/**
 * Clones an original into a new source owned by userId: validates the
 * request, refuses an id already in use (by a source or a library entry) and
 * destination ids another source owns, then installs the copy paused with no
 * schedule.
 */
export async function cloneSource(
  pool: pg.Pool,
  libraryPath: string | null,
  from: CloneFrom,
  originalId: string,
  body: unknown,
  userId: string | null
): Promise<CloneResult> {
  const request = parseCloneRequest(body)
  const original = await loadCloneOriginal(pool, libraryPath, from, originalId)
  if (!original) throw new CloneError(404, from === "source" ? "unknown integration" : "unknown library entry")
  const taken = await pool.query("SELECT 1 FROM app.integrations WHERE id = $1", [request.id])
  if (taken.rows.length > 0) throw new CloneError(409, `The id "${request.id}" is already used by another source.`)
  if (libraryPath) {
    const libraryEntry = (await loadLibraryEntry(libraryPath, request.id)) ??
      (await pool.query("SELECT 1 FROM app.built_library_entries WHERE id = $1", [request.id])).rows[0]
    if (libraryEntry) throw new CloneError(409, `The library has an entry "${request.id}". Choose another id for the copy.`)
  }
  const definition = await cloneDefinition(original, request, libraryPath)
  const claimed = await claimedDestinations(pool, definition)
  if (claimed.length > 0) {
    const list = claimed.map(c => `${c.id} (used by ${c.owner})`).join(", ")
    throw new CloneError(409, `These table or layer ids are already used: ${list}. Choose other ids for the copy.`)
  }
  let version: number
  try {
    version = (await installIntegration(pool, definition, "ready", userId, false, true)).version
  } catch (err) {
    if (err instanceof IntegrationExistsError) throw new CloneError(409, err.message)
    // A destination claimed between the check and the install
    if (err instanceof Error && /is owned by/.test(err.message)) throw new CloneError(409, err.message)
    throw err
  }
  return {
    id: definition.id,
    version,
    enabled: false,
    secretsToSet: definition.secrets ?? [],
    destinations: definition.clonedFrom?.destinations ?? {}
  }
}
