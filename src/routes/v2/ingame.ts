/**
 * /ingame/v1 for phases 0–1: config, OpenAPI, resolving and installing creations
 * (PLAN.md §5.1, §6.2, §10.2, §11)
 */
import { Database } from "../../database"
import { Creation } from "../../schemas/creation"
import { Download, WorldMarker } from "../../contracts/ingame"
import * as R from "../../contracts/routes"
import { buildOpenApi } from "../../contracts/openapi"
import { defineRoute, hasScopes } from "../../clients/route"
import { ingameConfig } from "../../clients/config"
import { ClientHttpError } from "../../clients/errors"
import { rateLimit } from "../../clients/rateLimit"
import { loadCreation, resolveUrl, summarize } from "../../clients/creations"
import { findFile, isInstallableType, PlannedDownload, plannedDownloads } from "../../clients/files"
import { computeHash, enqueueCreationHashing } from "../../clients/fileHashing"
import { downloadStatKeys, trackUniqueActivity } from "../../badges/stats"
import { recordCreationActivity } from "../../popularity"

/** How long an install request waits for a file that has never been hashed */
const INLINE_HASH_WAIT_MS = 15_000
const PROCESSING_RETRY_SECONDS = 30

defineRoute(R.Config, async (_req, res) => {
    res.header("Cache-Control", "public, max-age=3600")
    return ingameConfig()
})

defineRoute(R.OpenApi, async (_req, res) => {
    res.header("Cache-Control", "public, max-age=3600")
    return buildOpenApi()
})

defineRoute(R.Resolve, async (req) => {
    rateLimit(`resolve:${req.ip}`, 120, 60_000)
    const loaded = await resolveUrl(req.query.url)
    return { ref: loaded.ref, creation: summarize(loaded) }
})

defineRoute(R.GetCreation, async (req, _res, ctx) => {
    return summarize(await loadCreation(req.params.ref, ctx.client?.user))
})

type HashState = { state: "ready", sha256: string, size: number } | { state: "pending" } | { state: "failed" } | { state: "not_a_file" }

/**
 * The sha256/size of a download, from file_hashes or by hashing it now (briefly). file_hashes is the
 * source of truth rather than the creation's copy, which may predate download-page detection.
 */
async function hashFor(download: PlannedDownload): Promise<HashState> {
    const result = await Promise.race([computeHash(download.url), new Promise<undefined>(resolve => setTimeout(resolve, INLINE_HASH_WAIT_MS))])
    if (!result) return { state: "pending" }
    if (result.kind === "file" && result.sha256 && typeof result.size === "number") return { state: "ready", sha256: result.sha256, size: result.size }
    if (result.kind === "page" || result.kind === "unsupported") return { state: "not_a_file" }
    return { state: "failed" }
}

function suggestedFilename(url: string) {
    try {
        const last = new URL(url).pathname.split("/").filter(Boolean).pop()
        return last ? decodeURIComponent(last).slice(0, 200) : undefined
    } catch {
        return undefined
    }
}

defineRoute(R.Install, async (req, _res, ctx) => {
    const signedIn = hasScopes(ctx, ["install"])
    rateLimit(`install:${ctx.client ? `user:${ctx.client.user._id}` : `ip:${req.ip}`}`, 120, 60 * 60_000)

    const loaded = await loadCreation(req.body.ref, ctx.client?.user)
    const { collection, creation } = loaded
    const file = findFile(creation, req.body.fileId)
    if (!file) throw new ClientHttpError(404, "not_found", "File not found")
    if (collection === "marketplace") throw new ClientHttpError(403, "forbidden", "Marketplace items can't be installed by the MCCreations clients")
    const planned = plannedDownloads(file)
    if (!isInstallableType(file.type, collection) || !file.fileId || planned.length === 0) {
        throw new ClientHttpError(422, "validation", "This file can't be installed by the MCCreations clients")
    }

    const hashes = await Promise.all(planned.map(hashFor))
    if (planned.some((d, i) => d.required && hashes[i].state === "not_a_file")) {
        if (planned.some(d => d.target.kind !== "none" && !d.linkKind)) enqueueCreationHashing(collection, creation._id)
        throw new ClientHttpError(422, "external_download", "This file's download link opens another site's download page. Download it from the website instead")
    }
    if (hashes.some(h => h.state === "pending")) {
        enqueueCreationHashing(collection, creation._id)
        throw new ClientHttpError(503, "file_processing", "This file is still being prepared. Try again shortly", { "Retry-After": PROCESSING_RETRY_SECONDS })
    }
    if (planned.some((d, i) => d.required && hashes[i].state === "failed")) {
        throw new ClientHttpError(404, "not_found", "A download for this file is unavailable. Download it from the website instead")
    }
    // Results in file_hashes that differ from the creation's copy get written back in the background
    if (planned.some((d, i) => d.target.kind !== "none" && (hashes[i].state === "ready" ? (hashes[i] as { sha256: string }).sha256 !== d.sha256 : hashes[i].state === "not_a_file" && !d.linkKind))) {
        enqueueCreationHashing(collection, creation._id)
    }

    const downloads: Download[] = []
    planned.forEach((download, i) => {
        const hash = hashes[i]
        if (hash.state !== "ready") return
        downloads.push({ role: download.role, url: download.url, sha256: hash.sha256, size: hash.size, required: download.required, filename: suggestedFilename(download.url) })
    })

    // Count the download (replacing GET …/download for clients), and badge progress once per creation
    await new Database<Creation>(collection).updateOne({ _id: creation._id }, { $inc: { downloads: 1 } })
    recordCreationActivity(collection, creation._id, "downloads")
    if (signedIn) {
        trackUniqueActivity(ctx.client!.user._id, "download", `${collection}:${creation._id}`, downloadStatKeys(creation))
            .catch(e => req.log.error(e, "Failed to track install"))
    }

    const manifest = (creation as any).ingame
    const marker: WorldMarker = {
        schema: 1,
        ref: loaded.ref,
        fileId: file.fileId,
        contentVersion: file.contentVersion || undefined,
        installedAt: new Date().toISOString(),
        installedBy: req.mccClient ? `${req.mccClient.client}/${req.mccClient.version}` : undefined,
        sha256: downloads[0]?.sha256,
        manifest: manifest && typeof manifest === "object" ? manifest : undefined,
    }
    return {
        downloads,
        marker,
        creation: { ref: loaded.ref, type: creation.type, title: creation.title ?? "", slug: creation.slug },
    }
})
