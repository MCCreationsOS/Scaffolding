import { FastifyReply } from "fastify"
import { ErrorCode } from "../contracts/common"

/** Sends `{error, code}` (PLAN.md §6, §10.3) */
export function sendError(res: FastifyReply, status: number, code: ErrorCode, message: string, headers: Record<string, string | number> = {}) {
    for (const [name, value] of Object.entries(headers)) res.header(name, value)
    return res.status(status).send({ error: message, code })
}

/** Thrown inside route handlers to end the request with a client error */
export class ClientHttpError extends Error {
    constructor(public status: number, public code: ErrorCode, message: string, public headers: Record<string, string | number> = {}) {
        super(message)
    }
}
