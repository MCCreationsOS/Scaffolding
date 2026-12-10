#!/usr/bin/env node
/**
 * Mock of the MCCreations client API (/clients/v1, /ingame/v1) for building the mod and desktop app
 * before (or without) the real API. Plain Node 18+, no dependencies:
 *
 *   node contracts/mock/server.js            # http://localhost:8787
 *   PORT=9000 node contracts/mock/server.js
 *
 * Behaviour:
 * - Responses come from fixtures.json, which `npm run check-contracts` validates against the real
 *   schemas, so the mock can't drift from the contract.
 * - Device sign-in: /device/token answers `authorization_pending` twice, then returns tokens.
 *   Set MOCK_AUTO_APPROVE=0 to wait for POST /clients/v1/device/approve instead.
 * - Client routes need `Authorization: Client <accessToken>` (any token the mock handed out, or
 *   anything starting with `mock-`). `Client expired` always gets `token_expired`.
 * - Website routes need any other Authorization header.
 * - /ingame/v1/install points at a real fixture world zip served by the mock, with its real sha256.
 *   Ref mcc:Maps:665f0c2e9b1d4a0012ab34a1 exists; file f8k2pq installs, b3dr0k (bedrock) doesn't.
 * - /clients/v1/devices/stream is a real SSE stream; POST /clients/v1/devices/:id/commands pushes
 *   a command to it.
 * - File m3df1r stands for a Mediafire-style link: install returns 422 external_download.
 * - Send `X-Mock-Error: <code>` (e.g. rate_limited, file_processing, client_outdated, internal) on
 *   any request to get that error back.
 */
const http = require("http")
const crypto = require("crypto")
const zlib = require("zlib")
const fs = require("fs")
const path = require("path")

const PORT = Number(process.env.PORT || 8787)
const AUTO_APPROVE = process.env.MOCK_AUTO_APPROVE !== "0"
const FIXTURE_REF = "mcc:Maps:665f0c2e9b1d4a0012ab34a1"
const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures.json"), "utf8")).responses

// ---- A real (tiny) world zip: Fixture World/level.dat + mccreations.json ----

function crc32(buf) {
    let crc = ~0
    for (const byte of buf) {
        crc ^= byte
        for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
    return ~crc >>> 0
}

function zip(entries) {
    const locals = [], centrals = []
    let offset = 0
    for (const { name, data } of entries) {
        const nameBuf = Buffer.from(name, "utf8")
        const crc = crc32(data)
        const local = Buffer.alloc(30)
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(10, 4); local.writeUInt32LE(crc, 14)
        local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26)
        const central = Buffer.alloc(46)
        central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(10, 6)
        central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24)
        central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42)
        locals.push(local, nameBuf, data)
        centrals.push(central, nameBuf)
        offset += 30 + nameBuf.length + data.length
    }
    const centralSize = centrals.reduce((n, b) => n + b.length, 0)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10)
    end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16)
    return Buffer.concat([...locals, ...centrals, end])
}

function nbtLevelDat() {
    const str = s => { const b = Buffer.from(s, "utf8"); const l = Buffer.alloc(2); l.writeUInt16BE(b.length); return Buffer.concat([l, b]) }
    const tag = (type, name, payload) => Buffer.concat([Buffer.from([type]), str(name), payload])
    const int = n => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b }
    const long = n => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(n)); return b }
    const data = Buffer.concat([
        tag(8, "LevelName", str("Fixture World")),
        tag(3, "version", int(19133)),
        tag(4, "RandomSeed", long(42)),
        tag(3, "SpawnX", int(0)), tag(3, "SpawnY", int(64)), tag(3, "SpawnZ", int(0)),
        Buffer.from([0]),
    ])
    return zlib.gzipSync(Buffer.concat([tag(10, "", Buffer.concat([tag(10, "Data", data), Buffer.from([0])]))]))
}

const WORLD_ZIP = zip([
    { name: "Fixture World/level.dat", data: nbtLevelDat() },
    { name: "Fixture World/icon-readme.txt", data: Buffer.from("Fixture world for the MCCreations mock API\n") },
])
const WORLD_SHA256 = crypto.createHash("sha256").update(WORLD_ZIP).digest("hex")

// ---- State ----

const deviceCodes = new Map() // deviceCode -> {polls, approved, denied, userCode}
const accessTokens = new Set()
const refreshTokens = new Set()
const streams = new Set()
let commandCounter = 0x0101

const ERRORS = {
    unauthorized: 401, token_expired: 401, scope_missing: 403, forbidden: 403, client_outdated: 426,
    not_found: 404, rate_limited: 429, validation: 400, moderation_pending: 202, file_processing: 503,
    idempotency_conflict: 409, external_download: 422, internal: 500,
}

function send(res, status, body, headers = {}) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers })
    res.end(JSON.stringify(body))
}

