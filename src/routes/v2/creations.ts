import { Static, TNumber, TString, TVoid, Type } from "@sinclair/typebox";
import { Router } from "../router";
import { ErrorSchema, GenericResponseType, WithCount } from "../../schemas/generic";
import { TCollectionName, Creation, TCreation, Sort, CollectionName, ContentType, TSort, TStatus, TContentType, File, FileType } from "../../schemas/creation";
import { Database } from "../../database";
import { ObjectId } from "mongodb";
import { AuthorizationHeader } from "../../schemas/auth";
import { createJWT, getIdFromJWT, processAuthorizationHeader } from "../../auth/user";
import { convertContentTypeToSearchIndex, Search, SearchIndex } from "../../search";
import { checkIfSlugUnique, convertCollectionNameToContentType, convertContentTypeToCollectionName, convertToMeilisearchDate, makeUniqueSlug } from "../../utils/database";
import fetchFromMCMaps from "../../import/minecraftmaps";
import fetchFromPMC from "../../import/planetminecraft";
import fetchFromModrinth from "../../import/modrinth";
import { postNewCreation, sendMessage } from "../../discord/bot";
import { UserType, UserTypes } from "../../schemas/user";
import { createNotificationsForSubscribers, createNotificationToCreators } from "../../notifications";
import { authorizedToEdit, createDefaultCreation, ProgressStream, revalidateFrontend } from "../../utils/creations";
import { approvedEmail } from "../../email";
import dompurify from "isomorphic-dompurify";
import { downloadStatKeys, statKey, trackUniqueActivity } from "../../badges/stats";
import { mergeFileIds, withFileIds } from "../../clients/files";
import { enqueueCreationHashing } from "../../clients/fileHashing";
import { MccCollection } from "../../contracts/refs";
import { recordCreationActivity } from "../../popularity";
const collections: CollectionName[] = ["Maps", "datapacks", "resourcepacks", "marketplace"]

/**
 * Body for rating a creation
 */
const RateBody = Type.Object({
    id: Type.String({description: "The id of the creation to rate"}),
    rating: Type.Number({description: "The rating to set the creation to"}),
    collection: TCollectionName,
}, {description: "The body for rating a creation"})

type RateBody = Static<typeof RateBody>

Router.app.post<{
    Body: RateBody,
    Reply: GenericResponseType<TNumber>
    Headers: Partial<AuthorizationHeader>
}>("/rate", async (req, res) => {
    // Rating stays open to people without accounts, but only for content collections and only with
    // values the UI can produce (0.2 - 1, i.e. 1-5 stars)
    const ratableCollections: CollectionName[] = ["Maps", "datapacks", "resourcepacks", "marketplace"]
    const rating = Number(req.body.rating)
    if (!ratableCollections.includes(req.body.collection) || !Number.isFinite(rating) || rating < 0.2 || rating > 1) {
        return res.status(400).send({ error: "Invalid rating" })
    }
    if (!ObjectId.isValid(req.body.id)) {
        return res.status(400).send({ error: "Invalid creation id" })
    }
    req.body.rating = rating

    let database = new Database<Creation>(req.body.collection)
    let creation = await database.findOne({ _id: new ObjectId(req.body.id) })
    if (!creation) {
        res.status(404).send({ error: "Creation not found" })
        return
    }

    let totalRating = 0;
    if (creation.ratings) {
        creation.ratings.push(req.body.rating)
    } else {
        creation.ratings = [req.body.rating];
    }

    for (let i = 0; i < creation.ratings.length; i++) {
        totalRating += creation.ratings[i];
    }

    creation.rating = totalRating / creation.ratings.length
    await database.updateOne({ _id: new ObjectId(req.body.id) }, { $set: { rating: creation.rating, ratings: creation.ratings } })
    recordCreationActivity(req.body.collection as MccCollection, creation._id, "ratings")

    res.status(200).send(creation.rating)

    // Signed-in raters count towards the Critic badge, once per creation
    if (req.headers.authorization) {
        const rater = await processAuthorizationHeader(req.headers.authorization).catch(() => undefined)
        if (rater) trackUniqueActivity(rater._id, "rate", `${req.body.collection}:${creation._id}`, [statKey("ratings")])
    }

    createNotificationToCreators({
        content: creation,
        type: "rating",
        title: {key: "Account.Notifications.NewRating.title"},
        body: {key: "Account.Notifications.NewRating.body", options: {rating: req.body.rating * 5, content_type: creation.title}}
    })
})

