import { get } from "svelte/store";
import { beforeEach, describe, expect, it } from "vitest";
import type { LiveCaptionSegmentUpdate, LiveCaptionStateUpdate } from "./LiveCaptionStore";
import { createLiveCaptionStore, MAX_SEGMENTS_PER_SPACE } from "./LiveCaptionStore";

// OPS-478: synthetic data only (no real speech, names or meetings).
const SPACE_A = "room-a";
const SPACE_B = "room-b";

function state(overrides: Partial<LiveCaptionStateUpdate> = {}): LiveCaptionStateUpdate {
    return {
        sessionId: "session-1",
        status: "active",
        stateRevision: 1,
        reasonCode: "started",
        startedBySpaceUserId: "user-1",
        joined: false,
        expiresAtMs: 0,
        shedCount: 0,
        ...overrides,
    };
}

function segment(overrides: Partial<LiveCaptionSegmentUpdate> = {}): LiveCaptionSegmentUpdate {
    return {
        sessionId: "session-1",
        segmentId: "segment-1",
        revision: 1,
        speakerSpaceUserId: "user-2",
        sourceLanguage: "ja",
        sourceText: "合成の原文",
        targetLanguage: "en",
        translatedText: "",
        translationStatus: "pending",
        spokenAtMs: 1_000,
        ...overrides,
    };
}

