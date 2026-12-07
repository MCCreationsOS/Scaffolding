import { Static, Type } from "@sinclair/typebox";
import { ObjectId } from "mongodb";

export enum UserTypes {
    Account,
    Creator,
    Admin
}

export const NotificationOption = Type.Union([Type.Literal("push_only"), Type.Literal("push_email_daily"), Type.Literal("push_email_weekly"), Type.Literal("email_daily"), Type.Literal("email_weekly"), Type.Literal("dashboard_only"), Type.Literal("none")])

export const SocialLink = Type.Object({
    link: Type.String(),
    name: Type.String()
})

export const ProfileLayout = Type.Object({
    widgets: Type.Array(Type.Any()),
    layout: Type.Array(Type.Any())
})

/** A badge a user has earned; computed from their stats and the registry in src/badges */
export const EarnedBadge = Type.Object({
    id: Type.String(),
    icon: Type.String(),
    level: Type.Number(),
    maxLevel: Type.Number(),
    /** The stat value the badge counts */
    value: Type.Number(),
    /** The value the next level needs; missing at max level */
    next: Type.Optional(Type.Number())
})

export type EarnedBadgeType = Static<typeof EarnedBadge>

export const User = Type.Object({
    _id: Type.Unsafe<ObjectId>(),
    type: Type.Enum(UserTypes),
    username: Type.String(),
    email: Type.Lowercase(Type.String()),
    handle: Type.Lowercase(Type.Optional(Type.String())),
    iconURL: Type.Optional(Type.String()),
    bannerURL: Type.Optional(Type.String()),
    socialLinks: Type.Optional(Type.Array(SocialLink)),
    owners: Type.Optional(Type.Array(Type.String())),
    profileLayout: Type.Optional(ProfileLayout),
    settings: Type.Optional(Type.Object({
        notifications: Type.Object({
            comment: NotificationOption,
            like: NotificationOption,
            reply: NotificationOption,
            follow: NotificationOption,
            rating: NotificationOption,
            translation: NotificationOption,
            // Optional: settings saved before badges existed have none
            badge: Type.Optional(NotificationOption)
        })
    })),
    following: Type.Optional(Type.Array(Type.String())),
    followers: Type.Optional(Type.Array(Type.String())),
    badges: Type.Optional(Type.Array(EarnedBadge))
})

export type UserType = Static<typeof User>