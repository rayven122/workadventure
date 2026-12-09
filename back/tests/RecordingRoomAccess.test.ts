import { SpaceUser } from "@workadventure/messages";
import { describe, expect, it, vi } from "vitest";
import { RecordingRoomAccess } from "../src/Model/RecordingRoomAccess";

const user = (spaceUserId: string, uuid: string) => SpaceUser.fromPartial({ spaceUserId, uuid });

describe("RecordingRoomAccess", () => {
    it("creates distinct recording rooms and issues only for authenticated, approved identities", async () => {
        const participants = [{ spaceUserId: "a", uuid: "one" }];
        const room = new RecordingRoomAccess(participants);
        const other = new RecordingRoomAccess(participants);
        participants[0].uuid = "changed";
        expect(room.getRoomName()).not.toBe(other.getRoomName());
        const issue = vi.fn().mockResolvedValue("token");
        await expect(room.issueToken(user("a", "changed"), issue)).rejects.toThrow();
        await expect(room.issueToken(user("b", "one"), issue)).rejects.toThrow();
        await expect(room.issueToken(user("a", "one"), issue)).resolves.toBe("token");
        expect(issue).toHaveBeenCalledWith(room.getRoomName(), expect.objectContaining({ uuid: "one" }));
        await expect(room.issueToken(user("a", "one"), issue)).rejects.toThrow();
    });

    it("does not release an in-flight token after the room is closed", async () => {
        const room = new RecordingRoomAccess([{ spaceUserId: "a", uuid: "one" }]);
        let finish!: (token: string) => void;
        const pending = room.issueToken(user("a", "one"), () => new Promise((resolve) => { finish = resolve; }));
        room.close();
        finish("token");
        await expect(pending).rejects.toThrow();
    });

    it("rejects empty, duplicated, and unauthenticated snapshots", () => {
        expect(() => new RecordingRoomAccess([])).toThrow();
        expect(() => new RecordingRoomAccess([{ spaceUserId: "a", uuid: "" }])).toThrow();
        expect(() => new RecordingRoomAccess([{ spaceUserId: "a", uuid: "1" }, { spaceUserId: "a", uuid: "2" }])).toThrow();
    });

    it("accepts only the exact active server-issued participant identities", async () => {
        const room = new RecordingRoomAccess([{ spaceUserId: "a", uuid: "one" }, { spaceUserId: "b", uuid: "two" }]);
        const issue = vi.fn().mockResolvedValue("token");
        await room.issueToken(user("a", "one"), issue);
        await expect(room.confirmInitialParticipants(async () => [])).rejects.toThrow("not ready");
        await room.issueToken(user("b", "two"), issue);
        const list = [
            { identity: "a", metadata: JSON.stringify({ userId: "a", uuid: "one" }), active: true },
            { identity: "b", metadata: JSON.stringify({ userId: "b", uuid: "two" }), active: true },
        ];
        await expect(room.confirmInitialParticipants(async () => list)).resolves.toBeUndefined();
        await expect(room.confirmInitialParticipants(async () => list.slice(0, 1))).rejects.toThrow("differ");
        await expect(room.confirmInitialParticipants(async () => [list[0], { ...list[1], active: false }])).rejects.toThrow("differ");
        await expect(room.confirmInitialParticipants(async () => [list[0], { ...list[1], metadata: "{}" }])).rejects.toThrow("differ");
        await expect(room.confirmInitialParticipants(async () => [list[0], list[0]])).rejects.toThrow("differ");
    });

    it("rejects a snapshot if the room closes while LiveKit responds", async () => {
        const room = new RecordingRoomAccess([{ spaceUserId: "a", uuid: "one" }]);
        await room.issueToken(user("a", "one"), vi.fn().mockResolvedValue("token"));
        let finish!: (value: { identity: string; metadata: string; active: boolean }[]) => void;
        const pending = room.confirmInitialParticipants(() => new Promise((resolve) => { finish = resolve; }));
        room.close();
        finish([{ identity: "a", metadata: JSON.stringify({ userId: "a", uuid: "one" }), active: true }]);
        await expect(pending).rejects.toThrow("differ");
    });

    it("waits for a confirmed stop before room deletion and stays closed on failure", async () => {
        const room = new RecordingRoomAccess([{ spaceUserId: "a", uuid: "one" }]);
        const destroy = vi.fn().mockResolvedValue(undefined);
        const stop = vi.fn().mockRejectedValueOnce(new Error("not confirmed")).mockResolvedValueOnce(undefined);
        await expect(room.shutdown(stop, destroy)).rejects.toThrow("not confirmed");
        expect(destroy).not.toHaveBeenCalled();
        await expect(room.issueToken(user("a", "one"), vi.fn())).rejects.toThrow();
        await room.shutdown(stop, destroy);
        expect(destroy).toHaveBeenCalledOnce();
        expect(destroy).toHaveBeenCalledWith(room.getRoomName());
        await room.shutdown(stop, destroy);
        expect(destroy).toHaveBeenCalledOnce();
    });
});
