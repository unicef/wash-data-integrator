/**
 * The Clone form: a copy of a library entry or an installed source, made for
 * another area or country and installed as a new source of the person's own.
 * The person names the copy and the area, and may change its area of
 * interest, settings, the tables it reads and the ids it stores under before
 * saving. The copy keeps the code; secret values and uploaded files are never
 * copied, and it starts paused with no schedule until a run has succeeded.
 */
import { useEffect, useMemo, useState } from "react"
import {
  cloneSource,
  CloneFrom,
  CloneOriginal,
  CloneRequestBody,
  CountryBox,
  DataSource,
  getCloneOriginal,
  listCountries,
  listSources,
  SettingSpec,
  SettingValue
} from "./api.js"
import { currentLocale, localizeData } from "./localization.js"
import { LoadState } from "./LoadState.js"

/** Props for the Clone page. */
interface ClonePageProps {
  /** Library entry or installed source */
  from: CloneFrom
  /** Id of the original */
  originalId: string
  /** False for viewers, who cannot clone */
  canDesign: boolean
}

/** Area-of-interest choices on the form. */
type AoiChoice = "original" | "country" | "custom" | "full"

/** Same rule as the server: lowercase letters, digits and underscores, starting with a letter. */
const ID_PATTERN = /^[a-z][a-z0-9_]{0,62}$/

/** Text as an id fragment: "Côte d'Ivoire" to "cote_d_ivoire". */
function slug(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
}

/** The new id the form suggests: the original's id with the area after it. */
function suggestId(originalId: string, area: string, iso3: string): string {
  const tail = iso3 ? iso3.toLowerCase() : slug(area)
  return tail ? `${originalId}_${tail}`.slice(0, 63).replace(/_+$/, "") : ""
}

/** Mirrors the server's proposeDestinationId, so the form shows the ids the copy will get. */
function proposeDestinationId(originalId: string, destinationId: string, newId: string): string {
  let proposed: string
  if (destinationId === originalId) proposed = newId
  else if (destinationId.startsWith(`${originalId}_`)) proposed = newId + destinationId.slice(originalId.length)
  else proposed = `${newId}_${destinationId}`
  return proposed.slice(0, 63).replace(/_+$/, "")
}

/** A setting value as the form holds it. */
function toDraft(spec: SettingSpec, value: SettingValue): string | boolean {
  return spec.type === "boolean" ? value === true : String(value)
}

/** A form value as the setting's type, or undefined while an integer field is not a whole number. */
function fromDraft(spec: SettingSpec, draft: string | boolean): SettingValue | undefined {
  if (spec.type === "boolean") return draft === true
  if (spec.type === "integer") {
    const text = String(draft).trim()
    return text !== "" && Number.isInteger(Number(text)) ? Number(text) : undefined
  }
  return String(draft)
}

/** A bbox for display. */
function formatBbox(bbox: [number, number, number, number]): string {
  return `[${bbox.map(v => v.toFixed(2)).join(", ")}]`
}

