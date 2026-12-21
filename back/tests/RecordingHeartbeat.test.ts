import { describe, expect, it, vi } from "vitest";
import { SpaceUser } from "@workadventure/messages";
import { ParticipantInfo_Kind, ParticipantInfo_State } from "@livekit/protocol";
import { LiveKitService } from "../src/Model/Services/LivekitService";
import { RecordingRoomAccess } from "../src/Model/RecordingRoomAccess";
import { AutomaticAudioLifecycle } from "../src/Model/AutomaticAudioLifecycle";

describe("recording heartbeat and teardown", () => {
    it("discards queued exits on teardown without hiding a failed final stop", async () => {
        const driver = { start: vi.fn(), stop: vi.fn().mockRejectedValue(new Error("stop failed")) };
        const lifecycle = new AutomaticAudioLifecycle(driver);
        await lifecycle.reconcile([
            { spaceUserId: "one", subject: "a", email: "one@example.test" },
            { spaceUserId: "two", subject: "b", email: "two@example.test" },
        ]);
        const queued = lifecycle.reconcile([]);
        await expect(lifecycle.close()).rejects.toThrow("stop failed");
        await expect(queued).resolves.toBeUndefined();
        expect(driver.stop).toHaveBeenCalledOnce();
    });
    it("excludes only this recording’s receive-only Egress participants during heartbeats", async () => {
        const users = ["one", "two"].map((id) => SpaceUser.fromPartial({ spaceUserId: id, uuid: id }));
        const access = new RecordingRoomAccess(users);
        await Promise.all(users.map((user) => access.issueToken(user, () => Promise.resolve("token"))));
        const publishers = users.map(({ spaceUserId, uuid }) => ({
            identity: spaceUserId,
            metadata: JSON.stringify({ userId: spaceUserId, uuid }),
            state: ParticipantInfo_State.ACTIVE,
        }));
        const camera = {
            identity: "camera",
            kind: ParticipantInfo_Kind.EGRESS,
            tracks: [],
            permission: { canPublish: false },
        };
        const screen = { ...camera, identity: "screen" };
        const listParticipants = vi.fn().mockResolvedValue([...publishers, camera, screen]);
        const rooms = { listParticipants, listRooms: vi.fn(), deleteRoom: vi.fn() };
        const service = new LiveKitService(
            "http://livekit.local",
            "key",
            "secret",
            "ws://livekit.local",
            "https://play.local",
            () => rooms as never,
        );
        const verify = () => service.confirmRecordingRoomParticipants(access, ["camera", "screen"]);
        await expect(service.confirmRecordingRoomParticipants(access)).rejects.toThrow();
        await expect(verify()).resolves.toEqual(new Set(["one", "two"]));
        const failures = [
            { identity: "other" },
            { kind: ParticipantInfo_Kind.STANDARD },
            { permission: { canPublish: true } },
            { permission: undefined },
            { tracks: [{}] },
        ].map((invalid) => {
            listParticipants.mockResolvedValueOnce([...publishers, { ...camera, ...invalid }]);
            return expect(verify()).rejects.toThrow("Recording room participants differ");
        });
        await Promise.all(failures);
    });
});
