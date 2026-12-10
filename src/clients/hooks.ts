/**
 * Hooks for /clients/v1 and /ingame/v1 (PLAN.md §10.1, §10.4):
 * - X-MCC-Client is parsed, logged, and outdated clients get 426 `client_outdated`
 * - routes with `config: {idempotent: true}` honour the Idempotency-Key header: the first response
 *   is stored for 7 days and replayed for the same key, user and route
 */
import crypto from "crypto"
import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { Database } from "../database"
import { getIdFromJWT } from "../auth/user"
import { ClientInfo, compareVersions, parseClientHeader } from "./clientInfo"
import { ingameConfig } from "./config"
import { sendError } from "./errors"
import { verifyClientToken } from "./sessions"

declare module "fastify" {
    interface FastifyContextConfig {
        idempotent?: boolean
    }
    interface FastifyRequest {
        mccClient?: ClientInfo
        idempotencyId?: string
    }
}

interface IdempotencyDocument {
    _id: string
    state: "pending" | "done"
    bodyHash: string
    createdAt: Date
    status?: number
    contentType?: string
    payload?: string
}

const CLIENT_PREFIXES = ["/clients/v1/", "/ingame/v1/"]
/** Outdated clients can still read these, so they can tell the user to update */
const VERSION_EXEMPT = ["/ingame/v1/config", "/ingame/v1/openapi.json"]
/** A pending key older than this is assumed to belong to a request that died */
const STALE_PENDING_MS = 2 * 60_000

const idempotencyDb = () => new Database<IdempotencyDocument>("content", "idempotency_keys")

function isClientRoute(url: string) {
    return CLIENT_PREFIXES.some(prefix => url.startsWith(prefix))
}

/** Who a request is from, for scoping idempotency keys. Tokens rotate, so this uses the user id */
function principal(req: FastifyRequest) {
    const authorization = req.headers.authorization
    if (authorization) {
        const claims = verifyClientToken(authorization)
        if (claims && claims !== "expired") return `user:${claims._id}`
        if (!authorization.startsWith("Client ") && !authorization.startsWith("Bearer ")) {
            const id = getIdFromJWT(authorization)
            if (id) return `user:${id}`
        }
    }
    return `ip:${req.ip}`
}

function hashBody(body: unknown) {
    return crypto.createHash("sha256").update(JSON.stringify(body ?? null)).digest("hex")
}

/** Statuses that are worth replaying. Anything else (auth, throttling, server errors) can be retried */
function storable(status: number) {
    return status < 500 && ![401, 403, 408, 409, 425, 426, 429].includes(status)
}

async function beginIdempotent(req: FastifyRequest, res: FastifyReply) {
    const key = req.headers["idempotency-key"]
    if (typeof key !== "string" || key === "") return
    if (key.length > 128) return sendError(res, 400, "validation", "Idempotency-Key is too long")

    const id = `${principal(req)}|${req.method} ${req.routeOptions.url}|${key}`
    const bodyHash = hashBody(req.body)
    const db = idempotencyDb()
    try {
        await db.insertOne({ _id: id, state: "pending", bodyHash, createdAt: new Date() })
        req.idempotencyId = id
        return
    } catch (e: any) {
        if (e?.code !== 11000) throw e
    }

    const existing = await db.findOne({ _id: id })
    if (!existing) return beginIdempotent(req, res)
    if (existing.bodyHash !== bodyHash) {
        return sendError(res, 422, "idempotency_conflict", "This Idempotency-Key was already used for a different request")
    }
    if (existing.state === "pending") {
        if (Date.now() - existing.createdAt.getTime() > STALE_PENDING_MS) {
            await db.deleteOne({ _id: id, state: "pending" })
            return beginIdempotent(req, res)
        }
        return sendError(res, 409, "idempotency_conflict", "A request with this Idempotency-Key is still in progress", { "Retry-After": 2 })
    }
    res.header("Idempotent-Replayed", "true")
    if (existing.contentType) res.type(existing.contentType)
    return res.status(existing.status ?? 200).send(existing.payload ?? "")
}

export function registerClientHooks(app: FastifyInstance) {
    app.addHook("onRequest", async (req, res) => {
        if (!isClientRoute(req.url)) return
        const info = parseClientHeader(req.headers["x-mcc-client"])
        if (!info) return
        req.mccClient = info
        req.log.info({ mccClient: info.raw }, "client request")
        const path = req.url.split("?")[0]
        if (VERSION_EXEMPT.includes(path)) return
        const minimum = ingameConfig().minClientVersion[info.client]
        if (compareVersions(info.version, minimum) < 0) {
            return sendError(res, 426, "client_outdated", `This version of the MCCreations ${info.client === "mod" ? "mod" : "app"} is too old. Please update to ${minimum} or newer`)
        }
    })

    app.addHook("preHandler", async (req, res) => {
        if (!req.routeOptions.config?.idempotent) return
        return beginIdempotent(req, res)
    })

    app.addHook("onSend", async (req, res, payload) => {
        const id = req.idempotencyId
        if (!id) return payload
        req.idempotencyId = undefined
        const db = idempotencyDb()
        if (storable(res.statusCode) && (typeof payload === "string" || payload === undefined || payload === null)) {
            await db.updateOne({ _id: id }, { $set: {
                state: "done",
                status: res.statusCode,
                contentType: String(res.getHeader("content-type") ?? "application/json; charset=utf-8"),
                payload: (payload as string | undefined) ?? "",
            } }).catch(e => req.log.error(e, "Failed to store idempotent response"))
        } else {
            await db.deleteOne({ _id: id }).catch(() => {})
        }
        return payload
    })
}
