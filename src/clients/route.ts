/**
 * Registers a /clients/v1 or /ingame/v1 route from its contract spec (src/contracts/routes.ts):
 * request validation from the spec's schemas, auth from `spec.auth`, and errors as `{error, code}`.
 */
import { Static, TSchema } from "@sinclair/typebox"
import { FastifyReply, FastifyRequest } from "fastify"
import { Router } from "../routes/router"
import { processAuthorizationHeader } from "../auth/user"
import { RouteSpec } from "../contracts/routes"
import { plainSchema } from "../contracts/openapi"
import { Scope } from "../contracts/common"
import { UserType } from "../schemas/user"
import { ClientHttpError, sendError } from "./errors"
import { authenticateClient, ClientAuth } from "./sessions"

type Part<S, K extends string> = S extends { [P in K]: infer T extends TSchema } ? Static<T> : undefined

export type RouteRequest<S extends RouteSpec> = FastifyRequest<{
    Body: Part<S, "body">
    Querystring: Part<S, "querystring">
    Params: Part<S, "params">
}>

export interface RouteContext {
    /** Set for `client` routes, and for `optional-client` routes when a client token was sent */
    client?: ClientAuth
    /** Set for `website` routes */
    user?: UserType
}

/** Whether an optional client sign-in has every scope listed */
export function hasScopes(ctx: RouteContext, scopes: Scope[]) {
    return !!ctx.client && scopes.every(s => ctx.client!.session.scopes.includes(s) && ctx.client!.claims.scopes.includes(s))
}

type Handler<S extends RouteSpec> = (req: RouteRequest<S>, res: FastifyReply, ctx: RouteContext) =>
    Promise<Part<S, "response"> | FastifyReply | void>

async function authenticate(spec: RouteSpec, req: FastifyRequest): Promise<RouteContext> {
    const authorization = req.headers.authorization
    switch (spec.auth) {
        case "none":
            return {}
        case "client":
            return { client: await authenticateClient(authorization, spec.scopes ?? [], spec.clients) }
        case "optional-client":
            // Only client tokens count here; a website JWT is treated as signed out
            if (!authorization?.startsWith("Client ")) return {}
            return { client: await authenticateClient(authorization, [], spec.clients) }
        case "website": {
            if (authorization?.startsWith("Client ")) throw new ClientHttpError(403, "forbidden", "Sign in on the website to do this")
            const user = authorization ? await processAuthorizationHeader(authorization).catch(() => undefined) : undefined
            if (!user) throw new ClientHttpError(401, "unauthorized", "Sign in to do this")
            return { user }
        }
    }
}

export function defineRoute<S extends RouteSpec>(spec: S, handler: Handler<S>) {
    const schema: Record<string, unknown> = {}
    if (spec.body) schema.body = plainSchema(spec.body)
    if (spec.querystring) schema.querystring = plainSchema(spec.querystring)
    if (spec.params) schema.params = plainSchema(spec.params)

    Router.app.route({
        method: spec.method,
        url: spec.path,
        schema,
        attachValidation: true,
        config: { idempotent: !!spec.idempotent },
        handler: async (req: FastifyRequest, res: FastifyReply) => {
            try {
                if (req.validationError) {
                    return sendError(res, 400, "validation", req.validationError.message)
                }
                const ctx = await authenticate(spec, req)
                const result = await handler(req as RouteRequest<S>, res, ctx)
                if (res.sent || result === res) return res
                return res.status(200).send(result)
            } catch (e) {
                if (e instanceof ClientHttpError) return sendError(res, e.status, e.code, e.message, e.headers)
                req.log.error(e, `Error in ${spec.method} ${spec.path}`)
                return sendError(res, 500, "internal", "Something went wrong")
            }
        },
    })
}
