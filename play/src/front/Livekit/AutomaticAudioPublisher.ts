import type { Readable, Unsubscriber } from "svelte/store";
import { Room, Track } from "livekit-client";
import type { LocalTrackStoreValue } from "../Stores/LocalStreamTypes";

/** What a recording room may receive. Camera and screen share are only the user's own, already shown tracks. */
export type PublishedSource = "microphone" | "camera" | "screen_share";
const SOURCES: readonly PublishedSource[] = ["microphone", "camera", "screen_share"];

/** A separate, publish-only room. It never stops the user's own tracks. */
export interface AudioPublisherRoom {
    connect(url: string, token: string, iceServers?: RTCIceServer[]): Promise<void>;
    publish(track: MediaStreamTrack, source: PublishedSource): Promise<void>;
    unpublish(track: MediaStreamTrack): Promise<void>;
    disconnect(): Promise<void>;
}

function createRoom(): AudioPublisherRoom {
    const room = new Room({ stopLocalTrackOnUnpublish: false });
    return {
        connect: async (url, token, iceServers = []) => {
            // OPS-294: with a relay, LiveKit's own list is replaced; direct candidates are still tried first.
            await room.connect(url, token, {
                autoSubscribe: false,
                ...(iceServers.length > 0 ? { rtcConfig: { iceServers } } : {}),
            });
        },
        publish: async (track, source) => {
            await room.localParticipant.publishTrack(track, {
                source:
                    source === "camera"
                        ? Track.Source.Camera
                        : source === "screen_share"
                          ? Track.Source.ScreenShare
                          : Track.Source.Microphone,
            });
        },
        unpublish: async (track) => {
            await room.localParticipant.unpublishTrack(track, false);
        },
        disconnect: async () => {
            await room.disconnect(false);
        },
    };
}

/**
 * The server decides what may be recorded (OPS-275): read only the grant of the
 * short-lived token. Anything unreadable falls back to the microphone alone.
 */
export function allowedRecordingSources(token: string): Set<PublishedSource> {
    try {
        const part = token.split(".")[1] ?? "";
        const json = atob(
            part
                .replace(/-/g, "+")
                .replace(/_/g, "/")
                .padEnd(Math.ceil(part.length / 4) * 4, "="),
        );
        const payload: unknown = JSON.parse(json);
        const sources =
            payload &&
            typeof payload === "object" &&
            "video" in payload &&
            payload.video &&
            typeof payload.video === "object"
                ? "canPublishSources" in payload.video
                    ? payload.video.canPublishSources
                    : undefined
                : undefined;
        if (!Array.isArray(sources)) return new Set(["microphone"]);
        return new Set(SOURCES.filter((source) => sources.includes(source)));
    } catch {
        return new Set(["microphone"]);
    }
}

export type InvitedIceServer = { urls: string[]; username: string; credential: string };

// OPS-294: only Cloudflare's relay, as the server already filtered it.
const ALLOWED_ICE_URL = /^(stun|turns?):(stun|turn)\.cloudflare\.com(:\d{2,5})?(\?transport=(udp|tcp))?$/;

export function recordingIceServers(servers: readonly InvitedIceServer[] | undefined): RTCIceServer[] {
    const result: RTCIceServer[] = [];
    for (const server of servers ?? []) {
        const urls = server.urls.filter((url) => ALLOWED_ICE_URL.test(url));
        if (urls.length === 0) continue;
        result.push(
            server.username && server.credential
                ? { urls, username: server.username, credential: server.credential }
                : { urls: urls.filter((url) => url.startsWith("stun:")) },
        );
    }
    return result.filter((server) => (Array.isArray(server.urls) ? server.urls.length > 0 : Boolean(server.urls)));
}

function live(track: MediaStreamTrack | undefined): MediaStreamTrack | undefined {
    return track && track.readyState === "live" && track.enabled !== false ? track : undefined;
}

// LiveKit grants both the conversation and scripting audio as microphone tracks.
type RecordingSlot = PublishedSource | "conversation";

type Current = {
    id: string;
    room: AudioPublisherRoom;
    allowed: Set<PublishedSource>;
    tracks: Map<RecordingSlot, MediaStreamTrack>;
};

export class AutomaticAudioPublisher {
    private generation = 0;
    private current: Current | undefined;
    private requestedId: string | undefined;
    private stream: MediaStream | undefined;
    private microphoneTrack: MediaStreamTrack | undefined;
    private unsubscribeMicrophone: Unsubscriber | undefined;
    private screen: MediaStream | undefined;
    private pending: Promise<void> = Promise.resolve();
    private destroyed = false;

