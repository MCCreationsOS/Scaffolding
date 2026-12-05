import { Static, TVoid, Type } from "@sinclair/typebox";
import { Router } from "../router";
import { GenericResponseType, WithCount } from "../../schemas/generic";
import { COMMENT_KINDS, Comment, CommentKind, CommentType, TComment } from "../../schemas/comment";
import { Database } from "../../database";
import { ObjectId } from "mongodb";
import { AuthorizationHeader } from '../../schemas/auth';
import { _dangerouslyGetUnsanitizedUserFromHandle, processAuthorizationHeader } from "../../auth/user";
import { UserTypes } from "../../schemas/user";
import { containsProfanity } from "../../utils/text";
import { createNotification, createNotificationToCreators } from "../../notifications";
import { Creation, TSort } from "../../schemas/creation";
import { convertCommentTypeToCollectionName } from "../../utils/database";
import dompurify from "isomorphic-dompurify";
import { attachAuthorBadges, incrementStats, statKey } from "../../badges/stats";

/**
 * Query for getting comments
 */
const GetCommentsQuery = Type.Object({
    slug: Type.String(),
    content_type: CommentType,
    sort: TSort,
    page: Type.String(),
    /** Comma-separated kinds to include, e.g. "bug,idea". "chat" also matches comments with no kind */
    kind: Type.Optional(Type.String())
})

type GetCommentsQuery = Static<typeof GetCommentsQuery>

/**
 * With count comment
 */
const WithCountComment = WithCount(TComment)

/**
 * Route for getting comments
 */
Router.app.get<{
    Querystring: GetCommentsQuery
    Reply: GenericResponseType<typeof WithCountComment>
}>("/comments", async (req, res) => {
    let database = new Database<Comment>("content", "comments")
    let query: any = {}
    if (req.query.slug) query.slug = req.query.slug
    if (req.query.content_type) query.content_type = req.query.content_type
    if (req.query.kind) {
        const kinds = req.query.kind.split(",").filter(isCommentKind)
        // Comments from before kinds existed have no kind field; they count as chat
        query.kind = { $in: kinds.includes("chat") ? [...kinds, null] : kinds }
    }
    let page = 0
    if (req.query.page) page = parseInt(req.query.page)

    query.approved = true

    let sort: any = {}

    switch (req.query.sort) {
        case "newest":
            sort.date = -1
            break;
        case "oldest":
            sort.date = 1
            break;
        default:
            sort.date = -1
            break;
    }

    if (!Number.isFinite(page) || page < 0) page = 0
    let [comments, totalCount] = await Promise.all([
        database.find(query, 20, page * 20, sort),
        database.countDocuments(query)
    ])
    return res.status(200).send({
        totalCount: totalCount,
        documents: await attachAuthorBadges(comments)
    })
})

/**
 * Route for getting a single comment by id
 */
Router.app.get<{
    Params: {
        id: string
    }
    Reply: GenericResponseType<typeof TComment>
}>("/comment/:id", async (req, res) => {
    let database = new Database<Comment>("content", "comments")
    let comment = ObjectId.isValid(req.params.id) ? await database.findOne({ _id: new ObjectId(req.params.id) }) : null
    if (comment) {
        return res.status(200).send((await attachAuthorBadges([comment]))[0])
    } else {
        return res.status(404).send({
            error: "Comment not found"
        })
    }
})

/**
 * Comments and replies can be posted without an account. A handle links the comment to a creator
 * profile (avatar, delete rights, notifications), so it is only kept when the request is signed in
 * as that creator; otherwise the comment is posted under the plain username only.
 */
async function verifiedHandle(claimedHandle: string | undefined, authorization: string | undefined) {
    if (!claimedHandle) return undefined
    try {
        const user = await processAuthorizationHeader(authorization + "")
        return user && user.handle === claimedHandle ? claimedHandle : undefined
    } catch (e) {
        return undefined
    }
}

function isCommentKind(value: unknown): value is CommentKind {
    return typeof value === "string" && (COMMENT_KINDS as readonly string[]).includes(value)
}

/**
 * Route for creating a comment
 */
Router.app.post<{
    Body: Comment
    Reply: GenericResponseType<TVoid>
    Headers: Partial<AuthorizationHeader>
}>("/comment", async (req, res) => {
    const body = req.body as Partial<Comment>
    if (typeof body.comment !== "string" || typeof body.username !== "string" || typeof body.slug !== "string") {
        return res.status(400).send({ error: "Missing comment, username or slug" })
    }
    const rating = Number(body.rating)

    // Only copy the fields a client may set; everything else is owned by the server
    const doc: Comment = {
        _id: new ObjectId(),
        username: body.username,
        handle: await verifiedHandle(body.handle, req.headers.authorization),
        comment: dompurify.sanitize(body.comment),
        content_type: body.content_type!,
        slug: body.slug,
        rating: Number.isFinite(rating) ? Math.min(5, Math.max(0, rating)) : 0,
        kind: isCommentKind(body.kind) ? body.kind : "chat",
        spoiler: body.spoiler === true,
        likes: 0,
        replies: [],
        date: Date.now(),
        approved: !containsProfanity(body.comment)
    }
    req.body = doc

    let database = new Database<Comment>("content", "comments")
    let comment = await database.insertOne(doc)
    if (comment.acknowledged) {
        res.status(200).send(doc)
        if (doc.handle && doc.approved) incrementStats({ handle: doc.handle }, [statKey("comments")])
    } else {
        res.status(400).send({
            error: "Failed to create comment"
        })
        return;
    }

    let creations = new Database<Creation>(convertCommentTypeToCollectionName(req.body.content_type))
    let creation = await creations.findOne({ slug: req.body.slug })
    if (creation && ((creation.owner !== req.body.handle && !creation.creators.map((creator) => creator.handle).includes(req.body.handle)) || !req.body.handle)) {
        console.log("Creating notification")
        createNotificationToCreators({
            content: creation,
            type: "comment",
            title: { key: "Account.Notifications.NewComment.title" },
            body: { key: "Account.Notifications.NewComment.body", options: { username: req.body.username, content_type: creation.type, title: creation.title } }
        })
    }
})