const WithCountCreation = WithCount(TCreation)

type SearchContentTypes = "maps" | "datapacks" | "resourcepacks" | "marketplace" | "all" | "content"

Router.app.get<{
    Querystring: {
        slug?: string,
        limit?: string,
        page?: string,
        sort?: Sort,
        status?: string,
        exclusiveStatus?: string,
        version?: string,
        search?: string,
        includeTags?: string,
        excludeTags?: string,
        creators?: string,
        contentType?: SearchContentTypes
    }
    Reply: GenericResponseType<typeof WithCountCreation>
    Headers: AuthorizationHeader
}>("/creations", async (req, res) => {
    // Get the indexes to search on Meilisearch
    let indexes: SearchIndex[] = []
    switch (req.query.contentType?.toLowerCase()) {
        case "all":
            indexes.push("maps", "datapacks", "resourcepacks", "marketplace")
            break
        case "content":
            indexes.push("maps", "datapacks", "resourcepacks")
            break
        case "marketplace":
            indexes.push("marketplace")
            break
        case "maps":
            indexes.push("maps")
            break
        case "datapacks":
            indexes.push("datapacks")
            break
        case "resourcepacks":
            indexes.push("resourcepacks")
            break
        default:
            indexes = ["maps", "datapacks", "resourcepacks", "marketplace"]
            break
    }

    const search = new Search<Creation>(indexes)
    const user = await processAuthorizationHeader(req.headers.authorization + "")

    // Build search query
    search.query(req.query.search ?? "", false)

    switch (req.query.sort) {
        case "newest":
            search.sort("createdDate", "desc")
            break;
        case "updated":
            search.sort("updatedDate", "desc")
            break;
        case "title_ascending":
            search.sort("title", "asc")
            break;
        case "title_descending":
            search.sort("title", "desc")
            break;
        case "oldest":
            search.sort("createdDate", "asc")
            break;
        case "highest_rated":
            search.sort("rating", "desc")
            break;
        case "lowest_rated":
            search.sort("rating", "asc")
            break;
        case "creator_ascending":
            search.sort("creators.username", "asc")
            break;
        case "creator_descending":
            search.sort("creators.username", "desc")
            break;
        case "highest_downloads":
            search.sort("downloads", "desc")
            break;
        case "lowest_downloads":
            search.sort("downloads", "asc")
            break;
        case "popular":
            // Most creations have no recent activity; all-time downloads orders those
            search.sortThen("popularity", "desc", "downloads", "desc")
            break;
        default:
            search.sort("createdDate", "desc")
            break;
    }
    
    if (req.query.version) {
        search.filter({filter: {key: "files.minecraftVersion", operation: "=", value: req.query.version, combiner: "AND"}})
    }
    
    if (req.query.creators) {
        if (req.query.creators.includes(",")) {
            search.filter({filter: req.query.creators.split(",").map(creator => {
                return {key: "creators.handle", operation: "=", value: creator, combiner: "OR"}
            }), combiner: "AND"})
        } else {
            search.filter({filter: {key: "creators.handle", operation: "=", value: req.query.creators, combiner: "AND"}})
        }
    }
    
    if (req.query.includeTags) {
        search.filter({filter: req.query.includeTags.split(",").map(tag => {
            return {key: "tags", operation: "=", value: tag, combiner: "OR"}
        }), combiner: "AND"})
    }
    
    if (req.query.excludeTags) {
        search.filter({filter: req.query.excludeTags.split(",").map(tag => {
            return {key: "tags", operation: "!=", value: tag, combiner: "AND"}
        }), combiner: "AND"})
    }
    
    if (req.query.status) {
        const status = parseInt(req.query.status)
        const exclusiveStatus = req.query.exclusiveStatus === "true"
        const operation = exclusiveStatus ? "=" : ">="
        if (isNaN(status)) {
            return res.status(400).send({ error: "Invalid status" })
        }
    
        if(status === 0) {
            if(user && user.type === UserTypes.Admin) {
                search.filter({filter: {key: "status", operation: operation, value: 0, combiner: "AND"}})
            } else {
                search.filter({filter: {key: "status", operation: operation, value: 0, combiner: "AND"}})
                search.filter({filter: [{key: "creators.handle", operation: "=", value: user?.handle ?? ""}, {key: "owner", operation: "=", value: user?.handle ?? "", combiner: "OR"}], combiner: "AND"})
            }
        } else {
            search.filter({filter: {key: "status", operation: operation, value: status, combiner: "AND"}})
        }
    } else {
        search.filter({filter: {key: "status", operation: ">=", value: 1, combiner: "AND"}})
    }

    if (req.query.limit && req.query.page) {
        search.paginate(parseInt(req.query.limit), parseInt(req.query.page) + 1)
    }
    
    let documents = await search.execute()
    
    if (!documents) {
        return res.status(404).send({ error: "No creations found" })
    }
    
    return res.status(200).send({
        totalCount: documents.totalCount,
        documents: documents.documents
    })
})

