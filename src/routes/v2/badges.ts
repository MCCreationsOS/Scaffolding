import { Router } from "../router";
import { AuthorizationHeader } from "../../schemas/auth";
import { _dangerouslyGetUnsanitizedUserFromJWT } from "../../auth/user";
import { BADGES } from "../../badges/registry";
import { badgeRarity, computeBadges } from "../../badges/stats";

/**
 * Every badge there is, with what each level needs and how many members hold it. Signed in, also
 * `progress`: the caller's own progress on every badge, including ones they haven't earned yet.
 */
Router.app.get<{
    Headers: Partial<AuthorizationHeader>
}>("/badges", async (req, res) => {
    const [{ members, rarity }, user] = await Promise.all([
        badgeRarity().catch((e) => {
            console.error("Failed to compute badge rarity", e)
            return { members: 0, rarity: {} as Awaited<ReturnType<typeof badgeRarity>>["rarity"] }
        }),
        req.headers.authorization && !req.headers.authorization.startsWith("Bearer ")
            ? _dangerouslyGetUnsanitizedUserFromJWT(req.headers.authorization)
            : undefined
    ])

    return res.code(200).send({
        members,
        badges: BADGES.map((badge) => ({
            id: badge.id,
            icon: badge.icon,
            maxLevel: badge.thresholds.length,
            thresholds: badge.thresholds,
            rarity: rarity[badge.id]?.levels ?? []
        })),
        ...(user ? { progress: computeBadges(user.stats, true) } : {})
    })
})
