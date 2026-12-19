import { LiveCaptionCapacity } from "./LiveCaptionCapacity";
import { readLiveCaptionConfig } from "./LiveCaptionConfig";
import type { LiveCaptionDependencies } from "./LiveCaptionController";
import { HttpLiveCaptionGateway } from "./LiveCaptionGateway";

let runtime: LiveCaptionDependencies | undefined;

/** One configuration, gateway client and capacity for the whole back process. */
export function liveCaptionDependencies(): LiveCaptionDependencies {
    if (runtime) return runtime;
    const config = readLiveCaptionConfig(process.env);
    if (!config.enabled) {
        // Setting names only, never values.
        if (process.env.RAYVEN_LIVE_CAPTION_ENABLED === "true")
            console.error(`live_caption config_missing ${config.missing.join(",")}`);
        runtime = { config, gateway: undefined, capacity: undefined };
        return runtime;
    }
    runtime = {
        config,
        gateway: new HttpLiveCaptionGateway(config.config),
        capacity: new LiveCaptionCapacity(config.config.limits.maxSessions, config.config.limits.maxInflight),
    };
    return runtime;
}
