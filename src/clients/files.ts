/**
 * Stable file ids and the downloads a file resolves to (PLAN.md §5.2, §6.2)
 */
import crypto from "crypto"
import { ObjectId } from "mongodb"
import { Database } from "../database"
import { Creation, ExtraFile, File } from "../schemas/creation"
import { DownloadRole } from "../contracts/ingame"
import { MccCollection } from "../contracts/refs"

const FILE_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"

export function newFileId(taken: Set<string> = new Set()) {
    for (;;) {
        const bytes = crypto.randomBytes(6)
        let id = ""
        for (const byte of bytes) id += FILE_ID_ALPHABET[byte % FILE_ID_ALPHABET.length]
        if (!taken.has(id)) return id
    }
}

/** The main download of a file: `url`, or one of the older per-type fields */
export function mainUrl(file: Partial<File>): string | undefined {
    const byType = file.type === "world" ? file.worldUrl : file.type === "resource" ? file.resourceUrl : file.type === "data" ? file.dataUrl : undefined
    return file.url || byType || file.worldUrl || file.resourceUrl || file.dataUrl || undefined
}

/** Java Edition file types clients can install. Bedrock files and addons can't be */
export function isInstallableType(type: string | undefined, collection: MccCollection) {
    return type === "world" || type === "resource" || type === "data" || type === "map" || type === "datapack" || type === "resourcepack" || ((type === null || type === "") && collection === "Maps" || collection === "datapacks" || collection === "resourcepacks")
}

function roleFor(type: string | undefined): DownloadRole {
    if (type === "world" || type === "resource" || type === "data") return type
    if (type === "map") return "world"
    if (type === "datapack") return "data"
    if (type === "resourcepack") return "resource"
    return "extra"
}

export interface PlannedDownload {
    role: DownloadRole
    url: string
    required: boolean
    /** Where to write sha256/size back to on the creation */
    target: { kind: "main" } | { kind: "extra", index: number } | { kind: "none" }
    sha256?: string
    size?: number
    /** Set by the hashing job when the URL serves a download page or a non-zip */
    linkKind?: "page" | "unsupported"
}

/** Every download a file needs, main download first, without duplicate URLs */
export function plannedDownloads(file: File): PlannedDownload[] {
    const out: PlannedDownload[] = []
    const seen = new Set<string>()
    const add = (download: PlannedDownload) => {
        if (!download.url || seen.has(download.url)) return
        seen.add(download.url)
        out.push(download)
    }
    const main = mainUrl(file)
    if (main) add({ role: roleFor(file.type), url: main, required: true, target: { kind: "main" }, sha256: file.sha256, size: file.size, linkKind: file.linkKind })
    // Older map files carry their resource pack / data pack beside the world
    if (file.type === "world") {
        if (file.resourceUrl) add({ role: "resource", url: file.resourceUrl, required: true, target: { kind: "none" } })
        if (file.dataUrl) add({ role: "data", url: file.dataUrl, required: true, target: { kind: "none" } })
    }
    (file.extraFiles ?? []).forEach((extra: ExtraFile, index) => {
        add({ role: roleFor(extra.type), url: extra.url, required: !!extra.required, target: { kind: "extra", index }, sha256: extra.sha256, size: extra.size, linkKind: extra.linkKind })
    })
    return out
}

/** A required download is known to be a download page or a non-zip, so the file needs the browser */
export function needsBrowserDownload(file: File) {
    return plannedDownloads(file).some(d => d.required && d.linkKind)
}

/**
 * Gives every file in an edited creation a fileId (PLAN.md §5.2). A file keeps its id when the
 * editor sends it back, or when its main download is unchanged. Hashes are never taken from the
 * request: they're kept only while the URL they were computed for is unchanged.
 */
export function mergeFileIds(incoming: File[], existing: File[] = []): File[] {
    const byId = new Map(existing.filter(f => f.fileId).map(f => [f.fileId!, f]))
    const used = new Set<string>()
    const result: File[] = []
    for (const file of incoming) {
        let match: File | undefined = file.fileId && !used.has(file.fileId) ? byId.get(file.fileId) : undefined
        if (!match) match = existing.find(e => e.fileId && !used.has(e.fileId) && mainUrl(e) && mainUrl(e) === mainUrl(file))
        const fileId = match?.fileId ?? newFileId(new Set([...used, ...byId.keys()]))
        used.add(fileId)
        const sameMain = !!match && mainUrl(match) === mainUrl(file)
        const extraHashes = new Map((match?.extraFiles ?? []).filter(e => e.sha256 || e.linkKind).map(e => [e.url, e]))
        result.push({
            ...file,
            fileId,
            sha256: sameMain ? match!.sha256 : undefined,
            size: sameMain ? match!.size : undefined,
            linkKind: sameMain ? match!.linkKind : undefined,
            extraFiles: file.extraFiles?.map(extra => ({
                type: extra.type,
                url: extra.url,
                required: extra.required,
                sha256: extraHashes.get(extra.url)?.sha256,
                size: extraHashes.get(extra.url)?.size,
                linkKind: extraHashes.get(extra.url)?.linkKind,
            })),
        })
    }
    return result
}

/** Ids for files that don't have one yet, e.g. an import (no existing files to keep ids from) */
export function withFileIds(files: File[] | undefined): File[] | undefined {
    if (!files) return files
    const taken = new Set(files.map(f => f.fileId).filter(Boolean) as string[])
    return files.map(file => {
        if (file.fileId) return file
        const fileId = newFileId(taken)
        taken.add(fileId)
        return { ...file, fileId }
    })
}

/**
 * Makes sure every file of a stored creation has a fileId, persisting new ones, for creations the
 * backfill hasn't reached yet. Returns the creation as stored afterwards.
 */
export async function ensureFileIds<T extends Creation>(collection: MccCollection, creation: T): Promise<T> {
    const files = creation.files ?? []
    if (files.every(f => f.fileId)) return creation
    const db = new Database<T>(collection)
    const taken = new Set(files.map(f => f.fileId).filter(Boolean) as string[])
    for (let i = 0; i < files.length; i++) {
        if (files[i].fileId) continue
        const fileId = newFileId(taken)
        taken.add(fileId)
        // Guarded on the element still being the same file, in case the list changed meanwhile
        await db.collection.updateOne(
            { _id: creation._id, [`files.${i}.fileId`]: { $exists: false }, [`files.${i}.createdDate`]: files[i].createdDate } as any,
            { $set: { [`files.${i}.fileId`]: fileId } } as any,
        )
    }
    return (await db.collection.findOne({ _id: creation._id } as any) as T | null) ?? creation
}

export function findFile(creation: Creation, fileId: string) {
    return (creation.files ?? []).find(f => f.fileId === fileId)
}

/** Newest file first; the one to install when nothing else is known */
export function filesNewestFirst(creation: Creation) {
    return [...(creation.files ?? [])].sort((a, b) => (b.updatedDate ?? b.createdDate ?? 0) - (a.updatedDate ?? a.createdDate ?? 0))
}

export function asObjectId(id: string) {
    return ObjectId.isValid(id) ? new ObjectId(id) : undefined
}
