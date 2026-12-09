import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { AddressInfo } from "node:net"
import { Server } from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import pg from "pg"
import { createUser } from "../src/auth.js"
import { migrate } from "../src/migrations.js"
import { RasterStore } from "../src/rasterStore.js"
import { enableOutDbSession } from "../src/rasterSql.js"
import { createApiServer } from "../src/server.js"
import { TileRenderer } from "../src/tiles.js"
import { zonalMeans } from "../src/zonal.js"
import { startTestDb, TestDb } from "./helpers/pg.js"

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations")

/** Values 1..16 row by row on a 4x4 grid over [0,0,4,4] */
const PLAIN = "22222222-2222-2222-2222-222222222222"
/** The same grid with pixel 1 at the band nodata (-1) and pixel 2 at -9999 */
const HOLES = "33333333-3333-3333-3333-333333333333"
/** PLAIN as an out-db raster over a GeoTIFF, the way promoted snapshots register */
const OUTDB = "44444444-4444-4444-4444-444444444444"
/** PLAIN as one 4x4 tile */
const SINGLE = "55555555-5555-5555-5555-555555555555"

let db: TestDb
let pool: pg.Pool
let server: Server
let base: string
let cookie: string
let storeDir: string

/** Registers a 4x4 EPSG:4326 snapshot, by default in 2x2 tiles so means span tiles. */
async function addSnapshot(id: string, values: number[][], runId: string, tileSize = 2) {
  await pool.query(
    `INSERT INTO app.raster_snapshots (id, layer_id, observed_at, footprint, crs, bands, run_id, status)
     VALUES ($1, 'zl', '2026-08-01T00:00:00Z',
             ST_GeomFromText('POLYGON((0 0, 4 0, 4 4, 0 4, 0 0))', 4326),
             'EPSG:4326', '["v"]', $2, 'promoted')`,
    [id, runId]
  )
  await pool.query(
    `INSERT INTO data.rasters (layer_id, snapshot_id, observed_at, observed_end, rast)
     SELECT 'zl', $1, '2026-08-01T00:00:00Z', NULL,
            ST_Tile(
              ST_SetValues(
                ST_AddBand(ST_MakeEmptyRaster(4, 4, 0, 4, 1, -1, 0, 0, 4326), '32BF'::text, 0::float8, -1::float8),
                1, 1, 1, $2::float8[][]
              ),
              $3::int, $3::int
            )`,
    [id, values, tileSize]
  )
}

