import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { IntegrationDefinition } from "@data-integrator/definitions"
import { validateDefinition } from "../src/install.js"

/** The four drought rasters the EWS reads for every country it serves. */
const DROUGHT_RASTERS = ["copernicus_spi3", "gdo_spi3_forecast", "gdo_soil_moisture_anomaly", "gdo_fapar_anomaly"]

/** West, south, east, north: the union of the EWS countries' boxes with a small margin. */
const EWS_BBOX = [-0.5, -27.0, 88.5, 38.6]

/** ISO3 of every EWS country pack. */
const EWS_COUNTRIES = ["AFG", "AGO", "ERI", "ETH", "IRQ", "KEN", "MWI", "MOZ", "NPL", "NER", "SOM", "TGO", "TCD", "ZMB"]

for (const id of DROUGHT_RASTERS) {
  test(`${id}: carries its own AOI covering every EWS country`, async () => {
    const url = new URL(`../../../library/integrations/${id}/definition.json`, import.meta.url)
    const definition = JSON.parse(await readFile(url, "utf8")) as IntegrationDefinition
    validateDefinition(definition)
    assert.deepEqual(definition.aoi?.bbox, EWS_BBOX)
    assert.deepEqual([...(definition.aoi?.countries ?? [])].sort(), [...EWS_COUNTRIES].sort())
  })
}
