import { Static, Type } from "@sinclair/typebox";
import { ObjectId } from "mongodb";

export const CommentType = Type.Enum({
    MAPS: "maps",
    DATAPACKS: "datapacks",
    RESOURCEPACKS: "resourcepacks",
    WALL: "wall"
})

export type CommentType = Static<typeof CommentType>

/** What kind of post a comment is. Comments saved before kinds existed have none and count as "chat" */
export const COMMENT_KINDS = ["chat", "moment", "help", "bug", "idea"] as const
export const CommentKind = Type.Union(COMMENT_KINDS.map((kind) => Type.Literal(kind)))
export type CommentKind = Static<typeof CommentKind>

const SubComment = Type.Object({
    _id: Type.Unsafe<ObjectId>(),
    username: Type.String(),
    handle: Type.Optional(Type.String()),
    comment: Type.String(),
    date: Type.Number(),
    approved: Type.Boolean(),
    content_type: CommentType,
    slug: Type.String(),
    likes: Type.Number(),
    rating: Type.Optional(Type.Number()),
    kind: Type.Optional(CommentKind),
    /** Hide the body behind a click (puzzle answers, secrets) */
    spoiler: Type.Optional(Type.Boolean())
})

export const TComment = Type.Object({
    ...SubComment.properties,
    replies: Type.Array(SubComment)
})

export type Comment = Static<typeof TComment>