before(async () => {
  db = await startTestDb()
  pool = new pg.Pool({ connectionString: db.url, max: 5 })
  await migrate(pool, MIGRATIONS_DIR)
  await createUser(pool, "root@example.org", "rootpw-123456", "admin")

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
  const run = await pool.query(
    `INSERT INTO app.runs (integration_id, trigger, status) VALUES ('zl_int', 'manual', 'succeeded') RETURNING id`
  )
  const runId = run.rows[0].id
  await addSnapshot(PLAIN, [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16]], runId)
  await addSnapshot(HOLES, [[-1, -9999, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16]], runId)
  await addSnapshot(SINGLE, [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16]], runId, 4)

  // PostGIS writes the GeoTIFF (no host GDAL needed); the file sits under
  // tmpdir, which the test database container mounts at the same path
  await pool.query(
    `INSERT INTO app.raster_snapshots (id, layer_id, observed_at, footprint, crs, bands, run_id, status)
     VALUES ($1, 'zl', '2026-08-02T00:00:00Z',
             ST_GeomFromText('POLYGON((0 0, 4 0, 4 4, 0 4, 0 0))', 4326),
             'EPSG:4326', '["v"]', $2, 'promoted')`,
    [OUTDB, runId]
  )
  const client = await pool.connect()
  try {
    await enableOutDbSession(client)
    const tiff = await client.query(
      `SELECT ST_AsGDALRaster(ST_Union(rast), 'GTiff') AS bytes FROM data.rasters WHERE snapshot_id = $1`,
      [PLAIN]
    )
    storeDir = await mkdtemp(path.join(tmpdir(), "zonal-test-"))
    await chmod(storeDir, 0o755)
    const tifPath = path.join(storeDir, "plain.tif")
    await writeFile(tifPath, tiff.rows[0].bytes)
    await chmod(tifPath, 0o644)
    await client.query(
      `INSERT INTO data.rasters (layer_id, snapshot_id, observed_at, observed_end, rast)
       SELECT 'zl', $1, '2026-08-02T00:00:00Z', NULL,
              ST_Tile(ST_AddBand(ST_MakeEmptyRaster(4, 4, 0, 4, 1, -1, 0, 0, 4326), 1, $2::text, ARRAY[1]), 2, 2)`,
      [OUTDB, tifPath]
    )
  } finally {
    client.release()
  }

  await pool.query(
    `CREATE TABLE data.tst_admin_areas (pcode text, name text, level int, parent_pcode text, geom geometry)`
  )
  await pool.query(
    `INSERT INTO data.tst_admin_areas (pcode, name, level, parent_pcode, geom) VALUES
       ('LEFT',  'Left',  1, NULL, ST_GeomFromText('MULTIPOLYGON(((0 0, 2 0, 2 4, 0 4, 0 0)))', 4326)),
       ('RIGHT', 'Right', 1, NULL, ST_GeomFromText('MULTIPOLYGON(((2 0, 4 0, 4 4, 2 4, 2 0)))', 4326)),
       ('TINY',  'Tiny',  1, NULL, ST_GeomFromText('POLYGON((2.6 0.6, 2.9 0.6, 2.9 0.9, 2.6 0.9, 2.6 0.6))', 4326)),
       ('AWAY',  'Away',  1, NULL, ST_GeomFromText('POLYGON((50 50, 51 50, 51 51, 50 51, 50 50))', 4326)),
       ('L2',    'Whole', 2, 'LEFT', ST_GeomFromText('POLYGON((0 0, 4 0, 4 4, 0 4, 0 0))', 4326)),
       -- Left half, plus a strip above the raster running along its top edge
       ('EDGE',  'Edge',  3, NULL, ST_GeomFromText('POLYGON((0 0, 2 0, 2 4, 4 4, 4 5, 0 5, 0 0))', 4326)),
       -- Left half, the left pixel column of the bottom-right tile, and the right
       -- pixel column of the top-right tile, which runs along the bottom-right
       -- tile's top edge from outside it
       ('MULTI', 'Multi', 4, NULL, ST_GeomFromText(
          'MULTIPOLYGON(((0 0, 2 0, 2 4, 0 4, 0 0)), ((2 0, 3 0, 3 2, 2 2, 2 0)), ((3 2, 4 2, 4 4, 3 4, 3 2)))', 4326))`
  )
  await pool.query(`CREATE TABLE data.users (pcode text, level int, geom geometry)`)

  server = createApiServer(pool, new TileRenderer(new RasterStore("/nonexistent"), "/nonexistent"))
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

test("zonal mean averages the pixels inside each polygon", async () => {
  const values = await zonalMeans(pool, PLAIN, "tst_admin_areas", 1, 1)
  assert.deepEqual(values.LEFT, { mean: 7.5, pixels: 8 })
  assert.deepEqual(values.RIGHT, { mean: 9.5, pixels: 8 })

  // The same through the endpoint
  const res = await fetch(
    `${base}/api/layers/zl/zonal?snapshot=${PLAIN}&table=tst_admin_areas&level=1&band=v`,
    { headers: { cookie } }
  )
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.deepEqual(body.values.LEFT, { mean: 7.5, pixels: 8 })
  assert.deepEqual(body.values.RIGHT, { mean: 9.5, pixels: 8 })
})

