import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { AddressInfo } from "node:net"
import { Server } from "node:http"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import pg from "pg"
import { createUser } from "../src/auth.js"
import { migrate } from "../src/migrations.js"
import { RasterStore } from "../src/rasterStore.js"
import { createApiServer } from "../src/server.js"
import { TileRenderer } from "../src/tiles.js"
import { MAX_WINDOW_PIXELS, zonalMeans } from "../src/zonal.js"
import { startTestDb, TestDb } from "./helpers/pg.js"

const execFileP = promisify(execFile)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = path.join(HERE, "..", "migrations")
const ZONAL_SOURCE = path.join(HERE, "..", "src", "zonal.ts")

/** Values 1..16 row by row on a 4x4 EPSG:4326 grid over [0,0,4,4] */
const PLAIN = "22222222-2222-2222-2222-222222222222"
/** The same grid with pixel 1 at the band nodata (-1) and pixel 2 at -9999 */
const HOLES = "33333333-3333-3333-3333-333333333333"
/** PLAIN split into two adjacent 2x4 files */
const SPLIT = "44444444-4444-4444-4444-444444444444"
/** PLAIN's values on a 4x4 EPSG:3857 grid over [0,0,400000,400000] */
const MERCATOR = "55555555-5555-5555-5555-555555555555"
/** A 20x15 grid over [100,0,120,15] holding 1..300, one pixel per area */
const MANY = "66666666-6666-6666-6666-666666666666"
/** A snapshot whose only file is missing from the store */
const BROKEN = "77777777-7777-7777-7777-777777777777"
/** PLAIN's values in a file with no nodata tag, of layer zn, whose band declares nodata 3 */
const UNTAGGED = "88888888-8888-8888-8888-888888888888"

const ROWS = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16]]
const HOLE_ROWS = [[-1, -9999, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16]]

let db: TestDb
let pool: pg.Pool
let server: Server
let base: string
let cookie: string
let storeDir: string
let store: RasterStore
let runId: string

/**
 * Writes a GeoTIFF into the store from rows of values (top row first): an
 * ASCII grid turned into a Float32 GeoTIFF by gdal_translate.
 */
async function writeRaster(
  relPath: string,
  rows: number[][],
  origin: { x: number; y: number; cell: number },
  srs: string,
  nodataTag = true
): Promise<void> {
  const abs = store.absolute(relPath)
  await mkdir(path.dirname(abs), { recursive: true })
  const asc = `${abs}.asc`
  const header = [
    `ncols ${rows[0].length}`,
    `nrows ${rows.length}`,
    `xllcorner ${origin.x}`,
    `yllcorner ${origin.y}`,
    `cellsize ${origin.cell}`,
    ...(nodataTag ? ["NODATA_value -1"] : [])
  ]
  await writeFile(asc, [...header, ...rows.map(r => r.join(" "))].join("\n") + "\n")
  await execFileP("gdal_translate", ["-q", "-of", "GTiff", "-ot", "Float32", "-a_srs", srs, asc, abs])
  await rm(asc, { force: true })
}

/** Registers a promoted snapshot of a layer (zl by default) and its files. */
async function addSnapshot(
  id: string,
  files: { path: string; bbox: [number, number, number, number] }[],
  layerId = "zl"
) {
  await pool.query(
    `INSERT INTO app.raster_snapshots (id, layer_id, observed_at, footprint, crs, bands, run_id, status)
     VALUES ($1, $3, '2026-08-01T00:00:00Z', ST_MakeEnvelope(0, 0, 4, 4, 4326), 'EPSG:4326', '["v"]', $2, 'promoted')`,
    [id, runId, layerId]
  )
  for (const [ordinal, file] of files.entries()) {
    await pool.query(
      `INSERT INTO app.raster_sources (snapshot_id, ordinal, path, footprint)
       VALUES ($1, $2, $3, ST_MakeEnvelope($4, $5, $6, $7, 4326))`,
      [id, ordinal, file.path, ...file.bbox]
    )
  }
}

/** Latitude of a web mercator y, in degrees. */
function mercatorLat(y: number): number {
  return (Math.atan(Math.sinh(y / 6378137)) * 180) / Math.PI
}

