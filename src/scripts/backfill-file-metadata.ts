/**
 * Backfill file metadata for the client install flow (PLAN.md §5.2, phase 0).
 *
 *   1. Every entry in `files[]` gets a stable `fileId` (cheap; database writes only)
 *   2. With --hash, every download is fetched once to fill `sha256` and `size` (slow: it downloads
 *      every file). Results are cached per URL in `file_hashes`, so re-running only fetches what's
 *      missing, and URLs that failed are retried after an hour. Links that open a download page
 *      (Mediafire etc.) or aren't zips get `linkKind` instead, after reading only their first bytes.
 *      Add --recheck to revisit creations that already have hashes (e.g. ones written before
 *      download pages were detected; their file_hashes entries are recomputed automatically).
 *
 * Dry run (default): prints what would change, writes nothing
 *   npm run backfill-files
 * Assign file ids:
 *   npm run backfill-files -- --apply
 * Assign file ids and hash files (optionally only the first N creations missing hashes):
 *   npm run backfill-files -- --apply --hash [--limit 500]
 *
 * Check MONGODB_URI before using --apply. Try it on a copy of the database first.
 * The API also does this lazily: ids are assigned on first client access, and edits are hashed in
 * the background, so this script only needs to run once.
 */
import "../env"
import { client, Database } from "../database"
import { env } from "../env"
import { Creation } from "../schemas/creation"
import { MccCollection } from "../contracts/refs"
import { newFileId, plannedDownloads } from "../clients/files"
import { hashCreationFiles } from "../clients/fileHashing"

const APPLY = process.argv.includes("--apply")
const HASH = process.argv.includes("--hash")
const RECHECK = process.argv.includes("--recheck")
const LIMIT = (() => {
    const at = process.argv.indexOf("--limit")
    return at >= 0 ? parseInt(process.argv[at + 1], 10) || Infinity : Infinity
})()
const COLLECTIONS: MccCollection[] = ["Maps", "datapacks", "resourcepacks", "marketplace"]

async function main() {
    const host = (() => { try { return new URL(env.MONGODB_URI.replace(/^mongodb(\+srv)?:/, "http:")).hostname } catch { return "(unparseable MONGODB_URI)" } })()
    console.log(`${APPLY ? "APPLYING to" : "Dry run against"} ${host}${HASH ? " (with hashing)" : ""}`)
    await client.connect()

    let creationsWithNewIds = 0, newIds = 0, missingHashes = 0, hashedCreations = 0
    for (const collection of COLLECTIONS) {
        const db = new Database<Creation>(collection)
        const cursor = db.collection.find({ "files.0": { $exists: true } }, { projection: { _id: 1, files: 1, title: 1 } })
        for await (const creation of cursor) {
            const files = creation.files ?? []
            const taken = new Set(files.map(f => f.fileId).filter(Boolean) as string[])
            const set: Record<string, string> = {}
            files.forEach((file, i) => {
                if (file.fileId) return
                const id = newFileId(taken)
                taken.add(id)
                set[`files.${i}.fileId`] = id
                file.fileId = id
            })
            if (Object.keys(set).length > 0) {
                creationsWithNewIds++
                newIds += Object.keys(set).length
                if (APPLY) {
                    // Only where the ids are still missing, in case the API assigned some meanwhile
                    const guard = Object.fromEntries(Object.keys(set).map(path => [path, { $exists: false }]))
                    await db.collection.updateOne({ _id: creation._id, ...guard } as any, { $set: set } as any)
                }
            }

            const unhashed = RECHECK || files.some(file => plannedDownloads(file).some(d => d.target.kind !== "none" && !d.sha256 && !d.linkKind))
            if (!unhashed) continue
            missingHashes++
            if (APPLY && HASH && hashedCreations < LIMIT) {
                hashedCreations++
                const result = await hashCreationFiles(collection, creation._id)
                console.log(`${collection} ${creation._id} "${creation.title}": hashed ${result.hashed}, download pages or non-zips ${result.notFiles}, failed ${result.failed}`)
            }
        }
    }

    console.log(`File ids: ${newIds} new across ${creationsWithNewIds} creations${APPLY ? " (written)" : ""}`)
    console.log(`Creations with files missing hashes: ${missingHashes}${APPLY && HASH ? `; hashed ${hashedCreations} this run` : ""}`)
    if (!APPLY) console.log("Dry run: nothing was written. Re-run with --apply to write.")
    await client.close()
}

main().catch(e => {
    console.error(e)
    process.exit(1)
})
