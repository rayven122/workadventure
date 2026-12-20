/**
 * OPS-547 (PR #30 review P2): the generation order is the arrival order on the connection, even
 * though each space runs in its own queue. Drives the real SpaceManager stream handler.
 */
import { EventEmitter } from "node:events";
import type { PusherToBackSpaceMessage } from "@workadventure/messages";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpacesWatcher } from "../src/Model/SpacesWatcher";
import type { SpaceSocket } from "../src/SpaceManager";

const handlers = vi.hoisted(() => ({
    handleJoinSpaceMessage: vi.fn(),
    handleLeaveSpaceMessage: vi.fn(),
    handleUnwatchAllSpaces: vi.fn(),
    handleUpdateSpaceUserMessage: vi.fn(),
}));
vi.mock("../src/Services/SocketManager", () => ({ socketManager: handlers }));
import { spaceManager } from "../src/SpaceManager";

const g1 = "000000000000000000000001-f8c2903478a";
const g2 = "000000000000000000000002-a438179d97b";
const g3 = "000000000000000000000003-0b2c4d6e8f1";
const join = (spaceName: string, generation: string, sequence: number): PusherToBackSpaceMessage => ({
    recordingMembershipCursor: { spaceName, generation, sequence },
    message: {
        $case: "joinSpaceMessage",
        joinSpaceMessage: { spaceName, filterType: 0, propertiesToSync: [], world: "test", roomUrl: "" },
    },
});
const leave = (spaceName: string, generation: string, sequence: number): PusherToBackSpaceMessage => ({
    recordingMembershipCursor: { spaceName, generation, sequence },
    message: { $case: "leaveSpaceMessage", leaveSpaceMessage: { spaceName } },
});
const flush = () =>
    new Promise<void>((resolve) => {
        setTimeout(resolve, 10);
    });

afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

function connect() {
    vi.stubEnv("RAYVEN_RECORDING_EVIDENCE_SHADOW", "true");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const call = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
    let watcher: SpacesWatcher | undefined;
    handlers.handleJoinSpaceMessage.mockImplementation((pusher: SpacesWatcher, message: { spaceName: string }) => {
        watcher = pusher;
        pusher.watchSpace(message.spaceName);
        return Promise.resolve();
    });
    handlers.handleLeaveSpaceMessage.mockImplementation((pusher: SpacesWatcher, message: { spaceName: string }) => {
        pusher.unwatchSpace(message.spaceName);
    });
    spaceManager.watchSpace(call as unknown as SpaceSocket);
    const send = (...messages: PusherToBackSpaceMessage[]) => {
        for (const message of messages) call.emit("data", message); // one burst, in wire order
    };
    const shadow = () => {
        if (!watcher) throw new Error("not_joined");
        return watcher.membershipShadow;
    };
    const invalid = () => errors.mock.calls.filter((c) => c[0] === "recording_membership_shadow_invalid").length;
    const close = () => {
        call.emit("end");
    };
    return { send, shadow, invalid, close };
}

describe("OPS-547: generation order taken at arrival", () => {
    it("accepts a re-entry queued behind its leave while another space starts a newer generation", async () => {
        const c = connect();
        try {
            c.send(join("A", g1, 0));
            await flush();
            // wire order: leave A/g1, join A/g2, join B/g3 (B's idle queue runs first)
            c.send(leave("A", g1, 1), join("A", g2, 0), join("B", g3, 0));
            await flush();
            expect(c.shadow().snapshot("A")).toEqual({ generation: g2, next: 1 });
            expect(c.shadow().snapshot("B")).toEqual({ generation: g3, next: 1 });
            expect(c.invalid()).toBe(0);
        } finally {
            c.close();
        }
    });

    it("still refuses an old generation that arrives after a newer one, whatever the queues do", async () => {
        const c = connect();
        try {
            c.send(join("A", g1, 0));
            await flush();
            c.send(leave("A", g1, 1), join("B", g3, 0), join("A", g2, 0));
            await flush();
            expect(c.shadow().snapshot("A")).toBeUndefined();
            expect(c.shadow().snapshot("B")).toEqual({ generation: g3, next: 1 });
            expect(c.invalid()).toBe(1);
        } finally {
            c.close();
        }
    });

    it("refuses the retired generation restarting the space, even if it arrives first", async () => {
        const c = connect();
        try {
            c.send(join("A", g2, 0));
            await flush();
            c.send(leave("A", g2, 1), join("A", g2, 0), join("A", g3, 0));
            await flush();
            expect(c.shadow().snapshot("A")).toBeUndefined();
            expect(c.invalid()).toBeGreaterThan(0);
        } finally {
            c.close();
        }
    });
});
