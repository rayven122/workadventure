import { LiveCaptionState, LiveCaptionTranslationStatus, type LiveCaptionStateMessage } from "@workadventure/messages";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveCaptionCapacity } from "../src/Model/LiveCaption/LiveCaptionCapacity";
import {
    DEFAULT_LIVE_CAPTION_LIMITS,
    type LiveCaptionConfigResult,
    type LiveCaptionLimits,
} from "../src/Model/LiveCaption/LiveCaptionConfig";
import {
    LiveCaptionController,
    type LiveCaptionEvent,
    type LiveCaptionSpacePort,
} from "../src/Model/LiveCaption/LiveCaptionController";
import type { CaptionLanguage, GatewayResult, LiveCaptionGateway } from "../src/Model/LiveCaption/LiveCaptionGateway";
import type { RecordingTarget } from "../src/Model/RecordingSkipLog";

// Synthetic data only: no real voice, names or meeting content.
const WEBM = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);
const SPOKEN = "synthetic utterance";

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
        resolve = r;
    });
    return { promise, resolve };
}

type Transcription = GatewayResult<{ text: string; language: CaptionLanguage }>;
type Translation = GatewayResult<{ translation: string; target: CaptionLanguage } | null>;

class FakeGateway implements LiveCaptionGateway {
    transcriptions: { resolve: (value: Transcription) => void }[] = [];
    translations: { text: string; resolve: (value: Translation) => void }[] = [];
    transcribe = vi.fn((): Promise<Transcription> => {
        const d = deferred<Transcription>();
        this.transcriptions.push(d);
        return d.promise;
    });
    translate = vi.fn((text: string): Promise<Translation> => {
        const d = deferred<Translation>();
        this.translations.push({ text, resolve: d.resolve });
        return d.promise;
    });
}

class FakeSpace implements LiveCaptionSpacePort {
    members = new Set<string>();
    /** In the conversation but not verified (e.g. not logged in). */
    unverified = new Set<string>();
    /** Declared caption version per participant; 1 unless set (0 = older tab). */
    versions = new Map<string, number>();
    sent: { to: string; event: LiveCaptionEvent }[] = [];
    constructor(public kind: RecordingTarget | undefined = "meeting_room") {}
    target() {
        return this.kind;
    }
    verifiedMembers() {
        return [...this.members];
    }
    participants() {
        return [...this.members, ...this.unverified].map((spaceUserId) => ({
            spaceUserId,
            liveCaptionVersion: this.versions.get(spaceUserId) ?? 1,
        }));
    }
    send(to: string, event: LiveCaptionEvent) {
        this.sent.push({ to, event });
    }
    states(to?: string) {
        return this.sent
            .filter((s) => (to === undefined || s.to === to) && s.event.$case === "liveCaptionState")
            .map((s) => (s.event.$case === "liveCaptionState" ? s.event.liveCaptionState : undefined))
            .filter(
                (s): s is LiveCaptionStateMessage =>
                    s !== undefined && s.state !== LiveCaptionState.LIVE_CAPTION_STATE_IDLE,
            );
    }
    /** Availability notices (IDLE) only. */
    idle(to?: string) {
        return this.sent
            .filter((s) => (to === undefined || s.to === to) && s.event.$case === "liveCaptionState")
            .map((s) => (s.event.$case === "liveCaptionState" ? s.event.liveCaptionState : undefined))
            .filter(
                (s): s is LiveCaptionStateMessage =>
                    s !== undefined && s.state === LiveCaptionState.LIVE_CAPTION_STATE_IDLE,
            );
    }
    segments(to?: string) {
        return this.sent
            .filter((s) => (to === undefined || s.to === to) && s.event.$case === "liveCaptionSegment")
            .map((s) => ({
                to: s.to,
                segment: s.event.$case === "liveCaptionSegment" ? s.event.liveCaptionSegment : undefined,
            }));
    }
}

const flush = () =>
    new Promise<void>((resolve) => {
        setImmediate(resolve);
    });

