import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveCaptionAudioChunk, LiveCaptionAudioInput, UtteranceRecording } from "./LiveCaptionAudioSender";
import {
    createMediaRecorderUtterance,
    LiveCaptionAudioSender,
    UTTERANCE_AUDIO_BITS_PER_SECOND,
    MAX_UTTERANCE_BYTES,
    MAX_UTTERANCE_MS,
    MIN_UTTERANCE_MS,
    SILENCE_END_MS,
} from "./LiveCaptionAudioSender";

// OPS-488: synthetic audio only (a few bytes standing for an utterance).
function fakeTrack(overrides: Partial<MediaStreamTrack> = {}): MediaStreamTrack {
    return { enabled: true, readyState: "live", ...overrides } as MediaStreamTrack;
}

class FakeRecording implements UtteranceRecording {
    readonly mimeType = "audio/webm;codecs=opus";
    finished = false;
    aborted = false;
    constructor(private readonly size: number) {}
    finish(): Promise<Blob> {
        this.finished = true;
        return Promise.resolve(new Blob([new Uint8Array(this.size)], { type: this.mimeType }));
    }
    abort(): void {
        this.aborted = true;
    }
}

describe("LiveCaptionAudioSender", () => {
    let nowMs: number;
    let sent: LiveCaptionAudioChunk[];
    let recordings: FakeRecording[];
    let recordingSize: number;
    let sender: LiveCaptionAudioSender;
    const track = fakeTrack();

    const base: LiveCaptionAudioInput = {
        sessionId: "s1",
        joinedOnBack: true,
        joinedLocally: true,
        microphoneOn: true,
        track,
        speaking: false,
    };

    beforeEach(() => {
        vi.useFakeTimers();
        nowMs = 0;
        sent = [];
        recordings = [];
        recordingSize = 100;
        sender = new LiveCaptionAudioSender({
            send: (chunk) => sent.push(chunk),
            createRecorder: () => {
                const recording = new FakeRecording(recordingSize);
                recordings.push(recording);
                return recording;
            },
            now: () => nowMs,
        });
    });

    afterEach(() => {
        sender.destroy();
        vi.useRealTimers();
    });

    async function speak(durationMs: number, input: Partial<LiveCaptionAudioInput> = {}) {
        sender.update({ ...base, ...input, speaking: true });
        nowMs += durationMs;
        vi.advanceTimersByTime(Math.min(durationMs, MAX_UTTERANCE_MS - 1));
        sender.update({ ...base, ...input, speaking: false });
        nowMs += SILENCE_END_MS;
        await vi.advanceTimersByTimeAsync(SILENCE_END_MS);
    }

    it("sends one utterance after the speaker pauses", async () => {
        await speak(2_000);

        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ sessionId: "s1", sequence: 1, mimeType: "audio/webm;codecs=opus" });
        expect(sent[0].audio.byteLength).toBe(100);
    });

    it("sends nothing until the user explicitly joined, and nothing the back does not confirm", async () => {
        await speak(2_000, { joinedLocally: false });
        await speak(2_000, { joinedOnBack: false });

        expect(recordings).toHaveLength(0);
        expect(sent).toHaveLength(0);
    });

    it("respects the conversation microphone: nothing while muted or with a stopped track", async () => {
        await speak(2_000, { microphoneOn: false });
        await speak(2_000, { track: fakeTrack({ enabled: false }) });
        await speak(2_000, { track: fakeTrack({ readyState: "ended" }) });

        expect(sent).toHaveLength(0);
    });

    it.each([
        ["mute", { microphoneOn: false }],
        ["stop of the captions", { sessionId: undefined }],
        ["un-join", { joinedLocally: false }],
        ["new session", { sessionId: "s2" }],
    ])("throws away the unsent utterance on %s", async (_label, change) => {
        sender.update({ ...base, speaking: true });
        nowMs += 2_000;
        sender.update({ ...base, ...change, speaking: true });
        nowMs += SILENCE_END_MS;
        await vi.advanceTimersByTimeAsync(SILENCE_END_MS);

        expect(recordings[0].aborted).toBe(true);
        expect(sent.filter((chunk) => chunk.sessionId === "s1")).toHaveLength(0);
    });

    it("throws away the unsent utterance when the user leaves or disconnects", async () => {
        sender.update({ ...base, speaking: true });
        nowMs += 2_000;
        sender.destroy();
        await vi.advanceTimersByTimeAsync(SILENCE_END_MS);

        expect(recordings[0].aborted).toBe(true);
        expect(sent).toHaveLength(0);
    });

    it("does not send an utterance shorter than the minimum", async () => {
        await speak(MIN_UTTERANCE_MS - 100);

        expect(recordings[0].aborted).toBe(true);
        expect(sent).toHaveLength(0);
    });

    it("does not send an utterance larger than the limit", async () => {
        recordingSize = MAX_UTTERANCE_BYTES + 1;
        await speak(2_000);

        expect(sent).toHaveLength(0);
    });

    it("cuts long speech every 15 seconds", async () => {
        sender.update({ ...base, speaking: true });
        nowMs += MAX_UTTERANCE_MS;
        await vi.advanceTimersByTimeAsync(MAX_UTTERANCE_MS);

        expect(sent).toHaveLength(1);
        expect(sent[0].durationMs).toBe(MAX_UTTERANCE_MS);
        expect(recordings).toHaveLength(2);
    });

    it("keeps to one utterance per second on average, three in a row at most", async () => {
        // Five utterances while the clock does not move: only the burst of three is sent.
        for (let i = 0; i < 5; i++) {
            sender.update({ ...base, speaking: true });
            nowMs += MIN_UTTERANCE_MS;
            sender.update({ ...base, speaking: false });
            // Each utterance must be finished before the next one starts.
            // eslint-disable-next-line no-await-in-loop
            await vi.advanceTimersByTimeAsync(SILENCE_END_MS);
            nowMs -= MIN_UTTERANCE_MS;
        }

        expect(sent).toHaveLength(3);
    });

    it("numbers the utterances in order", async () => {
        await speak(1_000);
        nowMs += 2_000;
        await speak(1_000);

        expect(sent.map((chunk) => chunk.sequence)).toEqual([1, 2]);
    });
});

