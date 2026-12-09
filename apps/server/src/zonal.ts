/**
 * Zonal means: the average of a raster snapshot's pixels over each polygon of
 * a country's admin areas table (data.<prefix>_admin_areas), so a large area
 * is scored on all its pixels rather than the one at its centre.
 *
 * The raster work runs in GDAL command-line tools, in child processes, never
 * in the database: SQL only reads the area polygons as GeoJSON. A failing or
 * hanging GDAL call fails one request and nothing else.
 *
 * Pipeline: the snapshot's files become one VRT; the areas are reprojected to
 * the raster's CRS when it is not EPSG:4326 and burnt into a zone raster
 * (Int32 area ids) on the VRT's own grid, over the window the areas cover;
 * the same window of the band is read as Float64; Node sums the pixels per
 * area.
 *
 * A pixel counts for an area when its centre falls inside the polygon (the
 * gdal_rasterize default). The file's band nodata, the nodata the layer
 * declares for the band, NaN and values at or below -9000 (the fill values
 * sources use for "no data") are left out. Areas with no pixel come back as
 * pixels 0, mean null. A window over MAX_WINDOW_PIXELS is refused before any
 * of it is read.
 */

import { execFile } from "node:child_process"
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import pg from "pg"
import { snapshotSources } from "./catalog.js"
import { ident } from "./destinations.js"
import { ClientError } from "./http.js"
import { RasterStore } from "./rasterStore.js"

const execFileP = promisify(execFile)

/** Mean and pixel count of one area. */
export interface ZonalValue {
  mean: number | null
  pixels: number
}

/** One admin area as the pipeline takes it: its pcode and its GeoJSON geometry in EPSG:4326. */
export interface ZonalArea {
  pcode: string
  /** GeoJSON geometry object (lon/lat); null burns nothing */
  geometry: { type: string; coordinates?: unknown; geometries?: unknown[] } | null
}

/** Admin areas tables the endpoint may read (data schema). */
const ADMIN_AREAS_TABLE = /^[a-z][a-z0-9_]*_admin_areas$/

/** Values at or below this are fill values, not readings. */
const FILL_THRESHOLD = -9000

/** Longest any one GDAL call may run. */
const GDAL_TIMEOUT_MS = 60_000

/** Zonal computations allowed at once (the server has 2 CPUs); further ones queue. */
const MAX_CONCURRENT = 2

/**
 * Most pixels one computation may read (the areas' window on the raster's
 * grid). The window is written to temp files at about 16 bytes a pixel, and
 * two computations can run at once on a shared server.
 */
export const MAX_WINDOW_PIXELS = 50_000_000

/** Options of a zonal computation. */
export interface ZonalOptions {
  /**
   * The nodata the layer declares for the band: left out as well as the
   * file's own nodata (files often carry no nodata tag)
   */
  nodata?: number | null
  /** Window size limit in pixels (default MAX_WINDOW_PIXELS) */
  maxPixels?: number
  /** Called with each GDAL tool's name before it runs (timing, tests) */
  onCommand?: (command: string) => void
}

/** Rows of the window read from disk at a time, so memory stays bounded on large windows. */
const CHUNK_PIXELS = 1 << 20

/** Small block cache per GDAL process, as for tile rendering. */
const GDAL_ENV = { ...process.env, GDAL_CACHEMAX: "64" }

let running = 0
const waiting: (() => void)[] = []

/** Waits for a computation slot. */
function acquire(): Promise<void> {
  if (running < MAX_CONCURRENT) {
    running++
    return Promise.resolve()
  }
  return new Promise(resolve => waiting.push(() => { running++; resolve() }))
}

/** Hands the slot to the next queued computation, if any. */
function release(): void {
  running--
  waiting.shift()?.()
}

/** Runs one GDAL tool with the timeout; a failure names the tool and its first error line. */
async function runGdal(command: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileP(command, args, {
      timeout: GDAL_TIMEOUT_MS,
      env: GDAL_ENV,
      maxBuffer: 64 * 1024 * 1024
    })
    return stdout
  } catch (err) {
    const e = err as { killed?: boolean; signal?: string; stderr?: string; message?: string }
    if (e.killed || e.signal) throw new Error(`${command} did not finish within ${GDAL_TIMEOUT_MS / 1000} s`)
    const detail = (e.stderr ?? "").split("\n").find(line => line.trim()) ?? e.message ?? "failed"
    throw new Error(`${command} failed: ${detail.trim()}`)
  }
}

/** Grows [minX, minY, maxX, maxY] by every position in nested GeoJSON coordinates. */
function extendBounds(bounds: number[], coords: unknown): void {
  if (!Array.isArray(coords)) return
  if (typeof coords[0] === "number") {
    const [x, y] = coords as number[]
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    bounds[0] = Math.min(bounds[0], x)
    bounds[1] = Math.min(bounds[1], y)
    bounds[2] = Math.max(bounds[2], x)
    bounds[3] = Math.max(bounds[3], y)
    return
  }
  for (const item of coords) extendBounds(bounds, item)
}

