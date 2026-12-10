/**
 * /clients/v1: device sign-in, client tokens, Connected apps and "Send to my PC" (PLAN.md §4, §9.2)
 */
import crypto from "crypto"
import { EventMessage } from "fastify"
import { ObjectId } from "mongodb"
import { Database } from "../../database"
import { FullUser } from "../../database/models/users"
import { env } from "../../env"
import { CLIENT_SCOPES, ClientKind, Scope } from "../../contracts/common"
import { DeviceCommand } from "../../contracts/clients"
import { normalizeUserCode, USER_CODE_LETTERS } from "../../contracts/refs"
import * as R from "../../contracts/routes"
import { defineRoute } from "../../clients/route"
import { ClientHttpError } from "../../clients/errors"
import { rateLimit } from "../../clients/rateLimit"
import { notifySession, waitForSession } from "../../clients/deviceHub"
import { createSession, ClientSessionDocument, ensureClientIndexes, randomToken, refreshSession, revokeSession, sessionsDb, sha256Hex, toClientUser } from "../../clients/sessions"
import { loadCreation, fileInstallable } from "../../clients/creations"
import { findFile, needsBrowserDownload } from "../../clients/files"

ensureClientIndexes()

const DEVICE_CODE_SECONDS = 600
const POLL_INTERVAL_SECONDS = 5
const COMMAND_HOURS = 24
/** A stream that hasn't sent a heartbeat for this long counts as offline */
const ONLINE_WINDOW_MS = 75_000
const HEARTBEAT_MS = 25_000

interface DeviceCodeDocument {
    _id: ObjectId
    deviceCodeHash: string
    userCode: string
    client: ClientKind
    clientVersion: string
    deviceName: string
    scopes: Scope[]
    status: "pending" | "approved" | "denied" | "consumed"
    user_id?: ObjectId
    createdAt: Date
    expiresAt: Date
    lastPolledAt?: Date
}

interface DeviceCommandDocument {
    _id: ObjectId
    sid: string
    user_id: ObjectId
    type: "install"
    ref: string
    fileId: string
    status: "pending" | "delivered" | "received" | "done" | "failed"
    error?: string
    createdAt: Date
    updatedAt: Date
    expiresAt: Date
}

const deviceCodes = () => new Database<DeviceCodeDocument>("content", "device_codes")
const commands = () => new Database<DeviceCommandDocument>("content", "device_commands")
const users = () => new Database<FullUser>("content", "creators")

function newUserCode() {
    const bytes = crypto.randomBytes(8)
    let letters = "", digits = ""
    for (let i = 0; i < 4; i++) letters += USER_CODE_LETTERS[bytes[i] % USER_CODE_LETTERS.length]
    for (let i = 4; i < 8; i++) digits += String(bytes[i] % 10)
    return `${letters}-${digits}`
}

function sessionSummary(session: ClientSessionDocument) {
    return {
        sessionId: session._id,
        client: session.client,
        clientVersion: session.clientVersion,
        deviceName: session.deviceName,
        scopes: session.scopes,
        createdAt: new Date(session.createdAt).toISOString(),
        lastUsedAt: new Date(session.lastUsedAt).toISOString(),
        online: !!session.streamSeenAt && Date.now() - new Date(session.streamSeenAt).getTime() < ONLINE_WINDOW_MS,
    }
}

function commandView(command: DeviceCommandDocument): DeviceCommand {
    const expired = command.expiresAt.getTime() <= Date.now() && (command.status === "pending" || command.status === "delivered")
    return {
        id: command._id.toString(),
        type: command.type,
        ref: command.ref,
        fileId: command.fileId,
        status: expired ? "expired" : command.status,
        createdAt: command.createdAt.toISOString(),
        expiresAt: command.expiresAt.toISOString(),
        error: command.error,
    }
}

/** Finds a sign-in that is still waiting for approval, for the website's approval page */
async function pendingByUserCode(rawCode: string, userId: ObjectId | string) {
    rateLimit(`device-lookup:${userId}`, 30, 10 * 60_000)
    const userCode = normalizeUserCode(rawCode)
    if (!userCode) throw new ClientHttpError(400, "validation", "That doesn't look like a sign-in code")
    const request = await deviceCodes().findOne({ userCode, status: "pending", expiresAt: { $gt: new Date() } })
    if (!request) throw new ClientHttpError(404, "not_found", "This code is invalid or has expired. Start signing in again from the app")
    return request
}

// ---- Device authorization flow (PLAN.md §4.1) ----

