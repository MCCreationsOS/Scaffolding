/**
 * The X-MCC-Client header (PLAN.md §10.1), e.g.
 *   mod/1.4.0 (fabric 0.16.9; mc 1.21.4; java 21)
 *   desktop/0.3.0 (windows 11)
 */
import { ClientKind } from "../contracts/common"

export interface ClientInfo {
    client: ClientKind
    version: string
    /** `mc` from the details, when sent */
    gameVersion?: string
    /** Every `name value` detail, e.g. {fabric: "0.16.9", mc: "1.21.4", java: "21"} */
    details: Record<string, string>
    raw: string
}

export function parseClientHeader(header: unknown): ClientInfo | undefined {
    if (typeof header !== "string" || header.length > 256) return undefined
    const match = /^(mod|desktop)\/([0-9A-Za-z.+-]{1,32})(?:\s+\(([^()]*)\))?\s*$/.exec(header.trim())
    if (!match) return undefined
    const details: Record<string, string> = {}
    for (const part of (match[3] ?? "").split(";")) {
        const [name, ...rest] = part.trim().split(/\s+/)
        if (name) details[name.toLowerCase()] = rest.join(" ")
    }
    return { client: match[1] as ClientKind, version: match[2], gameVersion: details.mc || undefined, details, raw: header }
}

/** Compares dotted numeric versions (pre-release suffixes are ignored): -1, 0 or 1 */
export function compareVersions(a: string, b: string) {
    const parts = (v: string) => v.split(/[-+]/)[0].split(".").map(n => parseInt(n, 10) || 0)
    const pa = parts(a), pb = parts(b)
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
        if (diff !== 0) return diff < 0 ? -1 : 1
    }
    return 0
}
