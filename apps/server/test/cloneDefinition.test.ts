import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { IntegrationDefinition, Recipe } from "@data-integrator/definitions"
import {
  CloneError,
  CloneOriginal,
  cloneDefinition,
  parseCloneRequest,
  proposeDestinationId,
  renameClonedOutputs
} from "../src/clone.js"
import { validateDefinition } from "../src/install.js"

const LIBRARY = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "library")
const NOW = new Date("2026-12-02T10:00:00Z")

/** A hand-written source with every part the Clone action copies or renames. */
const HAND: IntegrationDefinition = {
  id: "flood_depth",
  name: { _base: "en", en: "Flood depth" },
  description: { _base: "en", en: "Modelled flood depth" },
  source: { name: { _base: "en", en: "Flood model" } },
  trigger: { cron: "0 6 * * *" },
  secrets: ["api_token"],
  aoi: { bbox: [32, -17, 36, -9], countries: ["MWI"] },
  inputs: { regions: { kind: "table", tableId: "admin_regions", format: "csv" } },
  files: { boundaries: { accept: [".gpkg"] } },
  runtime: "python",
  limits: { cpus: 2 },
  destinations: [
    { kind: "table", tableId: "flood_depth_points", action: "replace", columns: [{ id: "depth", type: "number" }] },
    {
      kind: "raster",
      layerId: "depth",
      temporality: "time-series",
      bands: [{ id: "depth_m", name: { _base: "en", en: "Depth" } }]
    } as IntegrationDefinition["destinations"][number]
  ],
  validation: { ranges: [{ destinationId: "flood_depth_points", field: "depth", min: 0 }] },
  settings: {
    country: { label: { _base: "en", en: "Country code" }, type: "text", default: "MWI", pattern: "[A-Z]{3}" }
  },
  settingValues: { country: "MWI" },
  code: "def run(ctx):\n    return {}\n",
  contract: 2
}

const original = (definition: IntegrationDefinition = HAND, origin: CloneOriginal["origin"] = "source"): CloneOriginal => ({
  definition,
  origin,
  version: origin === "shipped" ? null : 3
})

const request = (over: Record<string, unknown> = {}) =>
  parseCloneRequest({ id: "flood_depth_moz", name: "Flood depth Mozambique", area: "Mozambique", ...over })

test("proposes destination ids from the new id", () => {
  assert.equal(proposeDestinationId("flood_depth", "flood_depth", "flood_depth_moz"), "flood_depth_moz")
  assert.equal(proposeDestinationId("flood_depth", "flood_depth_points", "flood_depth_moz"), "flood_depth_moz_points")
  assert.equal(proposeDestinationId("flood_depth", "depth", "flood_depth_moz"), "flood_depth_moz_depth")
  const long = proposeDestinationId("a", "b".repeat(40), "c".repeat(40))
  assert.ok(long.length <= 63)
})

test("refuses bad ids, a missing name or area, and secret values", () => {
  const status = (body: Record<string, unknown>) => {
    try {
      parseCloneRequest(body)
      return 0
    } catch (err) {
      assert.ok(err instanceof CloneError)
      return err.status
    }
  }
  const ok = { id: "a_copy", name: "A copy", area: "Malawi" }
  assert.equal(status(ok), 0)
  assert.equal(status({ ...ok, id: "Bad-Id" }), 400)
  assert.equal(status({ ...ok, id: "9lives" }), 400)
  assert.equal(status({ ...ok, id: "x".repeat(64) }), 400)
  assert.equal(status({ ...ok, name: "  " }), 400)
  assert.equal(status({ ...ok, area: "" }), 400)
  assert.equal(status({ ...ok, secrets: { api_token: "s3cret" } }), 400)
  assert.equal(status({ ...ok, aoi: { bbox: [10, 5, 20, 1] } }), 400)
  assert.equal(status({ ...ok, aoi: { bbox: [10, 1, 20, 5], countries: ["ZZZ"] } }), 400)
  assert.equal(status({ ...ok, destinations: { depth: "Not Valid" } }), 400)
})