// Create routes for each content type
collections.forEach((collection) => {
    
    // Route for getting creations of a specific content type
    Router.app.get<{
        Querystring: {
            slug?: string,
            limit?: string,
            offset?: string,
            sort?: Sort,
            status?: number,
            exclusiveStatus?: boolean,
            version?: string,
            search?: string,
            includeTags?: string,
            excludeTags?: string,
            creator?: string
        }
        Reply: GenericResponseType<typeof WithCountCreation>
        Headers: AuthorizationHeader
    }>(`/creations/${collection.toLowerCase()}`, async (req, res) => {
        let database = new Database<Creation>(collection)

        // Build query
        let query: any = {}
        if (req.query.slug) query.slug = req.query.slug
        if (req.query.status) query.status = { $gte: req.query.status }
        if (req.query.exclusiveStatus) query.status = req.query.status
        if (req.query.version) query.files.minecraftVersion = req.query.version
        if (req.query.search) query.search = req.query.search
        if (req.query.includeTags) query.tags = { $in: req.query.includeTags }
        if (req.query.excludeTags) query.tags = { $nin: req.query.excludeTags }
        if (req.query.creator) query.creators.username = req.query.creator

        // Build sort
        let sort: any = {}
        switch (req.query.sort) {
            case "newest":
                sort.createdDate = -1
                break
            case "updated":
                sort.updatedDate = -1
                break
            case "oldest":
                sort.createdDate = 1
                break
            case "highest_rated":
                sort.rating = -1
                break
            case "lowest_rated":
                sort.rating = 1
                break
            case "title_ascending":
                sort.title = 1
                break
            case "title_descending":
                sort.title = -1
                break
            case "creator_ascending":
                sort.creators.username = 1
                break
            case "creator_descending":
                sort.creators.username = -1
                break
            case "highest_downloads":
                sort.downloads = -1
                break
            case "lowest_downloads":
                sort.downloads = 1
                break
            case "popular":
                sort.popularity = -1
                sort.downloads = -1
                break
            default:
                sort.createdDate = -1
                break
        }

        let creations = await database.find(query, parseInt(req.query.limit ?? "20"), parseInt(req.query.offset ?? "0"), sort)
        return res.status(200).send({
            totalCount: creations.length,
            documents: creations
        })
    })

    // Route for getting a single creation by slug
    Router.app.get<{
        Params: {
            slug: string
        }
        Reply: GenericResponseType<typeof TCreation>
        Headers: AuthorizationHeader
    }>(`/creations/${collection.toLowerCase()}/:slug`, async (req, res) => {
        let database = new Database<Creation>(collection)
        let creation = await database.findOne({ slug: req.params.slug })
        console.log(req.params.slug)
        if (!creation) {
            creation = await database.findOne({ slug: encodeURI(req.params.slug) })
            console.log(encodeURI(req.params.slug))
            if (!creation) {
                return res.status(404).send({ error: "Creation not found" })
            }
        }


        if (creation.status === 0) {
            let user = await processAuthorizationHeader(req.headers.authorization + "")
            if (user && creation.creators) {
                for (let i = 0; i < creation.creators.length; i++) {
                    if (creation.creators[i].handle === user.handle) {
                        return res.status(200).send(creation)
                    }
                }
                if(user.type === UserTypes.Admin) {
                    return res.status(200).send(creation)
                }
                if(creation.owner && creation.owner === user.handle) {
                    return res.status(200).send(creation)
                }
            } else if (user && creation.owner && creation.owner === user.handle) {
                return res.status(200).send(creation)
            } else if (user && user.type === UserTypes.Admin) {
                return res.status(200).send(creation)
            }

            let id = getIdFromJWT(req.headers.authorization + "")
            if(id && id.equals(creation._id)) {
                return res.status(200).send(creation)
            }
            return res.status(401).send({ error: "Creation not found" })
        }

        return res.status(200).send(creation)
    })

    Router.app.get<{
        Params: {
            slug: string
        }
        Querystring: {
            version?: string
        }
        Reply: GenericResponseType<TVoid>
        Headers: AuthorizationHeader
    }>(`/creations/${collection.toLowerCase()}/:slug/download`, async (req, res) => {
        let database = new Database<Creation>(collection)
        const counted = database.collection.findOneAndUpdate({ slug: req.params.slug }, { $inc: { downloads: 1 } }, { projection: { _id: 1, type: 1, tags: 1 } })

        res.status(200).send()

        const creation = await counted.catch(() => null)
        if (!creation) return
        recordCreationActivity(collection, creation._id, "downloads")

        // Signed-in downloads count towards download badges, once per creation
        if (req.headers.authorization) {
            const user = await processAuthorizationHeader(req.headers.authorization).catch(() => undefined)
            if (user) trackUniqueActivity(user._id, "download", `${collection}:${creation._id}`, downloadStatKeys(creation))
        }
    })
})

