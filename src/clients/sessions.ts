/**
 * Client sessions and tokens (PLAN.md §4.2).
 *
 * - Access tokens are 1-hour JWTs `{_id, sid, typ: "client", client, scopes, createdDate}`. They're
 *   signed with a key derived from the website's JWT secret, so a client token can never pass as a
 *   website JWT (or a creation key) anywhere that verifies raw JWTs.
 * - Refresh tokens are opaque, stored hashed on the session, and rotated on every use. Presenting
 *   the previous refresh token again revokes the session (it was probably copied).
 * - Every request checks the session still exists and isn't revoked, so Revoke in Connected apps
 *   takes effect immediately. `last_important_update` (password change) revokes every session
 *   created before it.
 */
import crypto from "crypto"
import jwt from "jsonwebtoken"
import { ObjectId } from "mongodb"
import { Database } from "../database"
import { FullUser } from "../database/models/users"
import { JWTKey } from "../auth/user"
import { ClientKind, ClientUser, Scope, SCOPES } from "../contracts/common"
import { TokenResponse } from "../contracts/clients"
import { ClientHttpError } from "./errors"

export const ACCESS_TOKEN_SECONDS = 60 * 60
/** A session nobody has used for this long can't be refreshed any more */
export const SESSION_IDLE_DAYS = 90

export interface ClientSessionDocument {
    /** The session id (`sid`) */
    _id: string
    user_id: ObjectId
    client: ClientKind
    clientVersion: string
    deviceName: string
    scopes: Scope[]
    createdAt: Date
    lastUsedAt: Date
    refreshHash: string
    prevRefreshHash?: string
    revoked: boolean
    revokedAt?: Date
    revokedReason?: "user" | "signout" | "refresh_reuse" | "password_change" | "idle"
    /** Last heartbeat of an open /clients/v1/devices/stream, null once it closes */
    streamSeenAt?: Date | null
}

export interface ClientClaims {
    _id: string
    sid: string
    typ: "client"
    client: ClientKind
    scopes: Scope[]
    createdDate: string
}

export interface ClientAuth {
    user: FullUser
    session: ClientSessionDocument
    claims: ClientClaims
}

export const sessionsDb = () => new Database<ClientSessionDocument>("content", "client_sessions")

let derivedFor: string | undefined
let derivedKey: Buffer | undefined
/** The client token signing key, derived from (and rotated with) the website's JWT secret */
function clientKey() {
    if (derivedFor !== JWTKey || !derivedKey) {
        if (!JWTKey) throw new Error("JWTKey is not set")
        derivedKey = crypto.createHmac("sha256", JWTKey).update("mccreations/client-access-token/v1").digest()
        derivedFor = JWTKey
    }
    return derivedKey
}

export function sha256Hex(value: string) {
    return crypto.createHash("sha256").update(value).digest("hex")
}

export function randomToken(bytes = 32) {
    return crypto.randomBytes(bytes).toString("base64url")
}

export function toClientUser(user: FullUser): ClientUser {
    return { _id: user._id.toString(), username: user.username, handle: user.handle, iconURL: user.iconURL }
}

function signAccessToken(session: ClientSessionDocument) {
    const claims: ClientClaims = {
        _id: session.user_id.toString(),
        sid: session._id,
        typ: "client",
        client: session.client,
        scopes: session.scopes,
        createdDate: new Date().toISOString(),
    }
    return jwt.sign(claims, clientKey(), { expiresIn: ACCESS_TOKEN_SECONDS, algorithm: "HS256" })
}

function tokenResponse(session: ClientSessionDocument, refreshToken: string, user: FullUser): TokenResponse {
    return {
        accessToken: signAccessToken(session),
        refreshToken,
        expiresIn: ACCESS_TOKEN_SECONDS,
        scopes: session.scopes,
        sessionId: session._id,
        user: toClientUser(user),
    }
}

function newRefreshToken() {
    return `mccr_${randomToken(32)}`
}

/** True when a password change (or similar) happened after the session was created */
function invalidatedByUser(user: FullUser, session: ClientSessionDocument) {
    return !!user.last_important_update && new Date(user.last_important_update).getTime() >= new Date(session.createdAt).getTime()
}

export async function revokeSession(sid: string, reason: NonNullable<ClientSessionDocument["revokedReason"]>, userId?: ObjectId) {
    const filter: any = { _id: sid, revoked: false }
    if (userId) filter.user_id = userId
    const result = await sessionsDb().collection.updateOne(filter, { $set: { revoked: true, revokedAt: new Date(), revokedReason: reason, streamSeenAt: null } })
    if (result.modifiedCount > 0) {
        const { notifySession } = await import("./deviceHub")
        notifySession(sid)
    }
    return result.modifiedCount > 0
}

/** Creates a session for an approved device sign-in and returns its first tokens */
export async function createSession(input: { user: FullUser, client: ClientKind, clientVersion: string, deviceName: string, scopes: Scope[] }): Promise<TokenResponse> {
    const refreshToken = newRefreshToken()
    const now = new Date()
    const session: ClientSessionDocument = {
        _id: randomToken(12),
        user_id: input.user._id,
        client: input.client,
        clientVersion: input.clientVersion,
        deviceName: input.deviceName,
        scopes: SCOPES.filter(s => input.scopes.includes(s)),
        createdAt: now,
        lastUsedAt: now,
        refreshHash: sha256Hex(refreshToken),
        revoked: false,
    }
    await sessionsDb().insertOne(session)
    return tokenResponse(session, refreshToken, input.user)
}

