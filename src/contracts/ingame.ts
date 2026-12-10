/**
 * /ingame/v1 schemas for phases 0–1: config, resolving and installing creations, the world marker
 * (PLAN.md §5.3, §6.2, §10.2)
 */
import { Static, Type } from "@sinclair/typebox"
import { TCreationRef, TFileId, TIsoDate } from "./common"

// ---- Config (PLAN.md §10.2) ----

export const TIngameConfig = Type.Object({
    minClientVersion: Type.Object({ mod: Type.String(), desktop: Type.String() }),
    signalProtocols: Type.Array(Type.Integer(), { description: "Signal protocol versions the API accepts runs for. Empty until timing ships" }),
    minGameVersion: Type.Object({ basic: Type.String(), storageFeatures: Type.String() }),
    fingerprintAlgorithms: Type.Array(Type.String(), { description: "Algorithms /ingame/v1/identify accepts. Empty until identification ships" }),
    features: Type.Object({
        install: Type.Boolean(),
        inWorldComments: Type.Boolean(),
        externalSources: Type.Array(Type.String()),
        devicesStream: Type.Boolean(),
    }, { description: "Clients must hide every feature that is off or missing here" }),
    limits: Type.Object({
        commentLength: Type.Integer(),
        commentsPerHour: Type.Integer(),
    }),
    links: Type.Object({
        verification: Type.String({ description: "{locale} is replaced by the client" }),
    }),
}, { $id: "IngameConfig" })
export type IngameConfig = Static<typeof TIngameConfig>

// ---- Creations ----

export const TClientFile = Type.Object({
    fileId: TFileId,
    type: Type.String({ description: "world, resource, data, or a bedrock_*/addon type clients can't install" }),
    minecraftVersion: Type.Array(Type.String()),
    contentVersion: Type.Optional(Type.String()),
    changelog: Type.Optional(Type.String()),
    size: Type.Optional(Type.Integer({ description: "Bytes of the main download, once known" })),
    installable: Type.Boolean(),
    externalDownload: Type.Optional(Type.Boolean({ description: "true when the download link opens another site's download page (e.g. Mediafire) or isn't a zip: not installable, so offer the creation's website page instead" })),
    createdDate: TIsoDate,
    updatedDate: Type.Optional(TIsoDate),
}, { $id: "ClientFile" })

export const TCreationSummary = Type.Object({
    ref: TCreationRef,
    type: Type.String(),
    title: Type.String(),
    slug: Type.String(),
    shortDescription: Type.String(),
    images: Type.Array(Type.String()),
    creators: Type.Array(Type.Object({ username: Type.String(), handle: Type.Optional(Type.String()) })),
    url: Type.String({ description: "The creation's page on the website" }),
    bestFileId: Type.Optional(TFileId),
    files: Type.Array(TClientFile, { description: "Newest first" }),
}, { $id: "CreationSummary" })
export type CreationSummary = Static<typeof TCreationSummary>

export const TRefParams = Type.Object({ ref: TCreationRef })

export const TResolveQuery = Type.Object({
    url: Type.String({ minLength: 1, maxLength: 2048, description: "A website URL, an imported creation's source URL, or a CreationRef" }),
})

export const TResolveResponse = Type.Object({
    ref: TCreationRef,
    creation: TCreationSummary,
})

// ---- World marker (PLAN.md §5.3) ----

export const TWorldMarker = Type.Object({
    schema: Type.Literal(1),
    ref: TCreationRef,
    fileId: Type.Optional(TFileId),
    contentVersion: Type.Optional(Type.String()),
    installedAt: Type.Optional(TIsoDate),
    installedBy: Type.Optional(Type.String({ description: "e.g. desktop/0.3.0" })),
    sha256: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })),
    fingerprint: Type.Optional(Type.String()),
    manifest: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Map manifest (PLAN.md §7.6)" })),
}, { $id: "WorldMarker", additionalProperties: true, description: "mccreations.json. Clients preserve keys they don't recognise" })
export type WorldMarker = Static<typeof TWorldMarker>

// ---- Install (PLAN.md §6.2) ----

export const TInstallBody = Type.Object({
    ref: TCreationRef,
    fileId: TFileId,
    gameVersion: Type.Optional(Type.String({ maxLength: 32 })),
})
export type InstallBody = Static<typeof TInstallBody>

export const DOWNLOAD_ROLES = ["world", "resource", "data", "extra"] as const
export type DownloadRole = typeof DOWNLOAD_ROLES[number]

export const TDownload = Type.Object({
    role: Type.Union(DOWNLOAD_ROLES.map(r => Type.Literal(r))),
    url: Type.String(),
    sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    size: Type.Integer(),
    required: Type.Boolean(),
    filename: Type.Optional(Type.String({ description: "A suggested file name" })),
}, { $id: "Download" })
export type Download = Static<typeof TDownload>

export const TInstallResponse = Type.Object({
    downloads: Type.Array(TDownload, { description: "Verify every sha256 before unpacking" }),
    marker: TWorldMarker,
    creation: Type.Object({
        ref: TCreationRef,
        type: Type.String(),
        title: Type.String(),
        slug: Type.String(),
    }),
})
export type InstallResponse = Static<typeof TInstallResponse>

export const TOpenApiDocument = Type.Record(Type.String(), Type.Unknown())
