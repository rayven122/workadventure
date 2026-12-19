import { FilterType, SpaceUser } from "@workadventure/messages";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { EventProcessor } from "../../src/pusher/models/EventProcessor";
import { eventProcessor } from "../../src/pusher/models/eventProcessorInit";
import type { Query } from "../../src/pusher/models/SpaceQuery";
import { SpaceToBackForwarder } from "../../src/pusher/models/SpaceToBackForwarder";
import type { BackSpaceConnection } from "../../src/pusher/models/Websocket/SocketData";
import type { Space } from "../../src/pusher/models/Space";
import { SpaceToFrontDispatcher } from "../../src/pusher/models/SpaceToFrontDispatcher";
import type { PusherWebSocket } from "../../src/pusher/services/PusherWebSocket";

// OPS-479: an older tab (no declared live caption version) never receives caption events.
describe("live caption events and older tabs", () => {
    function setup() {
        const sockets = new Map<string, { socket: PusherWebSocket; emit: ReturnType<typeof vi.fn> }>();
        const withUser = new Map<PusherWebSocket, SpaceUser>();
        for (const [id, version] of [
            ["new-tab", 1],
            ["old-tab", 0],
        ] as const) {
            const emit = vi.fn();
            const socket = mock<PusherWebSocket>({ emitInBatch: emit });
            sockets.set(id, { socket, emit });
            withUser.set(socket, SpaceUser.fromPartial({ spaceUserId: id, liveCaptionVersion: version }));
        }
        const space = {
            name: "world.room",
            localName: "room",
            _localConnectedUser: new Map([...sockets].map(([id, s]) => [id, s.socket])),
            _localConnectedUserWithSpaceUser: withUser,
        } as unknown as Space;
        const dispatcher = new SpaceToFrontDispatcher(space, new EventProcessor());
        return { sockets, dispatcher };
    }

    const sender = SpaceUser.fromPartial({ spaceUserId: "new-tab", name: "synthetic" });

    it("drops caption state and segments for an older tab, delivers them to a supported one", () => {
        const { sockets, dispatcher } = setup();
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        for (const receiverUserId of ["new-tab", "old-tab"]) {
            dispatcher.handleMessage({
                message: {
                    $case: "privateEvent",
                    privateEvent: {
                        spaceName: "world.room",
                        receiverUserId,
                        sender,
                        spaceEvent: {
                            event: {
                                $case: "liveCaptionState",
                                liveCaptionState: {
                                    captionSessionId: "s",
                                    state: 2,
                                    reasonCode: "started",
                                    startedBySpaceUserId: "new-tab",
                                    joined: false,
                                    expiresAtMs: 0,
                                    stateRevision: 1,
                                    shedCount: 0,
                                },
                            },
                        },
                    },
                },
            });
            dispatcher.handleMessage({
                message: {
                    $case: "privateEvent",
                    privateEvent: {
                        spaceName: "world.room",
                        receiverUserId,
                        sender,
                        spaceEvent: {
                            event: {
                                $case: "liveCaptionSegment",
                                liveCaptionSegment: {
                                    captionSessionId: "s",
                                    segmentId: "g",
                                    revision: 1,
                                    isFinal: true,
                                    speakerSpaceUserId: "new-tab",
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
                },
            });
        }
        expect(sockets.get("new-tab")?.emit).toHaveBeenCalledTimes(2);
        expect(sockets.get("old-tab")?.emit).not.toHaveBeenCalled();
    });

    it("still delivers other private events to an older tab", () => {
        const { sockets, dispatcher } = setup();
        dispatcher.handleMessage({
            message: {
                $case: "privateEvent",
                privateEvent: {
                    spaceName: "world.room",
                    receiverUserId: "old-tab",
                    sender,
                    spaceEvent: { event: { $case: "muteAudio", muteAudio: { force: false } } },
                },
            },
        });
        expect(sockets.get("old-tab")?.emit).toHaveBeenCalledOnce();
    });

    it.each([
        [undefined, 0],
        [1, 1],
        [-5, 0],
        [Number.NaN, 0],
        [10_000_000, 1_000],
    ])("stamps the declared version %s as %s on the user sent to the back", async (declared, stamped) => {
        const send = vi.fn().mockResolvedValue({ $case: "addSpaceUserAnswer", addSpaceUserAnswer: {} });
        const connection = mock<BackSpaceConnection>({ write: vi.fn(), closed: false });
        const space = {
            name: "world.room",
            _localConnectedUser: new Map<string, PusherWebSocket>(),
            _localConnectedUserWithSpaceUser: new Map<PusherWebSocket, SpaceUser>(),
            spaceStreamToBackPromise: Promise.resolve(connection),
            metadata: new Map(),
            query: mock<Query>({ send }),
        } as unknown as Space;
        const socket = mock<PusherWebSocket>({
            getUserData: vi.fn().mockReturnValue({ spaceUserId: "u", name: "synthetic", spaces: new Set<string>() }),
        });
        await new SpaceToBackForwarder(space, eventProcessor).registerUser(socket, FilterType.ALL_USERS, declared);
        expect(send.mock.calls[0]?.[0].addSpaceUserQuery.user.liveCaptionVersion).toBe(stamped);
    });
});
