import { writable } from "svelte/store";

/**
 * OPS-478: live captions (source text and the ja/en translation) of the conversation a user is in.
 *
 * The back sends captions to each current member of a conversation space only (OPS-479). This store
 * is a second guard: it keeps captions per space, forgets them as soon as the user leaves the space,
 * and drops anything that arrives late (an old session, an old revision, after a stop, or from a
 * speaker who is not a member any more). Caption text lives in memory only: it is never persisted
 * or logged.
 */

export type LiveCaptionStatus = "starting" | "active" | "paused" | "stopped" | "failed";
export type LiveCaptionLanguage = "ja" | "en" | "";
export type LiveCaptionTranslationStatus = "pending" | "done" | "failed" | "skipped";

export interface LiveCaptionStateUpdate {
    sessionId: string;
    status: LiveCaptionStatus;
    stateRevision: number;
    /** Safe code only (started, stopped, expired, idle, ...). Never contains text or names. */
    reasonCode: string;
    startedBySpaceUserId: string;
    /** Whether this user's own speech is being captioned. */
    joined: boolean;
    expiresAtMs: number;
    shedCount: number;
}

export interface LiveCaptionSegment {
    segmentId: string;
    revision: number;
    speakerSpaceUserId: string;
    sourceLanguage: LiveCaptionLanguage;
    sourceText: string;
    targetLanguage: LiveCaptionLanguage;
    translatedText: string;
    translationStatus: LiveCaptionTranslationStatus;
    spokenAtMs: number;
}

export interface LiveCaptionSegmentUpdate extends LiveCaptionSegment {
    sessionId: string;
}

/** A caption as kept by this browser. */
export interface LiveCaptionShownSegment extends LiveCaptionSegment {
    /** This browser's clock when the first revision arrived (to tell a late translation). */
    receivedAtMs: number;
}

export interface LiveCaptionSession extends LiveCaptionStateUpdate {
    segments: LiveCaptionShownSegment[];
    /** This browser's clock when the session came back from "paused" to "active". */
    resumedAtMs: number | undefined;
    /**
     * This browser's clock when the back said translation is busy (sent once, no "recovered" notice).
     * Captions meanwhile arrive with the original only and a failed translation.
     */
    translationBusyAtMs: number | undefined;
}

export interface LiveCaptionSpaceState {
    /** The user is in a conversation in this space (captions can be started). */
    inConversation: boolean;
    session: LiveCaptionSession | undefined;
    /** Sessions that ended or were replaced. Anything that still arrives for them is dropped. */
    retiredSessionIds: string[];
    /**
     * OPS-499: what the back last said about starting captions here, without a session (IDLE, or a
     * refused start): "available", "unsupported_client" (an older tab is in the conversation),
     * "not_member", ... Undefined until the back says anything: then nothing may be started.
     */
    availability: string | undefined;
    /** The back numbers every state of a space in one increasing sequence (IDLE included). */
    lastStateRevision: number;
}

/** A state without a session: IDLE, or FAILED in answer to a refused start. */
export interface LiveCaptionAvailabilityUpdate {
    reasonCode: string;
    stateRevision: number;
}

export interface LiveCaptionState {
    spaces: Record<string, LiveCaptionSpaceState>;
}

/** Captions kept per space. The panel only shows the last few. */
export const MAX_SEGMENTS_PER_SPACE = 50;
const MAX_RETIRED_SESSIONS = 20;

const ENDED_STATUSES: ReadonlySet<LiveCaptionStatus> = new Set(["stopped", "failed"]);
const RECEIVING_STATUSES: ReadonlySet<LiveCaptionStatus> = new Set(["active", "paused"]);

function emptySpaceState(): LiveCaptionSpaceState {
    return {
        inConversation: false,
        session: undefined,
        retiredSessionIds: [],
        availability: undefined,
        lastStateRevision: 0,
    };
}

function retire(retiredSessionIds: string[], sessionId: string): string[] {
    if (retiredSessionIds.includes(sessionId)) {
        return retiredSessionIds;
    }
    return [...retiredSessionIds, sessionId].slice(-MAX_RETIRED_SESSIONS);
}