Router.app.get<{
    Params: {
        type: ContentType
    }
    Reply: GenericResponseType<any>
}>("/creations/tags/:type", async (req, res) => {
    if (req.params.type === "map") {
        return res.status(200).send({
            genre: ["adventure", "build", "game", "parkour", "puzzle", "survival"],
            subgenre: ["PVE", "PVP", "RPG", "arena", "bosses", "challenge", "city", "co-op", "dropper", "elytra", "episodic", "escape", "finding", "horror", "maze", "metroidvania", "multiplayer", "park", "trivia", "unfair", 'CTM'],
            player_count: ["singleplayer", "player_count_2", "player_count_3", "player_count_4+"],
            difficulty: ["chill", "easy", "normal", "hard", "hardcore"],
            theme: ["fantasy", "medieval", "modern", "realistic", "sci-fi", "vanilla"],
            length: ["short", "medium", "long"]
        })
    } else if (req.params.type === "datapack") {
        return res.status(200).send({
            genre: ["adventure", "creative", "game", "overhaul", "qol", "survival", "tool"],
            subgenre: ["PVE", "PVP", "bosses", "challenge", "crafting", "exploration", "magic", "mobs", "multiplayer", "singleplayer", "tech", "tools", "tweak", "unfair", "weapons"],
            difficulty: ["chill", "easy", "normal", "hard", "hardcore"],
            theme: ["fantasy", "medieval", "modern", "realistic", "sci-fi", "vanilla"]
        })
    } else if (req.params.type === "marketplace") {
        return res.status(200).send({
            genre: ["map", "datapack", "resourcepack"],
            subgenre: ["adventure", "build", "creative", "game", "other", "overhaul", "parkour", "puzzle", "pve", "pvp", "qol", "realistic", "simple", "survival", "themed", "tool", "utility"],
            difficulty: ["chill", "easy", "normal", "hard", "hardcore"],
            theme: ["fantasy", "medieval", "modern", "realistic", "sci-fi", "vanilla"]
        })
    } else if (req.params.type === "resourcepack") {
        return res.status(200).send({
            genre: ["other", "realistic", "simple", "themed", "utility"],
            subgenre: ["GUI", "PVP", "blocks", "cartoon", "cosmetic", "entities", "faithful", "font", "funny", "items", "language", "models", "music", "other", "shaders", "skybox", "smooth", "sound", "weapons"],
            resolution: ["8x", "16x", "32x", "64x", "128x", "256x", "512x", "1024x +"],
            theme: ["anime", "fantasy", "medieval", "modern", "realistic", "sci-fi", "vanilla"]
        })
    }
})