function error(res, code, message, status) {
    const headers = code === "rate_limited" || code === "file_processing" ? { "Retry-After": code === "file_processing" ? "5" : "10" } : {}
    send(res, status ?? ERRORS[code] ?? 400, { error: message ?? code, code }, headers)
}

function fixture(key, replacements = {}) {
    const text = JSON.stringify(fixtures[key]).replace(/\{\{(\w+)\}\}/g, (_, name) => replacements[name] ?? "")
    return JSON.parse(text)
}

function tokens() {
    const accessToken = `mock-access-${crypto.randomBytes(8).toString("hex")}`
    const refreshToken = `mccr_mock-${crypto.randomBytes(8).toString("hex")}`
    accessTokens.add(accessToken)
    refreshTokens.add(refreshToken)
    return { accessToken, refreshToken }
}

function clientAuth(req, res) {
    const auth = req.headers.authorization || ""
    if (!auth.startsWith("Client ")) return error(res, "unauthorized", "Sign in to do this"), false
    const token = auth.slice(7).trim()
    if (token === "expired") return error(res, "token_expired", "The access token has expired. Refresh it and retry"), false
    if (!accessTokens.has(token) && !token.startsWith("mock-")) return error(res, "unauthorized", "Invalid access token"), false
    return true
}

function websiteAuth(req, res) {
    const auth = req.headers.authorization || ""
    if (!auth) return error(res, "unauthorized", "Sign in to do this"), false
    if (auth.startsWith("Client ")) return error(res, "forbidden", "Sign in on the website to do this"), false
    return true
}

function readBody(req) {
    return new Promise(resolve => {
        let data = ""
        req.on("data", chunk => { data += chunk })
        req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}) } catch { resolve(undefined) } })
    })
}

// ---- Routes ----

