/**
 * OPS-547: the recording's end boundary over a real gRPC stream, with the real pusher Space
 * (its exit order: remove query, then cleanup with leaveSpace and removeSpace) and the real
 * back Space. Only the back SocketManager routing is stubbed, the same way it removes a watcher.
 */
import { credentials, Server, ServerCredentials } from "@grpc/grpc-js";
import { FilterType, SpaceUser } from "@workadventure/messages";
import type { SpaceQueryMessage } from "@workadventure/messages";
import { mock } from "vitest-mock-extended";
import { SpaceManagerClient, SpaceManagerService } from "@workadventure/messages/src/ts-proto-generated/services";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpaceConnection } from "../../play/src/pusher/models/SpaceConnection";
import { EventProcessor } from "../../play/src/pusher/models/EventProcessor";
import { Space as PusherSpace } from "../../play/src/pusher/models/Space";
import type { PusherWebSocket } from "../../play/src/pusher/services/PusherWebSocket";
import type { BackSpaceConnection } from "../../play/src/pusher/models/Websocket/SocketData";
import type { SpacesWatcher } from "../src/Model/SpacesWatcher";
import { Space as BackSpace } from "../src/Model/Space";
import type { EventProcessor as BackEvents } from "../src/Model/EventProcessor";
import type { RecordingShadowCursor } from "../src/Model/RecordingMembershipShadow";
import type { AudioParticipant } from "../src/Model/AutomaticAudioLifecycle";
import type { FinalAudioArtifact } from "../src/Model/AutomaticAudioArtifact";
import type { QuarantinedAudioProof } from "../src/Model/AutomaticAudioJournal";

vi.mock(
    "../../play/src/pusher/enums/EnvironmentVariable",
    () => import("../../play/tests/pusher/mocks/pusherEnvironmentVariableMock"),
);
const handlers = vi.hoisted(() => ({
    handleJoinSpaceMessage: vi.fn(),
    handleLeaveSpaceMessage: vi.fn(),
    handleUnwatchAllSpaces: vi.fn(),
    handleSpaceQueryMessage: vi.fn(),
    handleUpdateSpaceUserMessage: vi.fn(),
    handleAddSpaceUserToNotifyMessage: vi.fn(),
    handleDeleteSpaceUserToNotifyMessage: vi.fn(),
}));
vi.mock("../src/Services/SocketManager", () => ({ socketManager: handlers }));
import { spaceManager } from "../src/SpaceManager";

const wait = (ms: number) =>
    new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });
const settle = () => wait(40);
const now = () => Math.floor(Date.now() / 1000);
const member = (id: string): AudioParticipant => ({
    spaceUserId: id,
    subject: `user:${id}`,
    email: `${id}@example.test`,
});

/** The recording steps JournaledAudioDriver drives on the back Space (private by design). */
type Recording = {
    beginShadowEvidence(participants: readonly AudioParticipant[]): Promise<void>;
    observeShadowMembers(members: readonly AudioParticipant[], observedAt: number): void;
    markShadowEgressStopped(): void;
    proveShadowEnd(artifact: FinalAudioArtifact | undefined): Promise<QuarantinedAudioProof>;
};

afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

