import { IngameConfig } from "../contracts/ingame"
import { env } from "../env"

/**
 * GET /ingame/v1/config (PLAN.md §10.2). Features are only switched on here once the API serves
 * them: clients hide anything that's off.
 */
export function ingameConfig(): IngameConfig {
    return {
        minClientVersion: {
            mod: process.env.MIN_MOD_VERSION || "1.0.0",
            desktop: process.env.MIN_DESKTOP_VERSION || "0.1.0",
        },
        // Timing (phase 3) and identification (phase 2) aren't served yet
        signalProtocols: [],
        minGameVersion: { basic: "1.5", storageFeatures: "1.15" },
        fingerprintAlgorithms: [],
        features: {
            install: true,
            inWorldComments: false,
            externalSources: [],
            devicesStream: true,
        },
        limits: { commentLength: 500, commentsPerHour: 20 },
        links: { verification: `${env.FRONTEND_URL}/{locale}/link` },
    }
}