/**
 * Applies a state notification. Returns the same object when the update is dropped.
 */
export function reduceLiveCaptionState(
    spaceState: LiveCaptionSpaceState,
    update: LiveCaptionStateUpdate,
    nowMs: number,
): LiveCaptionSpaceState {
    if (!update.sessionId || spaceState.retiredSessionIds.includes(update.sessionId)) {
        return spaceState;
    }
    // One increasing sequence per space: an older state (of any session, or an IDLE) is stale.
    if (update.stateRevision <= spaceState.lastStateRevision) {
        return spaceState;
    }

    const current = spaceState.session;
    const lastStateRevision = update.stateRevision;

    let retiredSessionIds = spaceState.retiredSessionIds;
    let segments: LiveCaptionShownSegment[] = [];
    let resumedAtMs: number | undefined;
    let translationBusyAtMs: number | undefined;
    if (current && current.sessionId === update.sessionId) {
        segments = current.segments;
        resumedAtMs = current.status === "paused" && update.status === "active" ? nowMs : current.resumedAtMs;
        translationBusyAtMs = current.translationBusyAtMs;
    } else if (current) {
        // A new session replaces the old one: whatever is still in flight for the old one is dropped.
        retiredSessionIds = retire(retiredSessionIds, current.sessionId);
    }

    if (update.reasonCode === "translation_busy") {
        translationBusyAtMs = nowMs;
    }

    if (ENDED_STATUSES.has(update.status)) {
        // Keep the final status visible, but forget the text and refuse anything later for this session.
        return {
            ...spaceState,
            retiredSessionIds: retire(retiredSessionIds, update.sessionId),
            lastStateRevision,
            session: { ...update, segments: [], resumedAtMs: undefined, translationBusyAtMs: undefined },
        };
    }

    return {
        ...spaceState,
        retiredSessionIds,
        lastStateRevision,
        session: { ...update, segments, resumedAtMs, translationBusyAtMs },
    };
}

/**
 * OPS-499: applies a state without a session (IDLE, or FAILED for a refused start). It never starts
 * anything by itself: when everyone supports captions again, someone has to press start again.
 */
export function reduceLiveCaptionAvailability(
    spaceState: LiveCaptionSpaceState,
    update: LiveCaptionAvailabilityUpdate,
): LiveCaptionSpaceState {
    if (update.stateRevision <= spaceState.lastStateRevision) {
        return spaceState;
    }
    let session = spaceState.session;
    let retiredSessionIds = spaceState.retiredSessionIds;
    if (session && !ENDED_STATUSES.has(session.status)) {
        // The back sends no IDLE during a session: if one comes, the session is over for this client.
        retiredSessionIds = retire(retiredSessionIds, session.sessionId);
        session = { ...session, status: "stopped", reasonCode: update.reasonCode, segments: [] };
    }
    return {
        ...spaceState,
        session,
        retiredSessionIds,
        availability: update.reasonCode,
        lastStateRevision: update.stateRevision,
    };
}

/**
 * Applies a caption. `speakerIsMember` must say whether the speaker is a member of the space right now.
 * Returns the same object when the caption is dropped.
 */
export function reduceLiveCaptionSegment(
    spaceState: LiveCaptionSpaceState,
    update: LiveCaptionSegmentUpdate,
    speakerIsMember: boolean,
    nowMs: number,
): LiveCaptionSpaceState {
    const session = spaceState.session;
    if (
        !session ||
        session.sessionId !== update.sessionId ||
        !RECEIVING_STATUSES.has(session.status) ||
        !speakerIsMember ||
        !update.segmentId
    ) {
        return spaceState;
    }

    const segment: LiveCaptionShownSegment = {
        receivedAtMs: nowMs,
        segmentId: update.segmentId,
        revision: update.revision,
        speakerSpaceUserId: update.speakerSpaceUserId,
        sourceLanguage: update.sourceLanguage,
        sourceText: update.sourceText,
        targetLanguage: update.targetLanguage,
        translatedText: update.translatedText,
        translationStatus: update.translationStatus,
        spokenAtMs: update.spokenAtMs,
    };
    const index = session.segments.findIndex((existing) => existing.segmentId === segment.segmentId);
    let segments: LiveCaptionShownSegment[];
    if (index >= 0) {
        // The translation may arrive before or after the source text: only a newer revision wins.
        const existingSegment = session.segments[index];
        if (segment.revision <= existingSegment.revision) {
            return spaceState;
        }
        const updated = { ...segment, receivedAtMs: existingSegment.receivedAtMs };
        segments = session.segments.map((existing, i) => (i === index ? updated : existing));
    } else {
        segments = [...session.segments, segment]
            .sort((a, b) => a.spokenAtMs - b.spokenAtMs)
            .slice(-MAX_SEGMENTS_PER_SPACE);
    }

    return { ...spaceState, session: { ...session, segments } };
}

