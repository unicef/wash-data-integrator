/**
 * Zonal means: the average of a raster snapshot's pixels over each polygon of
 * a country's admin areas table (data.<prefix>_admin_areas), so a large area
 * is scored on all its pixels rather than the one at its centre.
 *
 * A pixel counts for an area when its centre falls inside the polygon. Band
 * nodata, NaN and values at or below -9000 (the fill values sources use for
 * "no data") are left out. Areas with no pixel come back as pixels 0, mean null.
 */

import pg from "pg"
import { ident } from "./destinations.js"
import { ClientError } from "./http.js"
import { enableOutDbSession } from "./rasterSql.js"

/** Mean and pixel count of one area. */
export interface ZonalValue {
  mean: number | null
  pixels: number
}

/** Admin areas tables the endpoint may read (data schema). */
const ADMIN_AREAS_TABLE = /^[a-z][a-z0-9_]*_admin_areas$/

/** Values at or below this are fill values, not readings. */
const FILL_THRESHOLD = -9000

/**
 * Averages one band of a registered snapshot over every area of the given
 * level. bandNumber is 1-based. Throws ClientError(400) when the table is not
 * an existing data.<prefix>_admin_areas table.
 */
export async function zonalMeans(
  pool: pg.Pool,
  snapshotId: string,
  table: string,
  level: number,
  bandNumber: number
): Promise<Record<string, ZonalValue>> {
  if (!ADMIN_AREAS_TABLE.test(table)) throw new ClientError(400, `"${table}" is not an admin areas table`)
  const client = await pool.connect()
  try {
    await enableOutDbSession(client)
    await client.query("BEGIN TRANSACTION READ ONLY")
    await client.query("SET LOCAL statement_timeout = '15s'")
    const exists = await client.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = 'data' AND table_name = $1",
      [table]
    )
    if (exists.rows.length === 0) throw new ClientError(400, `no admin areas table "${table}"`)

    const areas = `data.${ident(table)}`
    const result = await client.query(
      `WITH grid AS (
         SELECT ST_SRID(rast) AS srid FROM data.rasters WHERE snapshot_id = $1 LIMIT 1
       ),
       areas AS (
         SELECT a.pcode, ST_Transform(a.geom, grid.srid) AS geom
         FROM ${areas} a CROSS JOIN grid
         WHERE a.level = $2 AND a.geom IS NOT NULL
       ),
       stats AS (
         SELECT ar.pcode, avg(v) AS mean, count(v) AS pixels
         FROM areas ar
         JOIN data.rasters r ON r.snapshot_id = $1
           AND ST_Intersects(ST_ConvexHull(r.rast), ar.geom)
         -- ST_Clip intersects the area with the tile, and where the area's
         -- boundary runs along the tile's top or left edge that intersection
         -- holds a line, whose pixels GDAL burns in. Clip with only the
         -- polygon part of the intersection instead. A tile the area merely
         -- touches leaves no polygon part and is skipped, which also avoids
         -- ST_Clip on an empty geometry.
         CROSS JOIN LATERAL (
           SELECT x.geom FROM (
             SELECT ST_CollectionExtract(ST_Intersection(ar.geom, ST_Envelope(r.rast)), 3) AS geom
           ) x
           WHERE NOT ST_IsEmpty(x.geom)
         ) part
         CROSS JOIN LATERAL unnest(ST_DumpValues(ST_Clip(r.rast, $3, part.geom, true), 1, true)) AS v
         WHERE v IS NOT NULL AND v > $4 AND v <> 'NaN'
         GROUP BY ar.pcode
       )
       SELECT a.pcode, s.mean, coalesce(s.pixels, 0) AS pixels
       FROM (SELECT DISTINCT pcode FROM ${areas} WHERE level = $2 AND pcode IS NOT NULL) a
       LEFT JOIN stats s ON s.pcode = a.pcode`,
      [snapshotId, level, bandNumber, FILL_THRESHOLD]
    )
    const values: Record<string, ZonalValue> = {}
    for (const row of result.rows) {
      values[row.pcode] = { mean: row.mean == null ? null : Number(row.mean), pixels: Number(row.pixels) }
    }
    return values
  } finally {
    await client.query("ROLLBACK").catch(() => {})
    client.release()
  }
}
