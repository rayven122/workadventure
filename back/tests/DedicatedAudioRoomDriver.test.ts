import { afterEach, describe, expect, it, vi } from "vitest";
import { SpaceUser } from "@workadventure/messages";
import { DedicatedAudioRoomDriver } from "../src/Model/DedicatedAudioRoomDriver";
import type { ICommunicationSpace } from "../src/Model/Interfaces/ICommunicationSpace";
import type { LiveKitService } from "../src/Model/Services/LivekitService";
import { getLivekitRoomName } from "../src/Model/Services/LivekitService";

const recordingId = "12345678-1234-4123-8123-123456789abc";
const members = [{ spaceUserId: "one", subject: "user:one" }, { spaceUserId: "two", subject: "user:two" }];
function setup() {
    const livekit = {
        createRoom: vi.fn().mockResolvedValue(undefined),
        generateRecordingRoomToken: vi.fn().mockResolvedValue("token"),
        getLivekitFrontendUrl: vi.fn().mockReturnValue("wss://livekit.invalid"),
        confirmRecordingRoomParticipants: vi.fn().mockResolvedValue(undefined),
        startRecording: vi.fn().mockImplementation(async (room: string) => ({ egressId: "egress-1", roomName: getLivekitRoomName(room) })),
        stopRecording: vi.fn().mockResolvedValue(undefined),
        confirmRecordingStopped: vi.fn().mockResolvedValue(true),
        getFinalAudioArtifact: vi.fn().mockResolvedValue({ sourceKey: `quarantine/${recordingId}.mp4`, bytes: 5, startedAt: 10, endedAt: 15 }),
        deleteRecordingRoomAndConfirm: vi.fn().mockResolvedValue(undefined),
    };
    const space = { getSpaceName: () => "bubble", dispatchPrivateEvent: vi.fn() };
    const resolve = vi.fn((id: string, subject: string) => members.some((member) => member.spaceUserId === id && member.subject === subject)
        ? SpaceUser.fromPartial({ spaceUserId: id, uuid: id }) : undefined);
    const journal = { room: vi.fn().mockResolvedValue(undefined), started: vi.fn().mockResolvedValue(undefined) };
    const transfer = vi.fn().mockResolvedValue({ sha256: "a".repeat(64), key: "audio/private.m4a", bytes: 5 });
    const driver = new DedicatedAudioRoomDriver(space as unknown as ICommunicationSpace, livekit as unknown as LiveKitService, resolve, async () => undefined, transfer);
    return { driver, livekit, space, resolve, transfer, journal };
}
describe("dedicated audio room", () => {
    afterEach(() => vi.unstubAllEnvs());
    it("invites verified members, verifies the room, uses the journal ID, and stops before deleting", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        const f = setup();
        await f.driver.start(members, recordingId, f.journal);
        expect(f.space.dispatchPrivateEvent).toHaveBeenCalledTimes(2);
        expect(f.space.dispatchPrivateEvent.mock.calls[0][0].spaceEvent.event).toEqual({
            $case: "automaticAudioInvitationMessage",
            automaticAudioInvitationMessage: { recordingId, token: "token", serverUrl: "wss://livekit.invalid" },
        });
        expect(f.journal.room.mock.invocationCallOrder[0]).toBeLessThan(f.livekit.createRoom.mock.invocationCallOrder[0]);
        expect(f.journal.started).toHaveBeenCalledOnce();
        expect(f.livekit.confirmRecordingRoomParticipants).toHaveBeenCalledOnce();
        expect(f.livekit.startRecording.mock.calls[0][3]).toBe(recordingId);
        await f.driver.stop({ quarantine: true });
        expect(f.space.dispatchPrivateEvent.mock.calls[2][0].spaceEvent.event).toEqual({
            $case: "automaticAudioDisconnectMessage", automaticAudioDisconnectMessage: { recordingId },
        });
        expect(f.livekit.stopRecording).toHaveBeenCalledWith("egress-1");
        expect(f.livekit.confirmRecordingStopped).toHaveBeenCalledOnce();
        expect(f.driver.getFinalArtifact()?.sourceKey).toBe(`quarantine/${recordingId}.mp4`);
        expect(f.transfer).toHaveBeenCalledOnce();
        expect(f.driver.getTransferred()?.bytes).toBe(5);
        expect(f.livekit.stopRecording.mock.invocationCallOrder[0]).toBeLessThan(f.livekit.deleteRecordingRoomAndConfirm.mock.invocationCallOrder[0]);
    });
    it("records the camera/screen composite and keeps its private video object when video is enabled (OPS-275)", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        vi.stubEnv("RAYVEN_AUTO_MEDIA_VIDEO", "true");
        const f = setup();
        const video = { sha256: "b".repeat(64), key: "video/private.mp4", bytes: 50 };
        f.transfer.mockResolvedValue({ sha256: "a".repeat(64), key: "audio/private.m4a", bytes: 5, video });
        await f.driver.start(members, recordingId, f.journal);
        expect(f.livekit.startRecording.mock.calls[0].slice(4)).toEqual(["grid", false, true]);
        await f.driver.stop({ quarantine: true });
        expect(f.livekit.getFinalAudioArtifact.mock.calls[0][3]).toBe(true);
        expect(f.driver.getTransferred()).toEqual({ sha256: "a".repeat(64), key: "audio/private.m4a", bytes: 5 });
        expect(f.driver.getTransferredVideo()).toEqual(video);
    });
    it("fails closed when a video recording produced no video object (OPS-275)", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        vi.stubEnv("RAYVEN_AUTO_MEDIA_VIDEO", "true");
        const f = setup();
        await f.driver.start(members, recordingId, f.journal);
        await expect(f.driver.stop({ quarantine: true })).rejects.toThrow("video_transfer_unavailable");
        expect(f.driver.getTransferred()).toBeUndefined();
    });
    it("never starts when a member cannot be resolved or participants do not join", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        const f = setup();
        f.livekit.confirmRecordingRoomParticipants.mockRejectedValue(new Error("different"));
        await expect(f.driver.start(members, recordingId, f.journal)).rejects.toThrow("audio_room_membership_unverified");
        expect(f.space.dispatchPrivateEvent.mock.calls.slice(-2).every((call) =>
            call[0].spaceEvent.event.$case === "automaticAudioDisconnectMessage")).toBe(true);
        expect(f.livekit.startRecording).not.toHaveBeenCalled();
        expect(f.livekit.deleteRecordingRoomAndConfirm).toHaveBeenCalledOnce();
    });
    it("detects a participant identity changing after recording starts", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        const f = setup();
        await f.driver.start(members, recordingId, f.journal);
        await expect(f.driver.verifyRunning()).resolves.toBeUndefined();
        f.resolve.mockImplementationOnce(() => SpaceUser.fromPartial({ spaceUserId: "one", uuid: "changed" }));
        await expect(f.driver.verifyRunning()).rejects.toThrow("audio_membership_unverified");
        await f.driver.stop({ quarantine: true });
    });
    it("keeps the room quarantined when Egress startup outcome is unknown", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        const f = setup();
        f.livekit.startRecording.mockRejectedValue(new Error("timeout"));
        await expect(f.driver.start(members, recordingId, f.journal)).rejects.toThrow("timeout");
        expect(f.livekit.deleteRecordingRoomAndConfirm).not.toHaveBeenCalled();
        await expect(f.driver.start(members, recordingId, f.journal)).rejects.toThrow("audio_room_unresolved");
    });
    it("keeps a mismatched Egress quarantined and does not reuse the room", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        const f = setup();
        f.livekit.startRecording.mockResolvedValue({ egressId: "egress-1", roomName: "other" });
        await expect(f.driver.start(members, recordingId, f.journal)).rejects.toThrow("audio_egress_room_mismatch");
        expect(f.driver.getEgressId()).toBe("egress-1");
        expect(f.livekit.stopRecording).toHaveBeenCalledWith("egress-1");
        expect(f.livekit.deleteRecordingRoomAndConfirm).not.toHaveBeenCalled();
    });
    it("stops a known Egress and quarantines the room if started acknowledgement fails", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        const f = setup();
        f.journal.started.mockRejectedValue(new Error("ack_timeout"));
        await expect(f.driver.start(members, recordingId, f.journal)).rejects.toThrow("ack_timeout");
        expect(f.livekit.stopRecording).toHaveBeenCalledWith("egress-1");
        expect(f.livekit.deleteRecordingRoomAndConfirm).not.toHaveBeenCalled();
    });
    it("does not create a room or start Egress if the room journal is ambiguous", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        const f = setup();
        f.journal.room.mockRejectedValue(new Error("ack_timeout"));
        await expect(f.driver.start(members, recordingId, f.journal)).rejects.toThrow("ack_timeout");
        expect(f.livekit.createRoom).not.toHaveBeenCalled();
        expect(f.livekit.startRecording).not.toHaveBeenCalled();
    });
    it("does not delete the room without confirmed Egress termination", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        const f = setup();
        f.livekit.confirmRecordingStopped.mockResolvedValue(false);
        await f.driver.start(members, recordingId, f.journal);
        await expect(f.driver.stop({ quarantine: true })).rejects.toThrow("audio_egress_stop_unconfirmed");
        expect(f.livekit.deleteRecordingRoomAndConfirm).not.toHaveBeenCalled();
    });
});
