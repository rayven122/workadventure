import { Subject } from "rxjs";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rooms: [] as Array<{ destroy: ReturnType<typeof vi.fn>; dispatchStream: ReturnType<typeof vi.fn> }> }));
vi.mock("../../src/front/Livekit/LiveKitRoom", () => ({
    LiveKitRoom: class {
        destroy = vi.fn();
        dispatchStream = vi.fn().mockResolvedValue(undefined);
        prepareConnection = vi.fn().mockResolvedValue(undefined);
        joinRoom = vi.fn().mockResolvedValue(undefined);
        constructor() { mocks.rooms.push(this); }
    },
}));
vi.mock("../../src/front/Stores/MediaStore", () => ({ streamingMegaphoneStore: { set: vi.fn() } }));
import { LivekitConnection } from "../../src/front/Livekit/LivekitConnection";
import { CommunicationMessageType } from "../../src/front/Space/SpacePeerManager/CommunicationMessageType";

describe("LivekitConnection room switching", () => {
    it("destroys the old room and republishes the latest stream when reinvited", async () => {
        mocks.rooms.length = 0;
        const invitations = new Subject<unknown>();
        const disconnects = new Subject<unknown>();
        const space = { observePrivateEvent: (type: string) => type === CommunicationMessageType.LIVEKIT_INVITATION_MESSAGE ? invitations : disconnects };
        const connection = new LivekitConnection(space as never, {} as never, {} as never, {} as never, { set: vi.fn() } as never);
        const stream = {} as MediaStream;
        await connection.dispatchStream(stream);
        invitations.next({ livekitInvitationMessage: { serverUrl: "wss://example.test", token: "first" } });
        await vi.waitFor(() => expect(mocks.rooms[0]?.dispatchStream).toHaveBeenCalledWith(stream));
        invitations.next({ livekitInvitationMessage: { serverUrl: "wss://example.test", token: "second" } });
        await vi.waitFor(() => expect(mocks.rooms[1]?.dispatchStream).toHaveBeenCalledWith(stream));
        expect(mocks.rooms[0].destroy).toHaveBeenCalledOnce();
        connection.destroy();
    });
});
