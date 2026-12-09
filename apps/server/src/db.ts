import type { EventEmitter } from "node:events"
import pg from "pg"

/** An idle pool client that loses its connection emits 'error'; unhandled, that kills the process. Log it; the pool reconnects on the next query. */
export function attachPoolErrorHandler(
  pool: EventEmitter,
  log: (line: string) => void = console.error,
): void {
  pool.on("error", (err: Error) => log(`Database connection lost: ${err.message}`))
}

/** Creates a connection pool from a Postgres URL. */
export function createPool(databaseUrl: string): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 })
  attachPoolErrorHandler(pool)
  return pool
}
