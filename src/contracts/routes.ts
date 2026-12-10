/**
 * Every /clients/v1 and /ingame/v1 route. The routes in src/routes/v2/clients.ts and ingame.ts are
 * registered from these specs (so request validation can't drift from the contract), and
 * src/contracts/openapi.ts turns them into /ingame/v1/openapi.json.
 */
import { TSchema, Type } from "@sinclair/typebox"
import { Scope } from "./common"
import * as C from "./clients"
import * as I from "./ingame"

export type RouteAuth =
    /** No Authorization header needed */
    | "none"
    /** A website JWT (raw, as today). Client tokens are refused */
    | "website"
    /** `Authorization: Client <accessToken>` with the listed scopes */
    | "client"
    /** Works signed out; a client token with the listed scopes adds to what happens */
    | "optional-client"

export interface RouteSpec {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
    /** Fastify-style path, e.g. /clients/v1/sessions/:sessionId */
    path: string
    summary: string
    description?: string
    tag: "Auth" | "Connected apps" | "Devices" | "Ingame"
    auth: RouteAuth
    scopes?: Scope[]
    /** Only these kinds of client may call it (client auth only) */
    clients?: ("mod" | "desktop")[]
    params?: TSchema
    querystring?: TSchema
    body?: TSchema
    /** The 200 response. For `stream` routes, the schema of each event's data */
    response: TSchema
    /** Honours the Idempotency-Key header (PLAN.md §10.4) */
    idempotent?: boolean
    /** Server-sent events */
    stream?: boolean
}

const spec = <T extends RouteSpec>(s: T) => s

// ---- Auth ----

export const DeviceStart = spec({
    method: "POST", path: "/clients/v1/device/start", tag: "Auth", auth: "none",
    summary: "Start a device sign-in",
    description: "Show `userCode` and open `verificationUrl`, then poll /clients/v1/device/token every `interval` seconds.",
    body: C.TDeviceStartBody, response: C.TDeviceStartResponse,
})

export const DeviceToken = spec({
    method: "POST", path: "/clients/v1/device/token", tag: "Auth", auth: "none",
    summary: "Poll a device sign-in",
    description: "400 with code `authorization_pending` until the user approves; `slow_down` if polled faster than `interval`; `access_denied` or `expired_token` end the flow.",
    body: C.TDeviceTokenBody, response: C.TTokenResponse,
})

export const DeviceRequest = spec({
    method: "GET", path: "/clients/v1/device/request", tag: "Auth", auth: "website",
    summary: "Look up a pending sign-in by its user code (website approval page)",
    querystring: C.TUserCodeQuery, response: C.TDeviceRequest,
})

export const DeviceApprove = spec({
    method: "POST", path: "/clients/v1/device/approve", tag: "Auth", auth: "website",
    summary: "Approve a pending sign-in (website)",
    body: C.TUserCodeBody, response: C.TOk,
})

export const DeviceDeny = spec({
    method: "POST", path: "/clients/v1/device/deny", tag: "Auth", auth: "website",
    summary: "Deny a pending sign-in (website)",
    body: C.TUserCodeBody, response: C.TOk,
})

export const TokenRefresh = spec({
    method: "POST", path: "/clients/v1/token/refresh", tag: "Auth", auth: "none",
    summary: "Exchange a refresh token for new tokens",
    description: "The refresh token is rotated: store the new one. Re-using an old refresh token signs the device out.",
    body: C.TTokenRefreshBody, response: C.TTokenResponse,
})

export const Me = spec({
    method: "GET", path: "/clients/v1/me", tag: "Auth", auth: "client", scopes: ["profile"],
    summary: "The signed-in user and this session",
    response: C.TMeResponse,
})

export const SignOut = spec({
    method: "POST", path: "/clients/v1/signout", tag: "Auth", auth: "client",
    summary: "Sign this device out (revokes its session)",
    response: C.TOk,
})

// ---- Connected apps ----

export const ListSessions = spec({
    method: "GET", path: "/clients/v1/sessions", tag: "Connected apps", auth: "website",
    summary: "List the user's signed-in clients",
    response: Type.Object({ totalCount: Type.Integer(), documents: Type.Array(C.TClientSessionSummary) }),
})

