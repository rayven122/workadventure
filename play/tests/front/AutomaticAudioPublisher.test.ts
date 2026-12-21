import { writable } from "svelte/store";
import { describe, expect, it, vi } from "vitest";
import type { LocalTrackStoreValue } from "../../src/front/Stores/LocalStreamTypes";
import { deriveSwitchStore } from "../../src/front/Stores/InterruptorStore";
import {
    allowedRecordingSources,
    AutomaticAudioPublisher,
    recordingIceServers,
    type AudioPublisherRoom,
} from "../../src/front/Livekit/AutomaticAudioPublisher";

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
    it("keeps the conversation microphone during scripted audio and on the next invitation", async () => {
        const first = createRoom();
        const second = createRoom();
        const audio = track() as unknown as MediaStreamTrack;
        const script = track();
        const mic = writable<LocalTrackStoreValue>({ type: "success", track: audio });
        const publisher = new AutomaticAudioPublisher(
            vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second),
            undefined,
            mic,
        );
        await publisher.start("one", "wss://example.invalid", "token");
        await publisher.updateStream(stream(script));
        expect(first.publish).toHaveBeenCalledWith(audio, "microphone");
        expect(first.publish).toHaveBeenCalledWith(script, "microphone");
        expect(first.unpublish).not.toHaveBeenCalled();
        await publisher.stop("one");
        script.readyState = "ended";
        await publisher.start("two", "wss://example.invalid", "token");
        expect(second.publish).toHaveBeenCalledExactlyOnceWith(audio, "microphone");
        await publisher.destroy();
    });

    it("records the conversation microphone without scripted dispatch and follows space permission and mute", async () => {
        const room = createRoom();
        const source = track();
        const audio = source as unknown as MediaStreamTrack;
        const replacement = track() as unknown as MediaStreamTrack;
        const mic = writable<LocalTrackStoreValue>({ type: "success", track: audio });
        const allowed = writable(false);
        const publisher = new AutomaticAudioPublisher(() => room, undefined, deriveSwitchStore(mic, allowed));
        await publisher.start("id", "wss://example.invalid", "token");
        expect(room.publish).not.toHaveBeenCalled();
        allowed.set(true);
        await vi.waitFor(() => expect(room.publish).toHaveBeenCalledWith(audio, "microphone"));
        mic.set({ type: "success", track: undefined });
        await vi.waitFor(() => expect(room.unpublish).toHaveBeenCalledWith(audio));
        mic.set({ type: "success", track: replacement });
        await vi.waitFor(() => expect(room.publish).toHaveBeenCalledWith(replacement, "microphone"));
        allowed.set(false);
        await vi.waitFor(() => expect(room.unpublish).toHaveBeenCalledWith(replacement));
        await publisher.stop("id");
        allowed.set(true);
        await publisher.destroy();
        expect(room.publish).toHaveBeenCalledTimes(2);
        expect(source.stop).not.toHaveBeenCalled();
    });
    it("refuses non-TLS and credential-bearing recording endpoints", async () => {
        const room = createRoom();
        const publisher = new AutomaticAudioPublisher(() => room);
        await expect(publisher.start("id", "http://host.invalid", "token")).rejects.toThrow("audio_publisher_invalid");
        await expect(publisher.start("id", "wss://user:pass@host.invalid", "token")).rejects.toThrow(
            "audio_publisher_invalid",
        );
        expect(room.connect).not.toHaveBeenCalled();
    });
    it("connects through the invited Cloudflare relay only (OPS-294)", async () => {
        const room = createRoom();
        const publisher = new AutomaticAudioPublisher(() => room);
        await publisher.start("id", "wss://example.invalid", "token", [
            { urls: ["stun:stun.cloudflare.com:3478"], username: "", credential: "" },
            {
                urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turn:relay.example.com:3478"],
                username: "u",
                credential: "c",
            },
            { urls: ["turn:relay.example.com:3478"], username: "u", credential: "c" },
        ]);
        expect(room.connect).toHaveBeenCalledWith("wss://example.invalid", "token", [
            { urls: ["stun:stun.cloudflare.com:3478"] },
            { urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: "u", credential: "c" },
        ]);
        await publisher.stop("id");
        expect(recordingIceServers(undefined)).toEqual([]);
        expect(
            recordingIceServers([{ urls: ["turn:turn.cloudflare.com:3478"], username: "", credential: "" }]),
        ).toEqual([]);
    });
    it("publishes only the microphone to a separate room, and does not stop the source track", async () => {
        const room = createRoom();
        const publisher = new AutomaticAudioPublisher(() => room);
        const audio = track();
        await publisher.updateStream(stream(audio));
        await publisher.start("id", "wss://example.invalid", "token");
        expect(room.connect).toHaveBeenCalledOnce();
        expect(room.publish).toHaveBeenCalledWith(audio, "microphone");
        expect(room.publish).toHaveBeenCalledTimes(1);
        await publisher.stop("id");
        expect(room.disconnect).toHaveBeenCalledOnce();
        expect(audio.stop).not.toHaveBeenCalled();
    });

    it("stops an invitation while connecting without publishing after disconnect", async () => {
        let resolve!: () => void;
        let entered!: () => void;
        const connected = new Promise<void>((done) => {
            entered = done;
        });
        const room = createRoom();
        room.connect.mockImplementationOnce(() => {
            entered();
            return new Promise<void>((done) => {
                resolve = done;
            });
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
        expect(room.publish).toHaveBeenCalledWith(audio, "microphone");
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

    describe("camera and screen share (OPS-275)", () => {
        const jwt = (sources: string[]) =>
            `h.${btoa(JSON.stringify({ video: { canPublishSources: sources } })).replace(/=+$/, "")}.s`;
        const video = (enabled = true) => ({ readyState: "live", enabled, stop: vi.fn() });
        const withVideo = (audio: TestTrack, camera?: unknown) =>
            ({
                getAudioTracks: () => [audio],
                getVideoTracks: () => (camera ? [camera] : []),
            }) as unknown as MediaStream;

        it("reads only the sources the server granted, and falls back to the microphone", () => {
            expect([...allowedRecordingSources(jwt(["microphone", "camera", "screen_share"]))]).toEqual([
                "microphone",
                "camera",
                "screen_share",
            ]);
            expect([...allowedRecordingSources(jwt(["microphone"]))]).toEqual(["microphone"]);
            expect([...allowedRecordingSources("not-a-jwt")]).toEqual(["microphone"]);
        });

        it("sends the user's own camera and screen share only when granted and turned on", async () => {
            const room = createRoom();
            const active = vi.fn();
            const publisher = new AutomaticAudioPublisher(() => room, active);
            const audio = track();
            const camera = video();
            await publisher.updateStream(withVideo(audio, camera));
            await publisher.start("id", "wss://example.invalid", jwt(["microphone", "camera", "screen_share"]));
            expect(active).toHaveBeenCalledWith(true);
            expect(room.publish).toHaveBeenCalledWith(audio, "microphone");
            expect(room.publish).toHaveBeenCalledWith(camera, "camera");
            const screen = video();
            await publisher.updateScreen({ getVideoTracks: () => [screen] } as unknown as MediaStream);
            expect(room.publish).toHaveBeenCalledWith(screen, "screen_share");
            await publisher.updateScreen(undefined);
            expect(room.unpublish).toHaveBeenCalledWith(screen);
            await publisher.updateStream(withVideo(audio, video(false)));
            expect(room.unpublish).toHaveBeenCalledWith(camera);
            await publisher.stop("id");
            expect(active).toHaveBeenLastCalledWith(false);
            expect(camera.stop).not.toHaveBeenCalled();
            expect(screen.stop).not.toHaveBeenCalled();
        });

        it("never sends the camera or screen share without the grant", async () => {
            const room = createRoom();
            const publisher = new AutomaticAudioPublisher(() => room);
            await publisher.updateStream(withVideo(track(), video()));
            await publisher.updateScreen({ getVideoTracks: () => [video()] } as unknown as MediaStream);
            await publisher.start("id", "wss://example.invalid", jwt(["microphone"]));
            expect(room.publish).toHaveBeenCalledTimes(1);
            expect(room.publish.mock.calls[0][1]).toBe("microphone");
        });
    });
});
