import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpaceSocket } from "../src/SpaceManager";
import { SpacesWatcher } from "../src/Model/SpacesWatcher";

const handlers = vi.hoisted(() => ({
    handleJoinSpaceMessage: vi.fn(), handleSpaceQueryMessage: vi.fn(), handleUnwatchAllSpaces: vi.fn(),
    handleSyncSpaceUsersMessage: vi.fn(),
}));
vi.mock("../src/Services/SocketManager", () => ({ socketManager: handlers }));
import { spaceManager } from "../src/SpaceManager";

const generation = "f438179d-97b5-4f07-95f0-01f8c2903478";
const cursor = (sequence: number) => ({ spaceName: "room", generation, sequence });
const flush = () => new Promise((resolve) => setImmediate(resolve));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("membership transport ordering", () => {
    it("keeps a membership message flowing when shadow input is invalid", async () => {
        vi.stubEnv("RAYVEN_RECORDING_EVIDENCE_SHADOW", "true");
        handlers.handleJoinSpaceMessage.mockClear();
        const call = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
        const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            spaceManager.watchSpace(call as unknown as SpaceSocket);
            call.emit("data", {
                message: { $case: "joinSpaceMessage", joinSpaceMessage: { spaceName: "room" } },
            });
            await flush();
            expect(handlers.handleJoinSpaceMessage).toHaveBeenCalledOnce();
            expect(quiet).toHaveBeenCalledWith("recording_membership_shadow_invalid");
        } finally {
            call.emit("end");
            quiet.mockRestore();
        }
    });

    it("keeps normal membership traffic after the evidence queue fails", async () => {
        vi.stubEnv("RAYVEN_RECORDING_EVIDENCE_SHADOW", "true");
        handlers.handleSyncSpaceUsersMessage.mockClear();
        handlers.handleSpaceQueryMessage.mockResolvedValueOnce(false);
        const call = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
        const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            spaceManager.watchSpace(call as unknown as SpaceSocket);
            call.emit("data", { recordingMembershipCursor: cursor(0), message: { $case: "joinSpaceMessage", joinSpaceMessage: { spaceName: "room" } } });
            call.emit("data", { recordingMembershipCursor: cursor(1), message: { $case: "spaceQueryMessage", spaceQueryMessage: { spaceName: "room", query: { $case: "addSpaceUserQuery", addSpaceUserQuery: {} } } } });
            await flush();
            call.emit("data", { recordingMembershipCursor: cursor(2), message: { $case: "syncSpaceUsersMessage", syncSpaceUsersMessage: { spaceName: "room", users: [] } } });
            await flush();
            expect(handlers.handleSyncSpaceUsersMessage).toHaveBeenCalledOnce();
        } finally { call.emit("end"); quiet.mockRestore(); }
    });
    it("processes a barrier after a pending membership query", async () => {
        vi.stubEnv("RAYVEN_RECORDING_EVIDENCE_SHADOW", "true");
        let finish!: (value: boolean) => void;
        handlers.handleSpaceQueryMessage.mockReturnValueOnce(new Promise<boolean>((resolve) => { finish = resolve; }));
        const call = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
        const accept = vi.spyOn(SpacesWatcher.prototype, "acceptShadowBarrier");
        spaceManager.watchSpace(call as unknown as SpaceSocket);
        call.emit("data", { recordingMembershipCursor: cursor(0), message: { $case: "joinSpaceMessage", joinSpaceMessage: { spaceName: "room" } } });
        call.emit("data", { recordingMembershipCursor: cursor(1), message: { $case: "spaceQueryMessage", spaceQueryMessage: { spaceName: "room", query: { $case: "addSpaceUserQuery", addSpaceUserQuery: {} } } } });
        call.emit("data", { recordingMembershipCursor: cursor(2), message: { $case: "recordingEvidenceBarrier", recordingEvidenceBarrier: { spaceName: "room", barrierId: "barrier" } } });
        await flush();
        expect(accept).not.toHaveBeenCalled();
        finish(true);
        await flush();
        expect(accept).toHaveBeenCalledWith("room", "barrier", true);
        call.emit("end");
    });
});