test("out-db registered tiles average the same way", async () => {
  const values = await zonalMeans(pool, OUTDB, "tst_admin_areas", 1, 1)
  assert.deepEqual(values.LEFT, { mean: 7.5, pixels: 8 })
  assert.deepEqual(values.RIGHT, { mean: 9.5, pixels: 8 })
})

test("nodata and values at or below -9000 are left out", async () => {
  const values = await zonalMeans(pool, HOLES, "tst_admin_areas", 1, 1)
  // Left half without 1 and 2: 5,6,9,10,13,14
  assert.deepEqual(values.LEFT, { mean: 9.5, pixels: 6 })
  assert.deepEqual(values.RIGHT, { mean: 9.5, pixels: 8 })
})

test("a polygon with no pixel centre inside gives pixels 0 and mean null", async () => {
  const values = await zonalMeans(pool, PLAIN, "tst_admin_areas", 1, 1)
  assert.deepEqual(values.TINY, { mean: null, pixels: 0 })
  // Outside the raster altogether, still listed
  assert.deepEqual(values.AWAY, { mean: null, pixels: 0 })
})

test("rejects a table that is not an admin_areas table", async () => {
  for (const table of ["users", "ago_admin_areas;drop", "missing_admin_areas"]) {
    const res = await fetch(
      `${base}/api/layers/zl/zonal?snapshot=${PLAIN}&table=${encodeURIComponent(table)}&level=1`,
      { headers: { cookie } }
    )
    assert.equal(res.status, 400, table)
  }
  await assert.rejects(zonalMeans(pool, PLAIN, "users", 1, 1))
})

test("an area running along a tile's top edge from outside picks up no pixels there", async () => {
  // One tile: the strip above the raster must not burn the top row in
  for (const snapshot of [SINGLE, PLAIN]) {
    const values = await zonalMeans(pool, snapshot, "tst_admin_areas", 3, 1)
    assert.deepEqual(values.EDGE, { mean: 7.5, pixels: 8 }, snapshot)
  }
  // 2x2 tiles: the bottom-right tile is overlapped (11, 15) and also bordered
  // along its top edge by the top-right part, whose own pixels are 4 and 8
  const multi = await zonalMeans(pool, PLAIN, "tst_admin_areas", 4, 1)
  const expected = [1, 2, 5, 6, 9, 10, 13, 14, 11, 15, 4, 8]
  assert.deepEqual(multi.MULTI, { mean: expected.reduce((a, b) => a + b) / expected.length, pixels: expected.length })
})

test("level 2 rows are not included when level=1", async () => {
  const values = await zonalMeans(pool, PLAIN, "tst_admin_areas", 1, 1)
  assert.deepEqual(Object.keys(values).sort(), ["AWAY", "LEFT", "RIGHT", "TINY"])
  const level2 = await zonalMeans(pool, PLAIN, "tst_admin_areas", 2, 1)
  assert.deepEqual(level2, { L2: { mean: 8.5, pixels: 16 } })
})

test("zonal endpoint requires a session and rejects bad requests", async () => {
  const url = (query: string) => `${base}/api/layers/zl/zonal?${query}`
  assert.equal((await fetch(url(`snapshot=${PLAIN}&table=tst_admin_areas&level=1`))).status, 401)
  const get = async (query: string) => (await fetch(url(query), { headers: { cookie } })).status
  assert.equal(await get(`table=tst_admin_areas&level=1`), 400)
  assert.equal(await get(`snapshot=not-a-uuid&table=tst_admin_areas&level=1`), 400)
  assert.equal(await get(`snapshot=${PLAIN}&table=tst_admin_areas&level=x`), 400)
  assert.equal(await get(`snapshot=${PLAIN}&table=tst_admin_areas`), 400)
  assert.equal(await get(`snapshot=00000000-0000-0000-0000-000000000000&table=tst_admin_areas&level=1`), 404)
  assert.equal(await get(`snapshot=${PLAIN}&table=tst_admin_areas&level=1&band=nope`), 404)
})
