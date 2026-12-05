/**
 * Backfill badge stats from activity that happened before stats were tracked.
 *
 * What can be recovered:
 *   - stats.comments            approved comments and replies posted under a handle
 *   - stats.creations_published approved (status >= 2) creations each creator is credited on,
 *                               plus "publish" records in user_activity so re-approving doesn't
 *                               count them again
 * What can't: ratings and downloads were never stored per user, so those badges start from zero.
 *
 * Counts are recomputed from scratch and $set, so running it twice is safe.
 *
 * Dry run (default): prints what would change, writes nothing
 *   npm run backfill-badges
 * Write to the database MONGODB_URI points at:
 *   npm run backfill-badges -- --apply
 *
 * Check MONGODB_URI before using --apply. Try it on a copy of the database first.
 */
import "../env"
import { ObjectId } from "mongodb"
import { client } from "../database"
import { env } from "../env"
import { statKey } from "../badges/stats"

const APPLY = process.argv.includes("--apply")
const CREATION_COLLECTIONS = ["Maps", "datapacks", "resourcepacks"]

async function main() {
    const host = (() => { try { return new URL(env.MONGODB_URI.replace(/^mongodb(\+srv)?:/, "http:")).hostname } catch { return "(unparseable MONGODB_URI)" } })()
    console.log(`${APPLY ? "APPLYING to" : "Dry run against"} ${host}`)

    await client.connect()
    const db = client.db("content")
    const creators = db.collection("creators")

    // Comments + replies per handle
    const commentCounts = new Map<string, number>()
    const add = (handle: string | undefined, n = 1) => { if (handle) commentCounts.set(handle, (commentCounts.get(handle) ?? 0) + n) }
    const comments = db.collection("comments").find({}, { projection: { handle: 1, approved: 1, replies: 1 } })
    for await (const comment of comments) {
        if (comment.approved) add(comment.handle)
        for (const reply of comment.replies ?? []) if (reply.approved) add(reply.handle)
    }

    // Published creations per handle (deduped by creation)
    const published = new Map<string, Set<string>>()
    for (const collection of CREATION_COLLECTIONS) {
        const cursor = db.collection(collection).find({ status: { $gte: 2 } }, { projection: { _id: 1, creators: 1 } })
        for await (const creation of cursor) {
            for (const creator of creation.creators ?? []) {
                if (!creator?.handle) continue
                const set = published.get(creator.handle) ?? new Set<string>()
                set.add(`${collection}:${creation._id}`)
                published.set(creator.handle, set)
            }
        }
    }

    const handles = new Set([...commentCounts.keys(), ...published.keys()])
    const users = await creators.find({ handle: { $in: [...handles] } }, { projection: { _id: 1, handle: 1, stats: 1 } }).toArray()
    console.log(`${users.length} users with recoverable activity (${handles.size - users.length} handles have no account)`)

    let changed = 0
    for (const user of users) {
        const set: Record<string, number> = {
            [`stats.${statKey("comments")}`]: commentCounts.get(user.handle) ?? 0,
            [`stats.${statKey("creations_published")}`]: published.get(user.handle)?.size ?? 0,
        }
        const before = user.stats ?? {}
        if (before[statKey("comments")] === set[`stats.${statKey("comments")}`] && before[statKey("creations_published")] === set[`stats.${statKey("creations_published")}`]) continue
        changed++
        console.log(`${user.handle}: comments ${before.comments ?? 0} -> ${set[`stats.comments`]}, published ${before.creations_published ?? 0} -> ${set[`stats.creations_published`]}`)
        if (!APPLY) continue
        await creators.updateOne({ _id: user._id }, { $set: set })
        const targets = [...(published.get(user.handle) ?? [])]
        if (targets.length) {
            await db.collection("user_activity").bulkWrite(targets.map((target) => ({
                updateOne: {
                    filter: { user: user._id as ObjectId, action: "publish", target },
                    update: { $setOnInsert: { user: user._id, action: "publish", target, date: new Date() } },
                    upsert: true
                }
            })), { ordered: false })
        }
    }

    console.log(`${changed} users ${APPLY ? "updated" : "would change"}`)
    await client.close()
}

main().catch(async (e) => {
    console.error(e)
    await client.close()
    process.exit(1)
})