/** Envelope of a GeoJSON geometry (including collections) into bounds. */
function extendGeometry(bounds: number[], geometry: ZonalArea["geometry"]): void {
  if (!geometry) return
  if (geometry.type === "GeometryCollection") {
    for (const g of geometry.geometries ?? []) extendGeometry(bounds, g as ZonalArea["geometry"])
  } else {
    extendBounds(bounds, geometry.coordinates)
  }
}

/** Whether a WKT names EPSG:4326 itself (lon/lat areas need no reprojection). */
function isWgs84(wkt: string): boolean {
  return /ID\["EPSG",\s*4326\]\]\s*$/.test(wkt) || /AUTHORITY\["EPSG",\s*"4326"\]\]\s*$/.test(wkt)
}

/** The band nodata as gdalinfo -json reports it: a number, or "nan"/"inf" strings. */
function parseNodata(value: unknown): number | null {
  if (typeof value === "number") return value
  if (typeof value === "string") {
    const lower = value.toLowerCase()
    if (lower === "nan") return NaN
    if (lower === "inf" || lower === "infinity") return Infinity
    if (lower === "-inf" || lower === "-infinity") return -Infinity
    const n = Number(value)
    return Number.isNaN(n) ? null : n
  }
  return null
}

/**
 * The GDAL pipeline without the database: averages band bandIndex (1-based)
 * of the files read as one mosaic over each area. Every pcode given appears
 * in the result; rows sharing a pcode pool into one area. Runs at most two
 * at a time; the per-call temp directory is always removed.
 */
export async function zonalMeansFromFiles(
  areas: ZonalArea[],
  files: string[],
  bandIndex: number,
  options: ZonalOptions = {}
): Promise<Record<string, ZonalValue>> {
  const maxPixels = options.maxPixels ?? MAX_WINDOW_PIXELS
  const gdal = (command: string, args: string[]) => {
    options.onCommand?.(command)
    return runGdal(command, args)
  }
  // One zone id per distinct pcode, 1..n (0 is "no area")
  const pcodes: string[] = []
  const zoneOf = new Map<string, number>()
  for (const area of areas) {
    if (!zoneOf.has(area.pcode)) {
      pcodes.push(area.pcode)
      zoneOf.set(area.pcode, pcodes.length)
    }
  }
  const sums = new Float64Array(pcodes.length + 1)
  const counts = new Float64Array(pcodes.length + 1)
  const result = (): Record<string, ZonalValue> => {
    const values: Record<string, ZonalValue> = {}
    pcodes.forEach((pcode, i) => {
      const n = counts[i + 1]
      values[pcode] = { mean: n > 0 ? sums[i + 1] / n : null, pixels: n }
    })
    return values
  }
  const burnable = areas.filter(a => a.geometry)
  if (files.length === 0 || burnable.length === 0) return result()

  await acquire()
  let dir: string | null = null
  try {
    dir = await mkdtemp(path.join(tmpdir(), "zonal-"))

    // All the snapshot's files as one mosaic
    const list = path.join(dir, "files.txt")
    const vrt = path.join(dir, "mosaic.vrt")
    await writeFile(list, files.join("\n") + "\n")
    await gdal("gdalbuildvrt", ["-q", "-strict", "-input_file_list", list, vrt])

    const info = JSON.parse(await gdal("gdalinfo", ["-json", "-nofl", "-norat", "-noct", vrt]))
    const [x0, px, rx, y0, ry, py] = info.geoTransform as number[]
    const [width, height] = info.size as number[]
    if (rx !== 0 || ry !== 0 || !(px > 0) || !(py < 0)) throw new Error("the raster is not a north-up grid")
    const band = (info.bands ?? [])[bandIndex - 1]
    if (!band) throw new Error(`the raster has no band ${bandIndex}`)
    // Values to leave out: the file's nodata and the layer's declared one,
    // each also as rounded to float32 (the precision most files store)
    const skip: number[] = []
    for (const value of [parseNodata(band.noDataValue), options.nodata ?? null]) {
      if (value != null && Number.isFinite(value)) skip.push(value, Math.fround(value))
    }
    const wkt: string = info.coordinateSystem?.wkt ?? ""

    // The areas, with a zone id each, in the raster's CRS
    let areasFile = path.join(dir, "areas.geojson")
    await writeFile(areasFile, JSON.stringify({
      type: "FeatureCollection",
      features: burnable.map(a => ({ type: "Feature", properties: { zid: zoneOf.get(a.pcode) }, geometry: a.geometry }))
    }))
    let projected = burnable.map(a => a.geometry)
    if (wkt && !isWgs84(wkt)) {
      const srs = path.join(dir, "raster.wkt")
      await writeFile(srs, wkt)
      const reprojected = path.join(dir, "areas-raster-crs.geojson")
      await gdal("ogr2ogr", ["-f", "GeoJSON", "-s_srs", "EPSG:4326", "-t_srs", srs, reprojected, areasFile])
      areasFile = reprojected
      projected = (JSON.parse(await readFile(reprojected, "utf8")).features ?? []).map(
        (f: { geometry: ZonalArea["geometry"] }) => f.geometry
      )
    }

    // The window of whole pixels the areas cover, within the raster
    const bounds = [Infinity, Infinity, -Infinity, -Infinity]
    for (const g of projected) extendGeometry(bounds, g)
    if (!(bounds[0] <= bounds[2] && bounds[1] <= bounds[3])) return result()
    const col0 = Math.max(0, Math.floor((bounds[0] - x0) / px))
    const col1 = Math.min(width, Math.ceil((bounds[2] - x0) / px))
    const row0 = Math.max(0, Math.floor((bounds[3] - y0) / py))
    const row1 = Math.min(height, Math.ceil((bounds[1] - y0) / py))
    const w = col1 - col0
    const h = row1 - row0
    if (w <= 0 || h <= 0) return result()
    if (w * h > maxPixels) {
      throw new ClientError(
        400,
        `This area is too large for this layer's resolution: ${(w * h).toLocaleString("en-US")} pixels, ` +
          `the limit is ${maxPixels.toLocaleString("en-US")}`
      )
    }
    const te = [x0 + col0 * px, y0 + row1 * py, x0 + col1 * px, y0 + row0 * py].map(String)

    // Zone ids and band values on the same w x h grid, as raw binaries
    // (gdal_rasterize straight to ENVI leaves the file all zeros in GDAL
    // 3.8, so it burns a GeoTIFF that gdal_translate then writes raw)
    const zonesTif = path.join(dir, "zones.tif")
    const zones = path.join(dir, "zones.bin")
    const values = path.join(dir, "values.bin")
    await gdal("gdal_rasterize", [
      "-q", "-a", "zid", "-ot", "Int32", "-init", "0", "-of", "GTiff",
      "-te", ...te, "-ts", String(w), String(h), areasFile, zonesTif
    ])
    await gdal("gdal_translate", ["-q", "-ot", "Int32", "-of", "ENVI", zonesTif, zones])
    await gdal("gdal_translate", [
      "-q", "-b", String(bandIndex), "-srcwin", String(col0), String(row0), String(w), String(h),
      "-ot", "Float64", "-of", "ENVI", vrt, values
    ])

    // Sum and count per zone, a chunk of rows at a time
    const zoneFile = await open(zones, "r")
    const valueFile = await open(values, "r")
    try {
      const total = w * h
      const chunk = Math.max(w, Math.floor(CHUNK_PIXELS / w) * w)
      const zoneBuf = Buffer.alloc(chunk * 4)
      const valueBuf = Buffer.alloc(chunk * 8)
      for (let start = 0; start < total; start += chunk) {
        const n = Math.min(chunk, total - start)
        await zoneFile.read(zoneBuf, 0, n * 4, start * 4)
        await valueFile.read(valueBuf, 0, n * 8, start * 8)
        for (let i = 0; i < n; i++) {
          const zone = zoneBuf.readInt32LE(i * 4)
          if (zone <= 0 || zone > pcodes.length) continue
          const v = valueBuf.readDoubleLE(i * 8)
          if (Number.isNaN(v) || v <= FILL_THRESHOLD) continue
          if (skip.includes(v)) continue
          sums[zone] += v
          counts[zone]++
        }
      }
    } finally {
      await zoneFile.close()
      await valueFile.close()
    }
    return result()
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
    release()
  }
}

