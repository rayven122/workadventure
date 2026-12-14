import { Room, Track } from "livekit-client";

/** A separate, publish-only room. It never stops the user's microphone track. */
export interface AudioPublisherRoom {
    connect(url: string, token: string): Promise<void>;
    publish(track: MediaStreamTrack): Promise<void>;
    unpublish(track: MediaStreamTrack): Promise<void>;
    disconnect(): Promise<void>;
}

function createRoom(): AudioPublisherRoom {
    const room = new Room({ stopLocalTrackOnUnpublish: false });
    return {
        connect: async (url, token) => {
            await room.connect(url, token, { autoSubscribe: false });
        },
        publish: async (track) => {
            await room.localParticipant.publishTrack(track, { source: Track.Source.Microphone });
        },
        unpublish: async (track) => {
            await room.localParticipant.unpublishTrack(track, false);
        },
        disconnect: async () => {
            await room.disconnect(false);
        },
    };
}

export class AutomaticAudioPublisher {
    private generation = 0;
    private current: { id: string; room: AudioPublisherRoom; track?: MediaStreamTrack } | undefined;
    private requestedId: string | undefined;
    private stream: MediaStream | undefined;
    private pending: Promise<void> = Promise.resolve();
    private destroyed = false;

    constructor(private readonly roomFactory: () => AudioPublisherRoom = createRoom) {}

    start(id: string, url: string, token: string): Promise<void> {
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
            this.current = { id, room };
            try {
                await room.connect(url, token);
                if (generation !== this.generation || this.destroyed) {
                    await this.clearCurrent();
                    return;
                }
                await this.syncTrack(generation);
            } catch (error) {
                await this.clearCurrent();
                throw error;
            }
        });
    }

    updateStream(stream: MediaStream): Promise<void> {
        this.stream = stream;
        const generation = this.generation;
        return this.enqueue(() => this.syncTrack(generation));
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

    private async syncTrack(generation: number): Promise<void> {
        const current = this.current;
        if (!current || generation !== this.generation || this.destroyed) return;
        const track = this.stream?.getAudioTracks().find((candidate) => candidate.readyState === "live");
        if (track === current.track) return;
        if (current.track) {
            await current.room.unpublish(current.track);
            current.track = undefined;
        }
        if (!track || generation !== this.generation || this.destroyed) return;
        await current.room.publish(track);
        current.track = track;
    }

    private async clearCurrent(): Promise<void> {
        const current = this.current;
        this.current = undefined;
        if (current) await current.room.disconnect();
    }
}
