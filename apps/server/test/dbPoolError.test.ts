import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { attachPoolErrorHandler, createPool } from "../src/db.js"

test("attachPoolErrorHandler: an idle-connection error is logged once and not thrown", () => {
  const pool = new EventEmitter()
  const lines: string[] = []
  attachPoolErrorHandler(pool, (l) => lines.push(l))
  assert.doesNotThrow(() => pool.emit("error", new Error("terminating connection")))
  assert.deepEqual(lines, ["Database connection lost: terminating connection"])
})

test("createPool: the pool has an error listener (no connection is opened)", async () => {
  const pool = createPool("postgres://u:p@127.0.0.1:1/x")
  try {
    assert.ok(pool.listenerCount("error") >= 1)
  } finally {
    await pool.end()
  }
})
