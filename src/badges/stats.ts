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

/**
 * Adds `by` (default 1) to each stat key on a user, and notifies them of any badge level it earns.
 * Never throws: stats are best-effort
 */
export async function incrementStats(user: UserRef, keys: string[], by: number = 1) {
    if (keys.length === 0) return
    try {
        const inc: Record<string, number> = {}
        for (const key of keys) inc[`stats.${key}`] = by
        const after = await new Database<FullUser>("content", "creators").collection
            .findOneAndUpdate(userFilter(user) as any, { $inc: inc }, { returnDocument: "after" })
        // Taking a stat back (a deleted comment) never notifies, and never un-notifies
        if (after && by > 0) await notifyLevelUps(after as FullUser, keys, by)
    } catch (e) {
        console.error("Failed to increment stats", e)
    }
}

/** One notification per badge whose level went up with this increment */
async function notifyLevelUps(user: FullUser, keys: string[], by: number) {
    // Imported lazily: loading notifications starts cron jobs, which scripts using stats don't want
    const { createNotification } = await import("../notifications")
    const changed = new Set(keys)
    for (const badge of BADGES) {
        const key = statKey(badge.stat, badge.filter)
        if (!changed.has(key)) continue
        const value = user.stats?.[key] ?? 0
        const level = levelFor(badge, value)
        if (level <= levelFor(badge, value - by)) continue
        // icon/maxLevel/next let the site show the badge from the notification alone
        const options = { badge: badge.id, icon: badge.icon, level, maxLevel: badge.thresholds.length, next: badge.thresholds[level], value, name: badge.name, roman: roman(level) }
        await createNotification({
            user,
            type: "badge",
            link: `/badges?earned=${encodeURIComponent(badge.id)}`,
            title: { key: "Components.Badges.notification.title", options },
            body: { key: "Components.Badges.notification.body", options },
        }).catch((e) => console.error("Failed to notify badge", e))
    }
}

const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"]
function roman(level: number) {
    return ROMAN[level - 1] ?? String(level)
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

/**
 * Every badge a user has earned (level 1+), in registry order. With `includeLocked`, badges at
 * level 0 too, with progress towards level 1: only for the user themselves, since it shows stats
 * that earned badges don't.
 */
export function computeBadges(stats: UserStats | undefined, includeLocked = false): EarnedBadgeType[] {
    if (!stats && !includeLocked) return []
    const badges: EarnedBadgeType[] = []
    for (const badge of BADGES) {
        const value = Math.max(0, stats?.[statKey(badge.stat, badge.filter)] ?? 0)
        const level = levelFor(badge, value)
        if (level === 0 && !includeLocked) continue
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

export interface BadgeRarity {
    /** Share of members (0-1) holding each level or higher; index 0 = level 1 */
    levels: number[]
}

let rarityCache: { at: number, members: number, rarity: Record<string, BadgeRarity> } | undefined
const RARITY_TTL = 60 * 60 * 1000

/**
 * How many members hold each level of each badge, as a share of members who have any stats.
 * Cached for an hour: it's one count per badge level, and nobody needs it to the minute.
 */
export async function badgeRarity() {
    if (rarityCache && Date.now() - rarityCache.at < RARITY_TTL) return rarityCache
    const creators = new Database<FullUser>("content", "creators").collection
    const members = await creators.countDocuments({ stats: { $exists: true } })
    const rarity: Record<string, BadgeRarity> = {}
    await Promise.all(BADGES.map(async (badge) => {
        const key = `stats.${statKey(badge.stat, badge.filter)}`
        const counts = await Promise.all(badge.thresholds.map((threshold) => creators.countDocuments({ [key]: { $gte: threshold } } as any)))
        rarity[badge.id] = { levels: counts.map((count) => members ? count / members : 0) }
    }))
    rarityCache = { at: Date.now(), members, rarity }
    return rarityCache
}
