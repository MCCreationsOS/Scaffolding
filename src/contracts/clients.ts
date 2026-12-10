/**
 * /clients/v1 schemas: device sign-in, client tokens, connected apps and devices (PLAN.md §4, §9.2)
 */
import { Static, Type } from "@sinclair/typebox"
import { TClientKind, TClientUser, TCreationRef, TFileId, TIsoDate, TScope } from "./common"

// ---- Device authorization flow (PLAN.md §4.1) ----

export const TDeviceStartBody = Type.Object({
    client: TClientKind,
    clientVersion: Type.String({ minLength: 1, maxLength: 32 }),
    deviceName: Type.String({ minLength: 1, maxLength: 64, description: "Shown to the user when they approve, e.g. the computer's name" }),
    scopes: Type.Optional(Type.Array(TScope, { minItems: 1, maxItems: 8, description: "Defaults to every scope this kind of client may have" })),
})
export type DeviceStartBody = Static<typeof TDeviceStartBody>

export const TDeviceStartResponse = Type.Object({
    deviceCode: Type.String({ description: "Secret. Only ever sent to /clients/v1/device/token" }),
    userCode: Type.String({ description: "Shown to the user, e.g. ABCD-1234" }),
    verificationUrl: Type.String({ description: "Page where the user enters the code" }),
    verificationUrlComplete: Type.String({ description: "verificationUrl with the code filled in; good for QR codes" }),
    expiresIn: Type.Integer({ description: "Seconds until the codes expire" }),
    interval: Type.Integer({ description: "Minimum seconds between polls of /device/token" }),
})

export const TDeviceTokenBody = Type.Object({
    deviceCode: Type.String({ minLength: 1, maxLength: 128 }),
})

export const TTokenResponse = Type.Object({
    accessToken: Type.String({ description: "Send as `Authorization: Client <accessToken>`" }),
    refreshToken: Type.String({ description: "Opaque. Rotated on every refresh: always store the new one" }),
    expiresIn: Type.Integer({ description: "Seconds until the access token expires" }),
    scopes: Type.Array(TScope),
    sessionId: Type.String({ description: "This sign-in's id, as listed in Connected apps and /clients/v1/devices" }),
    user: TClientUser,
}, { $id: "TokenResponse" })
export type TokenResponse = Static<typeof TTokenResponse>

export const TTokenRefreshBody = Type.Object({
    refreshToken: Type.String({ minLength: 1, maxLength: 256 }),
})

export const TUserCodeQuery = Type.Object({
    userCode: Type.String({ minLength: 1, maxLength: 16 }),
})

export const TUserCodeBody = Type.Object({
    userCode: Type.String({ minLength: 1, maxLength: 16 }),
})

/** What the website shows on the approval page */
export const TDeviceRequest = Type.Object({
    userCode: Type.String(),
    client: TClientKind,
    clientVersion: Type.String(),
    deviceName: Type.String(),
    scopes: Type.Array(TScope),
    expiresAt: TIsoDate,
})

export const TOk = Type.Object({ ok: Type.Literal(true) })

// ---- Connected apps (PLAN.md §4.2) ----

export const TClientSessionSummary = Type.Object({
    sessionId: Type.String(),
    client: TClientKind,
    clientVersion: Type.String(),
    deviceName: Type.String(),
    scopes: Type.Array(TScope),
    createdAt: TIsoDate,
    lastUsedAt: TIsoDate,
    online: Type.Boolean({ description: "Whether the device currently has /clients/v1/devices/stream open" }),
}, { $id: "ClientSession" })

export const TSessionParams = Type.Object({
    sessionId: Type.String({ minLength: 1, maxLength: 64 }),
})

export const TMeResponse = Type.Object({
    user: TClientUser,
    sessionId: Type.String(),
    client: TClientKind,
    scopes: Type.Array(TScope),
})

// ---- Send to my PC (PLAN.md §9.2) ----

export const COMMAND_STATUSES = ["pending", "delivered", "received", "done", "failed", "expired"] as const
export const TCommandStatus = Type.Union(COMMAND_STATUSES.map(s => Type.Literal(s)))

export const TDeviceCommandBody = Type.Object({
    type: Type.Literal("install"),
    ref: TCreationRef,
    fileId: TFileId,
})

export const TDeviceCommand = Type.Object({
    id: Type.String(),
    type: Type.Literal("install"),
    ref: TCreationRef,
    fileId: TFileId,
    status: TCommandStatus,
    createdAt: TIsoDate,
    expiresAt: TIsoDate,
    error: Type.Optional(Type.String()),
}, { $id: "DeviceCommand" })
export type DeviceCommand = Static<typeof TDeviceCommand>

export const TCommandParams = Type.Object({
    commandId: Type.String({ pattern: "^[0-9a-f]{24}$" }),
})

export const TCommandAckBody = Type.Object({
    status: Type.Union([Type.Literal("received"), Type.Literal("done"), Type.Literal("failed")]),
    error: Type.Optional(Type.String({ maxLength: 500 })),
})