/**
 * Averages one band of a registered snapshot over every area of the given
 * level. bandIndex is 1-based; options.nodata is the band's declared nodata.
 * Throws ClientError(400) when the table is not an existing
 * data.<prefix>_admin_areas table, or when the areas cover more pixels than
 * the limit.
 */
export async function zonalMeans(
  deps: { pool: pg.Pool; store: RasterStore },
  snapshotId: string,
  table: string,
  level: number,
  bandIndex: number,
  options: ZonalOptions = {}
): Promise<Record<string, ZonalValue>> {
  if (!ADMIN_AREAS_TABLE.test(table)) throw new ClientError(400, `"${table}" is not an admin areas table`)
  const exists = await deps.pool.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema = 'data' AND table_name = $1",
    [table]
  )
  if (exists.rows.length === 0) throw new ClientError(400, `no admin areas table "${table}"`)

  // Vector only: the polygons as lon/lat GeoJSON
  const rows = await deps.pool.query(
    `SELECT pcode, ST_AsGeoJSON(
       CASE WHEN ST_SRID(geom) IN (0, 4326) THEN geom ELSE ST_Transform(geom, 4326) END
     ) AS geojson
     FROM data.${ident(table)}
     WHERE level = $1 AND pcode IS NOT NULL`,
    [level]
  )
  const areas: ZonalArea[] = rows.rows.map(r => ({
    pcode: r.pcode,
    geometry: r.geojson ? JSON.parse(r.geojson) : null
  }))
  const sources = await snapshotSources(deps.pool, snapshotId)
  return zonalMeansFromFiles(areas, sources.map(s => deps.store.absolute(s.path)), bandIndex, options)
}