async function harness() {
    vi.stubEnv("RAYVEN_RECORDING_EVIDENCE_SHADOW", "true");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const server = new Server();
    server.addService(SpaceManagerService, spaceManager);
    const port = await new Promise<number>((resolve, reject) => {
        server.bindAsync("127.0.0.1:0", ServerCredentials.createInsecure(), (error, value) =>
            error ? reject(error) : resolve(value),
        );
    });
    const back = new BackSpace("room", FilterType.ALL_USERS, mock<BackEvents>(), [], "test");
    const recording = back as unknown as Recording;
    const watchers: SpacesWatcher[] = [];
    const finals: (RecordingShadowCursor | undefined)[] = [];
    let destroyed = 0;
    handlers.handleJoinSpaceMessage.mockImplementation((watcher: SpacesWatcher, message: { spaceName: string }) => {
        watcher.watchSpace(message.spaceName);
        if (message.spaceName === "room") {
            back.addWatcher(watcher);
            if (!watchers.includes(watcher)) watchers.push(watcher);
        }
    });
    // Same steps as SocketManager.removeSpaceWatcher; the space is destroyed when no watcher is left.
    const removeWatcher = (watcher: SpacesWatcher, spaceName: string, final?: RecordingShadowCursor) => {
        watcher.unwatchSpace(spaceName);
        if (spaceName !== "room") return;
        finals.push(final);
        back.removeWatcher(watcher, final);
        if (back.canBeDeleted()) destroyed++;
    };
    handlers.handleLeaveSpaceMessage.mockImplementation(
        (watcher: SpacesWatcher, message: { spaceName: string }, final?: RecordingShadowCursor) =>
            removeWatcher(watcher, message.spaceName, final),
    );
    handlers.handleUnwatchAllSpaces.mockImplementation((watcher: SpacesWatcher) => {
        for (const spaceName of [...watcher.spacesWatched]) removeWatcher(watcher, spaceName);
    });
    const denied = new Set<string>();
    handlers.handleSpaceQueryMessage.mockImplementation(async (watcher: SpacesWatcher, query: SpaceQueryMessage) => {
        const user = query.query?.$case === "addSpaceUserQuery" ? query.query.addSpaceUserQuery.user : undefined;
        // A rejected membership query (like OPS-546's boundary denial): an error answer.
        const answer =
            user && denied.has(user.spaceUserId)
                ? { answer: { $case: "error" as const, error: { message: "denied" } } }
                : await back.handleQuery(watcher, query);
        watcher.write({
            message: {
                $case: "spaceAnswerMessage",
                spaceAnswerMessage: { id: query.id, answer: answer.answer, spaceName: query.spaceName },
            },
        });
        return answer.answer?.$case !== "error";
    });

    const clients: InstanceType<typeof SpaceManagerClient>[] = [];
    const pusher = () => {
        const client = new SpaceManagerClient(`127.0.0.1:${port}`, credentials.createInsecure());
        clients.push(client);
        return new SpaceConnection({ getIndex: () => 0, getSpaceClient: () => Promise.resolve(client) } as never);
    };
    /** A real pusher Space; the room is joined on the shared stream of this pusher. */
    const open = async (connection: SpaceConnection, name = "room") => {
        const space: PusherSpace = new PusherSpace(
            name,
            name,
            new EventProcessor(),
            FilterType.ALL_USERS,
            () => undefined,
            connection,
            "test",
        );
        space.initSpace();
        const stream = await space.spaceStreamToBackPromise;
        await settle();
        return { space, stream: stream as BackSpaceConnection };
    };
    const socket = (id: string) =>
        mock<PusherWebSocket>({
            getUserData: () =>
                ({
                    spaceUserId: id,
                    userUuid: `uuid-${id}`,
                    name: id,
                    roomId: "room-url",
                    roomName: "",
                    isLogged: true,
                    tags: [],
                    characterTextures: [],
                    spaces: new Set<string>(),
                    joinSpacesPromise: new Map(),
                    authenticatedSubject: `user:${id}`,
                    authenticatedEmail: `${id}@example.test`,
                }) as never,
        });
    const sockets = new Map<string, PusherWebSocket>();
    const enter = async (space: PusherSpace, id: string) => {
        const client = socket(id);
        sockets.set(id, client);
        await space.forwarder.registerUser(client, FilterType.ALL_USERS);
    };
    /** The pusher's real exit: remove query, then cleanup (leaveSpace, removeSpace) when empty. */
    const exit = async (space: PusherSpace, id: string) => {
        const client = sockets.get(id);
        if (!client) throw new Error(`unknown ${id}`);
        await space.forwarder.unregisterUser(client);
    };
    const artifact = (): FinalAudioArtifact => ({
        sourceKey: "k",
        bytes: 1,
        startedAt: now() - 1,
        endedAt: now() + 60,
    });
    const proveEnd = (file = artifact()) =>
        recording.proveShadowEnd(file).then(
            (proof) => proof,
            (error: Error) => error.message,
        );
    const invalid = () => errors.mock.calls.filter((call) => call[0] === "recording_membership_shadow_invalid").length;
    /** The pusher-side traces of a duplicated departure (play's Query.destroy and SpaceConnection). */
    const duplicateTraces = () =>
        errors.mock.calls.filter((call) =>
            call.some((part) => /cancelled because the space is being destroyed|^Space not found$/.test(String(part))),
        ).length;
    const close = () => {
        for (const client of clients) client.close();
        server.forceShutdown();
    };
    return {
        back,
        recording,
        watchers,
        finals,
        denied,
        destroyed: () => destroyed,
        pusher,
        open,
        enter,
        exit,
        artifact,
        proveEnd,
        invalid,
        duplicateTraces,
        close,
    };
}

