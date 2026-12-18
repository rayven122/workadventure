import { afterEach, describe, expect, it, vi } from "vitest";
import { SpaceUser } from "@workadventure/messages";
import { LivekitCommunicationStrategy } from "../src/Model/Strategies/LivekitCommunicationStrategy";
import type { ICommunicationSpace } from "../src/Model/Interfaces/ICommunicationSpace";

function createUser(spaceUserId: string): SpaceUser {
    return SpaceUser.fromPartial({
        spaceUserId,
        uuid: `uuid-${spaceUserId}`,
        name: spaceUserId,
    });
}

describe("LivekitCommunicationStrategy", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("does not issue a new media token while recording has not ended", async () => {
        vi.stubEnv("RAYVEN_RECORDING_CONSENT_REQUIRED", "true");
        const issue = vi.fn().mockResolvedValue("token");
        const space = {
            getRecordingState: () => ({ isRecording: true, recorder: "a", status: "stopping" }),
            getSpaceName: () => "test-space",
            dispatchPrivateEvent: vi.fn(),
        } as unknown as ICommunicationSpace;
        const strategy = new LivekitCommunicationStrategy(space, { generateToken: issue } as never);
        const invoke = strategy as unknown as { sendLivekitInvitationMessage(user: SpaceUser): Promise<void> };
        await expect(invoke.sendLivekitInvitationMessage(createUser("new"))).rejects.toThrow("admission blocked");
        expect(issue).not.toHaveBeenCalled();
        expect(space.dispatchPrivateEvent).not.toHaveBeenCalled();
    });

    it("waits for the matching Egress to stop before issuing a new token", async () => {
        vi.stubEnv("RAYVEN_RECORDING_CONSENT_REQUIRED", "true");
        const sequence: string[] = [];
        const space = {
            getRecordingState: () => ({ isRecording: true, recorder: "a", status: "recording" }),
            getRecordingEgressId: () => "egress-1",
            getSpaceName: () => "test-space",
            stopRecordingByServer: vi.fn(async () => { sequence.push("stop-requested"); }),
            dispatchPrivateEvent: vi.fn(() => { sequence.push("dispatched"); }),
        } as unknown as ICommunicationSpace;
        const service = {
            confirmRecordingStopped: vi.fn(async () => { sequence.push("confirmed-terminal"); return true; }),
            generateToken: vi.fn(async () => { sequence.push("issued"); return "token"; }),
            getLivekitFrontendUrl: () => "wss://livekit.test",
        };
        const strategy = new LivekitCommunicationStrategy(space, service as never);
        const invoke = strategy as unknown as { sendLivekitInvitationMessage(user: SpaceUser): Promise<void> };
        await invoke.sendLivekitInvitationMessage(createUser("new"));
        expect(sequence).toEqual(["stop-requested", "confirmed-terminal", "issued", "dispatched"]);
        expect(service.confirmRecordingStopped).toHaveBeenCalledWith("egress-1", "test-space");
    });
    it("stops recording through the server path when the last streaming user leaves",async () => {
        const dispatchPrivateEvent = vi.fn();
        const stopRecordingByServer = vi.fn().mockResolvedValue(undefined);

        const space: ICommunicationSpace = {
            getAllUsers: () => [],
            getUsersInFilter: () => [],
            getUsersToNotify: () => [],
            getRecordingState: () => ({ isRecording: true, recorder: "recorder-1", status: "recording" }),
            dispatchPrivateEvent,
            dispatchPublicEvent: vi.fn(),
            getSpaceName: () => "test-space",
            getPropertiesToSync: () => [],
            publishMetadata: vi.fn(),
            stopRecordingByServer,
            getUser: vi.fn(),
        };

        const livekitService = {
            deleteRoom: vi.fn().mockResolvedValue(undefined),
        };

        const strategy = new LivekitCommunicationStrategy(space, livekitService as never);
        const streamer = createUser("streamer-1");
        const receiver = createUser("listener-1");

        (
            strategy as unknown as {
                streamingUsers: Map<string, SpaceUser>;
                receivingUsers: Map<string, SpaceUser>;
            }
        ).streamingUsers.set(streamer.spaceUserId, streamer);
        (
            strategy as unknown as {
                streamingUsers: Map<string, SpaceUser>;
                receivingUsers: Map<string, SpaceUser>;
            }
        ).receivingUsers.set(receiver.spaceUserId, receiver);

        strategy.deleteUser(streamer);

        await vi.waitFor(() => {
            expect(stopRecordingByServer).toHaveBeenCalled();
            expect(livekitService.deleteRoom).toHaveBeenCalledWith("test-space");
        });
    });

    it("keeps recording running while another streaming user remains", async () => {
        const space: ICommunicationSpace = {
            getAllUsers: () => [],
            getUsersInFilter: () => [],
            getUsersToNotify: () => [],
            getRecordingState: () => ({ isRecording: true, recorder: "recorder-1", status: "recording" }),
            dispatchPrivateEvent: vi.fn(),
            dispatchPublicEvent: vi.fn(),
            getSpaceName: () => "test-space",
            getPropertiesToSync: () => [],
            publishMetadata: vi.fn(),
            stopRecordingByServer: vi.fn().mockResolvedValue(undefined),
            getUser: vi.fn(),
        };

        const livekitService = {
            deleteRoom: vi.fn().mockResolvedValue(undefined),
        };

        const strategy = new LivekitCommunicationStrategy(space, livekitService as never);
        const firstStreamer = createUser("streamer-1");
        const secondStreamer = createUser("streamer-2");

        (
            strategy as unknown as {
                streamingUsers: Map<string, SpaceUser>;
            }
        ).streamingUsers.set(firstStreamer.spaceUserId, firstStreamer);
        (
            strategy as unknown as {
                streamingUsers: Map<string, SpaceUser>;
            }
        ).streamingUsers.set(secondStreamer.spaceUserId, secondStreamer);

        strategy.deleteUser(firstStreamer);

        await vi.waitFor(() => {
            expect(
                (
                    strategy as unknown as {
                        streamingUsers: Map<string, SpaceUser>;
                    }
                ).streamingUsers.has(secondStreamer.spaceUserId)
            ).toBe(true);
        });

        expect(space.stopRecordingByServer).not.toHaveBeenCalled();
        expect(livekitService.deleteRoom).not.toHaveBeenCalled();
    });
});