const UploadCreationResponse = Type.Object({
    creation: TCreation,
    key: Type.Optional(Type.String({description: "The JWT for the creation if the creator was not logged in."}))
})

Router.app.post<{
    Body: Creation
    Reply: GenericResponseType<typeof UploadCreationResponse>
    Headers: AuthorizationHeader
}>("/creations/upload", async (req, res) => {
    let collectionName = convertContentTypeToCollectionName(req.body.type)
    let database = new Database<Creation>(collectionName)
    let search = new Search([convertContentTypeToSearchIndex(req.body.type)])
    let extendedToken = req.body.extendedToken
    delete req.body.extendedToken

    let creation = createDefaultCreation(req.body)

    let slug = (creation.slug === "") ? creation.title.toLowerCase().replace(/\s/g, "_").replace(/[^a-zA-Z0-9_]/g, "") : creation.slug
    slug = await makeUniqueSlug(slug, collectionName)

    creation.slug = slug

    if (!creation.createdDate) {
        creation.createdDate = Date.now()
    }


    let user = await processAuthorizationHeader(req.headers.authorization + "")
    if (user) {
        creation.creators = [...creation.creators ?? [], user]
        creation.owner = user.handle
    }

    let insertionResult = await database.insertOne(creation)

    if (insertionResult.acknowledged) {
        let key = createJWT({ _id: insertionResult.insertedId.toJSON() }, extendedToken ? "30d" : "24h")
        creation._id = insertionResult.insertedId
        search.addDocument(creation)
        return res.status(200).send({ creation: creation, key: key })
    } else {
        return res.status(500).send({ error: "Failed to upload creation" })
    }
})

Router.app.post<{
    Body: {
        url: string,
        type: CollectionName
    }
    Headers: AuthorizationHeader
}>("/creations/import", async (req, res) => {
    res.header("Cache-Control", "no-cache")
    res.header("Connection", "keep-alive")
    res.header("Content-Type", "text/event-stream")
    let database = new Database<Creation>(req.body.type)
    let search = new Search([req.body.type.toLowerCase() as SearchIndex])
    let creation: Creation | string | undefined = undefined

    let stream = new ProgressStream()
    res.send(stream)

    if (req.body.url.includes("minecraftmaps.com")) {
        creation = await fetchFromMCMaps(req.body.url, stream)
    } else if (req.body.url.includes("planetminecraft.com")) {
        creation = await fetchFromPMC(req.body.url, convertCollectionNameToContentType(req.body.type), stream)
    } else if (req.body.url.includes("modrinth.com")) {
        creation = await fetchFromModrinth(req.body.url, convertCollectionNameToContentType(req.body.type), stream)
    } else {
        stream.sendUpdate("error", "Invalid URL")
        return stream.destroy(new Error("Invalid URL"))
    }

    if (typeof creation === "string" || !creation) {
        stream.sendUpdate("error", creation ?? "Error fetching creation")
        return stream.destroy(new Error(creation ?? "Error fetching creation"))
    }



    const user = await processAuthorizationHeader(req.headers.authorization + "")
    if (user) {
        creation.creators = [...creation.creators ?? [], user]
        creation.owner = user.handle
    }

    creation.files = withFileIds(creation.files)
    let insertionResult = await database.insertOne(creation)
    if (insertionResult.acknowledged) {
        creation._id = insertionResult.insertedId
        if (creation.files?.length) enqueueCreationHashing(req.body.type, creation._id)
        creation.key = createJWT({ _id: creation._id }, "24h")
        search.addDocument(creation)
        stream.sendUpdate("complete", {creation: creation, status: "success", key: creation.key})
        return stream.end()
    } else {
        stream.sendUpdate("error", "Failed to upload creation")
        return stream.destroy(new Error("Failed to upload creation"))
    }

})


