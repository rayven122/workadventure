/**
 * OPS-488: cuts this user's own microphone into short utterances and hands them to `send`, only while
 * the user has explicitly chosen to caption their speech. Audio stays in memory: it is never stored,
 * logged or sent anywhere but the back (which forwards it to RAYVEN's in-house speech service only).
 */

export interface LiveCaptionAudioChunk {
    sessionId: string;
    sequence: number;
    audio: Uint8Array;
    mimeType: string;
    durationMs: number;
}

/** One recording of one utterance. */
export interface UtteranceRecording {
    readonly mimeType: string;
    /** Ends the recording and resolves with a standalone (independently decodable) file. */
    finish(): Promise<Blob>;
    /** Ends the recording and throws the audio away. */
    abort(): void;
}

export type UtteranceRecorderFactory = (track: MediaStreamTrack) => UtteranceRecording | undefined;

export interface LiveCaptionAudioInput {
    /** The current caption session, or undefined when captions are not running. */
    sessionId: string | undefined;
    /** Captions are running (not paused) and the back confirms this user's speech is captioned. */
    joinedOnBack: boolean;
    /** The user pressed "caption my speech" in this space since joining it (never restored automatically). */
    joinedLocally: boolean;
    /** The conversation microphone is on (not muted) and its track is live. */
    microphoneOn: boolean;
    track: MediaStreamTrack | undefined;
    /** The user is speaking right now (voice activity). */
    speaking: boolean;
}

export const MIN_UTTERANCE_MS = 500;
export const MAX_UTTERANCE_MS = 15_000;
export const MAX_UTTERANCE_BYTES = 256 * 1024;
/** Silence that ends an utterance. */
export const SILENCE_END_MS = 800;
/** Average one utterance per second, at most three in a row. */
const BURST = 3;
const REFILL_MS = 1_000;

export interface LiveCaptionAudioSenderOptions {
    send: (chunk: LiveCaptionAudioChunk) => void;
    createRecorder: UtteranceRecorderFactory;
    now?: () => number;
}

export class LiveCaptionAudioSender {
    private input: LiveCaptionAudioInput = {
        sessionId: undefined,
        joinedOnBack: false,
        joinedLocally: false,
        microphoneOn: false,
        track: undefined,
        speaking: false,
    };
    private recording:
        | {
              recorder: UtteranceRecording;
              sessionId: string;
              track: MediaStreamTrack;
              startedAtMs: number;
              /** When the voice last stopped (the trailing silence is not counted as speech). */
              speechEndedAtMs: number | undefined;
          }
        | undefined;
    private silenceTimer: ReturnType<typeof setTimeout> | undefined;
    private maxTimer: ReturnType<typeof setTimeout> | undefined;
    private sequence = 0;
    private tokens = BURST;
    private lastRefillMs: number;
    private destroyed = false;
    private readonly now: () => number;

    constructor(private readonly options: LiveCaptionAudioSenderOptions) {
        this.now = options.now ?? (() => Date.now());
        this.lastRefillMs = this.now();
    }

    update(input: LiveCaptionAudioInput): void {
        if (this.destroyed) {
            return;
        }
        this.input = input;
        const allowed = this.isAllowed();

        if (
            this.recording &&
            (!allowed || this.recording.sessionId !== input.sessionId || this.recording.track !== input.track)
        ) {
            // Stopped, left, muted, un-joined, new session or new device: unsent audio is thrown away.
            this.abortRecording();
        }
        if (!allowed) {
            return;
        }

        if (input.speaking) {
            this.clearSilenceTimer();
            if (!this.recording) {
                this.startRecording();
            } else {
                this.recording.speechEndedAtMs = undefined;
            }
        } else if (this.recording && this.silenceTimer === undefined) {
            this.recording.speechEndedAtMs = this.now();
            this.silenceTimer = setTimeout(() => {
                this.silenceTimer = undefined;
                this.finishRecording();
            }, SILENCE_END_MS);
        }
    }

    /** Called when the user leaves the space or disconnects. */
    destroy(): void {
        this.destroyed = true;
        this.abortRecording();
    }

    private isAllowed(): boolean {
        const { sessionId, joinedOnBack, joinedLocally, microphoneOn, track } = this.input;
        return (
            sessionId !== undefined &&
            joinedOnBack &&
            joinedLocally &&
            microphoneOn &&
            track !== undefined &&
            track.enabled &&
            track.readyState === "live"
        );
    }

