/**
 * Computes sha256 and size for creation files by downloading them (PLAN.md §5.2). Results are kept
 * per URL in `file_hashes` (so a URL is only ever downloaded once) and copied onto the creation's
 * `files[]` (main download) and `extraFiles[]` entries.
 *
 * URLs come from creators, so downloads refuse anything that resolves to a private or local address.
 *
 * Many creators link to a host's download page (Mediafire, Google Drive, ad links…) rather than the
 * file itself. Clients can only install zips, so the first bytes are sniffed: only a zip is hashed.
 * Anything else is recorded as `kind: "page"` (HTML) or `"unsupported"` (rar, 7z, …) without
 * downloading the rest, and clients send the user to the browser for it.
 */
import crypto from "crypto"
import dns from "dns/promises"
import net from "net"
import { Readable } from "stream"
import { ObjectId } from "mongodb"
import { Database } from "../database"
import { Creation } from "../schemas/creation"
import { MccCollection } from "../contracts/refs"
import { plannedDownloads } from "./files"

/** What a download URL turned out to serve */
export type LinkKind = "file" | "page" | "unsupported"

export interface FileHashDocument {
    /** The URL */
    _id: string
    /** HASH_VERSION when written. Older documents are recomputed (v1 hashed download pages too) */
    v?: number
    kind?: LinkKind
    sha256?: string
    size?: number
    hashedAt?: Date
    /** The response's Content-Type, kept for "page"/"unsupported" to help debugging */
    contentType?: string
    /** When a "page"/"unsupported" link was last checked */
    checkedAt?: Date
    error?: string
    failedAt?: Date
}

export const HASH_VERSION = 2

const MAX_BYTES = 4 * 1024 * 1024 * 1024
const TIMEOUT_MS = 15 * 60_000
/** A failed URL isn't retried for this long */
const RETRY_FAILED_AFTER_MS = 60 * 60_000
/** A link that served a page or a non-zip is checked again after this long, in case it changed */
const RECHECK_NOT_FILE_AFTER_MS = 7 * 24 * 60 * 60_000

const hashesDb = () => new Database<FileHashDocument>("content", "file_hashes")

// One list per family: a single BlockList holding ::ffff:0:0/96 would also match every IPv4 address
const blockedV4 = new net.BlockList()
for (const [address, prefix] of [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
    ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) blockedV4.addSubnet(address, prefix, "ipv4")
const blockedV6 = new net.BlockList()
for (const [address, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) {
    blockedV6.addSubnet(address, prefix, "ipv6")
}

export function isPrivateAddress(address: string) {
    const family = net.isIP(address)
    if (family === 4) return blockedV4.check(address, "ipv4")
    if (family !== 6) return true
    // IPv4-mapped (::ffff:a.b.c.d or ::ffff:0a0b:0c0d) is judged by the IPv4 address inside
    const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(address)
    if (mapped) {
        const v4 = mapped[1] ?? [parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255, parseInt(mapped[3], 16) >> 8, parseInt(mapped[3], 16) & 255].join(".")
        return blockedV4.check(v4, "ipv4")
    }
    return blockedV6.check(address, "ipv6")
}

async function assertPublicUrl(url: URL) {
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`Unsupported protocol ${url.protocol}`)
    const host = url.hostname.replace(/^\[|\]$/g, "")
    const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true })
    for (const { address } of addresses) {
        if (isPrivateAddress(address)) throw new Error(`Refusing to download from a private address (${host})`)
    }
}

/** fetch that checks every hop of a redirect chain */
async function safeFetch(rawUrl: string, signal: AbortSignal) {
    let url = new URL(rawUrl)
    for (let hop = 0; hop < 6; hop++) {
        await assertPublicUrl(url)
        const res = await fetch(url, { redirect: "manual", signal, headers: { "User-Agent": "MCCreations-FileHasher/1.0" } })
        if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
            res.body?.cancel().catch(() => {})
            url = new URL(res.headers.get("location")!, url)
            continue
        }
        return res
    }
    throw new Error("Too many redirects")
}

/**
 * Decides from a download's first bytes whether it's a zip clients can install. Worlds, resource
 * packs and data packs (and .jar/.mcworld) are all zips; anything starting with "<" is an HTML page.
 */
export function classifyDownload(head: Uint8Array, contentType: string | null): LinkKind {
    const zip = head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b &&
        ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06))
    if (zip) return "file"
    if (/^\s*(text\/html|application\/xhtml)/i.test(contentType ?? "")) return "page"
    // Skip a UTF-8 BOM and whitespace, then look for markup
    let i = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0
    while (i < head.length && (head[i] === 0x20 || head[i] === 0x09 || head[i] === 0x0a || head[i] === 0x0d)) i++
    if (head[i] === 0x3c) return "page"
    return "unsupported"
}

export type HashResult =
    | { kind: "file", sha256: string, size: number }
    | { kind: "page" | "unsupported", contentType?: string }