describe("LiveCaptionStore", () => {
    let store: ReturnType<typeof createLiveCaptionStore>;
    let nowMs = 0;

    beforeEach(() => {
        nowMs = 0;
        store = createLiveCaptionStore(() => nowMs);
        store.registerSpace(SPACE_A);
    });

    const segmentsOf = (spaceName: string) => get(store).spaces[spaceName]?.session?.segments ?? [];

    it("shows a caption of the active session of a joined space", () => {
        store.applyState(SPACE_A, state());
        store.applySegment(SPACE_A, segment(), true);

        expect(segmentsOf(SPACE_A)).toHaveLength(1);
        expect(segmentsOf(SPACE_A)[0].sourceText).toBe("合成の原文");
    });

    it("ignores captions and states of a space the user has not joined", () => {
        store.applyState(SPACE_B, state());
        store.applySegment(SPACE_B, segment(), true);

        expect(get(store).spaces[SPACE_B]).toBeUndefined();
    });

    it("keeps conversations apart (another circle never shows in this one)", () => {
        store.registerSpace(SPACE_B);
        store.applyState(SPACE_A, state());
        store.applyState(SPACE_B, state({ sessionId: "session-b" }));

        store.applySegment(SPACE_B, segment({ sessionId: "session-b", sourceText: "別の輪" }), true);
        store.applySegment(SPACE_A, segment({ sessionId: "session-b", sourceText: "別の輪" }), true);

        expect(segmentsOf(SPACE_A)).toHaveLength(0);
        expect(segmentsOf(SPACE_B).map((s) => s.sourceText)).toEqual(["別の輪"]);
    });

    it("drops captions before the session is active (only the notice is shown while starting)", () => {
        store.applySegment(SPACE_A, segment(), true);
        store.applyState(SPACE_A, state({ status: "starting" }));
        store.applySegment(SPACE_A, segment(), true);

        expect(segmentsOf(SPACE_A)).toHaveLength(0);
        expect(get(store).spaces[SPACE_A].session?.status).toBe("starting");
    });

    it("drops a caption of a speaker who is not a member any more", () => {
        store.applyState(SPACE_A, state());
        store.applySegment(SPACE_A, segment(), false);

        expect(segmentsOf(SPACE_A)).toHaveLength(0);
    });

    it("clears everything at once when the user leaves, and drops what arrives after", () => {
        store.applyState(SPACE_A, state());
        store.applySegment(SPACE_A, segment(), true);

        store.removeSpace(SPACE_A);
        store.applyState(SPACE_A, state({ stateRevision: 2 }));
        store.applySegment(SPACE_A, segment({ segmentId: "late", revision: 2 }), true);

        expect(get(store).spaces[SPACE_A]).toBeUndefined();
    });

    it("starts empty after re-entering and needs a fresh state before showing captions", () => {
        store.applyState(SPACE_A, state());
        store.applySegment(SPACE_A, segment(), true);
        store.removeSpace(SPACE_A);

        store.registerSpace(SPACE_A);
        store.applySegment(SPACE_A, segment({ segmentId: "before-state" }), true);
        expect(segmentsOf(SPACE_A)).toHaveLength(0);

        store.applyState(SPACE_A, state({ stateRevision: 5 }));
        store.applySegment(SPACE_A, segment({ segmentId: "after-state" }), true);
        expect(segmentsOf(SPACE_A).map((s) => s.segmentId)).toEqual(["after-state"]);
    });

    it("lets a member who joins mid-session see captions from the state they receive", () => {
        store.applyState(SPACE_A, state({ stateRevision: 7, reasonCode: "joined" }));
        store.applySegment(SPACE_A, segment(), true);

        expect(segmentsOf(SPACE_A)).toHaveLength(1);
    });

    it("drops an older state notification of the same session", () => {
        store.applyState(SPACE_A, state({ stateRevision: 3, joined: true }));
        store.applyState(SPACE_A, state({ stateRevision: 2, joined: false }));

        expect(get(store).spaces[SPACE_A].session?.joined).toBe(true);
    });

    it("forgets the text on stop and drops captions that arrive after the stop", () => {
        store.applyState(SPACE_A, state());
        store.applySegment(SPACE_A, segment(), true);
        store.applyState(SPACE_A, state({ status: "stopped", stateRevision: 2, reasonCode: "stopped" }));

        store.applySegment(SPACE_A, segment({ segmentId: "late", spokenAtMs: 2_000 }), true);
        store.applySegment(SPACE_A, segment({ revision: 2, translationStatus: "done", translatedText: "x" }), true);

        const session = get(store).spaces[SPACE_A].session;
        expect(session?.status).toBe("stopped");
        expect(session?.segments).toHaveLength(0);
    });

    it("refuses an old session once a new one started (late states and captions of the old one)", () => {
        store.applyState(SPACE_A, state({ sessionId: "old", stateRevision: 1 }));
        store.applyState(SPACE_A, state({ sessionId: "new", stateRevision: 2 }));

        store.applyState(SPACE_A, state({ sessionId: "old", stateRevision: 9 }));
        store.applySegment(SPACE_A, segment({ sessionId: "old" }), true);

        expect(get(store).spaces[SPACE_A].session?.sessionId).toBe("new");
        expect(segmentsOf(SPACE_A)).toHaveLength(0);
    });

    it("does not resurrect a stopped session with a late state of it", () => {
        store.applyState(SPACE_A, state({ stateRevision: 1 }));
        store.applyState(SPACE_A, state({ status: "stopped", stateRevision: 2 }));
        store.applyState(SPACE_A, state({ status: "active", stateRevision: 3 }));

        expect(get(store).spaces[SPACE_A].session?.status).toBe("stopped");
    });

    it("keeps the newest revision when the translation and the source arrive in reverse order", () => {
        store.applyState(SPACE_A, state());
        store.applySegment(
            SPACE_A,
            segment({ revision: 2, translatedText: "synthetic translation", translationStatus: "done" }),
            true,
        );
        store.applySegment(SPACE_A, segment({ revision: 1 }), true);

        expect(segmentsOf(SPACE_A)[0].translatedText).toBe("synthetic translation");
        expect(segmentsOf(SPACE_A)[0].translationStatus).toBe("done");
    });

    it("orders captions by when they were spoken and keeps a bounded number", () => {
        store.applyState(SPACE_A, state());
        store.applySegment(SPACE_A, segment({ segmentId: "b", spokenAtMs: 2_000 }), true);
        store.applySegment(SPACE_A, segment({ segmentId: "a", spokenAtMs: 1_000 }), true);
        expect(segmentsOf(SPACE_A).map((s) => s.segmentId)).toEqual(["a", "b"]);

        for (let i = 0; i < MAX_SEGMENTS_PER_SPACE + 5; i++) {
            store.applySegment(SPACE_A, segment({ segmentId: `n${i}`, spokenAtMs: 10_000 + i }), true);
        }
        expect(segmentsOf(SPACE_A)).toHaveLength(MAX_SEGMENTS_PER_SPACE);
        expect(segmentsOf(SPACE_A).at(-1)?.segmentId).toBe(`n${MAX_SEGMENTS_PER_SPACE + 4}`);
    });

    it("tracks whether the user is in a conversation in the space", () => {
        store.setInConversation(SPACE_A, true);
        expect(get(store).spaces[SPACE_A].inConversation).toBe(true);

        store.setInConversation(SPACE_B, true);
        expect(get(store).spaces[SPACE_B]).toBeUndefined();
    });

    describe("when the service is busy", () => {
        it("keeps the original when the translation failed", () => {
            store.applyState(SPACE_A, state());
            store.applySegment(SPACE_A, segment(), true);
            store.applySegment(SPACE_A, segment({ revision: 2, translationStatus: "failed" }), true);

            const [shown] = segmentsOf(SPACE_A);
            expect(shown.sourceText).toBe("合成の原文");
            expect(shown.translationStatus).toBe("failed");
        });

        it("remembers when the original arrived, so a late translation can be told apart", () => {
            store.applyState(SPACE_A, state());
            nowMs = 1_000;
            store.applySegment(SPACE_A, segment(), true);
            nowMs = 20_000;
            store.applySegment(SPACE_A, segment({ revision: 2, translationStatus: "done", translatedText: "x" }), true);

            expect(segmentsOf(SPACE_A)[0].receivedAtMs).toBe(1_000);
        });

        it("marks a resume when a paused session becomes active again", () => {
            store.applyState(SPACE_A, state({ stateRevision: 1 }));
            store.applyState(SPACE_A, state({ status: "paused", stateRevision: 2, reasonCode: "busy" }));
            store.applySegment(SPACE_A, segment(), true);
            nowMs = 5_000;
            store.applyState(SPACE_A, state({ status: "active", stateRevision: 3, reasonCode: "resumed" }));

            const session = get(store).spaces[SPACE_A].session;
            expect(session?.resumedAtMs).toBe(5_000);
            expect(session?.segments).toHaveLength(1);
        });

        it("reports how many utterances were dropped", () => {
            store.applyState(SPACE_A, state({ stateRevision: 1 }));
            store.applyState(SPACE_A, state({ stateRevision: 2, shedCount: 3 }));

            expect(get(store).spaces[SPACE_A].session?.shedCount).toBe(3);
        });
    });

    describe("with the reason codes of the back (OPS-479 #22)", () => {
        it("pauses on busy and resumes on resumed, keeping the captions and the join", () => {
            store.applyState(SPACE_A, state({ stateRevision: 10, joined: true }));
            store.applySegment(SPACE_A, segment(), true);
            store.applyState(SPACE_A, state({ status: "paused", stateRevision: 11, reasonCode: "busy", joined: true }));
            nowMs = 7_000;
            store.applyState(
                SPACE_A,
                state({ status: "active", stateRevision: 12, reasonCode: "resumed", joined: true }),
            );

            const session = get(store).spaces[SPACE_A].session;
            expect(session?.status).toBe("active");
            expect(session?.joined).toBe(true);
            expect(session?.resumedAtMs).toBe(7_000);
            expect(session?.segments).toHaveLength(1);
        });

        it("shows the cumulative shed count from throttled shed notices, in any state", () => {
            store.applyState(SPACE_A, state({ stateRevision: 1 }));
            store.applyState(SPACE_A, state({ status: "paused", stateRevision: 2, reasonCode: "busy" }));
            store.applyState(SPACE_A, state({ status: "paused", stateRevision: 3, reasonCode: "shed", shedCount: 2 }));
            store.applyState(
                SPACE_A,
                state({ status: "active", stateRevision: 4, reasonCode: "resumed", shedCount: 2 }),
            );
            store.applyState(SPACE_A, state({ status: "active", stateRevision: 5, reasonCode: "shed", shedCount: 5 }));
            // A late, older shed notice does not lower the count.
            store.applyState(SPACE_A, state({ status: "active", stateRevision: 4, reasonCode: "shed", shedCount: 3 }));

            expect(get(store).spaces[SPACE_A].session?.shedCount).toBe(5);
            expect(get(store).spaces[SPACE_A].session?.status).toBe("active");
        });

        it("keeps the original when translation is busy, and remembers the notice across later states", () => {
            store.applyState(SPACE_A, state({ stateRevision: 1 }));
            nowMs = 3_000;
            store.applyState(SPACE_A, state({ stateRevision: 2, reasonCode: "translation_busy" }));
            store.applySegment(SPACE_A, segment(), true);
            store.applySegment(SPACE_A, segment({ revision: 2, translationStatus: "failed" }), true);
            nowMs = 4_000;
            store.applyState(SPACE_A, state({ stateRevision: 3, reasonCode: "shed", shedCount: 1 }));

            const session = get(store).spaces[SPACE_A].session;
            expect(session?.translationBusyAtMs).toBe(3_000);
            expect(session?.segments[0].sourceText).toBe("合成の原文");
            expect(session?.segments[0].translationStatus).toBe("failed");
        });

        it("accepts a new session whose state revision continues from the previous one", () => {
            store.applyState(SPACE_A, state({ sessionId: "old", stateRevision: 20 }));
            store.applyState(SPACE_A, state({ sessionId: "old", status: "stopped", stateRevision: 21 }));
            store.applyState(SPACE_A, state({ sessionId: "new", status: "starting", stateRevision: 22 }));
            store.applyState(SPACE_A, state({ sessionId: "new", status: "active", stateRevision: 23 }));

            expect(get(store).spaces[SPACE_A].session).toMatchObject({ sessionId: "new", status: "active" });
        });
    });

    describe("availability and older tabs (OPS-499)", () => {
        const idle = (reasonCode: string, stateRevision: number) => ({ reasonCode, stateRevision });

        it("knows nothing can be started until the back says available", () => {
            expect(get(store).spaces[SPACE_A].availability).toBeUndefined();
            store.applyAvailability(SPACE_A, idle("available", 1));
            expect(get(store).spaces[SPACE_A].availability).toBe("available");
        });

        it("drops an older IDLE, and a session state older than an IDLE (one sequence per space)", () => {
            store.applyAvailability(SPACE_A, idle("unsupported_client", 5));
            store.applyAvailability(SPACE_A, idle("available", 4));
            store.applyState(SPACE_A, state({ stateRevision: 3 }));

            expect(get(store).spaces[SPACE_A].availability).toBe("unsupported_client");
            expect(get(store).spaces[SPACE_A].session).toBeUndefined();
        });

        it("stops and forgets the captions when an older tab joins mid-session, then refuses late captions", () => {
            store.applyAvailability(SPACE_A, idle("available", 1));
            store.applyState(SPACE_A, state({ stateRevision: 2 }));
            store.applySegment(SPACE_A, segment(), true);
            store.applyState(SPACE_A, state({ status: "stopped", stateRevision: 3, reasonCode: "unsupported_client" }));
            store.applyAvailability(SPACE_A, idle("unsupported_client", 4));
            store.applySegment(SPACE_A, segment({ segmentId: "late", revision: 1 }), true);
            store.applySegment(SPACE_A, segment({ revision: 2, translationStatus: "done", translatedText: "x" }), true);

            const spaceState = get(store).spaces[SPACE_A];
            expect(spaceState.session?.status).toBe("stopped");
            expect(spaceState.session?.reasonCode).toBe("unsupported_client");
            expect(spaceState.session?.segments).toHaveLength(0);
            expect(spaceState.availability).toBe("unsupported_client");
        });

        it("does not restart by itself when everyone supports captions again", () => {
            store.applyAvailability(SPACE_A, idle("available", 1));
            store.applyState(SPACE_A, state({ stateRevision: 2 }));
            store.applyState(SPACE_A, state({ status: "stopped", stateRevision: 3, reasonCode: "unsupported_client" }));
            store.applyAvailability(SPACE_A, idle("unsupported_client", 4));
            store.applyAvailability(SPACE_A, idle("available", 5));

            const spaceState = get(store).spaces[SPACE_A];
            expect(spaceState.availability).toBe("available");
            expect(spaceState.session?.status).toBe("stopped");
        });

        it("ends a running session for this client if an IDLE comes anyway", () => {
            store.applyState(SPACE_A, state({ stateRevision: 1 }));
            store.applySegment(SPACE_A, segment(), true);
            store.applyAvailability(SPACE_A, idle("unsupported_client", 2));
            store.applySegment(SPACE_A, segment({ segmentId: "late" }), true);

            expect(get(store).spaces[SPACE_A].session?.status).toBe("stopped");
            expect(segmentsOf(SPACE_A)).toHaveLength(0);
        });

        it("forgets the availability when the user leaves the space", () => {
            store.applyAvailability(SPACE_A, idle("available", 1));
            store.removeSpace(SPACE_A);
            store.registerSpace(SPACE_A);

            expect(get(store).spaces[SPACE_A].availability).toBeUndefined();
        });
    });
});