/** Rotates a refresh token (PLAN.md §4.2) */
export async function refreshSession(refreshToken: string, clientVersion?: string): Promise<TokenResponse> {
    const hash = sha256Hex(refreshToken)
    const db = sessionsDb()
    const unauthorized = () => new ClientHttpError(401, "unauthorized", "This sign-in is no longer valid. Sign in again")

    const session = await db.findOne({ refreshHash: hash })
    if (!session) {
        // An old refresh token being replayed means it leaked, or two copies of the client share it
        const reused = await db.findOne({ prevRefreshHash: hash, revoked: false })
        if (reused) await revokeSession(reused._id, "refresh_reuse")
        throw unauthorized()
    }
    if (session.revoked) throw unauthorized()
    if (Date.now() - new Date(session.lastUsedAt).getTime() > SESSION_IDLE_DAYS * 86_400_000) {
        await revokeSession(session._id, "idle")
        throw unauthorized()
    }
    const user = await new Database<FullUser>("content", "creators").findOne({ _id: session.user_id })
    if (!user) throw unauthorized()
    if (invalidatedByUser(user, session)) {
        await revokeSession(session._id, "password_change")
        throw unauthorized()
    }

    const next = newRefreshToken()
    const set: Partial<ClientSessionDocument> = { refreshHash: sha256Hex(next), prevRefreshHash: hash, lastUsedAt: new Date() }
    if (clientVersion) set.clientVersion = clientVersion
    // Conditional on the old hash, so two concurrent refreshes can't both succeed
    const updated = await db.collection.findOneAndUpdate({ _id: session._id, refreshHash: hash, revoked: false }, { $set: set }, { returnDocument: "after" })
    if (!updated) throw unauthorized()
    return tokenResponse(updated as ClientSessionDocument, next, user)
}

/** Decodes a client access token's claims without touching the database (signature and expiry are checked) */
export function verifyClientToken(authorization: string): ClientClaims | "expired" | undefined {
    if (!authorization.startsWith("Client ")) return undefined
    try {
        const claims = jwt.verify(authorization.slice("Client ".length).trim(), clientKey(), { algorithms: ["HS256"] }) as any
        if (!claims || claims.typ !== "client" || !claims.sid || !claims._id || !ObjectId.isValid(claims._id)) return undefined
        return claims as ClientClaims
    } catch (e) {
        if (e instanceof jwt.TokenExpiredError) return "expired"
        return undefined
    }
}

/**
 * Authenticates `Authorization: Client <accessToken>` and checks scopes. Throws ClientHttpError
 * (401 unauthorized / token_expired, 403 scope_missing) when it fails.
 */
export async function authenticateClient(authorization: string | undefined, scopes: Scope[] = [], clients?: ClientKind[]): Promise<ClientAuth> {
    if (!authorization) throw new ClientHttpError(401, "unauthorized", "Sign in to do this")
    const claims = verifyClientToken(authorization)
    if (claims === "expired") throw new ClientHttpError(401, "token_expired", "The access token has expired. Refresh it and retry")
    if (!claims) throw new ClientHttpError(401, "unauthorized", "Invalid access token")

    const session = await sessionsDb().findOne({ _id: claims.sid })
    if (!session || session.revoked || session.user_id.toString() !== claims._id) {
        throw new ClientHttpError(401, "unauthorized", "This sign-in is no longer valid. Sign in again")
    }
    const user = await new Database<FullUser>("content", "creators").findOne({ _id: session.user_id })
    if (!user) throw new ClientHttpError(401, "unauthorized", "This sign-in is no longer valid. Sign in again")
    if (invalidatedByUser(user, session)) {
        await revokeSession(session._id, "password_change")
        throw new ClientHttpError(401, "unauthorized", "This sign-in is no longer valid. Sign in again")
    }
    if (clients && !clients.includes(session.client)) {
        throw new ClientHttpError(403, "forbidden", `Only the ${clients.join(" or ")} client can do this`)
    }
    // The session's scopes win over the token's, in case they were narrowed since it was issued
    const missing = scopes.filter(s => !session.scopes.includes(s) || !claims.scopes.includes(s))
    if (missing.length > 0) {
        throw new ClientHttpError(403, "scope_missing", `This sign-in doesn't allow: ${missing.join(", ")}. Sign in again to grant it`)
    }

    // lastUsedAt drives idle expiry and Connected apps; a few minutes of precision is plenty
    if (Date.now() - new Date(session.lastUsedAt).getTime() > 5 * 60_000) {
        sessionsDb().updateOne({ _id: session._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {})
    }
    return { user, session, claims }
}

let indexesEnsured = false
/** Creates the indexes the client collections rely on. Idempotent; safe to call on every boot */
export async function ensureClientIndexes() {
    if (indexesEnsured) return
    indexesEnsured = true
    const db = sessionsDb().database
    try {
        await Promise.all([
            db.collection("client_sessions").createIndex({ refreshHash: 1 }, { unique: true }),
            db.collection("client_sessions").createIndex({ prevRefreshHash: 1 }, { sparse: true }),
            db.collection("client_sessions").createIndex({ user_id: 1, revoked: 1 }),
            db.collection("device_codes").createIndex({ deviceCodeHash: 1 }, { unique: true }),
            db.collection("device_codes").createIndex({ userCode: 1 }, { unique: true }),
            db.collection("device_codes").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 3600 }),
            db.collection("device_commands").createIndex({ sid: 1, status: 1, createdAt: 1 }),
            db.collection("device_commands").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 7 * 86_400 }),
            db.collection("idempotency_keys").createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 86_400 }),
        ])
    } catch (e) {
        indexesEnsured = false
        console.error("Failed to create client indexes", e)
    }
}
