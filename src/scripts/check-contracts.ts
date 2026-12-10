/**
 * Checks the client contract (PLAN.md §11). Run in CI:
 *
 *   npm run check-contracts             # fails if anything is off, including a stale contracts/openapi.json
 *   npm run check-contracts -- --write  # regenerates contracts/openapi.json
 *
 * - contracts/vectors/*.json against the reference parsers in src/contracts/refs.ts and the
 *   X-MCC-Client parser
 * - contracts/mock/fixtures.json: every route has a fixture and every fixture matches its route's
 *   response schema, so the mock server can't drift from the API
 * - contracts/openapi.json matches what /ingame/v1/openapi.json serves
 *
 * Needs no database or network.
 */
import fs from "fs"
import path from "path"
import assert from "assert"
import { FormatRegistry } from "@sinclair/typebox"
import { Value } from "@sinclair/typebox/value"
import { parseCreationRef, parseFileRef, parseMagicLink } from "../contracts/refs"
import { parseClientHeader } from "../clients/clientInfo"
import { ROUTES } from "../contracts/routes"
import { buildOpenApi } from "../contracts/openapi"

const CONTRACTS = path.join(__dirname, "..", "..", "contracts")
const WRITE = process.argv.includes("--write")

FormatRegistry.Set("date-time", value => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value))

const failures: string[] = []
let passed = 0

function check(name: string, fn: () => void) {
    try {
        fn()
        passed++
    } catch (e: any) {
        failures.push(`${name}: ${e?.message ?? e}`)
    }
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(path.join(CONTRACTS, file), "utf8"))

// ---- Vectors ----

for (const c of readJson("vectors/magic-links.json").cases) {
    check(`magic link "${c.name}"`, () => assert.deepStrictEqual(parseMagicLink(c.input), c.expected))
}

const refs = readJson("vectors/refs.json")
for (const c of refs.cases) {
    check(`CreationRef ${JSON.stringify(c.input)}`, () => assert.deepStrictEqual(parseCreationRef(c.input), c.expected))
}
for (const c of refs.fileRefs) {
    check(`FileRef ${JSON.stringify(c.input)}`, () => assert.deepStrictEqual(parseFileRef(c.input), c.expected))
}

for (const c of readJson("vectors/client-header.json").cases) {
    check(`X-MCC-Client ${JSON.stringify(c.input)}`, () => {
        const parsed = parseClientHeader(c.input)
        const actual = parsed ? { client: parsed.client, version: parsed.version, ...(parsed.gameVersion ? { gameVersion: parsed.gameVersion } : {}), details: parsed.details } : null
        assert.deepStrictEqual(actual, c.expected)
    })
}

// ---- Mock fixtures ----

const fixtures: Record<string, unknown> = readJson("mock/fixtures.json").responses
for (const spec of ROUTES) {
    const key = `${spec.method} ${spec.path}`
    if (spec.path === "/ingame/v1/openapi.json") continue
    check(`fixture ${key}`, () => {
        assert.ok(key in fixtures, "missing from contracts/mock/fixtures.json")
        // {{placeholders}} are filled in by the mock server
        const value = JSON.parse(JSON.stringify(fixtures[key]).replace(/\{\{(\w+)\}\}/g, "placeholder"))
        const errors = [...Value.Errors(spec.response, value)].slice(0, 3)
        assert.ok(errors.length === 0, errors.map(e => `${e.path || "/"} ${e.message}`).join("; "))
    })
}
for (const key of Object.keys(fixtures)) {
    check(`fixture ${key} has a route`, () => assert.ok(ROUTES.some(r => `${r.method} ${r.path}` === key), "no such route in src/contracts/routes.ts"))
}

// ---- OpenAPI ----

const openApiFile = path.join(CONTRACTS, "openapi.json")
const generated = JSON.stringify(buildOpenApi(), null, 2) + "\n"
if (WRITE) {
    fs.writeFileSync(openApiFile, generated)
    console.log(`Wrote ${path.relative(process.cwd(), openApiFile)}`)
} else {
    check("contracts/openapi.json is up to date", () => {
        assert.ok(fs.existsSync(openApiFile), "missing; run with --write")
        assert.ok(fs.readFileSync(openApiFile, "utf8") === generated, "stale; run `npm run check-contracts -- --write` and commit it")
    })
}

console.log(`${passed} passed, ${failures.length} failed`)
for (const failure of failures) console.log(`  ✗ ${failure}`)
process.exit(failures.length > 0 ? 1 : 0)