defineRoute(R.DeviceStart, async (req) => {
    rateLimit(`device-start:${req.ip}`, 20, 10 * 60_000)
    const { client, clientVersion, deviceName } = req.body
    const allowed = CLIENT_SCOPES[client]
    const scopes = req.body.scopes ? [...new Set(req.body.scopes)] : [...allowed]
    const refused = scopes.filter(s => !allowed.includes(s))
    if (refused.length > 0) throw new ClientHttpError(400, "validation", `The ${client} client can't ask for: ${refused.join(", ")}`)

    const deviceCode = randomToken(32)
    const now = new Date()
    for (let attempt = 0; ; attempt++) {
        const userCode = newUserCode()
        try {
            await deviceCodes().insertOne({
                _id: new ObjectId(),
                deviceCodeHash: sha256Hex(deviceCode),
                userCode,
                client,
                clientVersion,
                deviceName: deviceName.trim(),
                scopes,
                status: "pending",
                createdAt: now,
                expiresAt: new Date(now.getTime() + DEVICE_CODE_SECONDS * 1000),
            })
            const verificationUrl = `${env.FRONTEND_URL}/en-US/link`
            return {
                deviceCode,
                userCode,
                verificationUrl,
                verificationUrlComplete: `${verificationUrl}?code=${userCode}`,
                expiresIn: DEVICE_CODE_SECONDS,
                interval: POLL_INTERVAL_SECONDS,
            }
        } catch (e: any) {
            // A user code clash with a recent sign-in: pick another
            if (e?.code !== 11000 || attempt >= 4) throw e
        }
    }
})

defineRoute(R.DeviceToken, async (req) => {
    const deviceCodeHash = sha256Hex(req.body.deviceCode)
    const now = new Date()
    // Record this poll and get the previous one in one step
    const request = await deviceCodes().collection.findOneAndUpdate({ deviceCodeHash }, { $set: { lastPolledAt: now } }, { returnDocument: "before" })
    if (!request || request.status === "consumed" || request.expiresAt <= now) {
        throw new ClientHttpError(400, "expired_token", "This sign-in code has expired. Start again")
    }
    if (request.status === "denied") throw new ClientHttpError(400, "access_denied", "Sign-in was denied")
    if (request.lastPolledAt && now.getTime() - request.lastPolledAt.getTime() < (POLL_INTERVAL_SECONDS - 1) * 1000) {
        throw new ClientHttpError(400, "slow_down", `Poll at most every ${POLL_INTERVAL_SECONDS} seconds`)
    }
    if (request.status === "pending") throw new ClientHttpError(400, "authorization_pending", "Waiting for the user to approve")

    // Approved: hand out tokens exactly once
    const claimed = await deviceCodes().collection.findOneAndUpdate({ _id: request._id, status: "approved" }, { $set: { status: "consumed" } })
    if (!claimed || !claimed.user_id) throw new ClientHttpError(400, "expired_token", "This sign-in code has already been used. Start again")
    const user = await users().findOne({ _id: claimed.user_id })
    if (!user) throw new ClientHttpError(400, "access_denied", "This account no longer exists")
    return createSession({ user, client: claimed.client, clientVersion: claimed.clientVersion, deviceName: claimed.deviceName, scopes: claimed.scopes })
})

defineRoute(R.DeviceRequest, async (req, _res, ctx) => {
    const request = await pendingByUserCode(req.query.userCode, ctx.user!._id!)
    return {
        userCode: request.userCode,
        client: request.client,
        clientVersion: request.clientVersion,
        deviceName: request.deviceName,
        scopes: request.scopes,
        expiresAt: request.expiresAt.toISOString(),
    }
})

defineRoute(R.DeviceApprove, async (req, _res, ctx) => {
    const request = await pendingByUserCode(req.body.userCode, ctx.user!._id!)
    const result = await deviceCodes().updateOne(
        { _id: request._id, status: "pending" },
        { $set: { status: "approved", user_id: new ObjectId(ctx.user!._id!) } },
    )
    if (result.modifiedCount === 0) throw new ClientHttpError(404, "not_found", "This code is invalid or has expired")
    return { ok: true as const }
})

defineRoute(R.DeviceDeny, async (req, _res, ctx) => {
    const request = await pendingByUserCode(req.body.userCode, ctx.user!._id!)
    await deviceCodes().updateOne({ _id: request._id, status: "pending" }, { $set: { status: "denied" } })
    return { ok: true as const }
})

defineRoute(R.TokenRefresh, async (req) => {
    rateLimit(`token-refresh:${req.ip}`, 120, 10 * 60_000)
    return refreshSession(req.body.refreshToken, req.mccClient?.version)
})

defineRoute(R.Me, async (_req, _res, ctx) => {
    const { user, session } = ctx.client!
    return { user: toClientUser(user), sessionId: session._id, client: session.client, scopes: session.scopes }
})

defineRoute(R.SignOut, async (_req, _res, ctx) => {
    await revokeSession(ctx.client!.session._id, "signout")
    return { ok: true as const }
})

// ---- Connected apps (PLAN.md §4.2) ----

defineRoute(R.ListSessions, async (_req, _res, ctx) => {
    const sessions = await sessionsDb().find({ user_id: new ObjectId(ctx.user!._id!), revoked: false }, 200, 0, { lastUsedAt: -1 })
    return { totalCount: sessions.length, documents: sessions.map(sessionSummary) }
})

defineRoute(R.RevokeSession, async (req, _res, ctx) => {
    const revoked = await revokeSession(req.params.sessionId, "user", new ObjectId(ctx.user!._id!))
    if (!revoked) throw new ClientHttpError(404, "not_found", "Session not found")
    return { ok: true as const }
})