function enabled(limits: Partial<LiveCaptionLimits> = {}, targets: RecordingTarget[] = ["meeting_room"]) {
    const config: LiveCaptionConfigResult = {
        enabled: true,
        config: {
            transcriptionUrl: new URL("http://meeting-speech-gateway.attendee.svc.cluster.local:3000/x"),
            translationUrl: new URL("http://meeting-speech-gateway.attendee.svc.cluster.local:3000/y"),
            token: "synthetic-token-0000",
            targets: new Set(targets),
            limits: { ...DEFAULT_LIVE_CAPTION_LIMITS, ...limits },
        },
    };
    return config;
}

function setup(
    options: {
        members?: string[];
        limits?: Partial<LiveCaptionLimits>;
        capacity?: LiveCaptionCapacity;
        gateway?: FakeGateway;
        kind?: RecordingTarget;
    } = {},
) {
    const space = new FakeSpace(options.kind ?? "meeting_room");
    for (const m of options.members ?? ["a", "b", "c"]) space.members.add(m);
    const gateway = options.gateway ?? new FakeGateway();
    const config = enabled(options.limits);
    const limits = config.enabled ? config.config.limits : DEFAULT_LIVE_CAPTION_LIMITS;
    const capacity = options.capacity ?? new LiveCaptionCapacity(limits.maxSessions, limits.maxInflight);
    const logs: string[] = [];
    const controller = new LiveCaptionController(space, {
        config,
        gateway,
        capacity,
        report: (code) => logs.push(code),
    });
    return { space, gateway, capacity, controller, logs };
}

function audio(sessionId: string, sequence = 1) {
    return { captionSessionId: sessionId, sequence, audio: WEBM, mimeType: "audio/webm;codecs=opus", durationMs: 1200 };
}

function startAndJoin(t: ReturnType<typeof setup>, speaker = "a") {
    t.controller.handleStart(speaker);
    const id = t.controller.getSessionId() ?? "";
    t.controller.handleJoin(speaker, id, true);
    return id;
}