Router.app.post<{
    Body: Creation
    Reply: GenericResponseType<typeof TCreation>
    Headers: AuthorizationHeader
}>("/creations/update", async (req, res) => {
    let database = new Database<Creation>(convertContentTypeToCollectionName(req.body.type))
    let search = new Search([convertContentTypeToSearchIndex(req.body.type)])
    let creation = await database.findOne({ _id: new ObjectId(req.body._id) })
    if (!creation) {
        return res.status(404).send({ error: "Creation not found" })
    }

    if(!await authorizedToEdit(creation, req.headers.authorization)) {
        return res.status(401).send({ error: "Unauthorized" })
    }

    const previousSlug = creation.slug
    if (req.body.slug !== creation.slug) {
        req.body.slug = await makeUniqueSlug(req.body.slug, convertContentTypeToCollectionName(req.body.type))
    }

    req.body._id = new ObjectId(req.body._id)
    req.body.updatedDate = Date.now()

    try {
        creation.creators = []
        req.body.creators.forEach((creator: UserType) => {
            creation.creators.push({
                _id: creator._id,
                email: "",
                handle: creator.handle,
                username: creator.username,
                type: creator.type
            })
        })
        creation.description = dompurify.sanitize(req.body.description)
        if(req.body.files) {
            const previousFiles = creation.files ?? []
            creation.files = []
            req.body.files.forEach((file: File) => {
                creation.files!.push({
                    fileId: file.fileId,
                    updatedDate: file.updatedDate,
                    createdDate: file.createdDate,
                    contentVersion: file.contentVersion,
                    changelog: file.changelog,
                    extraFiles: file.extraFiles,
                    minecraftVersion: file.minecraftVersion,
                    type: file.type,
                    url: file.url,
                    // Older creations store their download in one of these instead of url
                    worldUrl: file.worldUrl,
                    dataUrl: file.dataUrl,
                    resourceUrl: file.resourceUrl
                })
            })
            // Files keep their stable id (and their hashes while the URL is unchanged), PLAN.md §5.2
            creation.files = mergeFileIds(creation.files, previousFiles)
        }
        creation.images = req.body.images
        // owner and key are server-managed and are never taken from the request body
        creation.shortDescription = req.body.shortDescription
        creation.slug = req.body.slug
        creation.tags = req.body.tags
        creation.title = req.body.title
        creation.updatedDate = req.body.updatedDate
        creation.videoUrl = req.body.videoUrl
        creation._id = req.body._id
        // Only editors reach this point, so they may set translations (including approving them)
        // (translations aren't part of the Creation schema, so they're handled untyped like in /translate)
        const submittedTranslations = (req.body as any).translations
        if (submittedTranslations && typeof submittedTranslations === "object") {
            const translations: Record<string, any> = {}
            for (const [locale, translation] of Object.entries<any>(submittedTranslations)) {
                if (!translation || typeof translation !== "object") continue
                translations[locale] = {
                    ...translation,
                    title: String(translation.title ?? ""),
                    shortDescription: String(translation.shortDescription ?? ""),
                    description: dompurify.sanitize(String(translation.description ?? "")),
                    approved: translation.approved !== false
                }
            }
            (creation as any).translations = translations
        }
    } catch (error) {
        return res.status(400).send({ error: "Invalid creation data " + error })
    }

    let updateResult = await database.updateOne({ _id: req.body._id }, { $set: creation })

    if (updateResult.acknowledged) {
        if (creation.files?.some(file => !file.sha256 && !file.linkKind)) enqueueCreationHashing(convertContentTypeToCollectionName(req.body.type) as MccCollection, creation._id)
        search.updateDocument({...creation, updatedDate: convertToMeilisearchDate(new Date())})
        revalidateFrontend(creation.slug)
    revalidateFrontend("creations")
        if (previousSlug !== creation.slug) revalidateFrontend(previousSlug)
        // Listings, the home page and search results are cached under this tag
        revalidateFrontend("creations")
        return res.status(200).send(creation)
    } else {
        return res.status(500).send({ error: "Failed to update creation" })
    }
})

