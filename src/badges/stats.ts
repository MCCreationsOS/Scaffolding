import { ObjectId } from "mongodb"
import { Database } from "../database"
import { FullUser } from "../database/models/users"
import { BADGES, BadgeDefinition, StatName } from "./registry"
import { EarnedBadgeType } from "../schemas/user"

export type UserStats = Record<string, number>

/** Mongo field names can't contain "." or start with "$" */
function safe(part: string) {
    return part.toLowerCase().replace(/[.$]/g, "_")
}

/** The key a stat (with an optional filter) is stored under in `user.stats` */
export function statKey(stat: StatName, filter?: BadgeDefinition["filter"]) {
    if (filter?.tag) return `${stat}:tag:${safe(filter.tag)}`
    if (filter?.type) return `${stat}:type:${safe(filter.type)}`
    return stat
}

/** Every stat key a download of this creation counts towards */
export function downloadStatKeys(creation: { type?: string, tags?: string[] }) {
    const keys = [statKey("downloads")]
    if (creation.type) keys.push(statKey("downloads", { type: creation.type as any }))
    for (const tag of new Set(creation.tags ?? [])) {
        if (typeof tag === "string" && tag) keys.push(statKey("downloads", { tag }))
    }
    return keys
}

type UserRef = { _id: ObjectId | string } | { handle: string }

function userFilter(user: UserRef) {
    if ("_id" in user) return { _id: typeof user._id === "string" ? new ObjectId(user._id) : user._id }
    return { handle: user.handle }
}

/** Adds `by` (default 1) to each stat key on a user. Never throws: stats are best-effort */
export async function incrementStats(user: UserRef, keys: string[], by: number = 1) {
    if (keys.length === 0) return
    try {
        const inc: Record<string, number> = {}
        for (const key of keys) inc[`stats.${key}`] = by
        await new Database<FullUser>("content", "creators").collection.updateOne(userFilter(user) as any, { $inc: inc })
    } catch (e) {
        console.error("Failed to increment stats", e)
    }
}

interface UserActivity {
    user: ObjectId
    action: string
    target: string
    date: Date
}

let indexReady: Promise<unknown> | undefined
function activityCollection() {
    const collection = new Database<UserActivity>("content", "user_activity").collection
    // Idempotent; makes the dedup below race-safe
    indexReady ??= collection.createIndex({ user: 1, action: 1, target: 1 }, { unique: true }).catch((e) => console.error(e))
    return collection
}

/**
 * Records that a user did something to a target once (rated this creation, downloaded it...) and
 * returns true only the first time, so repeat downloads or re-ratings don't farm badges.
 */
export async function recordUniqueActivity(userId: ObjectId | string, action: string, target: string) {
    try {
        const collection = activityCollection()
        await indexReady
        const user = typeof userId === "string" ? new ObjectId(userId) : userId
        const result = await collection.updateOne(
            { user, action, target },
            { $setOnInsert: { user, action, target, date: new Date() } },
            { upsert: true }
        )
        return result.upsertedCount > 0
    } catch (e: any) {
        if (e?.code !== 11000) console.error("Failed to record activity", e)
        return false
    }
}

/** Records a unique activity and, if it's new, increments the stats it counts towards */
export async function trackUniqueActivity(userId: ObjectId | string, action: string, target: string, keys: string[]) {
    if (await recordUniqueActivity(userId, action, target)) {
        await incrementStats({ _id: userId }, keys)
    }
}

/** The level a value reaches on a badge (0 = not earned) */
export function levelFor(badge: BadgeDefinition, value: number) {
    let level = 0
    for (const threshold of badge.thresholds) if (value >= threshold) level++
    return level
}

/** Every badge a user has earned (level 1+), in registry order */
export function computeBadges(stats: UserStats | undefined): EarnedBadgeType[] {
    if (!stats) return []
    const badges: EarnedBadgeType[] = []
    for (const badge of BADGES) {
        const value = Math.max(0, stats[statKey(badge.stat, badge.filter)] ?? 0)
        const level = levelFor(badge, value)
        if (level === 0) continue
        badges.push({
            id: badge.id,
            icon: badge.icon,
            level,
            maxLevel: badge.thresholds.length,
            value,
            next: badge.thresholds[level]
        })
    }
    return badges
}

/**
 * Adds each author's badges to comments and their replies (`badges` on each one with a handle),
 * using one lookup for every author on the page.
 */
export async function attachAuthorBadges<T extends { handle?: string, replies?: { handle?: string }[] }>(comments: T[]) {
    const handles = new Set<string>()
    for (const comment of comments) {
        if (comment.handle) handles.add(comment.handle)
        for (const reply of comment.replies ?? []) if (reply.handle) handles.add(reply.handle)
    }
    if (handles.size === 0) return comments
    try {
        const users = await new Database<FullUser>("content", "creators").collection
            .find({ handle: { $in: [...handles] } }, { projection: { handle: 1, stats: 1 } })
            .toArray()
        const byHandle = new Map(users.map((user) => [user.handle, computeBadges(user.stats)]))
        const withBadges = <C extends { handle?: string }>(c: C) => c.handle && byHandle.get(c.handle)?.length ? { ...c, badges: byHandle.get(c.handle) } : c
        return comments.map((comment) => ({
            ...withBadges(comment),
            ...(comment.replies ? { replies: comment.replies.map(withBadges) } : {})
        }))
    } catch (e) {
        console.error("Failed to attach badges", e)
        return comments
    }
}