describe("LiveCaptionController", () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it("rejects start while disabled and tells only the requester", () => {
        const space = new FakeSpace();
        space.members.add("a");
        space.members.add("b");
        const controller = new LiveCaptionController(space, {
            config: { enabled: false, missing: ["RAYVEN_LIVE_CAPTION_ENABLED"] },
            gateway: undefined,
            capacity: undefined,
        });
        controller.handleStart("a");
        expect(controller.getSessionId()).toBeUndefined();
        expect(space.sent.map((s) => s.to)).toEqual(["a"]);
        expect(space.states("a")[0]).toMatchObject({
            state: LiveCaptionState.LIVE_CAPTION_STATE_FAILED,
            reasonCode: "disabled",
        });
    });

    it("rejects a start from a non-member, outside the allowed target, or a bubble by default", () => {
        const t = setup();
        t.controller.handleStart("intruder");
        expect(t.space.sent).toHaveLength(0);
        const bubble = setup({ kind: "bubble" });
        bubble.controller.handleStart("a");
        expect(bubble.controller.getSessionId()).toBeUndefined();
        expect(bubble.space.states("a")[0]?.reasonCode).toBe("not_target");
    });

    it("notifies every verified member with STARTING then ACTIVE, and a late joiner on arrival", () => {
        const t = setup();
        t.controller.handleStart("b");
        for (const m of ["a", "b", "c"]) {
            expect(t.space.states(m).map((s) => s.state)).toEqual([
                LiveCaptionState.LIVE_CAPTION_STATE_STARTING,
                LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE,
            ]);
            expect(t.space.states(m)[0]?.startedBySpaceUserId).toBe("b");
        }
        const revisions = t.space.states().map((s) => s.stateRevision);
        expect([...revisions].sort((x, y) => x - y)).toEqual(revisions);
        t.space.members.add("d");
        t.controller.onMemberAdded("d");
        expect(t.space.states("d")[0]).toMatchObject({
            state: LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE,
            joined: false,
        });
    });

    it("never sends audio of someone who has not joined, even with the right session", async () => {
        const t = setup();
        t.controller.handleStart("a");
        const id = t.controller.getSessionId() ?? "";
        t.controller.handleAudio("b", audio(id));
        t.controller.handleAudio("a", audio(id));
        await flush();
        expect(t.gateway.transcribe).not.toHaveBeenCalled();
    });

    it("rejects audio for another session id, without a container header, or too large/long", async () => {
        const t = setup();
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio("other-session"));
        t.controller.handleAudio("a", { ...audio(id), audio: Uint8Array.from([1, 2, 3, 4]) });
        t.controller.handleAudio("a", { ...audio(id), audio: new Uint8Array(300 * 1024) });
        t.controller.handleAudio("a", { ...audio(id), durationMs: 20_000 });
        t.controller.handleAudio("a", { ...audio(id), mimeType: "video/webm" });
        await flush();
        expect(t.gateway.transcribe).not.toHaveBeenCalled();
    });

    it("delivers the source first and the translation second to the conversation's members", async () => {
        const t = setup();
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id));
        t.gateway.transcriptions[0]?.resolve({ ok: true, value: { text: SPOKEN, language: "en" } });
        await flush();
        expect(t.space.segments().map((s) => s.to)).toEqual(["a", "b", "c"]);
        expect(t.space.segments("b")[0]?.segment).toMatchObject({
            revision: 1,
            speakerSpaceUserId: "a",
            sourceLanguage: "en",
            targetLanguage: "ja",
            translationStatus: LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_PENDING,
        });
        t.gateway.translations[0]?.resolve({ ok: true, value: { translation: "合成の訳", target: "ja" } });
        await flush();
        const second = t.space.segments("b")[1]?.segment;
        expect(second).toMatchObject({
            revision: 2,
            translatedText: "合成の訳",
            translationStatus: LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_DONE,
        });
        expect(second?.segmentId).toBe(t.space.segments("b")[0]?.segment?.segmentId);
    });

    it("sends only to the intersection of members at receipt and at delivery (leave, re-enter, late join)", async () => {
        const t = setup({ members: ["a", "b", "c", "d"] });
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id));
        // b leaves for good, c leaves and comes back, e arrives after the utterance.
        t.space.members.delete("b");
        t.controller.onMemberRemoved("b");
        t.space.members.delete("c");
        t.controller.onMemberRemoved("c");
        t.space.members.add("c");
        t.controller.onMemberAdded("c");
        t.space.members.add("e");
        t.controller.onMemberAdded("e");
        t.gateway.transcriptions[0]?.resolve({ ok: true, value: { text: SPOKEN, language: "ja" } });
        await flush();
        expect(t.space.segments().map((s) => s.to)).toEqual(["a", "d"]);
        // d leaves before the translation arrives: it gets nothing more.
        t.space.members.delete("d");
        t.controller.onMemberRemoved("d");
        t.gateway.translations[0]?.resolve({ ok: true, value: { translation: "synthetic", target: "en" } });
        await flush();
        expect(t.space.segments().map((s) => `${s.to}:${s.segment?.revision}`)).toEqual(["a:1", "d:1", "a:2"]);
    });

    it("drops a late result after the speaker left the conversation", async () => {
        const t = setup();
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id));
        t.space.members.delete("a");
        t.controller.onMemberRemoved("a");
        t.gateway.transcriptions[0]?.resolve({ ok: true, value: { text: SPOKEN, language: "en" } });
        await flush();
        expect(t.space.segments()).toHaveLength(0);
        expect(t.logs).toContain("late_result_dropped");
    });

    it("drops a late result after the speaker withdrew their join", async () => {
        const t = setup();
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id));
        t.controller.handleJoin("a", id, false);
        t.gateway.transcriptions[0]?.resolve({ ok: true, value: { text: SPOKEN, language: "en" } });
        await flush();
        expect(t.space.segments()).toHaveLength(0);
    });

    it("drops results after stop and after a restart with a new session", async () => {
        const t = setup();
        const first = startAndJoin(t);
        t.controller.handleAudio("a", audio(first));
        t.controller.handleStop("b", first);
        expect(t.space.states("c").at(-1)).toMatchObject({
            state: LiveCaptionState.LIVE_CAPTION_STATE_STOPPED,
            reasonCode: "stopped",
        });
        const second = startAndJoin(t);
        expect(second).not.toBe(first);
        t.gateway.transcriptions[0]?.resolve({ ok: true, value: { text: SPOKEN, language: "en" } });
        await flush();
        expect(t.space.segments()).toHaveLength(0);
    });

    it("keeps translations out of order per segment without mixing them up", async () => {
        const t = setup({ limits: { maxInflight: 2 } });
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id, 1));
        vi.advanceTimersByTime(1_000);
        t.controller.handleAudio("a", audio(id, 2));
        t.gateway.transcriptions[0]?.resolve({ ok: true, value: { text: "first synthetic", language: "en" } });
        t.gateway.transcriptions[1]?.resolve({ ok: true, value: { text: "second synthetic", language: "en" } });
        await flush();
        // The second translation finishes first.
        t.gateway.translations[1]?.resolve({ ok: true, value: { translation: "二番目", target: "ja" } });
        await flush();
        t.gateway.translations[0]?.resolve({ ok: true, value: { translation: "一番目", target: "ja" } });
        await flush();
        const forB = t.space.segments("b").map((s) => s.segment);
        const bySegment = new Map<string, string[]>();
        for (const s of forB) {
            if (!s) continue;
            bySegment.set(s.segmentId, [
                ...(bySegment.get(s.segmentId) ?? []),
                `${s.revision}:${s.sourceText}:${s.translatedText}`,
            ]);
        }
        expect([...bySegment.values()]).toEqual([
            ["1:first synthetic:", "2:first synthetic:一番目"],
            ["1:second synthetic:", "2:second synthetic:二番目"],
        ]);
    });

    it("never mixes two conversations", async () => {
        const gateway = new FakeGateway();
        const capacity = new LiveCaptionCapacity(3, 2);
        const room = setup({ members: ["a", "b"], gateway, capacity });
        const other = setup({ members: ["x", "y"], gateway, capacity });
        const id = startAndJoin(room);
        // A member of another conversation cannot steer this session, even with its id.
        room.controller.handleStop("x", id);
        other.controller.handleAudio("x", audio(id));
        room.controller.handleAudio("a", audio(id));
        expect(gateway.transcribe).toHaveBeenCalledTimes(1);
        gateway.transcriptions[0]?.resolve({ ok: true, value: { text: SPOKEN, language: "en" } });
        await flush();
        expect(room.space.segments().map((s) => s.to)).toEqual(["a", "b"]);
        expect(other.space.sent).toHaveLength(0);
        expect(room.controller.getSessionId()).toBe(id);
    });

    it("limits sessions and in-flight requests across spaces, and sheds the oldest queued utterance", async () => {
        const gateway = new FakeGateway();
        const capacity = new LiveCaptionCapacity(1, 1);
        const one = setup({ gateway, capacity, limits: { maxQueuePerSession: 2, chunkBurst: 10 } });
        const two = setup({ gateway, capacity, members: ["x"] });
        const id = startAndJoin(one);
        two.controller.handleStart("x");
        expect(two.space.states("x")[0]?.reasonCode).toBe("busy");
        for (let i = 1; i <= 4; i++) one.controller.handleAudio("a", audio(id, i));
        expect(gateway.transcribe).toHaveBeenCalledTimes(1);
        expect(one.logs.filter((l) => l === "shed queue")).toHaveLength(1);
        gateway.transcriptions[0]?.resolve({ ok: true, value: { text: "", language: "" } });
        await flush();
        expect(gateway.transcribe).toHaveBeenCalledTimes(2);
        one.controller.handleStop("a", id);
        two.controller.handleStart("x");
        expect(two.controller.getSessionId()).toBeDefined();
    });

    it("rate-limits a speaker", () => {
        const t = setup({ limits: { chunkBurst: 2, chunkIntervalMs: 1_000, maxInflight: 3 } });
        const id = startAndJoin(t);
        for (let i = 1; i <= 4; i++) t.controller.handleAudio("a", audio(id, i));
        expect(t.gateway.transcribe).toHaveBeenCalledTimes(2);
        vi.advanceTimersByTime(1_000);
        t.controller.handleAudio("a", audio(id, 5));
        expect(t.gateway.transcribe).toHaveBeenCalledTimes(3);
    });

    it("keeps utterances while speech recognition is busy, retries after Retry-After and resumes by itself", async () => {
        const t = setup({ limits: { chunkBurst: 5 } });
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id, 1));
        t.gateway.transcriptions[0]?.resolve({ ok: false, reason: "busy", retryAfterMs: 2_000 });
        await flush();
        expect(t.space.states("b").at(-1)).toMatchObject({
            state: LiveCaptionState.LIVE_CAPTION_STATE_PAUSED,
            reasonCode: "busy",
        });
        // A new utterance during the busy window waits instead of being dropped.
        t.controller.handleAudio("a", audio(id, 2));
        expect(t.gateway.transcribe).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1_999);
        expect(t.gateway.transcribe).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(t.space.states("b").at(-1)).toMatchObject({
            state: LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE,
            reasonCode: "resumed",
        });
        // The utterance that met the busy gateway goes first.
        expect(t.gateway.transcribe).toHaveBeenCalledTimes(3);
        t.gateway.transcriptions[1]?.resolve({ ok: true, value: { text: "first synthetic", language: "" } });
        t.gateway.transcriptions[2]?.resolve({ ok: true, value: { text: "second synthetic", language: "" } });
        await flush();
        expect(t.space.segments("b").map((s) => s.segment?.sourceText)).toEqual([
            "first synthetic",
            "second synthetic",
        ]);
        expect(t.space.states("b").at(-1)?.shedCount).toBe(0);
    });

    it("drops an utterance that met a busy gateway twice and reports the loss", async () => {
        const t = setup();
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id));
        t.gateway.transcriptions[0]?.resolve({ ok: false, reason: "busy", retryAfterMs: 1_000 });
        await flush();
        await vi.advanceTimersByTimeAsync(1_000);
        t.gateway.transcriptions[1]?.resolve({ ok: false, reason: "busy", retryAfterMs: 1_000 });
        await flush();
        expect(t.gateway.transcribe).toHaveBeenCalledTimes(2);
        expect(t.space.states("b").find((s) => s.reasonCode === "shed")?.shedCount).toBe(1);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(t.gateway.transcribe).toHaveBeenCalledTimes(2);
        expect(t.space.states("b").at(-1)?.state).toBe(LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE);
    });

    it("never holds back the source while translation is busy, and retries the translation once", async () => {
        const t = setup({ limits: { chunkBurst: 5 } });
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id, 1));
        t.gateway.transcriptions[0]?.resolve({ ok: true, value: { text: "first synthetic", language: "en" } });
        await flush();
        expect(t.space.segments("b")[0]?.segment?.revision).toBe(1);
        t.gateway.translations[0]?.resolve({ ok: false, reason: "busy", retryAfterMs: 1_000 });
        await flush();
        // Speech recognition is not paused by a busy translator.
        t.controller.handleAudio("a", audio(id, 2));
        expect(t.gateway.transcribe).toHaveBeenCalledTimes(2);
        expect(t.space.states("b").some((s) => s.state === LiveCaptionState.LIVE_CAPTION_STATE_PAUSED)).toBe(false);
        t.gateway.transcriptions[1]?.resolve({ ok: true, value: { text: "second synthetic", language: "en" } });
        await flush();
        // The second translation is skipped while the translator backs off: FAILED at once, source kept.
        const second = t.space.segments("b").filter((s) => s.segment?.sourceText === "second synthetic");
        expect(second.map((s) => s.segment?.translationStatus)).toEqual([
            LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_PENDING,
            LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_FAILED,
        ]);
        expect(t.space.states("b").filter((s) => s.reasonCode === "translation_busy")).toHaveLength(1);
        // The first one is retried once after Retry-After and succeeds.
        await vi.advanceTimersByTimeAsync(1_000);
        t.gateway.translations[1]?.resolve({ ok: true, value: { translation: "一番目", target: "ja" } });
        await flush();
        const first = t.space.segments("b").filter((s) => s.segment?.sourceText === "first synthetic");
        expect(first.at(-1)?.segment).toMatchObject({
            revision: 2,
            translatedText: "一番目",
            translationStatus: LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_DONE,
        });
        expect(t.gateway.translate).toHaveBeenCalledTimes(2);
    });

    it("drops an utterance that is no longer live", async () => {
        const t = setup({ limits: { maxDelayMs: 5_000, chunkBurst: 5 } });
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id));
        t.gateway.transcriptions[0]?.resolve({ ok: false, reason: "busy", retryAfterMs: 6_000 });
        await flush();
        await vi.advanceTimersByTimeAsync(6_000);
        expect(t.gateway.transcribe).toHaveBeenCalledTimes(1);
        expect(t.space.states("b").find((s) => s.reasonCode === "shed")?.shedCount).toBe(1);
    });

    it("serves conversations in turn when the gateway slots are shared", async () => {
        const gateway = new FakeGateway();
        const capacity = new LiveCaptionCapacity(3, 1);
        const busy = setup({ gateway, capacity, limits: { chunkBurst: 5 } });
        const quiet = setup({ gateway, capacity, members: ["x", "y"] });
        const busyId = startAndJoin(busy);
        const quietId = startAndJoin(quiet, "x");
        for (let i = 1; i <= 3; i++) busy.controller.handleAudio("a", audio(busyId, i));
        quiet.controller.handleAudio("x", audio(quietId));
        expect(gateway.transcribe).toHaveBeenCalledTimes(1);
        gateway.transcriptions[0]?.resolve({ ok: true, value: { text: "", language: "" } });
        await flush();
        // The quiet conversation gets the next slot, before the busy one's second utterance.
        gateway.transcriptions[1]?.resolve({ ok: true, value: { text: "quiet synthetic", language: "" } });
        await flush();
        expect(quiet.space.segments().map((s) => s.segment?.sourceText)).toContain("quiet synthetic");
        expect(busy.space.segments()).toHaveLength(0);
    });

    it("throttles loss notices but always delivers the final, never-decreasing count", async () => {
        const t = setup({ limits: { chunkBurst: 1, shedNoticeIntervalMs: 5_000 } });
        const id = startAndJoin(t);
        for (let i = 1; i <= 4; i++) t.controller.handleAudio("a", audio(id, i));
        const notices = () => t.space.states("b").filter((s) => s.reasonCode === "shed");
        expect(notices().map((s) => s.shedCount)).toEqual([1]);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(notices().map((s) => s.shedCount)).toEqual([1, 3]);
    });

    it("ends as FAILED after repeated gateway failures", async () => {
        const t = setup({ limits: { maxConsecutiveFailures: 2, chunkBurst: 5 } });
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id, 0));
        t.gateway.transcriptions[0]?.resolve({ ok: false, reason: "failed" });
        await flush();
        t.controller.handleAudio("a", audio(id, 1));
        t.gateway.transcriptions[1]?.resolve({ ok: false, reason: "failed" });
        await flush();
        expect(t.controller.getSessionId()).toBeUndefined();
        expect(t.space.states("c").at(-1)).toMatchObject({
            state: LiveCaptionState.LIVE_CAPTION_STATE_FAILED,
            reasonCode: "unavailable",
        });
    });

    it("ends on expiry, on silence, and when everyone left", () => {
        const expiry = setup({ limits: { maxSessionMs: 5_000, idleMs: 10_000 } });
        expiry.controller.handleStart("a");
        vi.advanceTimersByTime(5_000);
        expect(expiry.space.states("b").at(-1)?.reasonCode).toBe("expired");

        const idle = setup({ limits: { idleMs: 3_000 } });
        const id = startAndJoin(idle);
        vi.advanceTimersByTime(2_000);
        idle.controller.handleAudio("a", audio(id));
        vi.advanceTimersByTime(2_000);
        expect(idle.controller.getSessionId()).toBe(id);
        vi.advanceTimersByTime(1_000);
        expect(idle.space.states("b").at(-1)?.reasonCode).toBe("idle");

        const empty = setup({ members: ["a"] });
        empty.controller.handleStart("a");
        empty.space.members.delete("a");
        empty.controller.onMemberRemoved("a");
        expect(empty.controller.getSessionId()).toBeUndefined();
        empty.controller.handleStart("a");
        expect(empty.space.sent.filter((s) => s.to === "a").length).toBe(2);
    });

    it("forgets every join after a membership resync and tells members again", async () => {
        const t = setup();
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id));
        t.controller.onMembershipReset();
        expect(t.space.states("a").at(-1)).toMatchObject({ reasonCode: "resync", joined: false });
        t.gateway.transcriptions[0]?.resolve({ ok: true, value: { text: SPOKEN, language: "en" } });
        await flush();
        expect(t.space.segments()).toHaveLength(0);
        t.controller.handleAudio("a", audio(id, 2));
        expect(t.gateway.transcribe).toHaveBeenCalledTimes(1);
    });

    it("tells a member that captions are on before the first caption reaches them", async () => {
        const t = setup({ members: ["a"] });
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id));
        // b becomes verified (e.g. walked into the area) without an add event before the utterance.
        t.space.members.add("b");
        t.controller.handleAudio("a", audio(id, 2));
        t.gateway.transcriptions[0]?.resolve({ ok: true, value: { text: "", language: "" } });
        t.gateway.transcriptions[1]?.resolve({ ok: true, value: { text: SPOKEN, language: "en" } });
        await flush();
        const forB = t.space.sent.filter((s) => s.to === "b").map((s) => s.event.$case);
        expect(forB.slice(0, 2)).toEqual(["liveCaptionState", "liveCaptionSegment"]);
    });

    it("never writes audio or caption text to its logs", async () => {
        const t = setup();
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id));
        t.gateway.transcriptions[0]?.resolve({ ok: true, value: { text: SPOKEN, language: "en" } });
        await flush();
        t.gateway.translations[0]?.resolve({ ok: true, value: { translation: "合成の訳", target: "ja" } });
        await flush();
        t.controller.handleStop("a", id);
        const joined = t.logs.join("\n");
        expect(joined).not.toContain(SPOKEN);
        expect(joined).not.toContain("合成の訳");
        expect(joined).not.toContain(id);
    });

    it("close() ends silently and frees the session slot", () => {
        const capacity = new LiveCaptionCapacity(1, 1);
        const t = setup({ capacity });
        t.controller.handleStart("a");
        const sent = t.space.sent.length;
        t.controller.close();
        expect(t.space.sent.length).toBe(sent);
        expect(capacity.tryOpenSession()).toBe(true);
    });
});

