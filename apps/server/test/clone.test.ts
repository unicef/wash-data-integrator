import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { AddressInfo } from "node:net"
import { Server } from "node:http"
import path from "node:path"
import pg from "pg"
import { fileURLToPath } from "node:url"
import { IntegrationDefinition } from "@data-integrator/definitions"
import { migrate } from "../src/migrations.js"
import { createApiToken, createUser } from "../src/auth.js"
import { createApiServer } from "../src/server.js"
import { installIntegration } from "../src/install.js"
import { getSecrets, setSecret } from "../src/secrets.js"
import { TileRenderer } from "../src/tiles.js"
import { RasterStore } from "../src/rasterStore.js"
import { startTestDb, TestDb } from "./helpers/pg.js"

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations")

/** A shipped library entry: a raster layer whose code names its own id. */
const ENTRY = {
  id: "lib_rain",
  name: { _base: "en", en: "Rainfall" },
  source: { name: { _base: "en", en: "Rain source" } },
  trigger: { cron: "0 6 * * *" },
  runtime: "node",
  destinations: [
    { kind: "raster", layerId: "rain", temporality: "time-series", bands: [{ id: "mm" }] }
  ],
  code: "",
  contract: 2
}

/** An installed hand-written source with a secret and a schedule. */
const INSTALLED: IntegrationDefinition = {
  id: "wells_mwi",
  name: { _base: "en", en: "Wells Malawi" },
  trigger: { cron: "0 4 * * *" },
  secrets: ["api_token"],
  aoi: { bbox: [32, -17, 36, -9], countries: ["MWI"] },
  runtime: "node",
  destinations: [{ kind: "table", tableId: "wells_mwi", action: "replace", columns: [{ id: "name", type: "text" }] }],
  code: "export default async function run() { return { data: { wells_mwi: [] } } }",
  contract: 2
}

let db: TestDb
let pool: pg.Pool
let server: Server
let base: string
let libraryPath: string
let viewerBearer: string
let editorBearer: string
let editorId: string
const key = randomBytes(32)

before(async () => {
  db = await startTestDb()
  pool = new pg.Pool({ connectionString: db.url })
  await migrate(pool, MIGRATIONS_DIR)
  process.env.INTEGRATOR_SECRET_KEY = key.toString("hex")

  libraryPath = await mkdtemp(path.join(tmpdir(), "clone-test-"))
  await mkdir(path.join(libraryPath, "integrations", "lib_rain"), { recursive: true })
  await writeFile(path.join(libraryPath, "integrations", "lib_rain", "definition.json"), JSON.stringify(ENTRY))
  await writeFile(
    path.join(libraryPath, "integrations", "lib_rain", "code.mjs"),
    "export default async function run() { return {} }\n"
  )

  const viewer = await createUser(pool, "viewer@example.org", "hunter2hunter2", "viewer")
  viewerBearer = await createApiToken(pool, viewer.id, "viewer-token")
  const editor = await createUser(pool, "editor@example.org", "hunter2hunter2", "editor")
  editorId = editor.id
  editorBearer = await createApiToken(pool, editor.id, "editor-token")

  await installIntegration(pool, INSTALLED)
  await setSecret(pool, key, "wells_mwi", "api_token", "s3cr3t-value")

  server = createApiServer(
    pool,
    new TileRenderer(new RasterStore("/nonexistent"), "/nonexistent"),
    null, null, null, null, null, null,
    libraryPath
  )
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  delete process.env.INTEGRATOR_SECRET_KEY
  server?.close()
  await pool?.end()
  await db?.stop()
  await rm(libraryPath, { recursive: true, force: true })
})

function call(pathname: string, bearer: string, init?: RequestInit): Promise<Response> {
  return fetch(`${base}${pathname}`, {
    ...init,
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", ...init?.headers }
  })
}

const post = (pathname: string, bearer: string, body: unknown) =>
  call(pathname, bearer, { method: "POST", body: JSON.stringify(body) })

