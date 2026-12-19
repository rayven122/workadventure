import { Subject } from "rxjs";
import { get, writable } from "svelte/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveCaptionSegmentMessage, LiveCaptionStateMessage } from "@workadventure/messages";
import { LiveCaptionState, LiveCaptionTranslationStatus } from "@workadventure/messages";
import { createLiveCaptionStore, liveCaptionViewStore } from "../../Stores/LiveCaptionStore";
import type { LiveCaptionControls, LiveCaptionMicrophoneState, LiveCaptionSpace } from "./LiveCaptionBinding";
import { SILENCE_END_MS } from "./LiveCaptionAudioSender";
import {
    LiveCaptionBinding,
    liveCaptionVersionToDeclare,
    toLiveCaptionSegmentUpdate,
    toLiveCaptionStateUpdate,
} from "./LiveCaptionBinding";

// OPS-478: synthetic data only.
const MEMBERS = new Set(["me", "other"]);

function createFakeSpace(name = "room-a") {
    const stateSubject = new Subject<{ liveCaptionState: LiveCaptionStateMessage }>();
    const segmentSubject = new Subject<{ liveCaptionSegment: LiveCaptionSegmentMessage }>();
    const emitBackEvent = vi.fn();
    const space = {
        getName: () => name,
        mySpaceUserId: "me",
        observePrivateEvent: (key: string) => (key === "liveCaptionState" ? stateSubject : segmentSubject),
        emitBackEvent,
        getSpaceUserBySpaceUserId: (id: string) => (MEMBERS.has(id) ? { name: `Synthetic ${id}` } : undefined),
        getMetadata: () => new Map<string, unknown>(),
    } as unknown as LiveCaptionSpace;
    return { space, stateSubject, segmentSubject, emitBackEvent };
}

function stateMessage(overrides: Partial<LiveCaptionStateMessage> = {}): LiveCaptionStateMessage {
    return {
        captionSessionId: "session-1",
        state: LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE,
        reasonCode: "started",
        startedBySpaceUserId: "other",
        joined: false,
        expiresAtMs: 0,
        stateRevision: 1,
        shedCount: 0,
        ...overrides,
    };
}

function segmentMessage(overrides: Partial<LiveCaptionSegmentMessage> = {}): LiveCaptionSegmentMessage {
    return {
        captionSessionId: "session-1",
        segmentId: "segment-1",
        revision: 1,
        isFinal: true,
        speakerSpaceUserId: "other",
        sourceLanguage: "en",
        sourceText: "Synthetic source",
        targetLanguage: "ja",
        translatedText: "",
        translationStatus: LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_PENDING,
        spokenAtMs: 1_000,
        ...overrides,
    };
}

