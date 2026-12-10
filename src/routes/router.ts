import Fastify from "fastify";
import fastifyMultipart from "@fastify/multipart";
import fastifySSE from "fastify-sse-v2";
import autoload from "@fastify/autoload"
import cors from "@fastify/cors"
import path from "path"
import { registerClientHooks } from "../clients/hooks"
export class Router {
    static app = Fastify({
        logger: true,
        trustProxy: true  // Trust the proxy
    })

    static async initialize() {

        this.app.register(fastifyMultipart, {
            limits: {
                fileSize: 30 * 1024 * 1024,
            }
        })
        this.app.register(fastifySSE)
        // X-MCC-Client and Idempotency-Key handling for /clients/v1 and /ingame/v1 (PLAN.md §10)
        registerClientHooks(this.app)

        // // Automatically load all routes in the v2 folder
        this.app.register(autoload, {
            dir: path.join(__dirname, "v2"),
            // matchFilter: (path) => path.endsWith("creations.ts"),
            logLevel: "debug"
        })

        // this.app.register(cors, {
        //     origin: "*",
        //     methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        //     allowedHeaders: ["Content-Type", "Authorization", "X-MCC-Client", "Idempotency-Key"],
        //     credentials: true,
        // })

        await this.app.ready()
        this.app.listen({port: 8080, host: "::"}, () => {
            console.log("Server is running on port 8080")
        })
    }
}
