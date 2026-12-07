/**
 * The badge registry. Every badge users can earn is one entry here.
 *
 * To add a badge:
 *   1. Add an entry below. `stat` names the per-user counter it reads (see `statKey` in ./stats).
 *   2. If the activity isn't counted yet, call `incrementStats` / `recordUniqueActivity` (./stats)
 *      where that activity happens. Download badges for any tag or content type need no new code:
 *      every download already counts `downloads:tag:<tag>` and `downloads:type:<type>`.
 *   3. Add `Components.Badges.list.<id>.name`, `.stat` and `.hint` to the frontend's locales/en-US.json
 *      (and an icon in BADGE_ICONS, components/Badges/Badges.tsx, if `icon` is new; and a
 *      link in BADGE_LINKS there if there's a page to go earn it on).
 *   4. Optionally extend src/scripts/backfill-badge-stats.ts so existing activity counts.
 */

/** A counter on the user document, in `stats.<key>` */
export type StatName = "comments" | "ratings" | "downloads" | "creations_published"

export interface BadgeDefinition {
    /** Stable id; also the i18n key on the frontend (Components.Badges.list.<id>) */
    id: string
    /** English name, for push notifications and emails (the site uses its locale files) */
    name: string
    /** Icon name the frontend maps to an icon (lucide name in kebab-case) */
    icon: string
    /** The activity this badge counts */
    stat: StatName
    /** Narrows the stat, e.g. only downloads of creations with a tag */
    filter?: { tag?: string, type?: "map" | "datapack" | "resourcepack" }
    /** How much of the stat each level needs, strictly increasing. Level 1 = thresholds[0] */
    thresholds: number[]
}

export const BADGES: BadgeDefinition[] = [
    { id: "commenter",    name: "Commenter",       icon: "message-square", stat: "comments",            thresholds: [1, 10, 50, 250] },
    { id: "critic",       name: "Critic",          icon: "star",           stat: "ratings",             thresholds: [1, 10, 50, 200] },
    { id: "explorer",     name: "Explorer",        icon: "compass",        stat: "downloads",           thresholds: [1, 25, 100, 500] },
    { id: "creator",      name: "Creator",         icon: "hammer",         stat: "creations_published", thresholds: [1, 5, 15, 50] },
    { id: "mapper",       name: "Map Hopper",      icon: "map",            stat: "downloads", filter: { type: "map" },          thresholds: [5, 25, 100] },
    { id: "tinkerer",     name: "Tinkerer",        icon: "cog",            stat: "downloads", filter: { type: "datapack" },     thresholds: [5, 25, 100] },
    { id: "decorator",    name: "Decorator",       icon: "palette",        stat: "downloads", filter: { type: "resourcepack" }, thresholds: [5, 25, 100] },
    { id: "parkour",      name: "Parkour Runner",  icon: "footprints",     stat: "downloads", filter: { tag: "parkour" },       thresholds: [5, 25, 100] },
    { id: "puzzler",      name: "Puzzle Solver",   icon: "puzzle",         stat: "downloads", filter: { tag: "puzzle" },        thresholds: [5, 25, 100] },
    { id: "adventurer",   name: "Adventurer",      icon: "swords",         stat: "downloads", filter: { tag: "adventure" },     thresholds: [5, 25, 100] },
    { id: "survivalist",  name: "Survivalist",     icon: "tent",           stat: "downloads", filter: { tag: "survival" },      thresholds: [5, 25, 100] },
    { id: "horror",       name: "Brave Soul",      icon: "ghost",          stat: "downloads", filter: { tag: "horror" },        thresholds: [5, 25, 100] },
]
