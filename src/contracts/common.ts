/**
 * Shared pieces of the client contract (PLAN.md §6, §10). Everything under src/contracts is the
 * source of truth for /clients/v1 and /ingame/v1: the routes validate against these schemas, the
 * OpenAPI document is generated from them, and the mock server's fixtures are checked against them.
 *
 * Keep every schema here Gson-friendly (PLAN.md §10.7): plain objects, arrays, strings, numbers and
 * booleans only.
 */
import { Static, TSchema, Type } from "@sinclair/typebox"

/** Machine-readable error codes clients must handle (PLAN.md §10.3) */
export const ERROR_CODES = [
    "unauthorized",
    "token_expired",
    "scope_missing",
    "client_outdated",
    "not_found",
    "rate_limited",
    "validation",
    "moderation_pending",
    "forbidden",
    // Device flow polling (RFC 8628 §3.5)
    "authorization_pending",
    "slow_down",
    "access_denied",
    "expired_token",
    // The same Idempotency-Key is still being processed, or was used with a different body
    "idempotency_conflict",
    // The file is still being hashed; retry after Retry-After seconds
    "file_processing",
    // The file's link opens a download page (e.g. Mediafire) or isn't a zip: send the user to the browser
    "external_download",
    "internal",
] as const

export type ErrorCode = typeof ERROR_CODES[number]

export const TErrorCode = Type.Union(ERROR_CODES.map(code => Type.Literal(code)))

export const TClientError = Type.Object({
    error: Type.String({ description: "A human-readable message" }),
    code: Type.Optional(TErrorCode),
}, { $id: "ClientError", description: "An error response. `code` is machine-readable" })

export type ClientError = Static<typeof TClientError>

export const ClientWithCount = <T extends TSchema>(schema: T) => Type.Object({
    totalCount: Type.Integer(),
    documents: Type.Array(schema),
})

/** ISO-8601 UTC timestamp, used by every new route (PLAN.md §10.5) */
export const TIsoDate = Type.String({ format: "date-time", description: "ISO-8601 UTC timestamp" })

export const CLIENT_KINDS = ["mod", "desktop"] as const
export type ClientKind = typeof CLIENT_KINDS[number]
export const TClientKind = Type.Union(CLIENT_KINDS.map(kind => Type.Literal(kind)))

/** What a client token may do (PLAN.md §4.2) */
export const SCOPES = ["profile", "social:write", "play:write", "install", "notifications"] as const
export type Scope = typeof SCOPES[number]
export const TScope = Type.Union(SCOPES.map(scope => Type.Literal(scope)))

/** Scopes each kind of client may ask for, and gets when it doesn't ask for any */
export const CLIENT_SCOPES: Record<ClientKind, readonly Scope[]> = {
    mod: SCOPES,
    desktop: ["profile", "install", "notifications"],
}

export const CREATION_REF_PATTERN = "^(mcc:(Maps|datapacks|resourcepacks|marketplace):[0-9a-f]{24}|ext:[a-z0-9-]{1,32}:[A-Za-z0-9._-]{1,128}|world:[a-z0-9]{1,8}-[0-9a-f]{16,128})$"
export const FILE_ID_PATTERN = "^[a-z0-9]{1,32}$"

export const TCreationRef = Type.String({ pattern: CREATION_REF_PATTERN, description: "A CreationRef (PLAN.md §5.1)" })
export const TFileId = Type.String({ pattern: FILE_ID_PATTERN, description: "A file's stable id within its creation (PLAN.md §5.2)" })

/** A user as clients see them: public fields only */
export const TClientUser = Type.Object({
    _id: Type.String(),
    username: Type.String(),
    handle: Type.Optional(Type.String()),
    iconURL: Type.Optional(Type.String()),
}, { $id: "ClientUser" })

export type ClientUser = Static<typeof TClientUser>
