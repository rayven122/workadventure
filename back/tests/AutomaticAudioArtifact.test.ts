import { EgressStatus, type EgressInfo } from "livekit-server-sdk";
import { describe, expect, it } from "vitest";
import { audioTargetKey, readFinalAudioArtifact } from "../src/Model/AutomaticAudioArtifact";

const id = "12345678-1234-4123-8123-123456789abc";
function info(): EgressInfo {
    return { egressId: "e1", roomName: "room", status: EgressStatus.EGRESS_COMPLETE,
        request: { case: "roomComposite", value: { audioOnly: true } },
        fileResults: [{ filename: `quarantine/${id}.mp4`, size: 20n, startedAt: 1_800_000_000_000_000_000n, endedAt: 1_800_000_010_000_000_000n }] } as unknown as EgressInfo;
}
describe("completed audio artifact", () => {
    it("accepts only the exact completed audio egress and preserves timing", () => {
        expect(readFinalAudioArtifact(info(), "e1", "room", id)).toEqual({ sourceKey: `quarantine/${id}.mp4`, bytes: 20, startedAt: 1_800_000_000, endedAt: 1_800_000_010 });
        expect(audioTargetKey(id)).toMatch(/^audio\/[a-f0-9-]{36}\.m4a$/);
    });
    it("rejects failure, wrong room, unexpected file and invalid sizes", () => {
        const failed = info(); failed.status = EgressStatus.EGRESS_FAILED;
        expect(() => readFinalAudioArtifact(failed, "e1", "room", id)).toThrow();
        expect(() => readFinalAudioArtifact(info(), "e1", "other", id)).toThrow();
        const badFile = info(); badFile.fileResults[0].filename = "other.mp4";
        expect(() => readFinalAudioArtifact(badFile, "e1", "room", id)).toThrow();
        const empty = info(); empty.fileResults[0].size = 0n;
        expect(() => readFinalAudioArtifact(empty, "e1", "room", id)).toThrow();
    });
    it("accepts a video composite only when video is expected, and never an audio one in its place (OPS-275)", () => {
        const video = info();
        if (video.request.case === "roomComposite") video.request.value.audioOnly = false;
        expect(() => readFinalAudioArtifact(video, "e1", "room", id)).toThrow("audio_egress_not_complete");
        expect(readFinalAudioArtifact(video, "e1", "room", id, true).bytes).toBe(20);
        expect(() => readFinalAudioArtifact(info(), "e1", "room", id, true)).toThrow("audio_egress_not_complete");
    });
});
