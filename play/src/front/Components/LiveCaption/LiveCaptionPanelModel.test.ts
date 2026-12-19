import { describe, expect, it } from "vitest";
import type { LiveCaptionControls } from "../../Space/LiveCaption/LiveCaptionBinding";
import type { LiveCaptionSession, LiveCaptionState } from "../../Stores/LiveCaptionStore";
import {
    isRunning,
    isTranslationLate,
    liveCaptionRows,
    RESUMED_NOTICE_MS,
    showResumedNotice,
    showTranslationBusyNotice,
    TRANSLATION_BUSY_NOTICE_MS,
    TRANSLATION_LATE_MS,
    VISIBLE_SEGMENTS,
    visibleSegments,
} from "./LiveCaptionPanelModel";

// OPS-478: synthetic data only.
function controls(isMegaphone = false): LiveCaptionControls {
    return {
        start: () => undefined,
        stop: () => undefined,
        setJoined: () => undefined,
        speakerName: () => undefined,
        isMe: () => false,
        isMegaphone: () => isMegaphone,
    };
}

function session(status: LiveCaptionSession["status"]): LiveCaptionSession {
    return {
        sessionId: "s",
        status,
        stateRevision: 1,
        reasonCode: "",
        startedBySpaceUserId: "",
        joined: false,
        expiresAtMs: 0,
        shedCount: 0,
        segments: [],
        resumedAtMs: undefined,
        translationBusyAtMs: undefined,
    };
}

function shown(translationStatus: "pending" | "done" | "failed" | "skipped", receivedAtMs = 0) {
    return {
        segmentId: "s",
        revision: 1,
        speakerSpaceUserId: "",
        sourceLanguage: "ja" as const,
        sourceText: "",
        targetLanguage: "en" as const,
        translatedText: "",
        translationStatus,
        spokenAtMs: 0,
        receivedAtMs,
    };
}

describe("liveCaptionRows", () => {
    it("lists conversations and spaces with a caption session, but not megaphones or idle spaces", () => {
        const state: LiveCaptionState = {
            spaces: {
                conversation: {
                    inConversation: true,
                    session: undefined,
                    retiredSessionIds: [],
                    availability: undefined,
                    lastStateRevision: 0,
                },
                captioned: {
                    inConversation: false,
                    session: session("active"),
                    retiredSessionIds: [],
                    availability: undefined,
                    lastStateRevision: 0,
                },
                idle: {
                    inConversation: false,
                    session: undefined,
                    retiredSessionIds: [],
                    availability: undefined,
                    lastStateRevision: 0,
                },
                megaphone: {
                    inConversation: true,
                    session: session("active"),
                    retiredSessionIds: [],
                    availability: undefined,
                    lastStateRevision: 0,
                },
                notJoined: {
                    inConversation: true,
                    session: undefined,
                    retiredSessionIds: [],
                    availability: undefined,
                    lastStateRevision: 0,
                },
            },
        };
        const map = new Map([
            ["conversation", controls()],
            ["captioned", controls()],
            ["idle", controls()],
            ["megaphone", controls(true)],
        ]);

        expect(liveCaptionRows(state, map).map((row) => row.spaceName)).toEqual(["conversation", "captioned"]);
    });
});

describe("isRunning", () => {
    it("keeps the running indicator while starting, active or paused", () => {
        expect(isRunning(session("starting"))).toBe(true);
        expect(isRunning(session("active"))).toBe(true);
        expect(isRunning(session("paused"))).toBe(true);
        expect(isRunning(session("stopped"))).toBe(false);
        expect(isRunning(session("failed"))).toBe(false);
        expect(isRunning(undefined)).toBe(false);
    });
});

describe("visibleSegments", () => {
    it("shows only the latest captions", () => {
        const segments = Array.from({ length: VISIBLE_SEGMENTS + 3 }, (_, i) => ({
            segmentId: `s${i}`,
            revision: 1,
            speakerSpaceUserId: "",
            sourceLanguage: "" as const,
            sourceText: "",
            targetLanguage: "" as const,
            translatedText: "",
            translationStatus: "pending" as const,
            spokenAtMs: i,
            receivedAtMs: i,
        }));
        expect(visibleSegments(segments).map((s) => s.segmentId)).toEqual(
            segments.slice(-VISIBLE_SEGMENTS).map((s) => s.segmentId),
        );
    });
});

describe("isTranslationLate", () => {
    it("says the translation is late only while it is still pending after the delay", () => {
        expect(isTranslationLate(shown("pending", 1_000), 1_000 + TRANSLATION_LATE_MS - 1)).toBe(false);
        expect(isTranslationLate(shown("pending", 1_000), 1_000 + TRANSLATION_LATE_MS)).toBe(true);
        expect(isTranslationLate(shown("done", 1_000), 1_000 + TRANSLATION_LATE_MS)).toBe(false);
        expect(isTranslationLate(shown("failed", 1_000), 1_000 + TRANSLATION_LATE_MS)).toBe(false);
    });
});

describe("showResumedNotice", () => {
    it("says captions resumed for a while after a pause", () => {
        const resumed = { ...session("active"), resumedAtMs: 1_000 };
        expect(showResumedNotice(resumed, 1_000)).toBe(true);
        expect(showResumedNotice(resumed, 1_000 + RESUMED_NOTICE_MS)).toBe(false);
        expect(showResumedNotice({ ...resumed, status: "paused" }, 1_000)).toBe(false);
        expect(showResumedNotice(session("active"), 1_000)).toBe(false);
    });
});

describe("showTranslationBusyNotice", () => {
    it("says translation is busy for a while after the back said so, only while captions run", () => {
        const busy = { ...session("active"), translationBusyAtMs: 1_000 };
        expect(showTranslationBusyNotice(busy, 1_000)).toBe(true);
        expect(showTranslationBusyNotice(busy, 1_000 + TRANSLATION_BUSY_NOTICE_MS)).toBe(false);
        expect(showTranslationBusyNotice({ ...busy, status: "stopped" }, 1_000)).toBe(false);
        expect(showTranslationBusyNotice(session("active"), 1_000)).toBe(false);
    });
});