describe("LiveCaptionBinding", () => {
    function setup() {
        const fake = createFakeSpace();
        const store = createLiveCaptionStore();
        const controls = new Map<string, LiveCaptionControls>();
        const binding = new LiveCaptionBinding(fake.space, store, controls);
        return { ...fake, store, controls, binding };
    }

    it("shows captions received while the user is in the space", () => {
        const { stateSubject, segmentSubject, store } = setup();
        stateSubject.next({ liveCaptionState: stateMessage() });
        segmentSubject.next({ liveCaptionSegment: segmentMessage() });

        const segments = get(store).spaces["room-a"].session?.segments ?? [];
        expect(segments.map((s) => s.sourceText)).toEqual(["Synthetic source"]);
        expect(segments[0].sourceLanguage).toBe("en");
    });

    it("drops a delayed answer that arrives right after the user left", () => {
        const { stateSubject, segmentSubject, store, controls, binding } = setup();
        stateSubject.next({ liveCaptionState: stateMessage() });
        binding.destroy();

        segmentSubject.next({ liveCaptionSegment: segmentMessage() });
        stateSubject.next({ liveCaptionState: stateMessage({ stateRevision: 2 }) });

        expect(get(store).spaces["room-a"]).toBeUndefined();
        expect(controls.has("room-a")).toBe(false);
    });

    it("drops a caption whose speaker is not a member of the space", () => {
        const { stateSubject, segmentSubject, store } = setup();
        stateSubject.next({ liveCaptionState: stateMessage() });
        segmentSubject.next({ liveCaptionSegment: segmentMessage({ speakerSpaceUserId: "outsider" }) });

        expect(get(store).spaces["room-a"].session?.segments).toHaveLength(0);
    });

    it("ignores a state value from a newer back, and treats an unknown translation status as pending", () => {
        expect(toLiveCaptionStateUpdate(stateMessage({ state: 99 as LiveCaptionState }))).toBeUndefined();
        expect(
            toLiveCaptionSegmentUpdate(
                segmentMessage({ translationStatus: 99 as LiveCaptionTranslationStatus, sourceLanguage: "fr" }),
            ),
        ).toMatchObject({ translationStatus: "pending", sourceLanguage: "" });
    });

    it("ignores a state this client does not know", () => {
        expect(
            toLiveCaptionStateUpdate(stateMessage({ state: LiveCaptionState.LIVE_CAPTION_STATE_UNSPECIFIED })),
        ).toBeUndefined();
    });

    it("sends nothing before the back said captions are available here (an older back hears nothing)", () => {
        const { controls, emitBackEvent } = setup();
        const roomControls = controls.get("room-a");

        roomControls?.start();
        roomControls?.setJoined("session-1", true);
        roomControls?.stop("session-1");

        expect(emitBackEvent).not.toHaveBeenCalled();
    });

    it("does not start while an older tab is in the conversation (refused start, or IDLE unsupported)", () => {
        const { stateSubject, controls, emitBackEvent, store } = setup();
        stateSubject.next({
            liveCaptionState: stateMessage({
                captionSessionId: "",
                state: LiveCaptionState.LIVE_CAPTION_STATE_IDLE,
                reasonCode: "unsupported_client",
                stateRevision: 1,
            }),
        });
        controls.get("room-a")?.start();
        expect(emitBackEvent).not.toHaveBeenCalled();
        expect(get(store).spaces["room-a"].availability).toBe("unsupported_client");

        // A start that raced with an older tab joining is refused with a sessionless FAILED.
        stateSubject.next({
            liveCaptionState: stateMessage({
                captionSessionId: "",
                state: LiveCaptionState.LIVE_CAPTION_STATE_FAILED,
                reasonCode: "unsupported_client",
                stateRevision: 2,
            }),
        });
        expect(get(store).spaces["room-a"].session).toBeUndefined();
        expect(get(store).spaces["room-a"].availability).toBe("unsupported_client");
    });

    it("sends start, stop and own-speech choices only on explicit actions once available", () => {
        const { stateSubject, controls, emitBackEvent } = setup();
        stateSubject.next({
            liveCaptionState: stateMessage({
                captionSessionId: "",
                state: LiveCaptionState.LIVE_CAPTION_STATE_IDLE,
                reasonCode: "available",
                stateRevision: 1,
            }),
        });
        const roomControls = controls.get("room-a");
        expect(emitBackEvent).not.toHaveBeenCalled();

        roomControls?.start();
        stateSubject.next({ liveCaptionState: stateMessage({ stateRevision: 2 }) });
        roomControls?.start();
        roomControls?.setJoined("session-1", true);
        roomControls?.setJoined("session-1", false);
        roomControls?.setJoined("other-session", true);
        roomControls?.stop("session-1");

        expect(emitBackEvent.mock.calls.map(([message]) => message.event)).toEqual([
            { $case: "liveCaptionStart", liveCaptionStart: {} },
            { $case: "liveCaptionJoin", liveCaptionJoin: { captionSessionId: "session-1", joined: true } },
            { $case: "liveCaptionJoin", liveCaptionJoin: { captionSessionId: "session-1", joined: false } },
            { $case: "liveCaptionStop", liveCaptionStop: { captionSessionId: "session-1" } },
        ]);
    });

    it("declares the caption version only when captions are shown", () => {
        expect(liveCaptionVersionToDeclare(true)).toBe(1);
        expect(liveCaptionVersionToDeclare(false)).toBeUndefined();
    });

    it("hiding captions on this screen sends nothing to the back", () => {
        const { emitBackEvent } = setup();
        liveCaptionViewStore.update((view) => ({ ...view, hidden: true }));
        liveCaptionViewStore.update((view) => ({ ...view, hidden: false }));

        expect(emitBackEvent).not.toHaveBeenCalled();
    });

    it("sends nothing after the user left the space", () => {
        const { controls, emitBackEvent, binding } = setup();
        const roomControls = controls.get("room-a");
        binding.destroy();

        roomControls?.start();
        roomControls?.setJoined("session-1", true);

        expect(emitBackEvent).not.toHaveBeenCalled();
    });

    it("names the speaker from the space members, and the user as themselves", () => {
        const { controls } = setup();
        const roomControls = controls.get("room-a");

        expect(roomControls?.speakerName("other")).toBe("Synthetic other");
        expect(roomControls?.isMe("me")).toBe(true);
        expect(roomControls?.isMe("other")).toBe(false);
    });

    describe("sending the user's own speech (OPS-488)", () => {
        afterEach(() => {
            vi.useRealTimers();
        });

        function setupWithMicrophone() {
            vi.useFakeTimers();
            const fake = createFakeSpace();
            const store = createLiveCaptionStore();
            const controls = new Map<string, LiveCaptionControls>();
            const microphone = writable<LiveCaptionMicrophoneState>({
                microphoneOn: true,
                track: { enabled: true, readyState: "live" } as MediaStreamTrack,
                speaking: false,
            });
            const createRecorder = vi.fn(() => ({
                mimeType: "audio/webm;codecs=opus",
                finish: () => Promise.resolve(new Blob([new Uint8Array(10)])),
                abort: vi.fn(),
            }));
            const binding = new LiveCaptionBinding(fake.space, store, controls, { microphone, createRecorder });
            return { ...fake, store, controls, microphone, createRecorder, binding };
        }

        async function speakOnce(microphone: ReturnType<typeof setupWithMicrophone>["microphone"]) {
            microphone.update((m) => ({ ...m, speaking: true }));
            vi.setSystemTime(Date.now() + 2_000);
            microphone.update((m) => ({ ...m, speaking: false }));
            await vi.advanceTimersByTimeAsync(SILENCE_END_MS);
        }

        const audioEvents = (emitBackEvent: ReturnType<typeof vi.fn>) =>
            emitBackEvent.mock.calls.filter(([message]) => message.event.$case === "liveCaptionAudio");

        it("sends audio only after the user explicitly joined and the back confirmed it", async () => {
            const { stateSubject, microphone, controls, emitBackEvent } = setupWithMicrophone();
            stateSubject.next({ liveCaptionState: stateMessage() });
            await speakOnce(microphone);
            expect(audioEvents(emitBackEvent)).toHaveLength(0);

            controls.get("room-a")?.setJoined("session-1", true);
            await speakOnce(microphone);
            expect(audioEvents(emitBackEvent)).toHaveLength(0);

            stateSubject.next({ liveCaptionState: stateMessage({ stateRevision: 2, joined: true }) });
            await speakOnce(microphone);
            expect(audioEvents(emitBackEvent)).toHaveLength(1);
        });

        it("does not rejoin automatically after a reconnect, and tells the back the user is not joined", async () => {
            const { stateSubject, microphone, emitBackEvent } = setupWithMicrophone();
            // A new binding (after re-entry or reconnect) receives a state saying the user is still joined.
            stateSubject.next({ liveCaptionState: stateMessage({ joined: true }) });
            await speakOnce(microphone);

            expect(audioEvents(emitBackEvent)).toHaveLength(0);
            expect(emitBackEvent.mock.calls.map(([message]) => message.event)).toContainEqual({
                $case: "liveCaptionJoin",
                liveCaptionJoin: { captionSessionId: "session-1", joined: false },
            });
        });

        it("needs a new explicit choice for a new session", async () => {
            const { stateSubject, microphone, controls, emitBackEvent } = setupWithMicrophone();
            stateSubject.next({ liveCaptionState: stateMessage() });
            controls.get("room-a")?.setJoined("session-1", true);
            stateSubject.next({
                liveCaptionState: stateMessage({ captionSessionId: "session-2", joined: true, stateRevision: 1 }),
            });
            await speakOnce(microphone);

            expect(audioEvents(emitBackEvent)).toHaveLength(0);
        });

        it("sends nothing while starting or paused, drops the utterance in progress, and resumes without a new join", async () => {
            const { stateSubject, microphone, controls, createRecorder, emitBackEvent } = setupWithMicrophone();
            stateSubject.next({
                liveCaptionState: stateMessage({ state: LiveCaptionState.LIVE_CAPTION_STATE_STARTING }),
            });
            controls.get("room-a")?.setJoined("session-1", true);
            stateSubject.next({
                liveCaptionState: stateMessage({
                    stateRevision: 2,
                    joined: true,
                    state: LiveCaptionState.LIVE_CAPTION_STATE_STARTING,
                }),
            });
            await speakOnce(microphone);
            expect(audioEvents(emitBackEvent)).toHaveLength(0);

            stateSubject.next({ liveCaptionState: stateMessage({ stateRevision: 3, joined: true }) });
            // Speaking when the service becomes busy: the utterance in progress is thrown away.
            microphone.update((m) => ({ ...m, speaking: true }));
            stateSubject.next({
                liveCaptionState: stateMessage({
                    stateRevision: 4,
                    joined: true,
                    state: LiveCaptionState.LIVE_CAPTION_STATE_PAUSED,
                    reasonCode: "busy",
                }),
            });
            const inProgress = createRecorder.mock.results.at(-1)?.value as { abort: ReturnType<typeof vi.fn> };
            expect(inProgress.abort).toHaveBeenCalled();
            microphone.update((m) => ({ ...m, speaking: false }));
            await speakOnce(microphone);
            expect(audioEvents(emitBackEvent)).toHaveLength(0);

            stateSubject.next({
                liveCaptionState: stateMessage({ stateRevision: 5, joined: true, reasonCode: "resumed" }),
            });
            await speakOnce(microphone);
            expect(audioEvents(emitBackEvent)).toHaveLength(1);
            // No second join was needed.
            const joins = emitBackEvent.mock.calls.filter(([message]) => message.event.$case === "liveCaptionJoin");
            expect(joins).toHaveLength(1);
        });

        it("throws away audio after the captions stop or the user leaves", async () => {
            const { stateSubject, microphone, controls, createRecorder, emitBackEvent, binding } =
                setupWithMicrophone();
            stateSubject.next({ liveCaptionState: stateMessage() });
            controls.get("room-a")?.setJoined("session-1", true);
            stateSubject.next({ liveCaptionState: stateMessage({ stateRevision: 2, joined: true }) });

            microphone.update((m) => ({ ...m, speaking: true }));
            stateSubject.next({
                liveCaptionState: stateMessage({
                    stateRevision: 3,
                    state: LiveCaptionState.LIVE_CAPTION_STATE_STOPPED,
                    reasonCode: "stopped",
                }),
            });
            const stopped = createRecorder.mock.results.at(-1)?.value as { abort: ReturnType<typeof vi.fn> };
            expect(stopped.abort).toHaveBeenCalled();
            await speakOnce(microphone);

            binding.destroy();
            await speakOnce(microphone);
            expect(audioEvents(emitBackEvent)).toHaveLength(0);
        });

        it("stops sending on unsupported_client, drops the utterance in progress, and never resumes by itself", async () => {
            const { stateSubject, segmentSubject, microphone, controls, createRecorder, emitBackEvent, store } =
                setupWithMicrophone();
            const idle = (reasonCode: string, stateRevision: number) =>
                stateSubject.next({
                    liveCaptionState: stateMessage({
                        captionSessionId: "",
                        state: LiveCaptionState.LIVE_CAPTION_STATE_IDLE,
                        reasonCode,
                        stateRevision,
                    }),
                });
            idle("available", 1);
            stateSubject.next({ liveCaptionState: stateMessage({ stateRevision: 2 }) });
            controls.get("room-a")?.setJoined("session-1", true);
            stateSubject.next({ liveCaptionState: stateMessage({ stateRevision: 3, joined: true }) });
            await speakOnce(microphone);
            expect(audioEvents(emitBackEvent)).toHaveLength(1);

            // An older tab joins while this user is speaking.
            microphone.update((m) => ({ ...m, speaking: true }));
            stateSubject.next({
                liveCaptionState: stateMessage({
                    stateRevision: 4,
                    joined: true,
                    state: LiveCaptionState.LIVE_CAPTION_STATE_STOPPED,
                    reasonCode: "unsupported_client",
                }),
            });
            const inProgress = createRecorder.mock.results.at(-1)?.value as { abort: ReturnType<typeof vi.fn> };
            expect(inProgress.abort).toHaveBeenCalled();
            idle("unsupported_client", 5);
            // A result of the old session that arrives late is not shown.
            segmentSubject.next({ liveCaptionSegment: segmentMessage({ segmentId: "late" }) });
            microphone.update((m) => ({ ...m, speaking: false }));
            await speakOnce(microphone);

            // Everyone supports captions again: nothing restarts, nothing is sent, no join is sent.
            idle("available", 6);
            await speakOnce(microphone);
            controls.get("room-a")?.setJoined("session-1", true);

            expect(audioEvents(emitBackEvent)).toHaveLength(1);
            const joins = emitBackEvent.mock.calls.filter(([message]) => message.event.$case === "liveCaptionJoin");
            expect(joins).toHaveLength(1);
            expect(emitBackEvent.mock.calls.some(([message]) => message.event.$case === "liveCaptionStart")).toBe(
                false,
            );
            expect(get(store).spaces["room-a"].session?.segments).toHaveLength(0);
            expect(get(store).spaces["room-a"].availability).toBe("available");
        });

        it("sends nothing while the conversation microphone is muted", async () => {
            const { stateSubject, microphone, controls, emitBackEvent } = setupWithMicrophone();
            stateSubject.next({ liveCaptionState: stateMessage() });
            controls.get("room-a")?.setJoined("session-1", true);
            stateSubject.next({ liveCaptionState: stateMessage({ stateRevision: 2, joined: true }) });
            microphone.update((m) => ({ ...m, microphoneOn: false }));
            await speakOnce(microphone);

            expect(audioEvents(emitBackEvent)).toHaveLength(0);
        });
    });
});
