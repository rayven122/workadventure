import type { SubMessage } from "@workadventure/messages";
import { FilterType, PusherToBackSpaceMessage, SpaceUser } from "@workadventure/messages";
import { describe, it, vi, expect } from "vitest";
import { mock } from "vitest-mock-extended";
import { RecordingMembershipShadow } from "../../../back/src/Model/RecordingMembershipShadow";
import type { Space } from "../../src/pusher/models/Space";
import type { Query } from "../../src/pusher/models/SpaceQuery";
import { SpaceToBackForwarder } from "../../src/pusher/models/SpaceToBackForwarder";
import type { SpaceToFrontDispatcher } from "../../src/pusher/models/SpaceToFrontDispatcher";
import type { BackSpaceConnection } from "../../src/pusher/models/Websocket/SocketData";
import type { SocketData } from "../../src/pusher/models/Websocket/SocketData";
import { eventProcessor } from "../../src/pusher/models/eventProcessorInit";
import type { PusherWebSocket } from "../../src/pusher/services/PusherWebSocket";

vi.mock("../../src/pusher/enums/EnvironmentVariable", () => import("./mocks/pusherEnvironmentVariableMock"));

//TODO : see if there are not too many repetitions in the tests
const flushPromises = () => new Promise(setImmediate);
describe("SpaceToBackForwarder", () => {
    it("assigns consecutive shadow cursors and changes generation on reconnect", async () => {
        vi.stubEnv("RAYVEN_RECORDING_EVIDENCE_SHADOW", "true");
        try {
            const write1 = vi.fn();
            const write2 = vi.fn();
            const first = mock<BackSpaceConnection>({ write: write1, closed: false });
            const second = mock<BackSpaceConnection>({ write: write2, closed: false });
            const space = { name: "room", spaceStreamToBackPromise: Promise.resolve(first) } as unknown as Space;
            const forwarder = new SpaceToBackForwarder(space, eventProcessor, undefined, () => true);
            const join = forwarder.recordingCursor(first);
            expect(join).toMatchObject({ spaceName: "room", sequence: 0 });
            const event = {
                $case: "syncSpaceUsersMessage" as const,
                syncSpaceUsersMessage: { spaceName: "room", users: [] },
            };
            forwarder.forwardMessageToSpaceBack(event);
            forwarder.forwardMessageToSpaceBack(event);
            await flushPromises();
            const one = write1.mock.calls[0]?.[0].recordingMembershipCursor;
            const two = write1.mock.calls[1]?.[0].recordingMembershipCursor;
            expect(one).toMatchObject({ spaceName: "room", generation: join?.generation, sequence: 1 });
            expect(two).toMatchObject({ spaceName: "room", generation: one.generation, sequence: 2 });
            const receiver = new RecordingMembershipShadow();
            expect(receiver.observe("room", join)).toBe(true);
            const decode = (n: number) =>
                PusherToBackSpaceMessage.decode(PusherToBackSpaceMessage.encode(write1.mock.calls[n]?.[0]).finish());
            expect(receiver.observe("room", decode(0).recordingMembershipCursor)).toBe(true);
            expect(receiver.observe("room", decode(1).recordingMembershipCursor)).toBe(true);
            const missing = new RecordingMembershipShadow();
            expect(missing.observe("room", join)).toBe(true);
            expect(missing.observe("room", decode(1).recordingMembershipCursor)).toBe(false);
            space.spaceStreamToBackPromise = Promise.resolve(second);
            forwarder.forwardMessageToSpaceBack(event);
            await flushPromises();
            const reconnected = write2.mock.calls[0]?.[0].recordingMembershipCursor;
            expect(reconnected).toMatchObject({ spaceName: "room", sequence: 0 });
            expect(reconnected.generation).not.toBe(one.generation);
        } finally {
            vi.unstubAllEnvs();
        }
    });
    it("does not send a barrier ahead of a pending membership query", async () => {
        const write = vi.fn();
        const connection = mock<BackSpaceConnection>({ write, closed: false });
        const space = { name: "room", spaceStreamToBackPromise: Promise.resolve(connection) } as unknown as Space;
        const forwarder = new SpaceToBackForwarder(space, eventProcessor, undefined, () => true);
        let resolve!: () => void;
        const pending = new Promise<void>((done) => {
            resolve = done;
        });
        const tracked = (forwarder as unknown as { trackMembership(p: Promise<void>): Promise<void> }).trackMembership(
            pending,
        );
        const barrier = forwarder.forwardShadowBarrier({ spaceName: "room", barrierId: "id" });
        await flushPromises();
        expect(write).not.toHaveBeenCalled();
        resolve();
        await Promise.all([tracked, barrier]);
        await flushPromises();
        expect(write.mock.calls[0]?.[0].message.$case).toBe("recordingEvidenceBarrier");
    });
    it("does not attest a barrier after an ambiguous membership query", async () => {
        const write = vi.fn();
        const connection = mock<BackSpaceConnection>({ write, closed: false });
        const space = { name: "room", spaceStreamToBackPromise: Promise.resolve(connection) } as unknown as Space;
        const forwarder = new SpaceToBackForwarder(space, eventProcessor, undefined, () => true);
        await expect(
            (forwarder as unknown as { trackMembership(p: Promise<void>): Promise<void> }).trackMembership(
                Promise.reject(new Error("timeout")),
            ),
        ).rejects.toThrow();
        await forwarder.forwardShadowBarrier({ spaceName: "room", barrierId: "id" });
        await flushPromises();
        expect(write).not.toHaveBeenCalled();
    });
    describe("OPS-547: the leave ends the shadow generation", () => {
        const setup = () => {
            const write = vi.fn();
            const connection = mock<BackSpaceConnection>({ write, closed: false });
            const space = { name: "room", spaceStreamToBackPromise: Promise.resolve(connection) } as unknown as Space;
            const forwarder = new SpaceToBackForwarder(space, eventProcessor, undefined, () => true);
            const track = (operation: Promise<void>) =>
                (forwarder as unknown as { trackMembership(p: Promise<void>): Promise<void> }).trackMembership(
                    operation,
                );
            const cursors = () =>
                write.mock.calls.map((call) => ({
                    kind: call[0].message.$case as string,
                    cursor: call[0].recordingMembershipCursor,
                }));
            return { connection, forwarder, write, track, cursors };
        };
        it("numbers an in-order leave and nothing of this generation afterwards", async () => {
            const { connection, forwarder, write, cursors } = setup();
            const join = forwarder.recordingCursor(connection);
            forwarder.leaveSpace();
            forwarder.syncLocalUsersWithServer([]);
            await forwarder.forwardShadowBarrier({ spaceName: "room", barrierId: "id" });
            await flushPromises();
            expect(cursors()).toEqual([
                { kind: "leaveSpaceMessage", cursor: { spaceName: "room", generation: join?.generation, sequence: 1 } },
                { kind: "syncSpaceUsersMessage", cursor: undefined },
            ]);
            expect(forwarder.recordingCursor(connection)).toBeUndefined();
            expect(write).toHaveBeenCalledTimes(2);
        });
        it("drops a barrier that crossed the final leave instead of sending it unnumbered", async () => {
            const { connection, forwarder, track, cursors } = setup();
            forwarder.recordingCursor(connection);
            let resolve!: () => void;
            const pending = track(
                new Promise<void>((done) => {
                    resolve = done;
                }),
            );
            const barrier = forwarder.forwardShadowBarrier({ spaceName: "room", barrierId: "id" });
            resolve();
            await pending;
            forwarder.leaveSpace(); // the leave is queued before the barrier's write
            await barrier;
            await flushPromises();
            expect(cursors().map((entry) => entry.kind)).toEqual(["leaveSpaceMessage"]);
            expect(cursors()[0]?.cursor).toBeDefined();
        });
        it("sends the leave without a number after an ambiguous membership query", async () => {
            const { connection, forwarder, track, cursors } = setup();
            forwarder.recordingCursor(connection);
            await expect(track(Promise.reject(new Error("timeout")))).rejects.toThrow();
            forwarder.leaveSpace();
            await flushPromises();
            expect(cursors()).toEqual([{ kind: "leaveSpaceMessage", cursor: undefined }]);
        });
        it("sends the leave without a number while a membership query is still pending", async () => {
            const { connection, forwarder, track, cursors } = setup();
            forwarder.recordingCursor(connection);
            let resolve!: () => void;
            const pending = track(
                new Promise<void>((done) => {
                    resolve = done;
                }),
            );
            forwarder.leaveSpace();
            await flushPromises();
            resolve();
            await pending;
            expect(cursors()).toEqual([{ kind: "leaveSpaceMessage", cursor: undefined }]);
        });
        it("issues strictly increasing generations, in the order they are first written", () => {
            const connection = mock<BackSpaceConnection>({ write: vi.fn(), closed: false });
            const generations = ["a", "b", "c"].map((name) => {
                const space = { name, spaceStreamToBackPromise: Promise.resolve(connection) } as unknown as Space;
                return new SpaceToBackForwarder(space, eventProcessor, undefined, () => true).recordingCursor(
                    connection,
                )?.generation;
            });
            for (const generation of generations) expect(generation).toMatch(/^[0-9a-f-]{36}$/);
            expect([...generations].sort()).toEqual(generations);
            expect(new Set(generations).size).toBe(3);
        });
    });
    it("rejects client-supplied recording invitations and disconnects", () => {
        const space = mock<Space>({ users: new Map() });
        const forwarder = new SpaceToBackForwarder(space, eventProcessor);
        const sender = mock<SocketData>({ spaceUserId: "attacker" });
        expect(() =>
            forwarder.sendPrivateEvent(
                {
                    spaceName: "room",
                    receiverUserId: "victim",
                    spaceEvent: {
                        event: {
                            $case: "automaticAudioInvitationMessage",
                            automaticAudioInvitationMessage: {
                                recordingId: "id",
                                serverUrl: "wss://attacker.invalid",
                                token: "token",
                                iceServers: [],
                            },
                        },
                    },
                },
                sender,
            ),
        ).toThrow("Server-only private event");
        expect(() =>
            forwarder.sendPrivateEvent(
                {
                    spaceName: "room",
                    receiverUserId: "victim",
                    spaceEvent: {
                        event: {
                            $case: "automaticAudioDisconnectMessage",
                            automaticAudioDisconnectMessage: { recordingId: "id" },
                        },
                    },
                },
                sender,
            ),
        ).toThrow("Server-only private event");
    });
    it("rejects client-supplied live caption state and segments (OPS-479)", () => {
        const space = mock<Space>({ users: new Map() });
        const forwarder = new SpaceToBackForwarder(space, eventProcessor);
        const sender = mock<SocketData>({ spaceUserId: "attacker" });
        expect(() =>
            forwarder.sendPrivateEvent(
                {
                    spaceName: "room",
                    receiverUserId: "victim",
                    spaceEvent: {
                        event: {
                            $case: "liveCaptionState",
                            liveCaptionState: {
                                captionSessionId: "s",
                                state: 4,
                                reasonCode: "stopped",
                                startedBySpaceUserId: "attacker",
                                joined: false,
                                expiresAtMs: 0,
                                stateRevision: 99,
                                shedCount: 0,
                            },
                        },
                    },
                },
                sender,
            ),
        ).toThrow("Server-only private event");
        expect(() =>
            forwarder.sendPrivateEvent(
                {
                    spaceName: "room",
                    receiverUserId: "victim",
                    spaceEvent: {
                        event: {
                            $case: "liveCaptionSegment",
                            liveCaptionSegment: {
                                captionSessionId: "s",
                                segmentId: "x",
                                revision: 9,
                                isFinal: true,
                                speakerSpaceUserId: "someone-else",
                                sourceLanguage: "en",
                                sourceText: "synthetic",
                                targetLanguage: "ja",
                                translatedText: "",
                                translationStatus: 1,
                                spokenAtMs: 0,
                            },
                        },
                    },
                },
                sender,
            ),
        ).toThrow("Server-only private event");
    });
    describe("registerUser", () => {
        it("should throw an error if the user is already added", async () => {
            const mockSocket = mock<PusherWebSocket>({
                getUserData: vi.fn().mockReturnValue({
                    spaceUserId: "foo_1",
                }),
            });
            const mockSpace = mock<Space>({
                _localConnectedUser: new Map([["foo_1", mockSocket]]),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>([
                    [
                        mockSocket,
                        SpaceUser.fromPartial({
                            spaceUserId: "foo_1",
                        }),
                    ],
                ]),
                query: mock<Query>({
                    send: vi.fn().mockResolvedValue({
                        $case: "addSpaceUserAnswer",
                        addSpaceUserAnswer: {
                            spaceName: "test",
                            user: SpaceUser.fromPartial({
                                spaceUserId: "foo_1",
                            }),
                        },
                    }),
                }),
            });
            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            await expect(
                async () => await spaceForwarder.registerUser(mockSocket, FilterType.ALL_USERS),
            ).rejects.toThrow();
        });

        it("should throw an error when the space user id is not found", async () => {
            const mockSocket = mock<PusherWebSocket>({
                getUserData: vi.fn().mockReturnValue({
                    spaceUserId: undefined,
                }),
            });
            const mockSpace = mock<Space>({
                _localConnectedUser: new Map(),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
            });
            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            await expect(
                async () => await spaceForwarder.registerUser(mockSocket, FilterType.ALL_USERS),
            ).rejects.toThrow();
        });

        it("should forward to back when spaceuserID is found and not already added", async () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: false,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });

            const mockSocket = mock<PusherWebSocket>({
                getUserData: vi.fn().mockReturnValue({
                    spaceUserId: "foo_1",
                    name: "foo_1",
                    spaces: new Set<string>(),
                }),
            });

            const mockSendQuery = vi.fn().mockResolvedValue({
                $case: "addSpaceUserAnswer",
                addSpaceUserAnswer: {
                    spaceName: "test",
                    user: SpaceUser.fromPartial({
                        spaceUserId: "foo_1",
                        name: "foo_1",
                    }),
                },
            });

            const mockSpace = {
                name: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>(),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
                spaceStreamToBackPromise: Promise.resolve(mockBackSpaceConnection),
                metadata: new Map(),
                query: mock<Query>({
                    send: mockSendQuery,
                }),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            await spaceForwarder.registerUser(mockSocket, FilterType.ALL_USERS);
            await flushPromises();

            expect(mockSendQuery).toHaveBeenCalledWith({
                $case: "addSpaceUserQuery",
                addSpaceUserQuery: {
                    spaceName: "test",
                    user: {
                        ...SpaceUser.fromPartial({
                            spaceUserId: "foo_1",
                            name: "foo_1",
                            color: "#f87ed1",
                            // OPS-479: nothing declared -> stamped as an older tab (0).
                            liveCaptionVersion: 0,
                        }),
                        lowercaseName: "foo_1",
                    },
                    filterType: FilterType.ALL_USERS,
                },
            });
            expect(mockSendQuery).toHaveBeenCalledOnce();
        });

        it.skip("should send metadata to client when metadata is not empty", async () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: false,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });

            const mockSocket = mock<PusherWebSocket>({
                getUserData: vi.fn().mockReturnValue({
                    spaceUserId: "foo_1",
                    name: "foo_1",
                    spaces: new Set<string>(),
                }),
            });

            const mockNotifyMeFunction = vi
                .fn()
                .mockImplementation((socket: PusherWebSocket, message: SubMessage) => {});

            const mockSpace = {
                name: "test",
                localName: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>(),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
                spaceStreamToBackPromise: Promise.resolve(mockBackSpaceConnection),
                metadata: new Map([["metadata-1", "value-1"]]),
                dispatcher: mock<SpaceToFrontDispatcher>({
                    notifyMe: mockNotifyMeFunction,
                }),
                query: mock<Query>({
                    send: vi.fn().mockResolvedValue({
                        $case: "addSpaceUserAnswer",
                        addSpaceUserAnswer: {
                            spaceName: "test",
                            user: SpaceUser.fromPartial({
                                spaceUserId: "foo_1",
                                name: "foo_1",
                            }),
                        },
                    }),
                }),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            await spaceForwarder.registerUser(mockSocket, FilterType.ALL_USERS);
            await flushPromises();

            expect(mockNotifyMeFunction).toHaveBeenCalledWith(mockSocket, {
                message: {
                    $case: "updateSpaceMetadataMessage",
                    updateSpaceMetadataMessage: {
                        spaceName: "test",
                        metadata: JSON.stringify({
                            "metadata-1": "value-1",
                        }),
                    },
                },
            });

            expect(mockNotifyMeFunction).toHaveBeenCalledOnce();
        });

        it("should not send metadata to client when metadata is empty", async () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: false,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });

            const mockSocket = mock<PusherWebSocket>({
                getUserData: vi.fn().mockReturnValue({
                    spaceUserId: "foo_1",
                    name: "foo_1",
                    spaces: new Set<string>(),
                }),
            });

            const mockNotifyMeFunction = vi
                .fn()
                .mockImplementation((socket: PusherWebSocket, message: SubMessage) => {});

            const mockSpace = {
                name: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>(),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
                spaceStreamToBackPromise: Promise.resolve(mockBackSpaceConnection),
                metadata: new Map(),
                dispatcher: mock<SpaceToFrontDispatcher>({
                    notifyMe: mockNotifyMeFunction,
                }),
                query: mock<Query>({
                    send: vi.fn().mockResolvedValue({
                        $case: "updateSpaceUserAnswer",
                        updateSpaceUserAnswer: {
                            spaceName: "test",
                            user: SpaceUser.fromPartial({
                                spaceUserId: "foo_1",
                                name: "foo_1",
                            }),
                            updateMask: ["name"],
                        },
                    }),
                }),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            await spaceForwarder.registerUser(mockSocket, FilterType.ALL_USERS);
            await flushPromises();

            expect(mockNotifyMeFunction).not.toHaveBeenCalled();
        });
    });

    describe("updateUser", () => {
        it("should forward to back when user is found and not already added", async () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: false,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });

            const spaceUser = SpaceUser.fromPartial({
                spaceUserId: "foo_1",
            });

            const mockSocket = mock<PusherWebSocket>({
                getUserData: vi.fn().mockReturnValue({
                    spaceUser,
                }),
            });

            const mockSpace = {
                name: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>([["foo_1", mockSocket]]),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
                spaceStreamToBackPromise: Promise.resolve(mockBackSpaceConnection),
                metadata: new Map(),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            spaceForwarder.updateUser(spaceUser, ["name"]);
            await flushPromises();

            expect(mockWriteFunction).toHaveBeenCalledWith(
                {
                    message: {
                        $case: "updateSpaceUserMessage",
                        updateSpaceUserMessage: { spaceName: "test", user: spaceUser, updateMask: ["name"] },
                    },
                },
                expect.any(Function),
            );
            expect(mockWriteFunction).toHaveBeenCalledOnce();
        });
        it("should throw an error when the user is not found in pusher local connected user", () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: false,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });

            const spaceUser = SpaceUser.fromPartial({
                spaceUserId: "foo_1",
            });

            const mockSpace = {
                name: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>(),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
                spaceStreamToBackPromise: Promise.resolve(mockBackSpaceConnection),
                metadata: new Map(),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            expect(() => spaceForwarder.updateUser(spaceUser, ["name"])).toThrow();
        });
        it("should throw an error when the space user id is not found", () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: false,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });

            const spaceUser = SpaceUser.fromPartial({
                spaceUserId: undefined,
            });

            const mockSocket = mock<PusherWebSocket>({
                getUserData: vi.fn().mockReturnValue({
                    spaceUser,
                }),
            });

            const mockSpace = {
                name: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>([["foo_1", mockSocket]]),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
                spaceStreamToBackPromise: Promise.resolve(mockBackSpaceConnection),
                metadata: new Map(),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            expect(() => spaceForwarder.updateUser(spaceUser, ["name"])).toThrow();
        });
    });

    describe("OPS-558: one departure per socket and space", () => {
        type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
        const setup = () => {
            const write = vi.fn();
            const connection = mock<BackSpaceConnection>({ write, closed: false });
            const sent: Pending[] = [];
            const cleanup = vi.fn();
            const space = {
                name: "room",
                spaceStreamToBackPromise: Promise.resolve(connection),
                _localConnectedUser: new Map<string, PusherWebSocket>(),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
                _localWatchers: new Set<string>(),
                isEmpty() {
                    return this._localConnectedUserWithSpaceUser.size === 0;
                },
                cleanup,
                query: {
                    send: vi.fn(
                        () =>
                            new Promise((resolve, reject) => {
                                sent.push({ resolve, reject });
                            }),
                    ),
                },
            };
            const forwarder = new SpaceToBackForwarder(
                space as unknown as Space,
                eventProcessor,
                undefined,
                () => true,
            );
            cleanup.mockImplementation(() => forwarder.leaveSpace());
            const join = (id: string) => {
                const data = { spaceUserId: id, spaces: new Set<string>(["room"]) };
                const socket = mock<PusherWebSocket>({ getUserData: () => data as unknown as SocketData });
                space._localConnectedUser.set(id, socket);
                space._localConnectedUserWithSpaceUser.set(socket, SpaceUser.fromPartial({ spaceUserId: id }));
                return socket;
            };
            const removals = () =>
                space.query.send.mock.calls.filter(
                    (call) =>
                        (call as unknown[])[0] &&
                        ((call as unknown[])[0] as { $case: string }).$case === "removeSpaceUserQuery",
                ).length;
            const leave = () =>
                write.mock.calls
                    .map((call) => call[0])
                    .filter((message) => message.message.$case === "leaveSpaceMessage");
            return { connection, forwarder, space, sent, cleanup, join, removals, leave };
        };

        it("shares a departure that is already in progress", async () => {
            const { connection, forwarder, sent, cleanup, join, removals, leave } = setup();
            forwarder.recordingCursor(connection);
            const socket = join("a");
            const first = forwarder.unregisterUser(socket);
            const second = forwarder.unregisterUser(socket);
            expect(second).toBe(first);
            await flushPromises();
            expect(removals()).toBe(1);
            sent[0]?.resolve({});
            await Promise.all([first, second]);
            await flushPromises();
            expect(cleanup).toHaveBeenCalledOnce();
            expect(leave()).toHaveLength(1);
            expect(leave()[0]?.recordingMembershipCursor).toMatchObject({ sequence: 1 }); // numbered (the mocked query writes nothing)
        });

        it("starts a new departure after the previous one settled (re-entry)", async () => {
            const { forwarder, sent, join, removals } = setup();
            const first = join("a");
            join("keeper");
            const leaving = forwarder.unregisterUser(first);
            await flushPromises();
            sent[0]?.resolve({});
            await leaving;
            const again = join("a");
            const leavingAgain = forwarder.unregisterUser(again);
            expect(leavingAgain).not.toBe(leaving);
            await flushPromises();
            expect(removals()).toBe(2);
            sent[1]?.resolve({});
            await leavingAgain;
        });

        it("does not keep a failed departure: both callers see the failure, the next call asks again", async () => {
            const { forwarder, sent, join, removals } = setup();
            join("keeper");
            const socket = join("a");
            const first = forwarder.unregisterUser(socket);
            const second = forwarder.unregisterUser(socket);
            await flushPromises();
            sent[0]?.reject(new Error("timeout"));
            await expect(first).rejects.toThrow("timeout");
            await expect(second).rejects.toThrow("timeout");
            const retry = forwarder.unregisterUser(join("a"));
            expect(retry).not.toBe(first);
            await flushPromises();
            expect(removals()).toBe(2);
            sent[1]?.resolve({});
            await retry;
        });

        it("never shares between different sockets, and a real pending departure still holds the leave", async () => {
            const { connection, forwarder, sent, cleanup, join, removals, leave } = setup();
            forwarder.recordingCursor(connection);
            const a = join("a");
            const b = join("b");
            const leavingA = forwarder.unregisterUser(a);
            const leavingB = forwarder.unregisterUser(b);
            expect(leavingB).not.toBe(leavingA);
            await flushPromises();
            expect(removals()).toBe(2);
            sent[1]?.resolve({}); // b is gone, a still pending: the space is not empty
            await leavingB;
            expect(cleanup).not.toHaveBeenCalled();
            sent[0]?.resolve({});
            await leavingA;
            await flushPromises();
            expect(cleanup).toHaveBeenCalledOnce();
            expect(leave()[0]?.recordingMembershipCursor).toBeDefined();
        });

        it("still sends the final leave unnumbered after a real failed departure", async () => {
            const { connection, forwarder, sent, join, leave } = setup();
            forwarder.recordingCursor(connection);
            const socket = join("a");
            const leaving = forwarder.unregisterUser(socket);
            const again = forwarder.unregisterUser(socket);
            await flushPromises();
            sent[0]?.reject(new Error("timeout"));
            await expect(leaving).rejects.toThrow("timeout");
            await expect(again).rejects.toThrow("timeout");
            await flushPromises();
            expect(leave()).toHaveLength(1);
            expect(leave()[0]?.recordingMembershipCursor).toBeUndefined();
        });
    });

    describe("unregisterUser", () => {
        it("should throw an error when the space user id is not found", async () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: false,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });

            const spaceUser = SpaceUser.fromPartial({
                spaceUserId: undefined,
            });

            const mockSocket = mock<PusherWebSocket>({
                getUserData: vi.fn().mockReturnValue({
                    spaceUser,
                }),
            });

            const mockSpace = {
                name: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>([["foo_1", mockSocket]]),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
                spaceStreamToBackPromise: Promise.resolve(mockBackSpaceConnection),
                metadata: new Map(),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            await expect(async () => await spaceForwarder.unregisterUser(mockSocket)).rejects.toThrow();
        });
        it("should throw an error when the user is not found in pusher local connected user", async () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: false,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });

            const spaceUser = SpaceUser.fromPartial({
                spaceUserId: "foo_1",
            });

            const mockSocket = mock<PusherWebSocket>({
                getUserData: vi.fn().mockReturnValue({
                    spaceUser,
                }),
            });

            const mockSpace = {
                name: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>(),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
                spaceStreamToBackPromise: Promise.resolve(mockBackSpaceConnection),
                metadata: new Map(),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            await expect(async () => await spaceForwarder.unregisterUser(mockSocket)).rejects.toThrow();
        });
        it("should unregister user and send removeSpaceUserQuery when user is found in local connected users", async () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: false,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });

            const mockSocket = mock<PusherWebSocket>({
                getUserData: vi.fn().mockReturnValue({
                    spaceUserId: "foo_1",
                    spaces: new Set<string>(),
                }),
            });

            const mockSendQuery = vi.fn().mockResolvedValue({
                $case: "removeSpaceUserAnswer",
                removeSpaceUserAnswer: { spaceName: "test", spaceUserId: "foo_1" },
            });

            const mockSpace = {
                name: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>([["foo_1", mockSocket]]),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
                _localWatchers: new Map<string, PusherWebSocket>(),
                spaceStreamToBackPromise: Promise.resolve(mockBackSpaceConnection),
                metadata: new Map(),
                query: mock<Query>({
                    send: mockSendQuery,
                }),
                cleanup: vi.fn(),
                isEmpty: vi.fn().mockReturnValue(true),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            await spaceForwarder.unregisterUser(mockSocket);
            await flushPromises();

            expect(mockSendQuery).toHaveBeenCalledWith({
                $case: "removeSpaceUserQuery",
                removeSpaceUserQuery: { spaceName: "test", spaceUserId: "foo_1" },
            });
            expect(mockSendQuery).toHaveBeenCalledOnce();
        });

        it("shouldn't call cleanup when there are still local connected users", async () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: false,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });
            const mockSocket = mock<PusherWebSocket>({
                getUserData: vi.fn().mockReturnValue({
                    spaceUserId: "foo_1",
                    spaces: new Set<string>(),
                }),
            });
            const cleanupMock = vi.fn();
            const mockSendQuery = vi.fn().mockResolvedValue({
                $case: "removeSpaceUserAnswer",
                removeSpaceUserAnswer: { spaceName: "test", spaceUserId: "foo_1" },
            });
            const mockSpace = {
                name: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>([
                    ["foo_1", mockSocket],
                    ["foo_2", mockSocket],
                ]),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>([
                    [
                        mockSocket,
                        SpaceUser.fromPartial({
                            spaceUserId: "foo_1",
                        }),
                    ],
                    [
                        mockSocket,
                        SpaceUser.fromPartial({
                            spaceUserId: "foo_2",
                        }),
                    ],
                ]),
                _localWatchers: new Map<string, PusherWebSocket>(),
                spaceStreamToBackPromise: Promise.resolve(mockBackSpaceConnection),
                metadata: new Map(),
                cleanup: cleanupMock,
                query: mock<Query>({
                    send: mockSendQuery,
                }),
                isEmpty: vi.fn().mockReturnValue(false),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            await spaceForwarder.unregisterUser(mockSocket);
            await flushPromises();

            expect(cleanupMock).not.toHaveBeenCalled();
            expect(mockSendQuery).toHaveBeenCalledOnce();
            expect(mockSendQuery).toHaveBeenCalledWith({
                $case: "removeSpaceUserQuery",
                removeSpaceUserQuery: { spaceName: "test", spaceUserId: "foo_1" },
            });
        });
    });

    describe("forwardMessageToSpaceBack", () => {
        it("should forward to back", async () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: false,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });

            const mockSpace = {
                name: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>(),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
                _localWatchers: new Map<string, PusherWebSocket>(),
                spaceStreamToBackPromise: Promise.resolve(mockBackSpaceConnection),
                metadata: new Map(),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            spaceForwarder.forwardMessageToSpaceBack({
                $case: "updateSpaceMetadataPusherToBackMessage",
                updateSpaceMetadataPusherToBackMessage: {
                    senderId: "",
                    spaceName: "test",
                    metadata: JSON.stringify({
                        "metadata-1": "value-1",
                    }),
                },
            });
            await flushPromises();

            expect(mockWriteFunction).toHaveBeenCalledWith(
                {
                    message: {
                        $case: "updateSpaceMetadataPusherToBackMessage",
                        updateSpaceMetadataPusherToBackMessage: {
                            senderId: "",
                            spaceName: "test",
                            metadata: JSON.stringify({
                                "metadata-1": "value-1",
                            }),
                        },
                    },
                },
                expect.any(Function),
            );
            expect(mockWriteFunction).toHaveBeenCalledOnce();
        });

        it("should throw an error when spaceStreamToBackPromise is undefined", () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: false,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });

            const mockSpace = {
                name: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>(),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
                _localWatchers: new Map<string, PusherWebSocket>(),
                spaceStreamToBackPromise: undefined,
                metadata: new Map(),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            expect(() =>
                spaceForwarder.forwardMessageToSpaceBack({
                    $case: "updateSpaceMetadataPusherToBackMessage",
                    updateSpaceMetadataPusherToBackMessage: {
                        senderId: "",
                        spaceName: "test",
                        metadata: JSON.stringify({
                            "metadata-1": "value-1",
                        }),
                    },
                }),
            ).toThrow();
        });

        it("should not write when the space back connection is closed", async () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();
            const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: true,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });

            const mockSpace = {
                name: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>(),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
                _localWatchers: new Map<string, PusherWebSocket>(),
                spaceStreamToBackPromise: Promise.resolve(mockBackSpaceConnection),
                metadata: new Map(),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            spaceForwarder.forwardMessageToSpaceBack({
                $case: "updateSpaceMetadataPusherToBackMessage",
                updateSpaceMetadataPusherToBackMessage: {
                    senderId: "",
                    spaceName: "test",
                    metadata: JSON.stringify({
                        "metadata-1": "value-1",
                    }),
                },
            });
            await flushPromises();

            expect(mockWriteFunction).not.toHaveBeenCalled();
            expect(consoleWarnSpy).toHaveBeenCalledWith(
                "Trying to forward message to space back but the connection is closed",
                {
                    spaceName: "test",
                    messageCase: "updateSpaceMetadataPusherToBackMessage",
                },
            );

            consoleWarnSpy.mockRestore();
        });
    });

    describe("syncLocalUsersWithServer", () => {
        it("should forward to back", async () => {
            const callbackMap = new Map<string, (...args: unknown[]) => void>();

            const mockWriteFunction = vi.fn();

            const mockBackSpaceConnection = mock<BackSpaceConnection>({
                write: mockWriteFunction,
                closed: false,
                on: vi.fn().mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
                    callbackMap.set(event, callback);
                    return mockBackSpaceConnection;
                }),
            });

            const spaceUser = SpaceUser.fromPartial({
                spaceUserId: "foo_1",
            });

            const mockSocket = mock<PusherWebSocket>({
                getUserData: vi.fn().mockReturnValue({
                    spaceUserId: "foo_1",
                }),
            });

            const mockSpace = {
                name: "test",
                _localConnectedUser: new Map<string, PusherWebSocket>([["foo_1", mockSocket]]),
                _localWatchers: new Map<string, PusherWebSocket>(),
                _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>([[mockSocket, spaceUser]]),
                spaceStreamToBackPromise: Promise.resolve(mockBackSpaceConnection),
                metadata: new Map(),
            } as unknown as Space;

            const spaceForwarder = new SpaceToBackForwarder(mockSpace, eventProcessor);

            spaceForwarder.syncLocalUsersWithServer([spaceUser]);
            await flushPromises();

            expect(mockWriteFunction).toHaveBeenCalledWith(
                {
                    message: {
                        $case: "syncSpaceUsersMessage",
                        syncSpaceUsersMessage: { spaceName: "test", users: [spaceUser] },
                    },
                },
                expect.any(Function),
            );
            expect(mockWriteFunction).toHaveBeenCalledOnce();
        });
    });
});