/** Longitude of a web mercator x, in degrees. */
function mercatorLon(x: number): number {
  return (x / 6378137) * (180 / Math.PI)
}

/** WKT of the rectangle [w, s, e, n]. */
function box(w: number, s: number, e: number, n: number): string {
  return `POLYGON((${w} ${s}, ${e} ${s}, ${e} ${n}, ${w} ${n}, ${w} ${s}))`
}

/** Temp directories the zonal pipeline leaves behind. */
async function zonalTempDirs(): Promise<string[]> {
  return (await readdir(tmpdir())).filter(name => name.startsWith("zonal-"))
}

before(async () => {
  db = await startTestDb()
  pool = new pg.Pool({ connectionString: db.url, max: 5 })
  await migrate(pool, MIGRATIONS_DIR)
  await createUser(pool, "root@example.org", "rootpw-123456", "admin")

  storeDir = await mkdtemp(path.join(tmpdir(), "zonaltest-store-"))
  store = new RasterStore(storeDir)

  // The version FK is deferred, so the pair goes in one transaction
  await pool.query(
    `BEGIN;
     INSERT INTO app.integrations (id, definition, version) VALUES ('zl_int', '{}', 1);
     INSERT INTO app.integration_versions (integration_id, version, definition) VALUES ('zl_int', 1, '{}');
     COMMIT`
  )
  await pool.query(
    `INSERT INTO app.raster_layers (id, integration_id, name, temporality, bands)
     VALUES ('zl', 'zl_int', '{"_base": "en", "en": "Zonal"}', 'time-series',
             '[{"id": "v", "name": {"_base": "en", "en": "V"}, "nodata": -1}]')`
  )
  await pool.query(
    `INSERT INTO app.raster_layers (id, integration_id, name, temporality, bands)
     VALUES ('zn', 'zl_int', '{"_base": "en", "en": "Declared nodata"}', 'time-series',
             '[{"id": "v", "name": {"_base": "en", "en": "V"}, "nodata": 3}]')`
  )
  const run = await pool.query(
    `INSERT INTO app.runs (integration_id, trigger, status) VALUES ('zl_int', 'manual', 'succeeded') RETURNING id`
  )
  runId = run.rows[0].id

  const unit = { x: 0, y: 0, cell: 1 }
  await writeRaster("zl/plain.tif", ROWS, unit, "EPSG:4326")
  await writeRaster("zl/holes.tif", HOLE_ROWS, unit, "EPSG:4326")
  await writeRaster("zl/left.tif", ROWS.map(r => r.slice(0, 2)), unit, "EPSG:4326")
  await writeRaster("zl/right.tif", ROWS.map(r => r.slice(2)), { x: 2, y: 0, cell: 1 }, "EPSG:4326")
  await writeRaster("zn/untagged.tif", ROWS, unit, "EPSG:4326", false)
  await writeRaster("zl/merc.tif", ROWS, { x: 0, y: 0, cell: 100_000 }, "EPSG:3857")
  const many: number[][] = []
  for (let r = 0; r < 15; r++) many.push(Array.from({ length: 20 }, (_, c) => r * 20 + c + 1))
  await writeRaster("zl/many.tif", many, { x: 100, y: 0, cell: 1 }, "EPSG:4326")

  await addSnapshot(PLAIN, [{ path: "zl/plain.tif", bbox: [0, 0, 4, 4] }])
  await addSnapshot(HOLES, [{ path: "zl/holes.tif", bbox: [0, 0, 4, 4] }])
  await addSnapshot(SPLIT, [
    { path: "zl/left.tif", bbox: [0, 0, 2, 4] },
    { path: "zl/right.tif", bbox: [2, 0, 4, 4] }
  ])
  await addSnapshot(MERCATOR, [{ path: "zl/merc.tif", bbox: [0, 0, mercatorLon(400_000), mercatorLat(400_000)] }])
  await addSnapshot(MANY, [{ path: "zl/many.tif", bbox: [100, 0, 120, 15] }])
  await addSnapshot(UNTAGGED, [{ path: "zn/untagged.tif", bbox: [0, 0, 4, 4] }], "zn")
  await addSnapshot(BROKEN, [{ path: "zl/missing.tif", bbox: [0, 0, 4, 4] }])

  await pool.query(
    `CREATE TABLE data.test_admin_areas (pcode text, name text, level int, parent_pcode text, geom geometry)`
  )
  const rows: [string, number, string][] = [
    ["LEFT", 1, "MULTIPOLYGON(((0 0, 2 0, 2 4, 0 4, 0 0)))"],
    ["RIGHT", 1, "MULTIPOLYGON(((2 0, 4 0, 4 4, 2 4, 2 0)))"],
    ["TINY", 1, box(2.6, 0.6, 2.9, 0.9)],
    ["AWAY", 1, box(50, 50, 51, 51)],
    ["L2", 2, box(0, 0, 4, 4)],
    // Left half, plus a strip above the raster running along its top edge
    ["EDGE", 3, "POLYGON((0 0, 2 0, 2 4, 4 4, 4 5, 0 5, 0 0))"],
    // Left half, the left column of the bottom-right quarter, and the right
    // column of the top-right quarter
    ["MULTI", 4, "MULTIPOLYGON(((0 0, 2 0, 2 4, 0 4, 0 0)), ((2 0, 3 0, 3 2, 2 2, 2 0)), ((3 2, 4 2, 4 4, 3 4, 3 2)))"],
    // The halves of the mercator grid, in degrees
    ["MLEFT", 5, box(0, 0, mercatorLon(200_000), mercatorLat(400_000))],
    ["MRIGHT", 5, box(mercatorLon(200_000), 0, mercatorLon(400_000), mercatorLat(400_000))],
    // Bottom-left quarter of the raster and as much again outside it
    ["PARTLY", 7, box(-2, -2, 2, 2)],
    // One pcode in two rows: both halves pool into one area
    ["DUP", 8, box(0, 0, 2, 4)],
    ["DUP", 8, box(2, 0, 4, 4)]
  ]
  // 300 areas, each around one pixel centre of the MANY grid
  for (let r = 0; r < 15; r++) {
    for (let c = 0; c < 20; c++) {
      const x = 100 + c
      const y = 14 - r
      rows.push([`M${r * 20 + c + 1}`, 6, box(x + 0.25, y + 0.25, x + 0.75, y + 0.75)])
    }
  }
  for (const [pcode, level, wkt] of rows) {
    await pool.query(
      `INSERT INTO data.test_admin_areas (pcode, name, level, geom) VALUES ($1, $1, $2, ST_GeomFromText($3, 4326))`,
      [pcode, level, wkt]
    )
  }
  await pool.query(`CREATE TABLE data.users (pcode text, level int, geom geometry)`)

  server = createApiServer(pool, new TileRenderer(store, "/nonexistent"), null, null, store)
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const login = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "root@example.org", password: "rootpw-123456" })
  })
  cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]
}, { timeout: 120_000 })

