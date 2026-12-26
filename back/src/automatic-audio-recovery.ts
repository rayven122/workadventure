import { EgressClient, RoomServiceClient } from "livekit-server-sdk";
import { AutomaticAudioRecovery } from "./Model/AutomaticAudioRecovery";
import { ledgerFetch } from "./Model/LedgerSenderToken";

/** Explicit one-shot recovery worker. It is never started by the web server. */
async function main(): Promise<number> {
    if (process.env.RAYVEN_AUTO_AUDIO_RECOVERY_ENABLED !== "true") return 0;
    const host = process.env.LIVEKIT_HOST;
    const livekitKey = process.env.LIVEKIT_API_KEY;
    const livekitSecret = process.env.LIVEKIT_API_SECRET;
    const origin = process.env.RAYVEN_AUTO_AUDIO_JOURNAL_URL;
    const recoveryKey = process.env.RAYVEN_AUTO_AUDIO_RECOVERY_KEY;
    const clientId = process.env.MEETINGS_CF_ACCESS_CLIENT_ID;
    const clientSecret = process.env.MEETINGS_CF_ACCESS_CLIENT_SECRET;
    if (
        !host ||
        !livekitKey ||
        !livekitSecret ||
        !origin ||
        !recoveryKey ||
        !clientId ||
        !clientSecret ||
        recoveryKey === process.env.RAYVEN_AUTO_AUDIO_JOURNAL_KEY
    )
        throw new Error("audio_recovery_config_invalid");
    const livekit = new URL(host);
    if (
        !["https:", "http:"].includes(livekit.protocol) ||
        livekit.username ||
        livekit.password ||
        livekit.search ||
        livekit.hash
    ) {
        throw new Error("audio_recovery_config_invalid");
    }
    const runner = new AutomaticAudioRecovery(
        origin,
        recoveryKey,
        new EgressClient(host, livekitKey, livekitSecret),
        new RoomServiceClient(host, livekitKey, livekitSecret),
        ledgerFetch,
        undefined,
        undefined,
        { clientId, clientSecret },
    );
    // OPS-791: counts only, without claiming or stopping anything.
    if (process.env.RAYVEN_AUTO_AUDIO_RECOVERY_DRY_RUN === "true") {
        console.log(JSON.stringify({ event: "automatic_audio_recovery_dry_run", ...(await runner.classify()) }));
        return 0;
    }
    const result = await runner.run();
    // Counts only; do not log room, account, recording IDs, or JWTs.
    console.log(JSON.stringify({ event: "automatic_audio_recovery", ...result }));
    return result.unresolved > 0 ? 1 : 0;
}

main().then(
    (code) => {
        process.exitCode = code;
    },
    () => {
        console.error("automatic_audio_recovery_failed");
        process.exitCode = 1;
    },
);
