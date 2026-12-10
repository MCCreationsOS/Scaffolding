/**
 * Builds the OpenAPI 3.1 document for /clients/v1 and /ingame/v1 from the route specs
 */
import { TSchema } from "@sinclair/typebox"
import { ROUTES, RouteSpec } from "./routes"
import { TClientError } from "./common"

/** A plain JSON copy of a TypeBox schema: drops TypeBox's symbol keys and nested $ids */
export function plainSchema(schema: TSchema): Record<string, any> {
    return JSON.parse(JSON.stringify(schema), (key, value) => key === "$id" ? undefined : value)
}

function toOpenApiPath(path: string) {
    return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}")
}

function parameters(spec: RouteSpec) {
    const out: any[] = []
    for (const [where, schema] of [["path", spec.params], ["query", spec.querystring]] as const) {
        if (!schema) continue
        const plain = plainSchema(schema)
        for (const [name, prop] of Object.entries<any>(plain.properties ?? {})) {
            out.push({
                name, in: where,
                required: where === "path" || (plain.required ?? []).includes(name),
                description: prop.description,
                schema: { ...prop, description: undefined },
            })
        }
    }
    return out
}

function operation(spec: RouteSpec) {
    const op: any = {
        summary: spec.summary,
        description: [
            spec.description,
            spec.auth === "client" || spec.auth === "optional-client"
                ? `Auth: ${spec.auth === "optional-client" ? "optional " : ""}client token${spec.scopes?.length ? ` with scope(s) ${spec.scopes.join(", ")}` : ""}${spec.clients ? ` (${spec.clients.join("/")} only)` : ""}.`
                : spec.auth === "website" ? "Auth: website session (raw JWT). Client tokens are refused." : undefined,
            spec.idempotent ? "Accepts an `Idempotency-Key` header; a replay returns the original response." : undefined,
        ].filter(Boolean).join("\n\n") || undefined,
        tags: [spec.tag],
        operationId: `${spec.method.toLowerCase()}${toOpenApiPath(spec.path).replace(/[^A-Za-z0-9]+(.)?/g, (_, c) => c ? c.toUpperCase() : "")}`,
        parameters: [
            ...parameters(spec),
            { name: "X-MCC-Client", in: "header", required: false, schema: { type: "string" }, description: "e.g. `mod/1.4.0 (fabric 0.16.9; mc 1.21.4; java 21)` (PLAN.md §10.1)" },
            ...(spec.idempotent ? [{ name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", maxLength: 128 } }] : []),
        ],
        responses: {
            200: {
                description: spec.stream ? "An SSE stream; the schema describes `command` events' data" : "OK",
                content: { [spec.stream ? "text/event-stream" : "application/json"]: { schema: plainSchema(spec.response) } },
            },
            default: { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/ClientError" } } } },
        },
    }
    if (spec.body) op.requestBody = { required: true, content: { "application/json": { schema: plainSchema(spec.body) } } }
    if (spec.auth === "client") op.security = [{ client: [] }]
    if (spec.auth === "optional-client") op.security = [{}, { client: [] }]
    if (spec.auth === "website") op.security = [{ website: [] }]
    return op
}

let cached: Record<string, unknown> | undefined

export function buildOpenApi(): Record<string, unknown> {
    if (cached) return cached
    const paths: Record<string, any> = {}
    for (const spec of ROUTES) {
        const path = toOpenApiPath(spec.path)
        paths[path] ??= {}
        paths[path][spec.method.toLowerCase()] = operation(spec)
    }
    cached = {
        openapi: "3.1.0",
        info: {
            title: "MCCreations client API",
            version: "1.0.0",
            description: "Routes used by the MCCreations mod and desktop app. See PLAN.md in the API repository.",
        },
        servers: [{ url: "https://api2.mccreations.net" }],
        components: {
            securitySchemes: {
                client: { type: "apiKey", in: "header", name: "Authorization", description: "`Client <accessToken>`" },
                website: { type: "apiKey", in: "header", name: "Authorization", description: "The website's raw JWT" },
            },
            schemas: { ClientError: plainSchema(TClientError) },
        },
        paths,
    }
    return cached
}