Router.app.delete<{
    Querystring: {
        type: CollectionName
    }
    Params: {
        slug: string
    },
    Headers: AuthorizationHeader
}>("/creations/:slug", async (req, res) => {
    let database = new Database<Creation>(req.query.type)
    let search = new Search([req.query.type.toLowerCase() as SearchIndex])
    let creation = await database.findOne({ slug: req.params.slug })
    if (!creation) {
        creation = await database.findOne({ slug: encodeURI(req.params.slug) })
        if (!creation) {
            return res.status(404).send({ error: "Creation not found" })
        }
    }

    if(!await authorizedToEdit(creation, req.headers.authorization)) {
        return res.status(401).send({ error: "Unauthorized" })
    }

    search.deleteDocument(creation)
    let deletionResult = await database.deleteOne({ slug: creation.slug })
    revalidateFrontend(creation.slug)
    revalidateFrontend("creations")
    return res.status(200).send(deletionResult)

})

Router.app.get<{
    Querystring: {
        type: CollectionName
    }
    Params: {
        slug: string
    }
    Headers: AuthorizationHeader
    Reply: GenericResponseType<typeof TCreation>
}>("/creations/:slug/request_approval", async (req, res) => {
    let database = new Database<Creation>(req.query.type)
    let search = new Search([req.query.type.toLowerCase() as SearchIndex])
    let creation = await database.findOne({ slug: req.params.slug })
    if (!creation) {
        return res.status(404).send({ error: "Creation not found" })
    }

    if(!await authorizedToEdit(creation, req.headers.authorization)) {
        return res.status(401).send({ error: "Unauthorized" })
    }
    let user = await processAuthorizationHeader(req.headers.authorization)

    await database.updateOne({ slug: req.params.slug }, { $set: { status: 1 } })
    creation.status = 1
    search.updateDocument({...creation, updatedDate: convertToMeilisearchDate(new Date())})
    res.status(200).send(creation)

    let link = `https://mccreations.net/${req.query.type.toLowerCase()}/${creation.slug}`
    sendMessage(`New ${req.query.type} Requesting Approval: ${link}`, "860288020908343346")

    createNotificationsForSubscribers({
        creators: creation.creators,
        link: link,
        title: {key: "Account.Notifications.NewCreation.title"},
        body: {key: "Account.Notifications.NewCreation.body", options: {type: req.query.type, username: user?.username}}
    })
})