after(async () => {
  await new Promise<void>(resolve => server?.close(() => resolve()))
  await pool?.end()
  await db?.stop()
  if (storeDir) await rm(storeDir, { recursive: true, force: true })
})

const deps = () => ({ pool, store })

test("zonal mean averages the pixels inside each polygon", async () => {
  const values = await zonalMeans(deps(), PLAIN, "test_admin_areas", 1, 1)
  assert.deepEqual(values.LEFT, { mean: 7.5, pixels: 8 })
  assert.deepEqual(values.RIGHT, { mean: 9.5, pixels: 8 })

  // The same through the endpoint
  const res = await fetch(
    `${base}/api/layers/zl/zonal?snapshot=${PLAIN}&table=test_admin_areas&level=1&band=v`,
    { headers: { cookie } }
  )
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.deepEqual(body.values.LEFT, { mean: 7.5, pixels: 8 })
  assert.deepEqual(body.values.RIGHT, { mean: 9.5, pixels: 8 })
})

test("nodata and values at or below -9000 are left out", async () => {
  const values = await zonalMeans(deps(), HOLES, "test_admin_areas", 1, 1)
  // Left half without 1 and 2: 5,6,9,10,13,14
  assert.deepEqual(values.LEFT, { mean: 9.5, pixels: 6 })
  assert.deepEqual(values.RIGHT, { mean: 9.5, pixels: 8 })
})