describe("createMediaRecorderUtterance", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("records a standalone opus file per utterance at a speech bitrate that keeps 15 s under the limit", async () => {
        const created: { options: MediaRecorderOptions; recorder: Record<string, unknown> }[] = [];
        class FakeMediaRecorder {
            static isTypeSupported = (type: string) => type === "audio/webm;codecs=opus";
            state = "inactive";
            ondataavailable: ((event: { data: Blob }) => void) | null = null;
            onstop: (() => void) | null = null;
            constructor(_stream: MediaStream, options: MediaRecorderOptions) {
                created.push({ options, recorder: this as unknown as Record<string, unknown> });
            }
            start() {
                this.state = "recording";
            }
            stop() {
                this.state = "inactive";
                this.ondataavailable?.({ data: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])]) });
                this.onstop?.();
            }
        }
        vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
        vi.stubGlobal(
            "MediaStream",
            class {
                constructor(public tracks: MediaStreamTrack[]) {}
            },
        );

        const first = createMediaRecorderUtterance(fakeTrack());
        const second = createMediaRecorderUtterance(fakeTrack());
        const blob = await first?.finish();
        second?.abort();

        expect(created).toHaveLength(2);
        expect(created[0].options).toEqual({
            mimeType: "audio/webm;codecs=opus",
            audioBitsPerSecond: UTTERANCE_AUDIO_BITS_PER_SECOND,
        });
        expect((UTTERANCE_AUDIO_BITS_PER_SECOND * 15) / 8).toBeLessThan(MAX_UTTERANCE_BYTES * 0.5);
        expect(blob?.size).toBe(4);
        expect(created[1].recorder.state).toBe("inactive");
    });
});
