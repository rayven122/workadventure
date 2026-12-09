import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";

vi.mock("../../src/pusher/enums/EnvironmentVariable", () => import("./mocks/pusherEnvironmentVariableMock"));

import { SocketManager } from "../../src/pusher/services/SocketManager";
import type { Query } from "../../src/pusher/models/SpaceQuery";
import type { SpaceInterface } from "../../src/pusher/models/Space";
import type { PusherWebSocket } from "../../src/pusher/services/PusherWebSocket";

describe("SocketManager recording queries", () => {
    const createClient = (overrides: Partial<ReturnType<PusherWebSocket["getUserData"]>> = {}): PusherWebSocket => {
        const socketData = {
            canRecord: true,
            spaceUserId: "space-user-1",
            spaces: new Set<string>(["world.space-name"]),
            joinSpacesPromise: new Map<string, Promise<void>>(),
            ...overrides,
        };

        return mock<PusherWebSocket>({
            getUserData: vi.fn().mockReturnValue(socketData),
        });
    };

    it("rejects start recording when the user cannot record", async () => {
        const manager = new SocketManager();
        const client = createClient({ canRecord: false });
        const querySend = vi.fn();
        const space = mock<SpaceInterface>({
            name: "world.space-name",
            query: mock<Query>({
                send: querySend,
            }),
        });

        (manager as unknown as { spaces: Map<string, SpaceInterface> }).spaces.set("world.space-name", space);

        await expect(
            manager.handleStartRecording(client, "world.space-name", {
                signal: new AbortController().signal,
            })
        ).rejects.toThrow("You are not allowed to record");
        expect(querySend).not.toHaveBeenCalled();
    });

    it("forwards consent with the verified socket identity, and rejects anonymous users", async () => {
        const manager = new SocketManager();
        const querySend = vi.fn().mockResolvedValue({
            $case: "approveSpaceRecordingConsentAnswer",
            approveSpaceRecordingConsentAnswer: {},
        });
        const space = mock<SpaceInterface>({
            name: "world.space-name",
            query: mock<Query>({ send: querySend }),
        });
        (manager as unknown as { spaces: Map<string, SpaceInterface> }).spaces.set("world.space-name", space);
        const signal = new AbortController().signal;
        const client = createClient({ isLogged: true, userUuid: "authenticated-user" });
        await manager.handleApproveRecordingConsent(client, "world.space-name", "challenge", { signal });
        expect(querySend).toHaveBeenCalledWith({
            $case: "approveSpaceRecordingConsentQuery",
            approveSpaceRecordingConsentQuery: {
                spaceName: "world.space-name", spaceUserId: "space-user-1", userUuid: "authenticated-user", challengeId: "challenge",
            },
        }, { signal, timeout: 60_000 });
        await expect(manager.handleApproveRecordingConsent(
            createClient({ isLogged: false, userUuid: "anonymous" }), "world.space-name", "challenge", { signal }
        )).rejects.toThrow("Participant not in space");
        expect(querySend).toHaveBeenCalledTimes(1);
    });

    it("forwards start and stop recording queries with the socket space user id and recording timeout", async () => {
        const manager = new SocketManager();
        const client = createClient();
        const signal = new AbortController().signal;
        const querySend = vi
            .fn()
            .mockResolvedValueOnce({
                $case: "startSpaceRecordingAnswer",
                startSpaceRecordingAnswer: {},
            })
            .mockResolvedValueOnce({
                $case: "stopSpaceRecordingAnswer",
                stopSpaceRecordingAnswer: {},
            });
        const space = mock<SpaceInterface>({
            name: "world.space-name",
            query: mock<Query>({
                send: querySend,
            }),
        });

        (manager as unknown as { spaces: Map<string, SpaceInterface> }).spaces.set("world.space-name", space);

        await manager.handleStartRecording(client, "world.space-name", { signal });
        await manager.handleStopRecording(client, "world.space-name", { signal });

        expect(querySend).toHaveBeenNthCalledWith(
            1,
            {
                $case: "startSpaceRecordingQuery",
                startSpaceRecordingQuery: {
                    spaceName: "world.space-name",
                    spaceUserId: "space-user-1",
                },
            },
            {
                signal,
                timeout: 60_000,
            }
        );
        expect(querySend).toHaveBeenNthCalledWith(
            2,
            {
                $case: "stopSpaceRecordingQuery",
                stopSpaceRecordingQuery: {
                    spaceName: "world.space-name",
                    spaceUserId: "space-user-1",
                },
            },
            {
                signal,
                timeout: 60_000,
            }
        );
    });
});