test("the nodata a layer declares is left out when the file has no nodata tag", async () => {
  // Without the declared value the file has no nodata: the right half is plain
  const raw = await zonalMeans(deps(), UNTAGGED, "test_admin_areas", 1, 1)
  assert.deepEqual(raw.RIGHT, { mean: 9.5, pixels: 8 })
  // The right half without 3: 4, 7, 8, 11, 12, 15, 16
  const right = { mean: 73 / 7, pixels: 7 }
  const declared = await zonalMeans(deps(), UNTAGGED, "test_admin_areas", 1, 1, { nodata: 3 })
  assert.deepEqual(declared.RIGHT, right)
  assert.deepEqual(declared.LEFT, { mean: 7.5, pixels: 8 })

  // The endpoint passes the band's declared nodata (3 on layer zn)
  const res = await fetch(
    `${base}/api/layers/zn/zonal?snapshot=${UNTAGGED}&table=test_admin_areas&level=1&band=v`,
    { headers: { cookie } }
  )
  assert.equal(res.status, 200)
  assert.deepEqual((await res.json()).values.RIGHT, right)
})

test("an area window over the pixel limit is refused with 400 before the window is read", async () => {
  assert.equal(MAX_WINDOW_PIXELS, 50_000_000)
  // Level 2 covers the whole 4x4 grid: 16 pixels
  const commands: string[] = []
  await assert.rejects(
    zonalMeans(deps(), PLAIN, "test_admin_areas", 2, 1, { maxPixels: 15, onCommand: c => commands.push(c) }),
    (err: Error & { status?: number }) => {
      assert.equal(err.status, 400)
      assert.match(err.message, /too large for this layer's resolution: 16 pixels, the limit is 15/)
      return true
    }
  )
  assert.ok(commands.includes("gdalinfo"), commands.join(","))
  assert.ok(!commands.includes("gdal_rasterize") && !commands.includes("gdal_translate"), commands.join(","))
  // At the limit it runs
  const atLimit = await zonalMeans(deps(), PLAIN, "test_admin_areas", 2, 1, { maxPixels: 16 })
  assert.deepEqual(atLimit, { L2: { mean: 8.5, pixels: 16 } })
})

test("a polygon with no pixel centre inside gives pixels 0 and mean null", async () => {
  const values = await zonalMeans(deps(), PLAIN, "test_admin_areas", 1, 1)
  assert.deepEqual(values.TINY, { mean: null, pixels: 0 })
  // Outside the raster altogether, still listed
  assert.deepEqual(values.AWAY, { mean: null, pixels: 0 })
})

test("an area running along the raster's top or left edge from outside counts no extra pixels", async () => {
  const edge = await zonalMeans(deps(), PLAIN, "test_admin_areas", 3, 1)
  assert.deepEqual(edge.EDGE, { mean: 7.5, pixels: 8 })
  const multi = await zonalMeans(deps(), PLAIN, "test_admin_areas", 4, 1)
  const expected = [1, 2, 5, 6, 9, 10, 13, 14, 11, 15, 4, 8]
  assert.deepEqual(multi.MULTI, { mean: expected.reduce((a, b) => a + b) / expected.length, pixels: expected.length })
})

test("an area partly outside the raster counts only the pixels inside", async () => {
  const values = await zonalMeans(deps(), PLAIN, "test_admin_areas", 7, 1)
  // Bottom-left quarter: 9, 10, 13, 14
  assert.deepEqual(values.PARTLY, { mean: 11.5, pixels: 4 })
})

test("a snapshot of two files is read as one", async () => {
  const values = await zonalMeans(deps(), SPLIT, "test_admin_areas", 1, 1)
  assert.deepEqual(values.LEFT, { mean: 7.5, pixels: 8 })
  assert.deepEqual(values.RIGHT, { mean: 9.5, pixels: 8 })
  const whole = await zonalMeans(deps(), SPLIT, "test_admin_areas", 2, 1)
  assert.deepEqual(whole, { L2: { mean: 8.5, pixels: 16 } })
})

test("a raster in EPSG:3857 is averaged after reprojecting the areas", async () => {
  const values = await zonalMeans(deps(), MERCATOR, "test_admin_areas", 5, 1)
  assert.deepEqual(values.MLEFT, { mean: 7.5, pixels: 8 })
  assert.deepEqual(values.MRIGHT, { mean: 9.5, pixels: 8 })
})

test("more than 255 areas keep distinct ids", async () => {
  const values = await zonalMeans(deps(), MANY, "test_admin_areas", 6, 1)
  assert.equal(Object.keys(values).length, 300)
  for (let n = 1; n <= 300; n++) assert.deepEqual(values[`M${n}`], { mean: n, pixels: 1 }, `M${n}`)
})

test("rows sharing a pcode pool into one area", async () => {
  const values = await zonalMeans(deps(), PLAIN, "test_admin_areas", 8, 1)
  assert.deepEqual(values, { DUP: { mean: 8.5, pixels: 16 } })
})

test("level 2 rows are not included when level=1", async () => {
  const values = await zonalMeans(deps(), PLAIN, "test_admin_areas", 1, 1)
  assert.deepEqual(Object.keys(values).sort(), ["AWAY", "LEFT", "RIGHT", "TINY"])
  const level2 = await zonalMeans(deps(), PLAIN, "test_admin_areas", 2, 1)
  assert.deepEqual(level2, { L2: { mean: 8.5, pixels: 16 } })
})

test("rejects a table that is not an admin_areas table", async () => {
  for (const table of ["users", "ago_admin_areas;drop", "missing_admin_areas"]) {
    const res = await fetch(
      `${base}/api/layers/zl/zonal?snapshot=${PLAIN}&table=${encodeURIComponent(table)}&level=1`,
      { headers: { cookie } }
    )
    assert.equal(res.status, 400, table)
  }
  await assert.rejects(zonalMeans(deps(), PLAIN, "users", 1, 1))
})

test("zonal endpoint requires a session and rejects bad requests", async () => {
  const url = (query: string) => `${base}/api/layers/zl/zonal?${query}`
  assert.equal((await fetch(url(`snapshot=${PLAIN}&table=test_admin_areas&level=1`))).status, 401)
  const get = async (query: string) => (await fetch(url(query), { headers: { cookie } })).status
  assert.equal(await get(`table=test_admin_areas&level=1`), 400)
  assert.equal(await get(`snapshot=not-a-uuid&table=test_admin_areas&level=1`), 400)
  assert.equal(await get(`snapshot=${PLAIN}&table=test_admin_areas&level=x`), 400)
  assert.equal(await get(`snapshot=${PLAIN}&table=test_admin_areas`), 400)
  assert.equal(await get(`snapshot=00000000-0000-0000-0000-000000000000&table=test_admin_areas&level=1`), 404)
  assert.equal(await get(`snapshot=${PLAIN}&table=test_admin_areas&level=1&band=nope`), 404)
})

test("a GDAL failure answers 500 and leaves no temp directory", async () => {
  const before = await zonalTempDirs()
  await assert.rejects(zonalMeans(deps(), BROKEN, "test_admin_areas", 1, 1))
  const res = await fetch(
    `${base}/api/layers/zl/zonal?snapshot=${BROKEN}&table=test_admin_areas&level=1`,
    { headers: { cookie } }
  )
  assert.equal(res.status, 500)
  assert.deepEqual(await zonalTempDirs(), before)
  // The server still answers afterwards
  const ok = await fetch(
    `${base}/api/layers/zl/zonal?snapshot=${PLAIN}&table=test_admin_areas&level=1`,
    { headers: { cookie } }
  )
  assert.equal(ok.status, 200)
})

test("no PostGIS raster function is used", async () => {
  const source = await readFile(ZONAL_SOURCE, "utf8")
  assert.doesNotMatch(source, /ST_(Clip|DumpValues|SummaryStats|Value|MapAlgebra|Tile)\b/)
})