test("a hand-written copy keeps code, settings, slots and secret names, with renamed destinations and no schedule", async () => {
  const copy = await cloneDefinition(original(), request(), null, NOW)
  assert.equal(copy.id, "flood_depth_moz")
  assert.deepEqual(copy.name, { _base: "en", en: "Flood depth Mozambique" })
  assert.equal(copy.code, HAND.code)
  assert.deepEqual(copy.description, HAND.description)
  assert.deepEqual(copy.files, HAND.files)
  assert.deepEqual(copy.limits, HAND.limits)
  assert.deepEqual(copy.settings, HAND.settings)
  assert.deepEqual(copy.settingValues, { country: "MWI" })
  assert.deepEqual(copy.secrets, ["api_token"])
  assert.deepEqual(copy.trigger, {})
  assert.deepEqual(copy.aoi, HAND.aoi)
  assert.deepEqual(copy.inputs, HAND.inputs)
  assert.deepEqual(
    copy.destinations.map(d => (d.kind === "table" ? d.tableId : d.layerId)),
    ["flood_depth_moz_points", "flood_depth_moz_depth"]
  )
  assert.equal(copy.validation?.ranges?.[0].destinationId, "flood_depth_moz_points")
  assert.deepEqual(copy.clonedFrom, {
    id: "flood_depth",
    origin: "source",
    version: 3,
    area: "Mozambique",
    at: NOW.toISOString(),
    destinations: { flood_depth_points: "flood_depth_moz_points", depth: "flood_depth_moz_depth" }
  })
  // The original is not touched
  assert.equal(HAND.id, "flood_depth")
  assert.equal(HAND.trigger.cron, "0 6 * * *")
  validateDefinition(copy)
})

test("the form's area, settings, inputs and destination ids replace the original's", async () => {
  const copy = await cloneDefinition(
    original(),
    request({
      aoi: { bbox: [30, -27, 41, -10], countries: ["moz"] },
      settingValues: { country: "MOZ" },
      inputs: { regions: "moz_admin_regions" },
      destinations: { depth: "moz_flood_depth" }
    }),
    null,
    NOW
  )
  assert.deepEqual(copy.aoi, { bbox: [30, -27, 41, -10], countries: ["MOZ"] })
  assert.deepEqual(copy.settingValues, { country: "MOZ" })
  assert.equal(copy.inputs?.regions.kind === "table" && copy.inputs.regions.tableId, "moz_admin_regions")
  assert.equal(copy.clonedFrom?.destinations.depth, "moz_flood_depth")
  assert.equal(copy.clonedFrom?.destinations.flood_depth_points, "flood_depth_moz_points")

  const fullExtent = await cloneDefinition(original(), request({ aoi: null }), null, NOW)
  assert.equal(fullExtent.aoi, null)
})

test("refuses copies that cannot work", async () => {
  const refused = async (over: Record<string, unknown>, pattern: RegExp) => {
    await assert.rejects(cloneDefinition(original(), request(over), null, NOW), (err: unknown) => {
      assert.ok(err instanceof CloneError, String(err))
      assert.equal(err.status, 400)
      assert.match(err.message, pattern)
      return true
    })
  }
  await refused({ id: "flood_depth" }, /new id/)
  await refused({ settingValues: { country: "mozambique" } }, /country/)
  await refused({ settingValues: { other: 1 } }, /no setting "other"/)
  await refused({ inputs: { nope: "admin_regions" } }, /no input "nope"/)
  await refused({ destinations: { nope: "x_y" } }, /no destination "nope"/)
  await refused({ destinations: { depth: "depth" } }, /its own id/)
  await refused({ destinations: { depth: "flood_depth_moz_points" } }, /different id/)
  // An input may not read the copy's own destination
  await refused({ inputs: { regions: "flood_depth_moz_points" } }, /own destination/)
})

