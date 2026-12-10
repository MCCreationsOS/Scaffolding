/**
 * Wakes open /clients/v1/devices/stream connections in this process when something changes for
 * their session (a new command, a revoke). Streams also re-check the database on every heartbeat,
 * so with several API instances a command reaches the device within one heartbeat.
 */
import { EventEmitter } from "events"

const hub = new EventEmitter()
hub.setMaxListeners(0)

export function notifySession(sid: string) {
    hub.emit(sid)
}

/** Resolves on the next notification for `sid`, after `timeoutMs`, or when `signal` aborts */
export function waitForSession(sid: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
        const done = () => {
            clearTimeout(timer)
            hub.off(sid, done)
            signal.removeEventListener("abort", done)
            resolve()
        }
        const timer = setTimeout(done, timeoutMs)
        hub.on(sid, done)
        signal.addEventListener("abort", done)
    })
}