    constructor(
        private readonly roomFactory: () => AudioPublisherRoom = createRoom,
        /** Drives the "recording" indicator while this browser sends to a recording room. */
        private readonly onActiveChange: (active: boolean) => void = () => undefined,
        private readonly microphone?: Readable<LocalTrackStoreValue | undefined>,
    ) {}

    start(id: string, url: string, token: string, iceServers: readonly InvitedIceServer[] = []): Promise<void> {
        if (this.destroyed || !id || !url || !token) return Promise.reject(new Error("audio_publisher_invalid"));
        try {
            const endpoint = new URL(url);
            if (endpoint.protocol !== "wss:" || endpoint.username || endpoint.password || endpoint.hash) {
                return Promise.reject(new Error("audio_publisher_invalid"));
            }
        } catch {
            return Promise.reject(new Error("audio_publisher_invalid"));
        }
        this.requestedId = id;
        const generation = ++this.generation;
        return this.enqueue(async () => {
            await this.clearCurrent();
            if (generation !== this.generation || this.destroyed) return;
            const room = this.roomFactory();
            this.current = { id, room, allowed: allowedRecordingSources(token), tracks: new Map() };
            try {
                await room.connect(url, token, recordingIceServers(iceServers));
                if (generation !== this.generation || this.destroyed) {
                    await this.clearCurrent();
                    return;
                }
                this.onActiveChange(true);
                // dispatchStream only carries scripting API streams. Normal conversations use the
                // processed local microphone, gated by this space's audio publishing permission.
                if (this.current.allowed.has("microphone")) {
                    this.unsubscribeMicrophone = this.microphone?.subscribe((value) => {
                        this.microphoneTrack = value?.type === "success" ? value.track : undefined;
                        this.enqueue(() => this.syncSource(generation, "conversation")).catch(() => {
                            console.error("automatic_audio_publisher_update_failed");
                            if (generation === this.generation) return this.stop(id);
                            return undefined;
                        });
                    });
                }
                await this.syncTracks(generation);
            } catch (error) {
                await this.clearCurrent();
                throw error;
            }
        });
    }

    /** The user's own published stream: microphone, and the camera when it is on. */
    updateStream(stream: MediaStream): Promise<void> {
        this.stream = stream;
        const generation = this.generation;
        return this.enqueue(() => this.syncTracks(generation));
    }

    /** The user's own screen share, or undefined when it stops. */
    updateScreen(stream: MediaStream | undefined): Promise<void> {
        this.screen = stream;
        const generation = this.generation;
        return this.enqueue(() => this.syncTracks(generation));
    }

    stop(id: string): Promise<void> {
        if (this.requestedId !== id) return Promise.resolve();
        this.requestedId = undefined;
        ++this.generation;
        return this.enqueue(() => this.clearCurrent());
    }

    destroy(): Promise<void> {
        this.destroyed = true;
        this.requestedId = undefined;
        ++this.generation;
        return this.enqueue(() => this.clearCurrent());
    }

    private enqueue(action: () => Promise<void>): Promise<void> {
        const result = this.pending.then(action);
        this.pending = result.catch(() => undefined);
        return result;
    }

    private wanted(source: RecordingSlot): MediaStreamTrack | undefined {
        if (source === "conversation") return live(this.microphoneTrack);
        if (source === "microphone") return this.stream?.getAudioTracks().find((t) => t.readyState === "live");
        if (source === "camera") return live(this.stream?.getVideoTracks().find((t) => live(t)));
        return live(this.screen?.getVideoTracks().find((t) => live(t)));
    }

    /** Sources are synced one after another so a room never sees concurrent publish calls. */
    private syncTracks(generation: number): Promise<void> {
        return SOURCES.reduce(
            (previous, source) => previous.then(() => this.syncSource(generation, source)),
            this.syncSource(generation, "conversation"),
        );
    }

    private async syncSource(generation: number, slot: RecordingSlot): Promise<void> {
        const current = this.current;
        if (!current || generation !== this.generation || this.destroyed) return;
        const source = slot === "conversation" ? "microphone" : slot;
        const track = current.allowed.has(source) ? this.wanted(slot) : undefined;
        const published = current.tracks.get(slot);
        if (track === published) return;
        if (published) {
            await current.room.unpublish(published);
            current.tracks.delete(slot);
        }
        if (!track || generation !== this.generation || this.destroyed) return;
        await current.room.publish(track, source);
        current.tracks.set(slot, track);
    }

    private async clearCurrent(): Promise<void> {
        const current = this.current;
        this.unsubscribeMicrophone?.();
        this.unsubscribeMicrophone = undefined;
        this.microphoneTrack = undefined;
        this.current = undefined;
        if (!current) return;
        try {
            await current.room.disconnect();
        } finally {
            this.onActiveChange(false);
        }
    }
}