/** The page: loads the original, then shows the form or the finished copy. */
export function ClonePage({ from, originalId, canDesign }: ClonePageProps) {
  const [original, setOriginal] = useState<CloneOriginal | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [countries, setCountries] = useState<CountryBox[]>([])
  const [sources, setSources] = useState<DataSource[]>([])

  function load() {
    setError(null)
    getCloneOriginal(from, originalId).then(setOriginal, err => setError(err.message))
  }

  useEffect(() => {
    load()
    listCountries().then(r => setCountries(r.countries), () => {})
    listSources().then(r => setSources(r.sources), () => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, originalId])

  const back = from === "library" ? "#/library" : `#/integration/${originalId}`
  if (!canDesign) {
    return (
      <main className="list-page">
        <p>{T`Only editors can clone sources.`}</p>
      </main>
    )
  }
  return (
    <main className="list-page integration-page clone-page">
      <a className="integration-back" href={back}>← {from === "library" ? T`Library` : T`Back to the source`}</a>
      {original === null ? (
        <LoadState error={error} onRetry={load} />
      ) : (
        <CloneForm original={original} originalId={originalId} countries={countries} sources={sources} back={back} />
      )}
    </main>
  )
}

/** Props for the form. */
interface CloneFormProps {
  /** What is being copied */
  original: CloneOriginal
  /** Its id */
  originalId: string
  /** Countries with their boxes, for the area of interest */
  countries: CountryBox[]
  /** Installed tables and layers, for the inputs */
  sources: DataSource[]
  /** Where Cancel goes */
  back: string
}

/** The Clone form and, once saved, what to do next. */
function CloneForm({ original, originalId, countries, sources, back }: CloneFormProps) {
  const definition = original.definition
  const isBuilder = !!definition.recipe
  const specs = (definition.settings ?? {}) as Record<string, SettingSpec>
  const values = (definition.settingValues ?? {}) as Record<string, SettingValue>
  const inputs = definition.inputs ?? {}
  const destinationIds = definition.destinations.map(d => (d.kind === "table" ? d.tableId : d.layerId))

  const [iso3, setIso3] = useState("")
  const [area, setArea] = useState("")
  const [name, setName] = useState(localizeData(definition.name as Parameters<typeof localizeData>[0]))
  const [id, setId] = useState("")
  const [idEdited, setIdEdited] = useState(false)
  const [aoiChoice, setAoiChoice] = useState<AoiChoice>("original")
  const [custom, setCustom] = useState({ west: "", south: "", east: "", north: "" })
  const [settings, setSettings] = useState<Record<string, string | boolean>>(() =>
    Object.fromEntries(Object.entries(specs).map(([key, spec]) => [key, toDraft(spec, values[key] ?? spec.default)]))
  )
  const [inputTargets, setInputTargets] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(inputs).map(([key, ref]) => [key, ref.kind === "table" ? ref.tableId : ref.layerId]))
  )
  const [destinations, setDestinations] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<{ id: string; secretsToSet: string[] } | null>(null)

  const country = countries.find(c => c.iso3 === iso3) ?? null
  const newId = idEdited ? id : suggestId(originalId, area, iso3)
  const idValid = ID_PATTERN.test(newId) && newId !== originalId
  // Destination ids follow the new id until the person types their own
  const destinationValue = (destId: string) => destinations[destId] ?? (newId ? proposeDestinationId(originalId, destId, newId) : "")

  const originalAoi = !("aoi" in definition)
    ? T`the deployment default`
    : definition.aoi === null
      ? T`the source's full extent`
      : `${definition.aoi?.countries?.join(", ") ?? T`custom box`} ${definition.aoi ? formatBbox(definition.aoi.bbox) : ""}`

  const parsedSettings = Object.fromEntries(Object.keys(specs).map(key => [key, fromDraft(specs[key], settings[key])]))
  const settingsComplete = Object.values(parsedSettings).every(v => v !== undefined)
  const customValues = [custom.west, custom.south, custom.east, custom.north]
  const aoiReady =
    aoiChoice === "original" || aoiChoice === "full" ||
    (aoiChoice === "country" && !!country) ||
    (aoiChoice === "custom" && customValues.every(v => v.trim() !== "" && Number.isFinite(Number(v))))
  const ready = !busy && area.trim() !== "" && name.trim() !== "" && idValid && settingsComplete && aoiReady

  /** Choosing a country fills the area name and makes its box the area of interest. */
  function pickCountry(code: string) {
    setIso3(code)
    const picked = countries.find(c => c.iso3 === code)
    if (picked) {
      setArea(picked.name)
      setAoiChoice("country")
    } else if (aoiChoice === "country") setAoiChoice("original")
  }

  const tablesAndLayers = useMemo(() => {
    const byKind = { table: [] as DataSource[], raster: [] as DataSource[] }
    for (const source of sources) byKind[source.kind].push(source)
    return byKind
  }, [sources])

  async function save() {
    setBusy(true)
    setError(null)
    try {
      const body: CloneRequestBody = { id: newId, name: name.trim(), locale: currentLocale(), area: area.trim() }
      if (aoiChoice === "full") body.aoi = null
      else if (aoiChoice === "country" && country) body.aoi = { bbox: country.bbox, countries: [country.iso3] }
      else if (aoiChoice === "custom") body.aoi = { bbox: customValues.map(Number) as [number, number, number, number] }
      if (Object.keys(specs).length > 0) body.settingValues = parsedSettings as Record<string, SettingValue>
      const changedInputs = Object.fromEntries(
        Object.entries(inputTargets).filter(([key, target]) => {
          const ref = inputs[key]
          return target !== (ref.kind === "table" ? ref.tableId : ref.layerId)
        })
      )
      if (Object.keys(changedInputs).length > 0) body.inputs = changedInputs
      if (!isBuilder) body.destinations = Object.fromEntries(destinationIds.map(destId => [destId, destinationValue(destId)]))
      const result = await cloneSource(original.from, originalId, body)
      setDone({ id: result.id, secretsToSet: result.secretsToSet })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const originalName = localizeData(definition.name as Parameters<typeof localizeData>[0])
  if (done) {
    return (
      <section className="clone-done">
        <h1>{T`Copy made`}</h1>
        <p className="library-notice" role="status">
          {T`${<a href={`#/integration/${done.id}`}>{done.id}</a>} is a copy of ${originalName} for ${area.trim()}. It is paused and has no schedule.`}
        </p>
        <ol className="clone-next">
          {done.secretsToSet.length > 0 && (
            <li>
              {T`Set a value for ${done.secretsToSet.join(", ")} on the copy. Secret values are never copied from the original.`}
            </li>
          )}
          <li>{T`Open the copy and run it once with Run Now.`}</li>
          <li>{T`When the run succeeds, resume it and set a schedule.`}</li>
        </ol>
        <button onClick={() => { window.location.hash = `#/integration/${done.id}` }}>{T`Open the copy`}</button>
      </section>
    )
  }

  return (
    <>
      <div className="list-head">
        <div className="list-head-title">
          <h1>{T`Clone ${originalName}`}</h1>
          <div className="list-head-meta">
            <span className="chip">{original.origin === "source" ? T`Installed source` : original.origin === "built" ? T`Built here` : T`Shipped`}</span>
            <span className="dim">{originalId}</span>
          </div>
        </div>
      </div>
      <p className="dim clone-intro">
        {T`Makes a copy for another area or country, as a new source of your own. The original stays as it is. The copy keeps the code and settings; secret values and uploaded files are not copied.`}
      </p>
      {error && <div className="error" role="alert">{error}</div>}
      <fieldset className="integration-definition clone-form" disabled={busy}>
        <section className="definition-section">
          <div className="definition-section-heading">
            <h2>{T`The copy`}</h2>
            <p>{T`Which area it is for, and what it is called.`}</p>
          </div>
          <div className="definition-section-content settings-editor">
            <div className="setting-field">
              <label>
                <span>{T`Country`}</span>
                <select value={iso3} onChange={e => pickCountry(e.target.value)}>
                  <option value="">{T`Not a single country`}</option>
                  {countries.map(c => <option key={c.iso3} value={c.iso3}>{c.name}</option>)}
                </select>
              </label>
            </div>
            <div className="setting-field">
              <label>
                <span>{T`Area or country it is for`}</span>
                <input type="text" required value={area} onChange={e => setArea(e.target.value)} placeholder={T`e.g. Mozambique, or Lake Chilwa basin`} />
              </label>
            </div>
            <div className="setting-field">
              <label>
                <span>{T`Name`}</span>
                <input type="text" required value={name} onChange={e => setName(e.target.value)} />
              </label>
            </div>
            <div className="setting-field">
              <label>
                <span>{T`Id`}</span>
                <input
                  type="text"
                  required
                  value={newId}
                  aria-invalid={newId !== "" && !idValid}
                  onChange={e => { setIdEdited(true); setId(e.target.value.trim()) }}
                />
              </label>
              <p className="dim">
                {newId !== "" && !idValid
                  ? newId === originalId
                    ? T`The copy needs an id different from the original's.`
                    : T`Use lowercase letters, digits and underscores, starting with a letter.`
                  : T`Lowercase letters, digits and underscores. It cannot be changed later.`}
              </p>
            </div>
          </div>
        </section>

        <section className="definition-section">
          <div className="definition-section-heading">
            <h2>{T`Area of interest`}</h2>
            <p>{T`The area the copy fetches data for.`}</p>
          </div>
          <div className="definition-section-content">
            <div className="aoi-editor">
              <div className="aoi-mode">
                {([
                  ["original", T`Same as the original`],
                  ["country", T`The chosen country`],
                  ["custom", T`Custom bounding box`],
                  ["full", T`Full source extent`]
                ] as [AoiChoice, string][]).map(([value, label]) => (
                  <label key={value}>
                    <input
                      type="radio"
                      name="clone-aoi"
                      checked={aoiChoice === value}
                      disabled={value === "country" && !country}
                      onChange={() => setAoiChoice(value)}
                    />{" "}
                    {label}
                  </label>
                ))}
              </div>
              <p className="dim">
                {aoiChoice === "original"
                  ? T`Same as the original: ${originalAoi}.`
                  : aoiChoice === "country" && country
                    ? T`${country.name} ${formatBbox(country.bbox)}`
                    : aoiChoice === "full"
                      ? T`Everything the source covers.`
                      : ""}
              </p>
              {aoiChoice === "custom" && (
                <div className="aoi-bbox">
                  {(["west", "south", "east", "north"] as const).map(edge => (
                    <label key={edge}>
                      {edge === "west" ? T`west` : edge === "south" ? T`south` : edge === "east" ? T`east` : T`north`}
                      <input type="number" step="any" value={custom[edge]} onChange={e => setCustom({ ...custom, [edge]: e.target.value })} />
                    </label>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>

        {Object.keys(specs).length > 0 && (
          <section className="definition-section">
            <div className="definition-section-heading">
              <h2>{T`Settings`}</h2>
              <p>{T`Start from the original's values; change what differs for this area.`}</p>
            </div>
            <div className="definition-section-content settings-editor">
              {Object.entries(specs).map(([key, spec]) => (
                <div className="setting-field" key={key}>
                  {spec.type === "boolean" ? (
                    <label className="setting-check">
                      <input type="checkbox" checked={settings[key] === true} onChange={e => setSettings({ ...settings, [key]: e.target.checked })} />{" "}
                      {localizeData(spec.label)}
                    </label>
                  ) : (
                    <label>
                      <span>{localizeData(spec.label)}</span>
                      {spec.type === "choice" ? (
                        <select value={String(settings[key])} onChange={e => setSettings({ ...settings, [key]: e.target.value })}>
                          {(spec.choices ?? []).map(choice => (
                            <option key={choice.value} value={choice.value}>{localizeData(choice.label)}</option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type={spec.type === "integer" ? "number" : "text"}
                          step={spec.type === "integer" ? 1 : undefined}
                          min={spec.min}
                          max={spec.max}
                          value={String(settings[key])}
                          onChange={e => setSettings({ ...settings, [key]: e.target.value })}
                        />
                      )}
                    </label>
                  )}
                  {spec.description && <p className="dim">{localizeData(spec.description)}</p>}
                </div>
              ))}
            </div>
          </section>
        )}

        {Object.keys(inputs).length > 0 && (
          <section className="definition-section">
            <div className="definition-section-heading">
              <h2>{T`Data it reads`}</h2>
              <p>{T`Tables and layers from other sources, such as the area table places are matched against.`}</p>
            </div>
            <div className="definition-section-content settings-editor">
              {Object.entries(inputs).map(([key, ref]) => {
                const options = ref.kind === "table" ? tablesAndLayers.table : tablesAndLayers.raster
                const current = inputTargets[key]
                return (
                  <div className="setting-field" key={key}>
                    <label>
                      <span>{key === "places" ? T`Area table` : key}</span>
                      <select value={current} onChange={e => setInputTargets({ ...inputTargets, [key]: e.target.value })}>
                        {!options.some(o => o.id === current) && <option value={current}>{current}</option>}
                        {options.map(o => (
                          <option key={o.id} value={o.id}>{`${localizeData(o.name)} (${o.id})`}</option>
                        ))}
                      </select>
                    </label>
                  </div>
                )
              })}
            </div>
          </section>
        )}

        <section className="definition-section">
          <div className="definition-section-heading">
            <h2>{T`Where it stores data`}</h2>
            <p>{T`A table or layer belongs to one source, so the copy stores under its own ids.`}</p>
          </div>
          <div className="definition-section-content settings-editor">
            {isBuilder ? (
              <p>{T`The copy stores its table under its own id: ${<code>{newId || "…"}</code>}.`}</p>
            ) : (
              definition.destinations.map(dest => {
                const destId = dest.kind === "table" ? dest.tableId : dest.layerId
                const value = destinationValue(destId)
                return (
                  <div className="setting-field" key={destId}>
                    <label>
                      <span>
                        {dest.name ? localizeData(dest.name) : destId}{" "}
                        <span className="dim">{dest.kind === "table" ? T`table` : T`layer`} · {T`original: ${destId}`}</span>
                      </span>
                      <input
                        type="text"
                        value={value}
                        aria-invalid={value !== "" && !ID_PATTERN.test(value)}
                        onChange={e => setDestinations({ ...destinations, [destId]: e.target.value.trim() })}
                      />
                    </label>
                  </div>
                )
              })
            )}
          </div>
        </section>

        <section className="definition-section">
          <div className="definition-section-heading">
            <h2>{T`Before it runs`}</h2>
            <p>{T`What the copy does not take from the original.`}</p>
          </div>
          <div className="definition-section-content">
            <ul className="clone-next">
              {original.secrets.length > 0 && (
                <li>{T`Secrets: ${original.secrets.join(", ")}. Set a value on the copy; values are never copied.`}</li>
              )}
              <li>{T`Schedule: off. The copy starts paused; run it once, and resume it after the run succeeds.`}</li>
              {"files" in definition && definition.files ? (
                <li>{T`Uploaded files: not copied. Upload the files for this area on the copy.`}</li>
              ) : null}
            </ul>
            <div className="aoi-actions">
              <button onClick={() => void save()} disabled={!ready}>{busy ? T`Cloning…` : T`Clone`}</button>
              <button className="secondary" onClick={() => { window.location.hash = back }}>{T`Cancel`}</button>
            </div>
          </div>
        </section>
      </fieldset>
    </>
  )
}