/** Downloads a URL and returns its sha256 and size, or stops early if it isn't a zip */
export async function hashUrl(url: string): Promise<HashResult> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
        const res = await safeFetch(url, controller.signal)
        if (!res.ok || !res.body) throw new Error(`Download failed with status ${res.status}`)
        const contentType = res.headers.get("content-type")
        const hash = crypto.createHash("sha256")
        let size = 0
        let head: Buffer | undefined = Buffer.alloc(0)
        for await (const received of Readable.fromWeb(res.body as any) as AsyncIterable<Buffer>) {
            let chunk = received
            if (head) {
                head = Buffer.concat([head, chunk])
                if (head.length < 4) continue
                const kind = classifyDownload(head, contentType)
                if (kind !== "file") {
                    controller.abort()
                    return { kind, contentType: contentType?.slice(0, 100) ?? undefined }
                }
                chunk = head
                head = undefined
            }
            size += chunk.length
            if (size > MAX_BYTES) throw new Error("File is too large")
            hash.update(chunk)
        }
        // Shorter than 4 bytes: not a zip
        if (head) return { kind: classifyDownload(head, contentType) === "page" ? "page" : "unsupported", contentType: contentType?.slice(0, 100) ?? undefined }
        return { kind: "file", sha256: hash.digest("hex"), size }
    } finally {
        clearTimeout(timer)
    }
}

const inFlight = new Map<string, Promise<FileHashDocument>>()

/** The stored hash of a URL, computing it if needed. Concurrent calls share one download */
export function computeHash(url: string, force = false): Promise<FileHashDocument> {
    const running = inFlight.get(url)
    if (running) return running
    const work = (async () => {
        const db = hashesDb()
        const existing = await db.findOne({ _id: url })
        if (!force && existing?.v === HASH_VERSION) {
            if (existing.kind === "file" && existing.sha256) return existing
            if (existing.checkedAt && Date.now() - existing.checkedAt.getTime() < RECHECK_NOT_FILE_AFTER_MS) return existing
            if (existing.failedAt && Date.now() - existing.failedAt.getTime() < RETRY_FAILED_AFTER_MS) return existing
        }
        let doc: FileHashDocument
        try {
            const result = await hashUrl(url)
            doc = result.kind === "file"
                ? { _id: url, v: HASH_VERSION, kind: "file", sha256: result.sha256, size: result.size, hashedAt: new Date() }
                : { _id: url, v: HASH_VERSION, kind: result.kind, contentType: result.contentType, checkedAt: new Date() }
        } catch (e: any) {
            doc = { _id: url, v: HASH_VERSION, error: String(e?.message ?? e).slice(0, 300), failedAt: new Date() }
        }
        await db.collection.replaceOne({ _id: url }, doc, { upsert: true })
        return doc
    })().finally(() => inFlight.delete(url))
    inFlight.set(url, work)
    return work
}


/**
 * Hashes every download of a creation's files and copies the results onto the creation: sha256/size
 * for a zip, `linkKind` for a page or a non-zip. Downloads already in `file_hashes` aren't fetched
 * again. Writes are guarded on the URL so an edit made meanwhile isn't overwritten with a stale result.
 */
export async function hashCreationFiles(collection: MccCollection, creationId: ObjectId, options: { force?: boolean } = {}) {
    const db = new Database<Creation>(collection)
    const creation = await db.findOne({ _id: creationId })
    if (!creation) return { hashed: 0, failed: 0, notFiles: 0 }
    let hashed = 0, failed = 0, notFiles = 0
    for (const file of creation.files ?? []) {
        if (!file.fileId) continue
        for (const download of plannedDownloads(file)) {
            const result = await computeHash(download.url, options.force)
            /** The update that copies the result onto the creation at `prefix`, or undefined if it's already there */
            const updateAt = (prefix: string) => {
                if (result.kind === "file" && result.sha256) {
                    hashed++
                    if (download.sha256 === result.sha256 && download.size === result.size && !download.linkKind) return undefined
                    return { $set: { [`${prefix}.sha256`]: result.sha256, [`${prefix}.size`]: result.size }, $unset: { [`${prefix}.linkKind`]: "" } }
                }
                if (result.kind === "page" || result.kind === "unsupported") {
                    notFiles++
                    if (download.linkKind === result.kind && !download.sha256) return undefined
                    return { $set: { [`${prefix}.linkKind`]: result.kind }, $unset: { [`${prefix}.sha256`]: "", [`${prefix}.size`]: "" } }
                }
                failed++
                return undefined
            }
            if (download.target.kind === "main") {
                const update = updateAt("files.$[f]")
                if (!update) continue
                await db.collection.updateOne(
                    { _id: creationId },
                    update as any,
                    { arrayFilters: [{ "f.fileId": file.fileId, $or: [{ "f.url": download.url }, { "f.url": { $in: [null, ""] } }] }] },
                )
            } else if (download.target.kind === "extra") {
                const update = updateAt("files.$[f].extraFiles.$[e]")
                if (!update) continue
                await db.collection.updateOne(
                    { _id: creationId },
                    update as any,
                    { arrayFilters: [{ "f.fileId": file.fileId }, { "e.url": download.url }] },
                )
            } else {
                updateAt("") // Older resourceUrl/dataUrl beside a world: counted, nowhere to write
            }
        }
    }
    return { hashed, failed, notFiles }
}

// A small in-process queue so edits and imports get hashed in the background without piling up
const queue: { collection: MccCollection, id: ObjectId }[] = []
const queued = new Set<string>()
let running = 0
const CONCURRENCY = 2

/** Queues a creation's files for hashing. Returns immediately */
export function enqueueCreationHashing(collection: MccCollection, id: ObjectId) {
    const key = `${collection}:${id}`
    if (queued.has(key)) return
    queued.add(key)
    queue.push({ collection, id })
    pump()
}

function pump() {
    while (running < CONCURRENCY && queue.length > 0) {
        const job = queue.shift()!
        running++
        hashCreationFiles(job.collection, job.id)
            .catch(e => console.error("File hashing failed", job.collection, job.id.toString(), e))
            .finally(() => {
                running--
                queued.delete(`${job.collection}:${job.id}`)
                pump()
            })
    }
}