test("clone a library entry: a new paused source with renamed layers and a link back", async () => {
  assert.equal((await call("/api/clone/library/lib_rain", viewerBearer)).status, 403)
  assert.equal((await post("/api/clone/library/lib_rain", viewerBearer, { id: "x", name: "x", area: "x" })).status, 403)
  assert.equal((await call("/api/clone/library/nope", editorBearer)).status, 404)

  const form = await (await call("/api/clone/library/lib_rain", editorBearer)).json()
  assert.equal(form.origin, "shipped")
  assert.equal(form.definition.id, "lib_rain")
  assert.equal(form.definition.code, undefined)

  const res = await post("/api/clone/library/lib_rain", editorBearer, {
    id: "rain_moz",
    name: "Rainfall Mozambique",
    area: "Mozambique",
    aoi: { bbox: [30, -27, 41, -10], countries: ["MOZ"] }
  })
  assert.equal(res.status, 200)
  const result = await res.json()
  assert.deepEqual(result, { id: "rain_moz", version: 1, enabled: false, secretsToSet: [], destinations: { rain: "rain_moz_rain" } })

  const row = (await pool.query("SELECT definition, enabled FROM app.integrations WHERE id = 'rain_moz'")).rows[0]
  assert.equal(row.enabled, false)
  assert.deepEqual(row.definition.trigger, {})
  assert.equal(row.definition.clonedFrom.id, "lib_rain")
  assert.equal(row.definition.clonedFrom.area, "Mozambique")
  assert.equal(row.definition.code, "export default async function run() { return {} }\n")
  const owner = await pool.query("SELECT created_by FROM app.integration_versions WHERE integration_id = 'rain_moz'")
  assert.equal(owner.rows[0].created_by, editorId)
  const layer = await pool.query("SELECT integration_id FROM app.raster_layers WHERE id = 'rain_moz_rain'")
  assert.equal(layer.rows[0].integration_id, "rain_moz")

  // The library entry is still not installed: the copy took no ids of its own
  const library = await (await call("/api/library", editorBearer)).json()
  assert.equal(library.entries.find((e: { id: string }) => e.id === "lib_rain").status, "not_installed")
})

test("clone an installed source: secret names only, never values", async () => {
  const refused = await post("/api/clone/source/wells_mwi", editorBearer, {
    id: "wells_moz", name: "Wells Mozambique", area: "Mozambique", secrets: { api_token: "copied" }
  })
  assert.equal(refused.status, 400)

  const res = await post("/api/clone/source/wells_mwi", editorBearer, { id: "wells_moz", name: "Wells Mozambique", area: "Mozambique" })
  assert.equal(res.status, 200)
  const result = await res.json()
  assert.deepEqual(result.secretsToSet, ["api_token"])
  assert.deepEqual(result.destinations, { wells_mwi: "wells_moz" })
  const values = await pool.query("SELECT 1 FROM app.integration_secrets WHERE integration_id = 'wells_moz'")
  assert.equal(values.rows.length, 0)
  // The original keeps its own
  assert.deepEqual(await getSecrets(pool, key, "wells_mwi", ["api_token"]), { api_token: "s3cr3t-value" })
  const copy = (await pool.query("SELECT definition FROM app.integrations WHERE id = 'wells_moz'")).rows[0].definition
  assert.deepEqual(copy.aoi, INSTALLED.aoi)
  assert.equal(copy.clonedFrom.origin, "source")
  assert.equal(copy.clonedFrom.version, 1)
})

test("refuses ids in use, by a source, a library entry or another source's tables", async () => {
  const taken = await post("/api/clone/library/lib_rain", editorBearer, { id: "wells_mwi", name: "x", area: "x" })
  assert.equal(taken.status, 409)
  const library = await post("/api/clone/source/wells_mwi", editorBearer, { id: "lib_rain", name: "x", area: "x" })
  assert.equal(library.status, 409)
  // Another source's table, and another source's layer (tables and layers share the catalog)
  const table = await post("/api/clone/source/wells_mwi", editorBearer, {
    id: "wells_zmb", name: "x", area: "Zambia", destinations: { wells_mwi: "wells_moz" }
  })
  assert.equal(table.status, 409)
  const layer = await post("/api/clone/source/wells_mwi", editorBearer, {
    id: "wells_zmb", name: "x", area: "Zambia", destinations: { wells_mwi: "rain_moz_rain" }
  })
  assert.equal(layer.status, 409)
  const badId = await post("/api/clone/source/wells_mwi", editorBearer, { id: "Wells-ZMB", name: "x", area: "Zambia" })
  assert.equal(badId.status, 400)
  assert.equal((await pool.query("SELECT 1 FROM app.integrations WHERE id IN ('wells_zmb', 'Wells-ZMB')")).rows.length, 0)
})

test("a copy is switched on only after a successful run of its current version", async () => {
  const enable = () => call("/api/integrations/rain_moz/enabled", editorBearer, { method: "PUT", body: JSON.stringify({ enabled: true }) })
  assert.equal((await enable()).status, 409)

  // A failed run does not count
  await pool.query(
    `INSERT INTO app.runs (integration_id, trigger, status, started_at, finished_at, definition_version)
     VALUES ('rain_moz', 'manual', 'failed', now() - interval '2 minutes', now(), 1)`
  )
  assert.equal((await enable()).status, 409)
  await pool.query(
    `INSERT INTO app.runs (integration_id, trigger, status, started_at, finished_at, definition_version)
     VALUES ('rain_moz', 'manual', 'succeeded', now() - interval '1 minute', now(), 1)`
  )
  const ok = await enable()
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { enabled: true })

  // Sources that are not copies are never held back
  const plain = await call("/api/integrations/wells_mwi/enabled", editorBearer, { method: "PUT", body: JSON.stringify({ enabled: true }) })
  assert.equal(plain.status, 200)
})