describe("OPS-547 end boundary over gRPC", () => {
    it("A: everyone leaves one pusher while the stop runs; the in-order leave ends it and the end is proven", async () => {
        const h = await harness();
        try {
            const connection = h.pusher();
            const { space } = await h.open(connection);
            await h.enter(space, "one");
            await h.enter(space, "two");
            await h.recording.beginShadowEvidence([member("one"), member("two")]);
            const file = h.artifact();
            await h.exit(space, "one"); // the stop is requested here
            h.recording.observeShadowMembers([member("two")], now());
            await h.exit(space, "two"); // pusher cleanup: leave, then the stream closes
            await settle();
            h.recording.markShadowEgressStopped(); // LiveKit confirms the stop afterwards
            expect(h.destroyed()).toBe(1);
            expect(h.finals).toHaveLength(1);
            expect(h.finals[0]).toBeDefined();
            const proof = await h.proveEnd(file);
            // "one" left within the first second (an empty interval); "two" stayed to the file's end.
            expect(proof).toMatchObject({ participants: [{ subject: "user:two", leftAt: file.endedAt }] });
            expect(h.invalid()).toBe(0);
        } finally {
            h.close();
        }
    });

    it("A': the last person leaves after the confirmed stop (during the transfer); later changes are not recorded", async () => {
        const h = await harness();
        try {
            const connection = h.pusher();
            const { space } = await h.open(connection);
            await h.enter(space, "one");
            await h.enter(space, "two");
            await h.recording.beginShadowEvidence([member("one"), member("two")]);
            const file = h.artifact();
            await h.exit(space, "one");
            h.recording.observeShadowMembers([member("two")], now());
            h.recording.markShadowEgressStopped();
            await h.exit(space, "two");
            await settle();
            h.recording.observeShadowMembers([], now() + 120); // after the file's end, after the seal
            const proof = await h.proveEnd(file);
            // "one" left within the first second (an empty interval); "two" stayed to the file's end.
            expect(proof).toMatchObject({ participants: [{ subject: "user:two", leftAt: file.endedAt }] });
            expect(h.invalid()).toBe(0);
        } finally {
            h.close();
        }
    });

    it("A'': a departure observed after the file ended but before the confirmed stop stays unproven", async () => {
        const h = await harness();
        try {
            const connection = h.pusher();
            const { space } = await h.open(connection);
            await h.enter(space, "one");
            await h.enter(space, "two");
            await h.recording.beginShadowEvidence([member("one"), member("two")]);
            await h.exit(space, "one");
            h.recording.observeShadowMembers([member("two")], now());
            const file = h.artifact();
            h.recording.observeShadowMembers([], file.endedAt + 1); // the notification arrives late
            await h.exit(space, "two");
            await settle();
            h.recording.markShadowEgressStopped();
            expect(await h.proveEnd(file)).toBe("membership_history_unproven");
            expect(h.invalid()).toBe(0);
        } finally {
            h.close();
        }
    });

    it("B: one participant stays until the end boundary; that pusher answers a barrier", async () => {
        const h = await harness();
        try {
            const connection = h.pusher();
            const { space } = await h.open(connection);
            await h.enter(space, "one");
            await h.enter(space, "two");
            await h.recording.beginShadowEvidence([member("one"), member("two")]);
            await h.exit(space, "one");
            h.recording.markShadowEgressStopped();
            expect(await h.proveEnd()).toHaveProperty("participants");
            expect(h.finals).toHaveLength(0);
            expect(h.invalid()).toBe(0);
        } finally {
            h.close();
        }
    });

    it("C: two pushers; the one that empties first ends with its leave, the other answers", async () => {
        const h = await harness();
        try {
            const first = await h.open(h.pusher());
            const second = await h.open(h.pusher());
            await h.enter(first.space, "one");
            await h.enter(second.space, "two");
            await h.recording.beginShadowEvidence([member("one"), member("two")]);
            await h.exit(second.space, "two");
            await settle();
            h.recording.markShadowEgressStopped();
            expect(h.watchers).toHaveLength(2);
            expect(h.finals).toHaveLength(1);
            expect(h.finals[0]).toBeDefined();
            expect(await h.proveEnd()).toHaveProperty("participants");
            // and when the remaining pusher also leaves before the end boundary
            const again = await harness();
            try {
                const p1 = await again.open(again.pusher());
                const p2 = await again.open(again.pusher());
                await again.enter(p1.space, "one");
                await again.enter(p2.space, "two");
                await again.recording.beginShadowEvidence([member("one"), member("two")]);
                await again.exit(p2.space, "two");
                await again.exit(p1.space, "one");
                await settle();
                again.recording.markShadowEgressStopped();
                expect(again.destroyed()).toBe(1);
                expect(await again.proveEnd()).toHaveProperty("participants");
                expect(again.invalid()).toBe(0);
            } finally {
                again.close();
            }
            expect(h.invalid()).toBe(0);
        } finally {
            h.close();
        }
    });

    it("D: re-entry on a stream kept open by another space starts a new generation without a mismatch", async () => {
        const h = await harness();
        try {
            const connection = h.pusher();
            await h.open(connection, "world"); // keeps the gRPC stream alive
            const first = await h.open(connection);
            await h.enter(first.space, "one");
            await h.exit(first.space, "one");
            await settle();
            expect(h.finals[0]).toBeDefined();
            const again = await h.open(connection);
            await h.enter(again.space, "two");
            await h.enter(again.space, "three");
            await h.recording.beginShadowEvidence([member("two"), member("three")]);
            expect(h.watchers).toHaveLength(1); // the same connection
            await h.exit(again.space, "two");
            await h.exit(again.space, "three");
            await settle();
            h.recording.markShadowEgressStopped();
            expect(await h.proveEnd()).toHaveProperty("participants");
            expect(h.invalid()).toBe(0);
        } finally {
            h.close();
        }
    });

    it("OPS-558: one person leaving through two paths at once, then re-entering on the same connection", async () => {
        const h = await harness();
        try {
            const connection = h.pusher();
            await h.open(connection, "world"); // keeps the gRPC stream alive
            const first = await h.open(connection);
            await h.enter(first.space, "one");
            await h.enter(first.space, "two");
            await h.recording.beginShadowEvidence([member("one"), member("two")]);
            await h.exit(first.space, "one");
            // the last person leaves the area while their websocket closes
            await Promise.all([h.exit(first.space, "two"), h.exit(first.space, "two")]);
            await settle();
            h.recording.markShadowEgressStopped();
            expect(h.finals).toHaveLength(1);
            expect(h.finals[0]).toBeDefined(); // the final leave is numbered
            expect(await h.proveEnd()).toHaveProperty("participants");
            // the next meeting in the same room, through the same connection, is provable again
            const again = await h.open(connection);
            await h.enter(again.space, "one");
            await h.enter(again.space, "two");
            await h.recording.beginShadowEvidence([member("one"), member("two")]);
            await Promise.all([h.exit(again.space, "one"), h.exit(again.space, "one")]);
            await Promise.all([h.exit(again.space, "two"), h.exit(again.space, "two")]);
            await settle();
            h.recording.markShadowEgressStopped();
            expect(await h.proveEnd()).toHaveProperty("participants");
            expect(h.finals).toHaveLength(2);
            expect(h.finals[1]).toBeDefined();
            expect(h.invalid()).toBe(0);
            expect(h.duplicateTraces()).toBe(0);
        } finally {
            h.close();
        }
    });

    it("two people leaving at once on one pusher: the final leave has nothing pending and is numbered", async () => {
        const h = await harness();
        try {
            const connection = h.pusher();
            const { space } = await h.open(connection);
            await h.enter(space, "one");
            await h.enter(space, "two");
            await h.recording.beginShadowEvidence([member("one"), member("two")]);
            await Promise.all([h.exit(space, "one"), h.exit(space, "two")]);
            await settle();
            h.recording.markShadowEgressStopped();
            expect(h.finals).toHaveLength(1);
            expect(h.finals[0]).toBeDefined();
            expect(await h.proveEnd()).toHaveProperty("participants");
            expect(h.invalid()).toBe(0);
        } finally {
            h.close();
        }
    });
});

