/**
 * A small in-memory fixed-window rate limiter. It is per process: with several API instances each
 * enforces its own limit, which is acceptable for abuse protection on these routes.
 */
import { ClientHttpError } from "./errors"

const windows = new Map<string, { count: number, resetAt: number }>()

setInterval(() => {
    const now = Date.now()
    for (const [key, window] of windows) if (window.resetAt <= now) windows.delete(key)
}, 60_000).unref()

/** Counts one hit on `key`; throws a 429 `rate_limited` error once `limit` is passed within `windowMs` */
export function rateLimit(key: string, limit: number, windowMs: number) {
    const now = Date.now()
    let window = windows.get(key)
    if (!window || window.resetAt <= now) {
        window = { count: 0, resetAt: now + windowMs }
        windows.set(key, window)
    }
    window.count++
    if (window.count > limit) {
        const retryAfter = Math.max(1, Math.ceil((window.resetAt - now) / 1000))
        throw new ClientHttpError(429, "rate_limited", "Too many requests, try again later", { "Retry-After": retryAfter })
    }
}