export const RevokeSession = spec({
    method: "DELETE", path: "/clients/v1/sessions/:sessionId", tag: "Connected apps", auth: "website",
    summary: "Revoke a client session",
    params: C.TSessionParams, response: C.TOk,
})

// ---- Devices (Send to my PC) ----

export const ListDevices = spec({
    method: "GET", path: "/clients/v1/devices", tag: "Devices", auth: "website",
    summary: "The user's desktop apps that can receive commands",
    response: Type.Object({ totalCount: Type.Integer(), documents: Type.Array(C.TClientSessionSummary) }),
})

export const DevicesStream = spec({
    method: "GET", path: "/clients/v1/devices/stream", tag: "Devices", auth: "client", scopes: ["install"], clients: ["desktop"],
    summary: "Receive commands (SSE)",
    description: "Events: `command` (data: DeviceCommand; acknowledge it), `ping` every 25s, and `revoked` (the session was revoked; stop and sign in again). Undelivered and unacknowledged commands are re-sent on reconnect.",
    response: C.TDeviceCommand, stream: true,
})

export const SendCommand = spec({
    method: "POST", path: "/clients/v1/devices/:sessionId/commands", tag: "Devices", auth: "website",
    summary: "Queue a command for one of the user's desktop apps",
    params: C.TSessionParams, body: C.TDeviceCommandBody, response: C.TDeviceCommand, idempotent: true,
})

export const GetCommand = spec({
    method: "GET", path: "/clients/v1/devices/commands/:commandId", tag: "Devices", auth: "website",
    summary: "A queued command's status",
    params: C.TCommandParams, response: C.TDeviceCommand,
})

export const AckCommand = spec({
    method: "POST", path: "/clients/v1/devices/commands/:commandId/ack", tag: "Devices", auth: "client", scopes: ["install"], clients: ["desktop"],
    summary: "Report progress on a command",
    params: C.TCommandParams, body: C.TCommandAckBody, response: C.TDeviceCommand,
})

// ---- Ingame ----

export const Config = spec({
    method: "GET", path: "/ingame/v1/config", tag: "Ingame", auth: "none",
    summary: "Client configuration and feature switches (cache for 1h)",
    response: I.TIngameConfig,
})

export const OpenApi = spec({
    method: "GET", path: "/ingame/v1/openapi.json", tag: "Ingame", auth: "none",
    summary: "This document",
    response: I.TOpenApiDocument,
})

export const Resolve = spec({
    method: "GET", path: "/ingame/v1/resolve", tag: "Ingame", auth: "none",
    summary: "Turn a URL (or CreationRef) into a CreationRef",
    querystring: I.TResolveQuery, response: I.TResolveResponse,
})

export const GetCreation = spec({
    method: "GET", path: "/ingame/v1/creations/:ref", tag: "Ingame", auth: "optional-client",
    summary: "A creation and its files",
    description: "Phase 1 subset of the detail view (PLAN.md §6.1); later phases add fields.",
    params: I.TRefParams, response: I.TCreationSummary,
})

export const Install = spec({
    method: "POST", path: "/ingame/v1/install", tag: "Ingame", auth: "optional-client", scopes: ["install"],
    summary: "Resolve a file to verified downloads and a world marker",
    description: "Counts a download (and badge progress when signed in with `install`). Send an Idempotency-Key so a retry doesn't count twice. 503 with code `file_processing` means the file is still being hashed: retry after Retry-After seconds. 422 with code `external_download` means the link opens another site's download page (e.g. Mediafire) or isn't a zip: open the creation's website page instead.",
    body: I.TInstallBody, response: I.TInstallResponse, idempotent: true,
})

export const ROUTES: RouteSpec[] = [
    DeviceStart, DeviceToken, DeviceRequest, DeviceApprove, DeviceDeny, TokenRefresh, Me, SignOut,
    ListSessions, RevokeSession,
    ListDevices, DevicesStream, SendCommand, GetCommand, AckCommand,
    Config, OpenApi, Resolve, GetCreation, Install,
]