describe("LiveCaptionController with older tabs (clients that cannot show captions)", () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    const toOldTab = (t: ReturnType<typeof setup>) => t.space.sent.filter((s) => s.to === "old");

    it("refuses to start while an older tab is in the conversation and sends it nothing", () => {
        const t = setup();
        t.space.unverified.add("old");
        t.space.versions.set("old", 0);
        t.controller.handleStart("a");
        expect(t.controller.getSessionId()).toBeUndefined();
        expect(t.space.states("a").at(-1)).toMatchObject({
            state: LiveCaptionState.LIVE_CAPTION_STATE_FAILED,
            reasonCode: "unsupported_client",
        });
        expect(t.space.sent.every((s) => s.to === "a")).toBe(true);
    });

    it("stops when an older tab joins mid-session, drops late results, and never sends to it", async () => {
        const t = setup();
        const id = startAndJoin(t);
        t.controller.handleAudio("a", audio(id));
        t.space.members.add("old");
        t.space.versions.set("old", 0);
        t.controller.onMemberAdded("old");
        expect(t.controller.getSessionId()).toBeUndefined();
        for (const m of ["a", "b", "c"])
            expect(t.space.states(m).at(-1)).toMatchObject({
                state: LiveCaptionState.LIVE_CAPTION_STATE_STOPPED,
                reasonCode: "unsupported_client",
            });
        t.gateway.transcriptions[0]?.resolve({ ok: true, value: { text: SPOKEN, language: "en" } });
        await flush();
        expect(t.space.segments()).toHaveLength(0);
        expect(toOldTab(t)).toHaveLength(0);
        // The others learn why they cannot start again.
        expect(t.space.idle("b").at(-1)).toMatchObject({ captionSessionId: "", reasonCode: "unsupported_client" });
    });

    it("keeps going when someone reconnects with a supported tab, and stops when they reconnect with an older one", () => {
        const t = setup();
        startAndJoin(t);
        // Reconnection = the old connection leaves, a new spaceUserId joins.
        t.space.members.delete("b");
        t.controller.onMemberRemoved("b");
        t.space.members.add("b2");
        t.controller.onMemberAdded("b2");
        expect(t.controller.getSessionId()).toBeDefined();
        expect(t.space.states("b2").at(-1)?.state).toBe(LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE);
        t.space.members.delete("c");
        t.controller.onMemberRemoved("c");
        t.space.members.add("old");
        t.space.versions.set("old", 0);
        t.controller.onMemberAdded("old");
        expect(t.controller.getSessionId()).toBeUndefined();
        expect(toOldTab(t)).toHaveLength(0);
    });

    it("stops after a resync that brings in an older tab", () => {
        const t = setup();
        startAndJoin(t);
        t.space.unverified.add("old");
        t.space.versions.set("old", 0);
        t.controller.onMembershipReset();
        expect(t.controller.getSessionId()).toBeUndefined();
        expect(t.space.states("a").at(-1)?.reasonCode).toBe("unsupported_client");
        expect(toOldTab(t)).toHaveLength(0);
    });

    it("announces availability (IDLE) only to supported tabs, only on change, with an empty session id", () => {
        const t = setup({ members: ["a"] });
        t.controller.onMemberAdded("a");
        expect(t.space.idle("a").map((s) => s.reasonCode)).toEqual(["available"]);
        t.space.unverified.add("guest");
        t.controller.onMemberAdded("guest");
        expect(t.space.idle("guest").map((s) => s.reasonCode)).toEqual(["not_member"]);
        expect(t.space.idle("a")).toHaveLength(1);
        t.space.unverified.add("old");
        t.space.versions.set("old", 0);
        t.controller.onMemberAdded("old");
        expect(t.space.idle("a").at(-1)?.reasonCode).toBe("unsupported_client");
        expect(toOldTab(t)).toHaveLength(0);
        t.space.unverified.delete("old");
        t.controller.onMemberRemoved("old");
        t.controller.onMemberLeft();
        expect(t.space.idle("a").at(-1)?.reasonCode).toBe("available");
        const idle = t.space.idle();
        expect(idle.every((s) => s.captionSessionId === "")).toBe(true);
        const revisions = t.space.sent.map((s) =>
            s.event.$case === "liveCaptionState" ? s.event.liveCaptionState.stateRevision : 0,
        );
        expect([...revisions].sort((x, y) => x - y)).toEqual(revisions);
    });

    it("says nothing at all while captions are disabled", () => {
        const space = new FakeSpace();
        space.members.add("a");
        const controller = new LiveCaptionController(space, {
            config: { enabled: false, missing: ["RAYVEN_LIVE_CAPTION_ENABLED"] },
            gateway: undefined,
            capacity: undefined,
        });
        controller.onMemberAdded("a");
        controller.onMemberLeft();
        controller.onMembershipReset();
        expect(space.sent).toHaveLength(0);
    });

    it("announces availability again after a session ends", () => {
        const t = setup();
        const id = startAndJoin(t);
        t.controller.handleStop("b", id);
        expect(t.space.idle("c").at(-1)?.reasonCode).toBe("available");
    });

    it("tells an unverified participant that captions are on, but never sends it captions", async () => {
        const t = setup();
        t.space.unverified.add("guest");
        const id = startAndJoin(t);
        expect(t.space.states("guest").map((s) => s.state)).toEqual([
            LiveCaptionState.LIVE_CAPTION_STATE_STARTING,
            LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE,
        ]);
        t.controller.handleAudio("a", audio(id));
        t.gateway.transcriptions[0]?.resolve({ ok: true, value: { text: SPOKEN, language: "" } });
        await flush();
        expect(t.space.segments().map((s) => s.to)).toEqual(["a", "b", "c"]);
    });
});
