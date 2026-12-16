/**
 * "Popular" sort: creations ranked by activity in the last POPULARITY_WINDOW_DAYS days.
 *
 * Downloads and ratings are only kept as running totals on the creation, so each one is also
 * counted into a per-creation, per-day bucket here (`creation_activity`). Comments already carry a
 * date, so they're counted straight from the comments collection. `refreshPopularity` adds it all
 * up into a weighted `popularity` field on each creation and pushes it to Meilisearch.
 */
import { MeiliSearch } from "meilisearch"
import { ObjectId, AnyBulkWriteOperation } from "mongodb"
import { Database } from "../database"
import { Comment } from "../schemas/comment"
import { Creation } from "../schemas/creation"
import { MCC_COLLECTIONS, MccCollection } from "../contracts/refs"
import { SearchIndex } from "../search"

export const POPULARITY_WINDOW_DAYS = 30

/** How much one of each action is worth. A comment takes more effort than a rating, which takes more than a download */
export const POPULARITY_WEIGHTS = {
    downloads: 1,
    ratings: 3,
    comments: 5,
}

export type ActivityKind = "downloads" | "ratings"

interface DailyActivity {
    collection: MccCollection
    creation: ObjectId
    /** Midnight UTC of the day */
    day: Date
    downloads?: number
    ratings?: number
}

const DAY_MS = 24 * 60 * 60 * 1000

let indexesReady: Promise<unknown> | undefined
function activityCollection() {
    const collection = new Database<DailyActivity>("content", "creation_activity").collection
    indexesReady ??= Promise.all([
        collection.createIndex({ collection: 1, creation: 1, day: 1 }, { unique: true }),
        // Buckets older than the window are never read again
        collection.createIndex({ day: 1 }, { expireAfterSeconds: (POPULARITY_WINDOW_DAYS + 5) * 24 * 60 * 60 }),
    ]).catch((e) => console.error("Failed to create creation_activity indexes", e))
    return collection
}

function startOfDayUTC(time = Date.now()) {
    return new Date(Math.floor(time / DAY_MS) * DAY_MS)
}

/**
 * Counts one download or rating of a creation towards its popularity. Never throws: popularity is
 * best-effort and must not fail the request that triggered it.
 */
export async function recordCreationActivity(collection: MccCollection, creationId: ObjectId | string, kind: ActivityKind) {
    try {
        const activity = activityCollection()
        await indexesReady
        const creation = typeof creationId === "string" ? new ObjectId(creationId) : creationId
        await activity.updateOne(
            { collection, creation, day: startOfDayUTC() },
            { $inc: { [kind]: 1 } },
            { upsert: true }
        )
    } catch (e: any) {
        // Two first-of-the-day increments racing: retry once and the bucket now exists
        if (e?.code === 11000) return recordCreationActivity(collection, creationId, kind)
        console.error("Failed to record creation activity", e)
    }
}

interface Counts { downloads: number, ratings: number, comments: number }

export function popularityScore(counts: Partial<Counts>) {
    return (counts.downloads ?? 0) * POPULARITY_WEIGHTS.downloads
        + (counts.ratings ?? 0) * POPULARITY_WEIGHTS.ratings
        + (counts.comments ?? 0) * POPULARITY_WEIGHTS.comments
}

/** Activity per creation id (hex) in one collection since `since` */
async function countActivity(collection: MccCollection, since: Date) {
    const counts = new Map<string, Counts>()
    const entry = (id: string) => {
        let c = counts.get(id)
        if (!c) counts.set(id, c = { downloads: 0, ratings: 0, comments: 0 })
        return c
    }

    const buckets = await activityCollection().aggregate<{ _id: ObjectId, downloads: number, ratings: number }>([
        { $match: { collection, day: { $gte: since } } },
        { $group: { _id: "$creation", downloads: { $sum: { $ifNull: ["$downloads", 0] } }, ratings: { $sum: { $ifNull: ["$ratings", 0] } } } },
    ]).toArray()
    for (const b of buckets) {
        const c = entry(b._id.toHexString())
        c.downloads += b.downloads
        c.ratings += b.ratings
    }

    // Comments are keyed by slug; content_type has been stored as both "Maps" and "maps"
    const comments = await new Database<Comment>("content", "comments").collection.aggregate<{ _id: string, count: number }>([
        { $match: { content_type: { $in: [collection, collection.toLowerCase()] }, $or: [{ date: { $gte: since.getTime() } }, { "replies.date": { $gte: since.getTime() } }] } },
        {
            $project: {
                slug: 1,
                count: {
                    $add: [
                        { $cond: [{ $and: [{ $eq: ["$approved", true] }, { $gte: ["$date", since.getTime()] }] }, 1, 0] },
                        { $size: { $filter: { input: { $ifNull: ["$replies", []] }, as: "r", cond: { $and: [{ $eq: ["$$r.approved", true] }, { $gte: ["$$r.date", since.getTime()] }] } } } },
                    ],
                },
            },
        },
        { $group: { _id: "$slug", count: { $sum: "$count" } } },
        { $match: { count: { $gt: 0 } } },
    ]).toArray()
    if (comments.length > 0) {
        const bySlug = new Map(comments.map((c) => [c._id, c.count]))
        const creations = await new Database<Creation>(collection).collection
            .find({ slug: { $in: [...bySlug.keys()] } }, { projection: { _id: 1, slug: 1 } })
            .toArray()
        for (const creation of creations) entry(creation._id.toHexString()).comments += bySlug.get(creation.slug) ?? 0
    }

    return counts
}

function searchClient() {
    return new MeiliSearch({ host: "http://localhost:7700", apiKey: process.env.MEILISEARCH_KEY })
}

/**
 * Recomputes `popularity` on every creation from the last POPULARITY_WINDOW_DAYS days of activity,
 * and updates the search indexes with it. Creations with no recent activity are set back to 0.
 */
export async function refreshPopularity() {
    const since = startOfDayUTC(Date.now() - POPULARITY_WINDOW_DAYS * DAY_MS)
    const search = searchClient()

    for (const collection of MCC_COLLECTIONS) {
        try {
            const counts = await countActivity(collection, since)
            const scores = new Map<string, number>()
            for (const [id, c] of counts) {
                const score = popularityScore(c)
                if (score > 0) scores.set(id, score)
            }

            const creations = new Database<Creation>(collection).collection
            // Only creations whose score changes need writing, in Mongo and in search
            const stale = await creations
                .find({ $or: [{ popularity: { $gt: 0 } }, { _id: { $in: [...scores.keys()].map((id) => new ObjectId(id)) } }] } as any, { projection: { _id: 1, popularity: 1 } })
                .toArray() as unknown as { _id: ObjectId, popularity?: number }[]
            const changes = stale
                .map((doc) => ({ _id: doc._id, popularity: scores.get(doc._id.toHexString()) ?? 0, before: doc.popularity ?? 0 }))
                .filter((c) => c.popularity !== c.before)
            if (changes.length === 0) continue

            const ops: AnyBulkWriteOperation<Creation>[] = changes.map((c) => ({
                updateOne: { filter: { _id: c._id }, update: { $set: { popularity: c.popularity } } as any },
            }))
            await creations.bulkWrite(ops, { ordered: false })

            const index: SearchIndex = collection === "Maps" ? "maps" : collection
            await search.index(index).updateDocuments(changes.map((c) => ({ _id: c._id.toHexString(), popularity: c.popularity })))
        } catch (e) {
            console.error(`Failed to refresh popularity for ${collection}`, e)
        }
    }
}
