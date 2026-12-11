import { describe, expect, it, vi } from "vitest";
import { AutomaticAudioPublisher, type AudioPublisherRoom } from "../../src/front/Livekit/AutomaticAudioPublisher";

function createRoom() {
    return {
        connect: vi.fn().mockResolvedValue(undefined),
        publish: vi.fn().mockResolvedValue(undefined),
        unpublish: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined),
    } satisfies AudioPublisherRoom;
}

type TestTrack = { readyState: string; stop: ReturnType<typeof vi.fn> };

function stream(track: TestTrack): MediaStream {
    return { getAudioTracks: () => [track], getVideoTracks: () => [{ kind: "video" }] } as unknown as MediaStream;
}

function track(): TestTrack {
    return { readyState: "live", stop: vi.fn() };
}

describe("AutomaticAudioPublisher", () => {
    it("refuses non-TLS and credential-bearing recording endpoints", async () => {
        const room = createRoom();
        const publisher = new AutomaticAudioPublisher(() => room);
        await expect(publisher.start("id", "http://host.invalid", "token")).rejects.toThrow("audio_publisher_invalid");
        await expect(publisher.start("id", "wss://user:pass@host.invalid", "token")).rejects.toThrow("audio_publisher_invalid");
        expect(room.connect).not.toHaveBeenCalled();
    });
    it("publishes only the microphone to a separate room, and does not stop the source track", async () => {
        const room = createRoom();
        const publisher = new AutomaticAudioPublisher(() => room);
        const audio = track();
        await publisher.updateStream(stream(audio));
        await publisher.start("id", "wss://example.invalid", "token");
        expect(room.connect).toHaveBeenCalledOnce();
        expect(room.publish).toHaveBeenCalledWith(audio);
        expect(room.publish).toHaveBeenCalledTimes(1);
        await publisher.stop("id");
        expect(room.disconnect).toHaveBeenCalledOnce();
        expect(audio.stop).not.toHaveBeenCalled();
    });

    it("stops an invitation while connecting without publishing after disconnect", async () => {
        let resolve!: () => void;
        let entered!: () => void;
        const connected = new Promise<void>((done) => { entered = done; });
        const room = createRoom();
        room.connect.mockImplementationOnce(() => {
            entered();
            return new Promise<void>((done) => { resolve = done; });
        });
        const publisher = new AutomaticAudioPublisher(() => room);
        await publisher.updateStream(stream(track()));
        const starting = publisher.start("id", "wss://example.invalid", "token");
        await connected;
        const stopping = publisher.stop("id");
        resolve();
        await Promise.all([starting, stopping]);
        expect(room.disconnect).toHaveBeenCalledOnce();
        expect(room.publish).not.toHaveBeenCalled();
    });

    it("replaces the microphone without stopping either track and ignores a stale stop", async () => {
        const first = createRoom();
        const second = createRoom();
        const publisher = new AutomaticAudioPublisher(vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second));
        const oldTrack = track();
        const newTrack = track();
        await publisher.updateStream(stream(oldTrack));
        await publisher.start("old", "wss://example.invalid", "token");
        await publisher.updateStream(stream(newTrack));
        expect(first.unpublish).toHaveBeenCalledWith(oldTrack);
        await publisher.start("new", "wss://example.invalid", "token");
        await publisher.stop("old");
        expect(second.disconnect).not.toHaveBeenCalled();
        await publisher.destroy();
        expect(second.disconnect).toHaveBeenCalledOnce();
        expect(oldTrack.stop).not.toHaveBeenCalled();
        expect(newTrack.stop).not.toHaveBeenCalled();
    });

    it("publishes a microphone that becomes available after the recording room connects", async () => {
        const room = createRoom();
        const publisher = new AutomaticAudioPublisher(() => room);
        await publisher.start("id", "wss://example.invalid", "token");
        expect(room.publish).not.toHaveBeenCalled();
        const audio = track();
        await publisher.updateStream(stream(audio));
        expect(room.publish).toHaveBeenCalledWith(audio);
        await publisher.destroy();
    });

    it("cleans up a failed recording connection without touching the source track", async () => {
        const room = createRoom();
        room.connect.mockRejectedValueOnce(new Error("unavailable"));
        const publisher = new AutomaticAudioPublisher(() => room);
        const audio = track();
        await publisher.updateStream(stream(audio));
        await expect(publisher.start("id", "wss://example.invalid", "token")).rejects.toThrow("unavailable");
        expect(room.disconnect).toHaveBeenCalledOnce();
        expect(audio.stop).not.toHaveBeenCalled();
    });
});