Router.app.get<{
    Querystring: {
        type: CollectionName
    }
    Params: {
        slug: string
    }
    Reply: GenericResponseType<typeof TCreation>
    Headers: AuthorizationHeader
}>("/creations/:slug/approve", async (req, res) => {
    let user = await processAuthorizationHeader(req.headers.authorization + "")
    if (!user) {
        return res.status(401).send({ error: "Unauthorized" })
    }

    if (user.type !== UserTypes.Admin) {
        return res.status(401).send({ error: "Unauthorized" })
    }

    let database = new Database<Creation>(req.query.type)
    let search = new Search([req.query.type.toLowerCase() as SearchIndex])
    let creation = await database.findOne({ slug: req.params.slug })
    if (!creation) {
        return res.status(404).send({ error: "Creation not found" })
    }


    await database.updateOne({ slug: req.params.slug }, { $set: { status: 2 } })
    creation.status = 2
    search.updateDocument(creation)
    res.status(200).send(creation)

    postNewCreation(creation, "<@&883788946327347210>")
    revalidateFrontend(creation.slug)
    revalidateFrontend("creations")

    let creators = creation.creators
    creators?.forEach(async (creator) => {
        // Approving twice (or re-approving) only counts once towards the Creator badge
        const profile = creator.handle ? await new Database<UserType>("content", "creators").collection.findOne({ handle: creator.handle }, { projection: { _id: 1 } }) : null
        if (profile) trackUniqueActivity(profile._id, "publish", `${req.query.type}:${creation._id}`, [statKey("creations_published")])

        let creators = new Database('content', 'creators')
        let user = await creators.collection.findOne({handle: creator.handle})
        if(user && user.email) {
            approvedEmail(user.email, `https://mccreations.net/${creation.type.toLowerCase()}s/${creation.slug}`, creation?.title + "")
        }
    })
})

Router.app.post<{
    Body: {
        type: ContentType,
        translation: {
            [key: string]: {
                title: string,
                description: string,
                shortDescription: string,
                author: string,
                approved: boolean,
                date: string
            }
        }
    }
    Params: {
        slug: string
    }
    Reply: GenericResponseType<typeof TCreation>
    Headers: AuthorizationHeader
}>("/creations/:slug/translate", async (req, res) => {
    let database = new Database<Creation>(convertContentTypeToCollectionName(req.body.type))
    let creation = await database.findOne({ slug: req.params.slug })
    if (!creation) {
        return res.status(404).send({ error: "Creation not found" })
    }

    let user = await processAuthorizationHeader(req.headers.authorization + "")
    let key = Object.keys(req.body.translation ?? {})[0]
    const submitted = key ? req.body.translation[key] : undefined
    if (!key || !submitted || typeof submitted !== "object") {
        return res.status(400).send({ error: "Invalid translation" })
    }

    // Anyone can suggest a translation, but only people who can edit the creation can approve one.
    // Unapproved translations are never shown on the creation page.
    const canApprove = await authorizedToEdit(creation, req.headers.authorization)
    const existing = (creation as any).translations?.[key]
    if (!canApprove && existing?.approved) {
        // Don't let anonymous suggestions replace (and un-approve) a translation the creator already approved
        return res.status(403).send({ error: "This translation has already been approved by the creator" })
    }
    req.body.translation = {
        [key]: {
            title: String(submitted.title ?? ""),
            shortDescription: String(submitted.shortDescription ?? ""),
            description: dompurify.sanitize(String(submitted.description ?? "")),
            author: user?.handle ?? "",
            // Editors' translations are approved unless they explicitly say otherwise
            approved: canApprove && submitted.approved !== false,
            date: new Date().toISOString()
        }
    }

    let cursor = await database.collection.aggregate<Creation>([
        {
          '$match': {
            'slug': req.params.slug
          }
        }, {
          '$set': {
            'translations': {
              '$mergeObjects': [
                '$translations', req.body.translation
              ]

            }
          }
        }
      ])
    let updated = await cursor.toArray();
    database.collection.updateOne({slug: req.params.slug}, {$set: updated[0]})
    res.status(200).send(updated[0])

    if(user && user.handle !== updated[0].owner) {
        createNotificationToCreators({
            content: updated[0],
            type: "translation",
            title: {key: "Account.Notifications.NewTranslation.title"},
            body: {key: "Account.Notifications.NewTranslation.body", options: {type: req.body.type, username: user?.username, language: key}}
        })
    }
})