/**
 * Route for deleting a comment
 */
Router.app.delete<{
    Params: {
        id: string
    },
    Headers: AuthorizationHeader
}>("/comment/:id", async (req, res) => {
    if (req.headers.authorization.includes("Bearer")) {
        return res.status(401).send({
            error: "Unauthorized"
        })
    }

    // Check if the user is authorized
    processAuthorizationHeader(req.headers.authorization).then(async (user) => {
        if (!user) {
            return res.status(401).send({
                error: "Unauthorized"
            })
        }

        let database = new Database<Comment>("content", "comments")
        let comment = await database.findOne({ _id: new ObjectId(req.params.id) })
        if (!comment) {
            return res.status(404).send({
                error: "Comment not found"
            })
        }

        if (comment?.handle !== user!.handle && user!.type !== UserTypes.Admin) {
            return res.status(401).send({
                error: "Unauthorized"
            })
        }

        await database.deleteOne({ _id: new ObjectId(req.params.id) })
        res.status(200).send()
        // Posting and deleting shouldn't farm the Commenter badge
        if (comment.handle && comment.approved) incrementStats({ handle: comment.handle }, [statKey("comments")], -1)
    }).catch((err) => {
        return res.status(401).send({
            error: "Unauthorized"
        })
    })
})

/**
 * Route for updating a comment
 */
Router.app.put<{
    Params: {
        id: string
    },
    Body: Comment
    Reply: GenericResponseType<TVoid>
    Headers: AuthorizationHeader
}>("/comment/:id", async (req, res) => {
    if (req.headers.authorization.includes("Bearer")) {
        return res.status(401).send({
            error: "Unauthorized"
        })
    }

    // Check if the user is authorized
    processAuthorizationHeader(req.headers.authorization).then(async (user) => {
        if (!user) {
            return res.status(401).send({
                error: "Unauthorized"
            })
        }

        let database = new Database<Comment>("content", "comments")
        let comment = await database.findOne({ _id: new ObjectId(req.params.id) })
        if (!comment) {
            return res.status(404).send({
                error: "Comment not found"
            })
        }

        if (comment?.handle !== user!.handle && user!.type !== UserTypes.Admin) {
            return res.status(401).send({
                error: "Unauthorized"
            })
        }

        if (containsProfanity(req.body.comment)) {
            req.body.approved = false
        } else {
            req.body.approved = true
        }

        // req.body.updatedDate = Date.now()

        await database.updateOne({ _id: new ObjectId(req.params.id) }, { $set: req.body })
        res.status(200).send()
    }).catch((err) => {
        return res.status(401).send({
            error: "Unauthorized"
        })
    })
})

/**
 * Route for liking a comment
 */
Router.app.get<{
    Params: {
        id: string
    }
    Reply: GenericResponseType<TVoid>
}>("/comment/:id/like", async (req, res) => {
    let database = new Database<Comment>("content", "comments")
    let comment = await database.findOne({ _id: new ObjectId(req.params.id) })
    if (!comment) {
        return res.status(404).send({
            error: "Comment not found"
        })
    }

    await database.updateOne({ _id: new ObjectId(req.params.id) }, { $inc: { likes: 1 } })
    return res.status(200).send()
})

/**
 * Route for replying to a comment
 */
Router.app.post<{
    Params: {
        id: string
    }
    Body: Comment
    Reply: GenericResponseType<TVoid>
    Headers: Partial<AuthorizationHeader>
}>("/comment/:id/reply", async (req, res) => {
    if (!ObjectId.isValid(req.params.id)) {
        return res.status(400).send({ error: "Invalid comment id" })
    }
    const body = req.body as Partial<Comment>
    if (typeof body.comment !== "string" || typeof body.username !== "string") {
        return res.status(400).send({ error: "Missing comment or username" })
    }

    let database = new Database<Comment>("content", "comments")
    let comment = await database.findOne({ _id: new ObjectId(req.params.id) })
    if (!comment) {
        return res.status(404).send({
            error: "Comment not found"
        })
    }

    // Only copy the fields a client may set; everything else is owned by the server
    req.body = {
        _id: new ObjectId(),
        username: body.username,
        handle: await verifiedHandle(body.handle, req.headers.authorization),
        comment: dompurify.sanitize(body.comment),
        content_type: comment.content_type,
        slug: comment.slug,
        spoiler: body.spoiler === true,
        likes: 0,
        date: Date.now(),
        approved: !containsProfanity(body.comment)
    } as Comment

    await database.updateOne({ _id: new ObjectId(req.params.id) }, { $push: { replies: req.body } })
    res.status(200).send(req.body)
    if (req.body.handle && req.body.approved) incrementStats({ handle: req.body.handle }, [statKey("comments")])

    if (comment.handle && comment.handle !== req.body.handle) {
        let user = await _dangerouslyGetUnsanitizedUserFromHandle(comment.handle)
        if (user) {
            createNotification({
                user: user,
                type: "reply",
                title: { key: "Account.Notifications.NewReply.title" },
                body: { key: "Account.Notifications.NewReply.body", options: { username: req.body.username } },
                link: `/${comment.content_type.toLowerCase()}/${comment.slug}`
            })
        }
    }
})