    private startRecording(): void {
        const { sessionId, track } = this.input;
        if (!sessionId || !track) {
            return;
        }
        const recorder = this.options.createRecorder(track);
        if (!recorder) {
            return;
        }
        this.recording = { recorder, sessionId, track, startedAtMs: this.now(), speechEndedAtMs: undefined };
        this.maxTimer = setTimeout(() => {
            this.maxTimer = undefined;
            this.finishRecording();
            // Long speech goes on in a new utterance.
            if (this.isAllowed() && this.input.speaking) {
                this.startRecording();
            }
        }, MAX_UTTERANCE_MS);
    }

    private finishRecording(): void {
        const recording = this.recording;
        this.clearTimers();
        this.recording = undefined;
        if (!recording) {
            return;
        }
        const endedAtMs = recording.speechEndedAtMs ?? this.now();
        const durationMs = Math.min(endedAtMs - recording.startedAtMs, MAX_UTTERANCE_MS);
        if (durationMs < MIN_UTTERANCE_MS) {
            recording.recorder.abort();
            return;
        }
        recording.recorder
            .finish()
            .then(async (blob) => {
                // The state may have changed while the file was being finalised.
                if (
                    this.destroyed ||
                    !this.isAllowed() ||
                    this.input.sessionId !== recording.sessionId ||
                    blob.size === 0 ||
                    blob.size > MAX_UTTERANCE_BYTES ||
                    !this.takeToken()
                ) {
                    return;
                }
                const audio = new Uint8Array(await blob.arrayBuffer());
                if (this.destroyed || this.input.sessionId !== recording.sessionId) {
                    return;
                }
                this.sequence += 1;
                this.options.send({
                    sessionId: recording.sessionId,
                    sequence: this.sequence,
                    audio,
                    mimeType: recording.recorder.mimeType,
                    durationMs,
                });
            })
            .catch(() => {
                // A code only: never the audio or the text.
                console.error("live_caption_audio_finish_failed");
            });
    }

    private abortRecording(): void {
        const recording = this.recording;
        this.clearTimers();
        this.recording = undefined;
        recording?.recorder.abort();
    }

    private takeToken(): boolean {
        const nowMs = this.now();
        this.tokens = Math.min(BURST, this.tokens + (nowMs - this.lastRefillMs) / REFILL_MS);
        this.lastRefillMs = nowMs;
        if (this.tokens < 1) {
            return false;
        }
        this.tokens -= 1;
        return true;
    }

    private clearSilenceTimer(): void {
        if (this.silenceTimer !== undefined) {
            clearTimeout(this.silenceTimer);
            this.silenceTimer = undefined;
        }
    }

    private clearTimers(): void {
        this.clearSilenceTimer();
        if (this.maxTimer !== undefined) {
            clearTimeout(this.maxTimer);
            this.maxTimer = undefined;
        }
    }
}

const SUPPORTED_MIME_TYPES = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus"];
/**
 * Speech needs far less than the browser default (about 128 kbps in Chrome, which put a 15 s utterance
 * at 92 % of the 256 KiB limit in a real-browser check). 48 kbps keeps 15 s near 90 KiB, well within the
 * limit, and is plenty for speech recognition (which works on 16 kHz audio).
 */
export const UTTERANCE_AUDIO_BITS_PER_SECOND = 48_000;

/** Records one utterance with the browser's MediaRecorder, as one standalone opus file. */
export const createMediaRecorderUtterance: UtteranceRecorderFactory = (track) => {
    if (typeof MediaRecorder === "undefined") {
        return undefined;
    }
    const mimeType = SUPPORTED_MIME_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
    if (!mimeType) {
        return undefined;
    }
    const recorder = new MediaRecorder(new MediaStream([track]), {
        mimeType,
        audioBitsPerSecond: UTTERANCE_AUDIO_BITS_PER_SECOND,
    });
    const parts: Blob[] = [];
    let aborted = false;
    const stopped = new Promise<Blob>((resolve) => {
        // Handlers as properties: they go away with the recorder, no listener to remove.
        recorder.ondataavailable = (event: BlobEvent) => {
            if (!aborted && event.data.size > 0) {
                parts.push(event.data);
            }
        };
        recorder.onstop = () => {
            resolve(aborted ? new Blob([], { type: mimeType }) : new Blob(parts, { type: mimeType }));
            parts.length = 0;
            recorder.ondataavailable = null;
            recorder.onstop = null;
        };
    });
    recorder.start();
    const stop = () => {
        if (recorder.state !== "inactive") {
            recorder.stop();
        }
    };
    return {
        mimeType,
        finish: () => {
            stop();
            return stopped;
        },
        abort: () => {
            aborted = true;
            parts.length = 0;
            stop();
        },
    };
};