test("a copy of a copy maps the code's ids to the newest copy's", async () => {
  const first = await cloneDefinition(original(), request(), null, NOW)
  const second = await cloneDefinition(
    original(first),
    parseCloneRequest({ id: "flood_depth_moz2", name: "Again", area: "Mozambique north" }),
    null,
    NOW
  )
  assert.deepEqual(second.clonedFrom?.destinations, {
    flood_depth_points: "flood_depth_moz2_points",
    depth: "flood_depth_moz2_depth"
  })
  assert.equal(second.clonedFrom?.id, "flood_depth_moz")
})

test("run output is translated to the copy's destinations", async () => {
  const copy = await cloneDefinition(original(), request(), null, NOW)
  const out = renameClonedOutputs(
    {
      data: { flood_depth_points: [{ depth: 1 }] },
      tables: [{ tableId: "flood_depth_points", path: "a.csv" }],
      rasters: [{ layerId: "depth", path: "d.tif" }],
      state: { cursor: 1 }
    },
    copy
  )
  assert.deepEqual(Object.keys(out.data!), ["flood_depth_moz_points"])
  assert.equal(out.tables![0].tableId, "flood_depth_moz_points")
  assert.equal(out.rasters![0].layerId, "flood_depth_moz_depth")
  assert.deepEqual(out.state, { cursor: 1 })
  // Not a clone: unchanged
  const plain = { rasters: [{ layerId: "depth" }] }
  assert.equal(renameClonedOutputs(plain, HAND), plain)
})

test("validation refuses a clone map that points outside the destinations", () => {
  const bad = { ...HAND, clonedFrom: { id: "x", origin: "source", version: 1, area: "A", at: NOW.toISOString(), destinations: { depth: "elsewhere" } } }
  assert.throws(() => validateDefinition(bad as IntegrationDefinition), /must name one of this source's destinations/)
})

/** A builder source reading a places table. */
function builderSource(): IntegrationDefinition {
  const recipe: Recipe = {
    connector: "web_api",
    connectorVersion: 1,
    config: {
      source: { url: "https://example.org/api/cases", auth: "key" },
      columns: [
        { from: "Region", id: "region", type: "place" },
        { from: "Cases", id: "cases", type: "number" }
      ],
      cleanup: {},
      places: { column: "region", table: "mwi_regions", nameColumn: "name", codeColumn: "code", matches: { Lilongwe: "MW-LL" } },
      writeMode: "replace"
    }
  }
  return {
    id: "cases_mwi",
    name: { _base: "en", en: "Cases Malawi" },
    source: { name: { _base: "en", en: "Cases API" } },
    trigger: { cron: "0 3 * * *" },
    runtime: "python",
    destinations: [{ kind: "table", tableId: "cases_mwi", action: "replace", columns: [{ id: "region", type: "text" }] }],
    secrets: ["api_key"],
    inputs: { places: { kind: "table", tableId: "mwi_regions", format: "csv" } },
    recipe,
    code: "",
    contract: 2
  }
}

test("a builder source is rebuilt under the new id, its key named but not copied", async () => {
  const copy = await cloneDefinition(
    original(builderSource(), "built"),
    parseCloneRequest({ id: "cases_moz", name: "Cases Mozambique", area: "Mozambique", inputs: { places: "moz_regions" } }),
    LIBRARY,
    NOW
  )
  assert.equal(copy.id, "cases_moz")
  assert.equal(copy.destinations[0].kind === "table" && copy.destinations[0].tableId, "cases_moz")
  assert.deepEqual(copy.secrets, ["api_key"])
  assert.equal(copy.recipe?.config.places?.table, "moz_regions")
  assert.equal(copy.inputs?.places.kind === "table" && copy.inputs.places.tableId, "moz_regions")
  assert.equal(copy.trigger.cron, undefined)
  assert.deepEqual(copy.clonedFrom?.destinations, {})
  assert.equal(copy.clonedFrom?.origin, "built")
  assert.ok(copy.code.includes("def run(ctx)"))

  await assert.rejects(
    cloneDefinition(original(builderSource(), "built"), request({ id: "cases_moz", destinations: { cases_mwi: "other" } }), LIBRARY, NOW),
    /cannot be renamed/
  )
})