function createLiveCaptionStore(now: () => number = () => Date.now()) {
    const { subscribe, update, set } = writable<LiveCaptionState>({ spaces: {} });

    function updateSpace(
        spaceName: string,
        reducer: (spaceState: LiveCaptionSpaceState) => LiveCaptionSpaceState,
        createIfMissing: boolean,
    ) {
        update((state) => {
            const existing = state.spaces[spaceName];
            if (!existing && !createIfMissing) {
                return state;
            }
            const current = existing ?? emptySpaceState();
            const next = reducer(current);
            if (next === existing) {
                return state;
            }
            return { spaces: { ...state.spaces, [spaceName]: next } };
        });
    }

    let current: LiveCaptionState = { spaces: {} };
    subscribe((value) => {
        current = value;
    });

    return {
        subscribe,
        getSession(spaceName: string): LiveCaptionSession | undefined {
            return current.spaces[spaceName]?.session;
        },
        /** Called when the user joins a space. Captions are accepted only for registered spaces. */
        registerSpace(spaceName: string) {
            updateSpace(spaceName, (spaceState) => spaceState, true);
        },
        setInConversation(spaceName: string, inConversation: boolean) {
            updateSpace(
                spaceName,
                (spaceState) =>
                    spaceState.inConversation === inConversation ? spaceState : { ...spaceState, inConversation },
                false,
            );
        },
        applyState(spaceName: string, stateUpdate: LiveCaptionStateUpdate) {
            updateSpace(spaceName, (spaceState) => reduceLiveCaptionState(spaceState, stateUpdate, now()), false);
        },
        applyAvailability(spaceName: string, availabilityUpdate: LiveCaptionAvailabilityUpdate) {
            updateSpace(
                spaceName,
                (spaceState) => reduceLiveCaptionAvailability(spaceState, availabilityUpdate),
                false,
            );
        },
        getSpace(spaceName: string): LiveCaptionSpaceState | undefined {
            return current.spaces[spaceName];
        },
        applySegment(spaceName: string, segmentUpdate: LiveCaptionSegmentUpdate, speakerIsMember: boolean) {
            updateSpace(
                spaceName,
                (spaceState) => reduceLiveCaptionSegment(spaceState, segmentUpdate, speakerIsMember, now()),
                false,
            );
        },
        /** Called when the user leaves a space: every caption of that space disappears at once. */
        removeSpace(spaceName: string) {
            update((state) => {
                if (!(spaceName in state.spaces)) {
                    return state;
                }
                const spaces = { ...state.spaces };
                delete spaces[spaceName];
                return { spaces };
            });
        },
        reset() {
            set({ spaces: {} });
        },
    };
}

export type LiveCaptionStore = ReturnType<typeof createLiveCaptionStore>;

export const liveCaptionStore = createLiveCaptionStore();

export type LiveCaptionDisplayMode = "both" | "translation" | "source";

export interface LiveCaptionViewState {
    /** Hides the panel on this screen only. Nothing is sent to the back; captioning goes on. */
    hidden: boolean;
    mode: LiveCaptionDisplayMode;
}

/** View preferences of this browser tab only (kept in memory, not persisted). */
export const liveCaptionViewStore = writable<LiveCaptionViewState>({ hidden: false, mode: "both" });

export { createLiveCaptionStore };