describe("OPS-547 end boundary stays unproven", () => {
    it("without a confirmed Egress stop", async () => {
        const h = await harness();
        try {
            const { space } = await h.open(h.pusher());
            await h.enter(space, "one");
            await h.enter(space, "two");
            await h.recording.beginShadowEvidence([member("one"), member("two")]);
            await h.exit(space, "one");
            await h.exit(space, "two");
            await settle();
            expect(await h.proveEnd()).toBe("membership_shadow_interval_unproven");
        } finally {
            h.close();
        }
    });

    it("when a pusher's connection drops without an in-order leave", async () => {
        const h = await harness();
        try {
            const first = await h.open(h.pusher());
            const second = await h.open(h.pusher());
            await h.enter(first.space, "one");
            await h.enter(second.space, "two");
            await h.recording.beginShadowEvidence([member("one"), member("two")]);
            second.stream.end(); // the transport ends; the back unwatches all of its spaces
            await settle();
            h.recording.markShadowEgressStopped();
            expect(h.finals).toEqual([undefined]);
            expect(await h.proveEnd()).toBe("membership_shadow_interval_unproven");
        } finally {
            h.close();
        }
    });

    it("when a membership query was rejected: the leave carries no number", async () => {
        const h = await harness();
        try {
            const { space } = await h.open(h.pusher());
            await h.enter(space, "one");
            await h.enter(space, "two");
            await h.recording.beginShadowEvidence([member("one"), member("two")]);
            h.denied.add("late");
            await expect(h.enter(space, "late")).rejects.toThrow();
            await h.exit(space, "one");
            await h.exit(space, "two");
            await settle();
            h.recording.markShadowEgressStopped();
            expect(h.finals).toEqual([undefined]);
            expect(await h.proveEnd()).toBe("membership_shadow_interval_unproven");
            expect(h.invalid()).toBeGreaterThan(0);
        } finally {
            h.close();
        }
    });

    it("when a pusher re-enters during the recording (before the confirmed stop)", async () => {
        const h = await harness();
        try {
            const p1 = await h.open(h.pusher());
            const c2 = h.pusher();
            await h.open(c2, "world");
            const p2 = await h.open(c2);
            await h.enter(p1.space, "one");
            await h.enter(p2.space, "two");
            await h.recording.beginShadowEvidence([member("one"), member("two")]);
            await h.exit(p2.space, "two");
            await settle();
            const back2 = await h.open(c2);
            await h.enter(back2.space, "two");
            h.recording.markShadowEgressStopped();
            expect(h.invalid()).toBe(0); // the new generation itself is fine
            expect(await h.proveEnd()).toBe("membership_shadow_interval_unproven");
        } finally {
            h.close();
        }
    });

    it.each([
        { joinAfterStop: false, expected: "unproven" },
        { joinAfterStop: true, expected: "proven" },
    ])(
        "when another pusher joins (after the confirmed stop: $joinAfterStop) -> $expected",
        async ({ joinAfterStop }) => {
            const h = await harness();
            try {
                const p1 = await h.open(h.pusher());
                await h.enter(p1.space, "one");
                await h.enter(p1.space, "two");
                await h.recording.beginShadowEvidence([member("one"), member("two")]);
                await h.exit(p1.space, "one");
                if (joinAfterStop) h.recording.markShadowEgressStopped();
                const p2 = await h.open(h.pusher());
                await h.enter(p2.space, "three");
                if (!joinAfterStop) h.recording.markShadowEgressStopped();
                const result = await h.proveEnd();
                if (joinAfterStop) expect(result).toHaveProperty("participants");
                else expect(result).toBe("membership_shadow_interval_unproven");
            } finally {
                h.close();
            }
        },
    );

    it.each([{ afterLeave: false }, { afterLeave: true }])(
        "when an old generation is replayed (to restart the space after its leave: $afterLeave)",
        async ({ afterLeave }) => {
            const h = await harness();
            try {
                const connection = h.pusher();
                const world = await h.open(connection, "world");
                const first = await h.open(connection);
                await h.enter(first.space, "one");
                const stale = h.watchers[0]?.membershipShadow.snapshot("room");
                if (!stale) throw new Error("missing_generation");
                await h.exit(first.space, "one");
                await settle();
                const replay = (sequence: number) =>
                    world.stream.write({
                        recordingMembershipCursor: { spaceName: "room", generation: stale.generation, sequence },
                        message: {
                            $case: "updateSpaceUserMessage",
                            updateSpaceUserMessage: {
                                spaceName: "room",
                                user: SpaceUser.fromPartial({ spaceUserId: "one" }),
                                updateMask: [],
                            },
                        },
                    });
                if (afterLeave) replay(0); // tries to start the room again with the retired generation
                const again = await h.open(connection);
                await h.enter(again.space, "two");
                await h.enter(again.space, "three");
                if (!afterLeave) replay(stale.next); // the old generation while the new one is active
                await settle();
                const start = await h.recording.beginShadowEvidence([member("two"), member("three")]).then(
                    () => "proven",
                    (error: Error) => error.message,
                );
                expect(start).toBe("membership_shadow_barrier_invalid");
                expect(h.invalid()).toBeGreaterThan(0);
            } finally {
                h.close();
            }
        },
    );
});
