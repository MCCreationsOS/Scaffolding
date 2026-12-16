import { Static, Type } from "@sinclair/typebox";
import { User } from "./user";
import { ObjectId } from "mongodb";

export const TContentType = Type.Enum({
    MAP: "map",
    DATAPACK: "datapack",
    RESOURCEPACK: "resourcepack",
    MARKETPLACE: "marketplace"
})

export type ContentType = Static<typeof TContentType>

export const TCollectionName = Type.Enum({
    MAPS: "Maps",
    DATAPACKS: "datapacks",
    RESOURCEPACKS: "resourcepacks",
    MARKETPLACE: "marketplace"
})

export type CollectionName = Static<typeof TCollectionName>

export const TStatus = Type.Enum({
    DRAFT: 0,
    PENDING: 1,
    APPROVED: 2,
    FEATURED: 3,
    REJECTED: 4
})

export type Status = Static<typeof TStatus>

export const TFileType = Type.Enum({
    WORLD: "world",
    RESOURCE: "resource",
    DATA: "data",
    BEDROCK_WORLD: "bedrock_world",
    BEDROCK_RESOURCE: "bedrock_resource",
    BEDROCK_DATA: "bedrock_data",
    ADDON: "addon"
})

export type FileType = Static<typeof TFileType>

/** What a file URL serves when it isn't a zip clients can install (src/clients/fileHashing.ts) */
const TLinkKind = Type.Union([Type.Literal("page"), Type.Literal("unsupported")])

export const TExtraFile = Type.Object({
    type: TFileType,
    url: Type.String(),
    required: Type.Boolean(),
    /** Filled by the file hashing job (src/clients/fileHashing.ts) */
    sha256: Type.Optional(Type.String()),
    size: Type.Optional(Type.Number()),
    linkKind: Type.Optional(TLinkKind)
})

export type ExtraFile = Static<typeof TExtraFile>

export const TFile = Type.Object({
    /** Stable id within the creation (PLAN.md §5.2). FileRef = `<CreationRef>#<fileId>` */
    fileId: Type.Optional(Type.String()),
    /** Of the main download (url, or worldUrl/resourceUrl/dataUrl on older creations). Filled by the file hashing job */
    sha256: Type.Optional(Type.String()),
    size: Type.Optional(Type.Number()),
    /** Set by the hashing job when the URL serves a download page (e.g. Mediafire) or a non-zip, instead of sha256/size */
    linkKind: Type.Optional(TLinkKind),
    type: TFileType,
    url: Type.String(),
    worldUrl: Type.Optional(Type.String()),
    resourceUrl: Type.Optional(Type.String()),
    dataUrl: Type.Optional(Type.String()),
    minecraftVersion: Type.Array(Type.String()),
    contentVersion: Type.Optional(Type.String()),
    changelog: Type.Optional(Type.String()),
    extraFiles: Type.Optional(Type.Array(TExtraFile)),
    createdDate: Type.Number(),
    updatedDate: Type.Optional(Type.Number())
})

export type File = Static<typeof TFile>

export const TCreation = Type.Object({
    _id: Type.Unsafe<ObjectId>(),
    title: Type.String(),
    type: TContentType,
    rating: Type.Number(),
    ratings: Type.Array(Type.Number()),
    createdDate: Type.Number(),
    updatedDate: Type.Number(),
    views: Type.Number(),
    downloads: Type.Number(),
    popularity: Type.Optional(Type.Number()),
    shortDescription: Type.String(),
    description: Type.String(),
    images: Type.Array(Type.String()),
    tags: Type.Array(Type.String()),
    videoUrl: Type.Optional(Type.String()),
    creators: Type.Array(User),
    slug: Type.String(),
    extraFeatures: Type.Optional(Type.Record(Type.String(), Type.Any())),
    files: Type.Optional(Type.Array(TFile)),
    importedUrl: Type.Optional(Type.String()),
    status: Type.Number(),
    owner: Type.Optional(Type.String()),
    key: Type.Optional(Type.String()),
    extendedToken: Type.Optional(Type.Boolean())
})


export type Creation = Static<typeof TCreation>

export const TSort = Type.Enum({
    NEWEST: "newest",
    OLDEST: "oldest",
    UPDATED: "updated",
    TITLE_ASCENDING: "title_ascending",
    TITLE_DESCENDING: "title_descending",
    CREATOR_ASCENDING: "creator_ascending",
    CREATOR_DESCENDING: "creator_descending",
    HIGHEST_RATED: "highest_rated",
    LOWEST_RATED: "lowest_rated",
    HIGHEST_DOWNLOADS: "highest_downloads",
    LOWEST_DOWNLOADS: "lowest_downloads",
    /** Most activity (downloads, ratings, comments) in the last 30 days */
    POPULAR: "popular"
})

export type Sort = Static<typeof TSort>