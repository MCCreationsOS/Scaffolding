/**
 * Looking up creations by CreationRef and shaping them for clients
 */
import { ObjectId } from "mongodb"
import { Database } from "../database"
import { env } from "../env"
import { Creation, File } from "../schemas/creation"
import { UserTypes } from "../schemas/user"
import { FullUser } from "../database/models/users"
import { CreationSummary } from "../contracts/ingame"
import { formatMccRef, MCC_COLLECTIONS, MccCollection, parseCreationRef } from "../contracts/refs"
import { ClientHttpError } from "./errors"
import { ensureFileIds, filesNewestFirst, isInstallableType, needsBrowserDownload, plannedDownloads } from "./files"

export interface LoadedCreation {
    ref: string
    collection: MccCollection
    creation: Creation
}

const PUBLIC_STATUS = 2

/** Whether `user` may see a creation that isn't public yet (its creators, its owner, admins) */
export function canSeeUnpublished(creation: Creation, user?: Pick<FullUser, "handle" | "type">) {
    if (!user) return false
    if (user.type === UserTypes.Admin) return true
    return !!user.handle && (creation.owner === user.handle || (creation.creators ?? []).some(c => c.handle === user.handle))
}

/**
 * Loads an `mcc:` creation, giving its files ids if they have none yet. Throws 404 `not_found` for
 * unknown refs, unpublished creations the viewer can't see, and `ext:`/`world:` refs, which aren't
 * served until external sources ship (PLAN.md §8, phase 6).
 */
export async function loadCreation(ref: string, viewer?: Pick<FullUser, "handle" | "type">): Promise<LoadedCreation> {
    const parsed = parseCreationRef(ref)
    if (!parsed) throw new ClientHttpError(400, "validation", "Invalid CreationRef")
    if (parsed.kind !== "mcc") throw new ClientHttpError(404, "not_found", "Creations from other websites aren't available yet")
    let creation = await new Database<Creation>(parsed.collection).findOne({ _id: new ObjectId(parsed.id) })
    if (!creation || ((creation.status ?? 0) < PUBLIC_STATUS && !canSeeUnpublished(creation, viewer))) {
        throw new ClientHttpError(404, "not_found", "Creation not found")
    }
    creation = await ensureFileIds(parsed.collection, creation)
    return { ref: formatMccRef(parsed.collection, creation._id.toString()), collection: parsed.collection, creation }
}

const WEBSITE_PATHS: Record<MccCollection, string> = {
    Maps: "maps",
    datapacks: "datapacks",
    resourcepacks: "resourcepacks",
    marketplace: "marketplace",
}

export function websiteUrl(collection: MccCollection, slug: string) {
    return `${env.FRONTEND_URL}/en-US/${WEBSITE_PATHS[collection]}/${encodeURIComponent(slug)}`
}

function iso(ms: number | undefined) {
    return new Date(typeof ms === "number" && Number.isFinite(ms) ? ms : 0).toISOString()
}

/**
 * Whether clients can install a file. Marketplace items aren't (they may be paid), nor are files
 * whose link is known to open a download page or a non-zip (`linkKind`, set by the hashing job)
 */
export function fileInstallable(collection: MccCollection, file: File) {
    return collection !== "marketplace" && !!file.fileId && isInstallableType(file.type, collection) && plannedDownloads(file).length > 0 && !needsBrowserDownload(file)
}

export function summarize({ ref, collection, creation }: LoadedCreation): CreationSummary {
    const files = filesNewestFirst(creation).filter(f => f.fileId).map(file => ({
        fileId: file.fileId!,
        type: file.type,
        minecraftVersion: typeof file.minecraftVersion === 'object' && file.minecraftVersion !== null ? file.minecraftVersion.filter((version: string) => version !== "") : [file.minecraftVersion ?? ""],
        contentVersion: file.contentVersion || undefined,
        changelog: file.changelog || undefined,
        size: typeof file.size === "number" ? file.size : undefined,
        installable: fileInstallable(collection, file),
        externalDownload: needsBrowserDownload(file) || undefined,
        createdDate: iso(file.createdDate),
        updatedDate: file.updatedDate ? iso(file.updatedDate) : undefined,
    }))
    return {
        ref,
        type: creation.type,
        title: creation.title ?? "",
        slug: creation.slug,
        shortDescription: creation.shortDescription ?? "",
        images: (creation.images ?? []).filter(i => typeof i === "string"),
        creators: (creation.creators ?? []).map(c => ({ username: c.username ?? "", handle: c.handle || undefined })),
        url: websiteUrl(collection, creation.slug),
        bestFileId: files.find(f => f.installable)?.fileId,
        files,
    }
}

/**
 * Resolves a website URL, an imported creation's source URL, or a CreationRef to a creation.
 * Only MCCreations creations resolve until external sources ship (PLAN.md §8).
 */
export async function resolveUrl(input: string): Promise<LoadedCreation> {
    const trimmed = input.trim()
    if (parseCreationRef(trimmed)) return loadCreation(trimmed)

    let url: URL
    try {
        url = new URL(trimmed)
    } catch {
        throw new ClientHttpError(400, "validation", "Not a URL or CreationRef")
    }

    const frontendHost = new URL(env.FRONTEND_URL).hostname.replace(/^www\./, "")
    const host = url.hostname.replace(/^www\./, "")
    if (host === frontendHost || host === "mccreations.net" || host.endsWith(".mccreations.net")) {
        // /{locale}/{maps|datapacks|resourcepacks|marketplace}/{slug}, locale optional
        const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent)
        const at = parts.findIndex(p => Object.values(WEBSITE_PATHS).includes(p))
        if (at >= 0 && parts[at + 1]) {
            const collection = (Object.keys(WEBSITE_PATHS) as MccCollection[]).find(c => WEBSITE_PATHS[c] === parts[at])!
            const creation = await new Database<Creation>(collection).findOne({ slug: parts[at + 1], status: { $gte: PUBLIC_STATUS } })
            if (creation) return loadCreation(formatMccRef(collection, creation._id.toString()))
        }
        throw new ClientHttpError(404, "not_found", "Creation not found")
    }

    // An imported creation is canonical as mcc: (PLAN.md §5.1)
    const variants = new Set([trimmed, trimmed.replace(/\/+$/, ""), `${trimmed.replace(/\/+$/, "")}/`])
    for (const collection of MCC_COLLECTIONS) {
        const creation = await new Database<Creation>(collection).findOne({ importedUrl: { $in: [...variants] }, status: { $gte: PUBLIC_STATUS } })
        if (creation) return loadCreation(formatMccRef(collection, creation._id.toString()))
    }
    throw new ClientHttpError(404, "not_found", "No creation is known for this URL")
}