const routes = []
const route = (method, pattern, handler) => {
    const keys = []
    const regex = new RegExp("^" + pattern.replace(/:([A-Za-z]+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "$")
    routes.push({ method, pattern, regex, keys, handler })
}

route("POST", "/clients/v1/device/start", async (req, res, { body }) => {
    if (!body || !["mod", "desktop"].includes(body.client) || !body.clientVersion || !body.deviceName) return error(res, "validation", "client, clientVersion and deviceName are required")
    const deviceCode = crypto.randomBytes(16).toString("hex")
    deviceCodes.set(deviceCode, { polls: 0, approved: false, denied: false, userCode: "BCDF-1234" })
    const base = `http://${req.headers.host}`
    send(res, 200, { ...fixture("POST /clients/v1/device/start", { deviceCode }), verificationUrl: `${base}/en-US/link`, verificationUrlComplete: `${base}/en-US/link?code=BCDF-1234` })
})

route("POST", "/clients/v1/device/token", async (req, res, { body }) => {
    const entry = deviceCodes.get(body && body.deviceCode)
    if (!entry) return error(res, "expired_token", "This sign-in code has expired. Start again", 400)
    if (entry.denied) return error(res, "access_denied", "Sign-in was denied", 400)
    entry.polls++
    if (!(entry.approved || (AUTO_APPROVE && entry.polls > 2))) return error(res, "authorization_pending", "Waiting for the user to approve", 400)
    deviceCodes.delete(body.deviceCode)
    send(res, 200, fixture("POST /clients/v1/device/token", tokens()))
})

for (const action of ["approve", "deny"]) {
    route("POST", `/clients/v1/device/${action}`, async (req, res) => {
        if (!websiteAuth(req, res)) return
        for (const entry of deviceCodes.values()) entry[action === "approve" ? "approved" : "denied"] = true
        send(res, 200, { ok: true })
    })
}

route("POST", "/clients/v1/token/refresh", async (req, res, { body }) => {
    const presented = body && body.refreshToken
    if (!refreshTokens.has(presented) && !(typeof presented === "string" && presented.startsWith("mccr_mock-"))) return error(res, "unauthorized", "This sign-in is no longer valid. Sign in again")
    refreshTokens.delete(presented)
    send(res, 200, fixture("POST /clients/v1/token/refresh", tokens()))
})

route("GET", "/clients/v1/devices/stream", async (req, res) => {
    if (!clientAuth(req, res)) return
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" })
    res.write(`retry: 5000\nevent: ping\ndata: ${JSON.stringify({ t: new Date().toISOString() })}\n\n`)
    const heartbeat = setInterval(() => res.write(`event: ping\ndata: ${JSON.stringify({ t: new Date().toISOString() })}\n\n`), 25_000)
    streams.add(res)
    req.on("close", () => { clearInterval(heartbeat); streams.delete(res) })
})

route("POST", "/clients/v1/devices/:sessionId/commands", async (req, res, { body }) => {
    if (!websiteAuth(req, res)) return
    if (!body || body.type !== "install" || !body.ref || !body.fileId) return error(res, "validation", "type, ref and fileId are required")
    const now = new Date()
    const command = {
        ...fixture("POST /clients/v1/devices/:sessionId/commands"),
        id: (commandCounter++).toString(16).padStart(24, "0"),
        ref: body.ref, fileId: body.fileId,
        createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
    }
    for (const stream of streams) stream.write(`event: command\nid: ${command.id}\ndata: ${JSON.stringify({ ...command, status: "delivered" })}\n\n`)
    send(res, 200, command)
})

route("POST", "/ingame/v1/install", async (req, res, { body }) => {
    if (req.headers.authorization && !clientAuth(req, res)) return
    if (!body || !body.ref || !body.fileId) return error(res, "validation", "ref and fileId are required")
    if (body.ref !== FIXTURE_REF) return error(res, "not_found", "Creation not found")
    if (body.fileId === "b3dr0k") return error(res, "validation", "This file can't be installed by the MCCreations clients", 422)
    if (body.fileId === "m3df1r") return error(res, "external_download", "This file's download link opens another site's download page. Download it from the website instead")
    if (body.fileId !== "f8k2pq") return error(res, "not_found", "File not found")
    const response = fixture("POST /ingame/v1/install")
    response.downloads[0] = { ...response.downloads[0], url: `http://${req.headers.host}/files/fixture-world.zip`, sha256: WORLD_SHA256, size: WORLD_ZIP.length }
    response.marker = { ...response.marker, sha256: WORLD_SHA256, installedAt: new Date().toISOString(), installedBy: (req.headers["x-mcc-client"] || "").split(" ")[0] || undefined }
    send(res, 200, response)
})

route("GET", "/ingame/v1/creations/:ref", async (req, res, { params }) => {
    if (decodeURIComponent(params.ref) !== FIXTURE_REF) return error(res, "not_found", "Creation not found")
    send(res, 200, fixture("GET /ingame/v1/creations/:ref"))
})

route("GET", "/ingame/v1/openapi.json", async (req, res) => {
    const file = path.join(__dirname, "..", "openapi.json")
    if (!fs.existsSync(file)) return error(res, "not_found", "Run `npm run check-contracts -- --write` to generate contracts/openapi.json")
    send(res, 200, JSON.parse(fs.readFileSync(file, "utf8")))
})

route("GET", "/files/fixture-world.zip", async (req, res) => {
    res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": WORLD_ZIP.length })
    res.end(WORLD_ZIP)
})

const CLIENT_ROUTES = new Set(["GET /clients/v1/me", "POST /clients/v1/signout", "POST /clients/v1/devices/commands/:commandId/ack"])
const WEBSITE_ROUTES = new Set(["GET /clients/v1/device/request", "GET /clients/v1/sessions", "DELETE /clients/v1/sessions/:sessionId", "GET /clients/v1/devices", "GET /clients/v1/devices/commands/:commandId"])

// Everything else in fixtures.json is served as-is, with the right auth
for (const key of Object.keys(fixtures)) {
    const [method, pattern] = key.split(" ")
    if (routes.some(r => r.method === method && r.pattern === pattern)) continue
    route(method, pattern, async (req, res) => {
        if (CLIENT_ROUTES.has(key) && !clientAuth(req, res)) return
        if (WEBSITE_ROUTES.has(key) && !websiteAuth(req, res)) return
        if (key === "GET /ingame/v1/config") res.setHeader("Cache-Control", "public, max-age=3600")
        send(res, 200, fixture(key))
    })
}

http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`)
    console.log(`${req.method} ${url.pathname}${req.headers["x-mcc-client"] ? `  [${req.headers["x-mcc-client"]}]` : ""}`)
    res.setHeader("Access-Control-Allow-Origin", "*")
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-MCC-Client, Idempotency-Key, X-Mock-Error")
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
    if (req.method === "OPTIONS") return res.writeHead(204).end()

    const forced = req.headers["x-mock-error"]
    if (forced) return error(res, forced, `Mock error: ${forced}`)

    for (const r of routes) {
        if (r.method !== req.method) continue
        const match = r.regex.exec(url.pathname)
        if (!match) continue
        const params = Object.fromEntries(r.keys.map((k, i) => [k, match[i + 1]]))
        const body = req.method === "GET" ? {} : await readBody(req)
        if (body === undefined) return error(res, "validation", "Body must be JSON")
        return r.handler(req, res, { params, body, query: url.searchParams })
    }
    error(res, "not_found", `No mock for ${req.method} ${url.pathname}`)
}).listen(PORT, () => {
    console.log(`MCCreations mock API on http://localhost:${PORT}`)
    console.log(`Fixture world: ${WORLD_ZIP.length} bytes, sha256 ${WORLD_SHA256}`)
})
