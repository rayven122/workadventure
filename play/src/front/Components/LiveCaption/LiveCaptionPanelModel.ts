import type { LiveCaptionShownSegment, LiveCaptionSession, LiveCaptionState } from "../../Stores/LiveCaptionStore";
import type { LiveCaptionControls } from "../../Space/LiveCaption/LiveCaptionBinding";

/** OPS-478: how many captions the panel shows per conversation (the store keeps more). */
export const VISIBLE_SEGMENTS = 4;

export interface LiveCaptionRow {
    spaceName: string;
    inConversation: boolean;
    /** What the back last said about starting here (OPS-499); the start button needs "available". */
    availability: string | undefined;
    session: LiveCaptionSession | undefined;
    controls: LiveCaptionControls;
}

export function isRunning(session: LiveCaptionSession | undefined): boolean {
    return session !== undefined && ["starting", "active", "paused"].includes(session.status);
}

/**
 * The conversations to show: the spaces the user is in (controls exist), not megaphone spaces,
 * that either are a conversation right now or have a caption session.
 */
export function liveCaptionRows(
    state: LiveCaptionState,
    controls: ReadonlyMap<string, LiveCaptionControls>,
): LiveCaptionRow[] {
    return Object.entries(state.spaces).flatMap(([spaceName, spaceState]) => {
        const spaceControls = controls.get(spaceName);
        if (!spaceControls || spaceControls.isMegaphone()) {
            return [];
        }
        if (!spaceState.inConversation && !spaceState.session) {
            return [];
        }
        return [
            {
                spaceName,
                inConversation: spaceState.inConversation,
                availability: spaceState.availability,
                session: spaceState.session,
                controls: spaceControls,
            },
        ];
    });
}

export function visibleSegments(segments: readonly LiveCaptionShownSegment[]): LiveCaptionShownSegment[] {
    return segments.slice(-VISIBLE_SEGMENTS);
}

/** After this long without a translation, the panel says the translation is late (the source is there). */
export const TRANSLATION_LATE_MS = 8_000;
/** How long the panel says that captions came back after a pause. */
export const RESUMED_NOTICE_MS = 10_000;

export function isTranslationLate(segment: LiveCaptionShownSegment, nowMs: number): boolean {
    return segment.translationStatus === "pending" && nowMs - segment.receivedAtMs >= TRANSLATION_LATE_MS;
}

/** How long the panel says that translation is busy (the back says it once, without an end). */
export const TRANSLATION_BUSY_NOTICE_MS = 10_000;

export function showTranslationBusyNotice(session: LiveCaptionSession | undefined, nowMs: number): boolean {
    return (
        isRunning(session) &&
        session?.translationBusyAtMs !== undefined &&
        nowMs - session.translationBusyAtMs < TRANSLATION_BUSY_NOTICE_MS
    );
}

export function showResumedNotice(session: LiveCaptionSession | undefined, nowMs: number): boolean {
    return (
        session !== undefined &&
        session.status === "active" &&
        session.resumedAtMs !== undefined &&
        nowMs - session.resumedAtMs < RESUMED_NOTICE_MS
    );
}
