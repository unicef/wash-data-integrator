/**
 * One-shot benchmark of the GDAL zonal pipeline, no database.
 *
 * Usage (from apps/server):
 *   node --import tsx scripts/zonal-bench.ts <raster.tif> <boundaries.geojson> [level] [band]
 *
 * The GeoJSON features need properties.pcode and, if a level is given,
 * properties.level. Prints pixels and mean per area and the total time.
 */
import { readFile } from "node:fs/promises"
import { zonalMeansFromFiles, type ZonalArea } from "../src/zonal.js"

const [raster, boundaries, levelArg, bandArg] = process.argv.slice(2)
if (!raster || !boundaries) {
  console.error("usage: zonal-bench.ts <raster.tif> <boundaries.geojson> [level] [band]")
  process.exit(2)
}
const level = levelArg ? Number(levelArg) : null
const band = bandArg ? Number(bandArg) : 1

const collection = JSON.parse(await readFile(boundaries, "utf8"))
const areas: ZonalArea[] = collection.features
  .filter((f: any) => level === null || Number(f.properties.level) === level)
  .map((f: any) => ({ pcode: String(f.properties.pcode), geometry: f.geometry }))

const started = performance.now()
const result = await zonalMeansFromFiles(areas, [raster], band)
const seconds = (performance.now() - started) / 1000

for (const [pcode, v] of Object.entries(result)) {
  console.log(`${pcode}\t${v.pixels}\t${v.mean === null ? "null" : v.mean.toFixed(4)}`)
}
console.log(`areas=${areas.length} level=${level ?? "all"} seconds=${seconds.toFixed(2)}`)
