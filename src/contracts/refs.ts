/**
 * Reference implementations of CreationRef, FileRef and magic link parsing (PLAN.md §5.1, §5.2,
 * §6.2). Clients implement the same rules; contracts/vectors/*.json pins the behaviour and
 * `npm run check-contracts` runs these functions against them.
 *
 * Pure functions only: no database, no Node-only APIs beyond URL.
 */
import { CREATION_REF_PATTERN, FILE_ID_PATTERN } from "./common"

export const MCC_COLLECTIONS = ["Maps", "datapacks", "resourcepacks", "marketplace"] as const
export type MccCollection = typeof MCC_COLLECTIONS[number]

export type ParsedCreationRef =
    | { kind: "mcc", collection: MccCollection, id: string }
    | { kind: "ext", source: string, externalId: string }
    | { kind: "world", fingerprint: string }

const REF_RE = new RegExp(CREATION_REF_PATTERN)
const FILE_ID_RE = new RegExp(FILE_ID_PATTERN)

/** Parses a CreationRef, or returns null if it isn't one */
export function parseCreationRef(ref: unknown): ParsedCreationRef | null {
    if (typeof ref !== "string" || !REF_RE.test(ref)) return null
    const first = ref.indexOf(":")
    const kind = ref.slice(0, first)
    const rest = ref.slice(first + 1)
    if (kind === "mcc") {
        const [collection, id] = rest.split(":")
        return { kind, collection: collection as MccCollection, id }
    }
    if (kind === "ext") {
        const second = rest.indexOf(":")
        return { kind, source: rest.slice(0, second), externalId: rest.slice(second + 1) }
    }
    return { kind: "world", fingerprint: rest }
}

export function formatMccRef(collection: MccCollection, id: string) {
    return `mcc:${collection}:${id}`
}

export function isFileId(fileId: unknown): fileId is string {
    return typeof fileId === "string" && FILE_ID_RE.test(fileId)
}

/** Parses `<CreationRef>#<fileId>` */
export function parseFileRef(fileRef: unknown): { ref: string, fileId: string } | null {
    if (typeof fileRef !== "string") return null
    const hash = fileRef.lastIndexOf("#")
    if (hash < 0) return null
    const ref = fileRef.slice(0, hash)
    const fileId = fileRef.slice(hash + 1)
    if (!parseCreationRef(ref) || !isFileId(fileId)) return null
    return { ref, fileId }
}

/** Magic link versions this implementation understands */
export const MAGIC_LINK_VERSIONS = [1]

export type ParsedMagicLink =
    | { ok: true, action: "install", ref: string, fileId: string, v: number }
    | { ok: true, action: "signin", userCode: string }
    // update_required: a well-formed link this version doesn't understand: show "please update the app"
    | { ok: false, reason: "invalid" | "update_required" }

/**
 * Parses a `mccreations://` link (PLAN.md §6.2, §9.1).
 *   mccreations://install?ref=<CreationRef>&file=<fileId>&v=1
 *   mccreations://signin?userCode=ABCD-1234
 * Accepts an optional trailing slash after the action (some OSes add one) and percent-encoding.
 */
export function parseMagicLink(link: unknown): ParsedMagicLink {
    if (typeof link !== "string" || link.length > 2048) return { ok: false, reason: "invalid" }
    const match = /^mccreations:\/\/([a-z0-9-]+)\/?(?:\?([^#]*))?(?:#.*)?$/i.exec(link.trim())
    if (!match) return { ok: false, reason: "invalid" }
    const action = match[1].toLowerCase()
    let params: URLSearchParams
    try {
        params = new URLSearchParams(match[2] ?? "")
    } catch {
        return { ok: false, reason: "invalid" }
    }

    if (action === "install") {
        const v = params.get("v")
        if (v === null || !/^[0-9]{1,4}$/.test(v)) return { ok: false, reason: "invalid" }
        if (!MAGIC_LINK_VERSIONS.includes(Number(v))) return { ok: false, reason: "update_required" }
        const ref = params.get("ref")
        const fileId = params.get("file")
        if (!parseCreationRef(ref) || !isFileId(fileId)) return { ok: false, reason: "invalid" }
        return { ok: true, action, ref: ref!, fileId: fileId!, v: Number(v) }
    }
    if (action === "signin") {
        const userCode = normalizeUserCode(params.get("userCode"))
        if (!userCode) return { ok: false, reason: "invalid" }
        return { ok: true, action, userCode }
    }
    return { ok: false, reason: "update_required" }
}

/** Letters used in user codes: no vowels (no accidental words) and nothing easily misread */
export const USER_CODE_LETTERS = "BCDFGHJKLMNPQRSTVWXZ"

/** `abcd1234`, `ABCD 1234`, ` abcd-1234 ` → `ABCD-1234`; null if it can't be a user code */
export function normalizeUserCode(code: unknown): string | null {
    if (typeof code !== "string") return null
    const compact = code.toUpperCase().replace(/[\s-]/g, "")
    if (!new RegExp(`^[${USER_CODE_LETTERS}]{4}[0-9]{4}$`).test(compact)) return null
    return `${compact.slice(0, 4)}-${compact.slice(4)}`
}