// ---- Send to my PC (PLAN.md §9.2) ----

const receivingDevicesFilter = (userId: ObjectId) => ({ user_id: userId, revoked: false, client: "desktop" as const, scopes: "install" as Scope })

defineRoute(R.ListDevices, async (_req, _res, ctx) => {
    const sessions = await sessionsDb().find(receivingDevicesFilter(new ObjectId(ctx.user!._id!)), 100, 0, { lastUsedAt: -1 })
    return { totalCount: sessions.length, documents: sessions.map(sessionSummary) }
})

defineRoute(R.DevicesStream, async (req, res, ctx) => {
    const sid = ctx.client!.session._id
    const abort = new AbortController()
    res.raw.on("close", () => abort.abort())
    const touch = (seen: Date | null) => sessionsDb().updateOne({ _id: sid }, { $set: { streamSeenAt: seen } }).catch(() => {})
    await touch(new Date())

    res.header("X-Accel-Buffering", "no")
    res.sse((async function* (): AsyncGenerator<EventMessage> {
        const sentHere = new Set<string>()
        let lastWrite = Date.now()
        try {
            yield { retry: 5000, event: "ping", data: JSON.stringify({ t: new Date().toISOString() }) }
            while (!abort.signal.aborted) {
                const session = await sessionsDb().findOne({ _id: sid })
                if (!session || session.revoked) {
                    yield { event: "revoked", data: "{}" }
                    return
                }
                const pending = await commands().find({ sid, status: { $in: ["pending", "delivered"] }, expiresAt: { $gt: new Date() } }, 50, 0, { createdAt: 1 })
                for (const command of pending) {
                    const id = command._id.toString()
                    if (sentHere.has(id)) continue
                    sentHere.add(id)
                    if (command.status === "pending") {
                        await commands().updateOne({ _id: command._id, status: "pending" }, { $set: { status: "delivered", updatedAt: new Date() } })
                        command.status = "delivered"
                    }
                    yield { event: "command", id, data: JSON.stringify(commandView(command)) }
                    lastWrite = Date.now()
                }
                await waitForSession(sid, HEARTBEAT_MS, abort.signal)
                if (abort.signal.aborted) break
                if (Date.now() - lastWrite >= HEARTBEAT_MS - 1000) {
                    yield { event: "ping", data: JSON.stringify({ t: new Date().toISOString() }) }
                    lastWrite = Date.now()
                    await touch(new Date())
                }
            }
        } finally {
            await touch(null)
        }
    })())
    return res
})

defineRoute(R.SendCommand, async (req, _res, ctx) => {
    const userId = new ObjectId(ctx.user!._id!)
    rateLimit(`device-command:${userId}`, 30, 10 * 60_000)
    const session = await sessionsDb().findOne({ ...receivingDevicesFilter(userId), _id: req.params.sessionId })
    if (!session) throw new ClientHttpError(404, "not_found", "Device not found")

    const loaded = await loadCreation(req.body.ref, ctx.user)
    const file = findFile(loaded.creation, req.body.fileId)
    if (!file) throw new ClientHttpError(404, "not_found", "File not found")
    if (needsBrowserDownload(file)) throw new ClientHttpError(422, "external_download", "This file's download link opens another site's download page, so the app can't install it")
    if (!fileInstallable(loaded.collection, file)) throw new ClientHttpError(422, "validation", "This file can't be installed by the app")

    const now = new Date()
    const command: DeviceCommandDocument = {
        _id: new ObjectId(),
        sid: session._id,
        user_id: userId,
        type: "install",
        ref: loaded.ref,
        fileId: req.body.fileId,
        status: "pending",
        createdAt: now,
        updatedAt: now,
        expiresAt: new Date(now.getTime() + COMMAND_HOURS * 3_600_000),
    }
    await commands().insertOne(command)
    notifySession(session._id)
    return commandView(command)
})

defineRoute(R.GetCommand, async (req, _res, ctx) => {
    const command = await commands().findOne({ _id: new ObjectId(req.params.commandId), user_id: new ObjectId(ctx.user!._id!) })
    if (!command) throw new ClientHttpError(404, "not_found", "Command not found")
    return commandView(command)
})

defineRoute(R.AckCommand, async (req, _res, ctx) => {
    const _id = new ObjectId(req.params.commandId)
    const sid = ctx.client!.session._id
    const set: Partial<DeviceCommandDocument> = { status: req.body.status, updatedAt: new Date() }
    if (req.body.status === "failed" && req.body.error) set.error = req.body.error
    // Finished commands stay finished
    const updated = await commands().collection.findOneAndUpdate(
        { _id, sid, status: { $in: ["pending", "delivered", "received"] } },
        { $set: set },
        { returnDocument: "after" },
    )
    if (updated) return commandView(updated as DeviceCommandDocument)
    const existing = await commands().findOne({ _id, sid })
    if (!existing) throw new ClientHttpError(404, "not_found", "Command not found")
    return commandView(existing)
})
