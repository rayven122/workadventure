import { createHash } from "node:crypto";
import { EgressStatus, type EgressInfo } from "livekit-server-sdk";

export type FinalAudioArtifact = { sourceKey: string; bytes: number; startedAt: number; endedAt: number };

/** Only exact, completed audio Egress (or, with video, a camera/screen room composite)
 * may produce a quarantine artifact.
 * This does not certify participant completeness or authorize publication. */
export function readFinalAudioArtifact(
    info: EgressInfo,
    egressId: string,
    roomName: string,
    recordingId: string,
    /** false: audio only. true: the camera composite with audio. "screen": OPS-275 screen share only. */
    video: boolean | "screen" = false,
): FinalAudioArtifact {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(recordingId))
        throw new Error("audio_recording_identity_invalid");
    if (
        info.egressId !== egressId ||
        info.roomName !== roomName ||
        info.status !== EgressStatus.EGRESS_COMPLETE ||
        info.request.case !== "roomComposite" ||
        info.request.value.audioOnly !== !video ||
        Boolean(info.request.value.videoOnly) !== (video === "screen") ||
        info.fileResults.length !== 1
    ) {
        throw new Error("audio_egress_not_complete");
    }
    const file = info.fileResults[0];
    const names =
        video === "screen"
            ? [`quarantine/${recordingId}-screen.mp4`]
            : [`quarantine/${recordingId}.mp4`, `quarantine/${recordingId}.m4a`];
    if (!file || !names.includes(file.filename)) throw new Error("audio_egress_file_invalid");
    const bytes = Number(file.size);
    const startedAt = Number(file.startedAt / 1_000_000_000n);
    const endedAt = Number(file.endedAt / 1_000_000_000n);
    if (
        !Number.isSafeInteger(bytes) ||
        bytes <= 0 ||
        !Number.isSafeInteger(startedAt) ||
        !Number.isSafeInteger(endedAt) ||
        startedAt <= 0 ||
        endedAt <= startedAt
    ) {
        throw new Error("audio_egress_file_invalid");
    }
    return { sourceKey: file.filename, bytes, startedAt, endedAt };
}

/** Match the ledger's stableId("workadventure-recording", recordingId). */
export function audioTargetKey(recordingId: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(recordingId))
        throw new Error("audio_recording_identity_invalid");
    const hex = createHash("sha256").update(`workadventure-recording\0${recordingId}`).digest("hex").slice(0, 32);
    return `audio/${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}.m4a`;
}

/** Stable, private media locations shared with the meetings ledger receipt v3. */
export function mediaTargetKey(recordingId: string, kind: "video" | "screen"): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(recordingId))
        throw new Error("audio_recording_identity_invalid");
    const hex = createHash("sha256").update(`workadventure-recording\0${recordingId}`).digest("hex").slice(0, 32);
    return `${kind}/${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}.mp4`;
}
