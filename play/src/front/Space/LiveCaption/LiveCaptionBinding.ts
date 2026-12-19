import type { Subscription } from "rxjs";
import type { LiveCaptionSegmentMessage, LiveCaptionStateMessage } from "@workadventure/messages";
import { LiveCaptionState, LiveCaptionTranslationStatus } from "@workadventure/messages";
import type { SpaceInterface } from "../SpaceInterface";
import type {
    LiveCaptionAvailabilityUpdate,
    LiveCaptionLanguage,
    LiveCaptionSegmentUpdate,
    LiveCaptionStateUpdate,
    LiveCaptionStatus,
    LiveCaptionStore,
    LiveCaptionTranslationStatus as CaptionTranslationStatus,
} from "../../Stores/LiveCaptionStore";
import { liveCaptionStore } from "../../Stores/LiveCaptionStore";

/** OPS-478: what the caption panel may do for one joined space. */
export interface LiveCaptionControls {
    /** Asks the back to start captions for the whole conversation. */
    start(): void;
    /** Asks the back to stop captions for the whole conversation (any member may). */
    stop(sessionId: string): void;
    /** The user's own explicit choice to have their speech captioned, or to stop it. */
    setJoined(sessionId: string, joined: boolean): void;
    speakerName(spaceUserId: string): string | undefined;
    isMe(spaceUserId: string): boolean;
    isMegaphone(): boolean;
}

export type LiveCaptionSpace = Pick<
    SpaceInterface,
    "getName" | "observePrivateEvent" | "emitBackEvent" | "getSpaceUserBySpaceUserId" | "getMetadata" | "mySpaceUserId"
>;

/** Controls of the spaces the user is in, by space name. Removed when the user leaves the space. */
export const liveCaptionControls = new Map<string, LiveCaptionControls>();

const STATUS_BY_STATE: Partial<Record<LiveCaptionState, LiveCaptionStatus>> = {
    [LiveCaptionState.LIVE_CAPTION_STATE_STARTING]: "starting",
    [LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE]: "active",
    [LiveCaptionState.LIVE_CAPTION_STATE_PAUSED]: "paused",
    [LiveCaptionState.LIVE_CAPTION_STATE_STOPPED]: "stopped",
    [LiveCaptionState.LIVE_CAPTION_STATE_FAILED]: "failed",
};

const TRANSLATION_STATUS: Partial<Record<LiveCaptionTranslationStatus, CaptionTranslationStatus>> = {
    [LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_PENDING]: "pending",
    [LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_DONE]: "done",
    [LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_FAILED]: "failed",
    [LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_SKIPPED]: "skipped",
};

function toLanguage(value: string): LiveCaptionLanguage {
    return value === "ja" || value === "en" ? value : "";
}

/**
 * OPS-499: the live caption version this client declares when it joins a space. Only a client that
 * shows captions (and so the mandatory notice) declares it; otherwise the back sends it nothing.
 */
export const LIVE_CAPTION_CLIENT_VERSION = 1;

export function liveCaptionVersionToDeclare(captionsShown: boolean): number | undefined {
    return captionsShown ? LIVE_CAPTION_CLIENT_VERSION : undefined;
}

/** A state without a session: IDLE, or FAILED in answer to a refused start (OPS-499). */
export function toLiveCaptionAvailabilityUpdate(
    message: LiveCaptionStateMessage,
): LiveCaptionAvailabilityUpdate | undefined {
    const sessionless =
        message.captionSessionId === "" &&
        (message.state === LiveCaptionState.LIVE_CAPTION_STATE_IDLE ||
            message.state === LiveCaptionState.LIVE_CAPTION_STATE_FAILED);
    if (!sessionless || !message.reasonCode) {
        return undefined;
    }
    return { reasonCode: message.reasonCode, stateRevision: message.stateRevision };
}

/** Returns undefined for a state this client does not know (it is then ignored). */
export function toLiveCaptionStateUpdate(message: LiveCaptionStateMessage): LiveCaptionStateUpdate | undefined {
    const status = STATUS_BY_STATE[message.state];
    if (!status) {
        return undefined;
    }
    return {
        sessionId: message.captionSessionId,
        status,
        stateRevision: message.stateRevision,
        reasonCode: message.reasonCode,
        startedBySpaceUserId: message.startedBySpaceUserId,
        joined: message.joined,
        expiresAtMs: message.expiresAtMs,
        shedCount: message.shedCount,
    };
}

export function toLiveCaptionSegmentUpdate(message: LiveCaptionSegmentMessage): LiveCaptionSegmentUpdate {
    return {
        sessionId: message.captionSessionId,
        segmentId: message.segmentId,
        revision: message.revision,
        speakerSpaceUserId: message.speakerSpaceUserId,
        sourceLanguage: toLanguage(message.sourceLanguage),
        sourceText: message.sourceText,
        targetLanguage: toLanguage(message.targetLanguage),
        translatedText: message.translatedText,
        translationStatus: TRANSLATION_STATUS[message.translationStatus] ?? "pending",
        spokenAtMs: message.spokenAtMs,
    };
}

/**
 * Connects one joined space to the caption store. Created when the user joins the space and destroyed
 * when the user leaves it: from then on nothing of that space is shown, even if it arrives late.
 */
export class LiveCaptionBinding {
    private readonly subscriptions: Subscription[];
    private readonly spaceName: string;
    private destroyed = false;

    constructor(
        private readonly space: LiveCaptionSpace,
        private readonly store: LiveCaptionStore = liveCaptionStore,
        private readonly controls: Map<string, LiveCaptionControls> = liveCaptionControls,
    ) {
        this.spaceName = space.getName();
        // Controls first: the panel reads them when the store announces the space.
        this.controls.set(this.spaceName, this.createControls());
        this.store.registerSpace(this.spaceName);

        this.subscriptions = [
            this.space.observePrivateEvent("liveCaptionState").subscribe((event) => {
                if (this.destroyed) {
                    return;
                }
                const availabilityUpdate = toLiveCaptionAvailabilityUpdate(event.liveCaptionState);
                if (availabilityUpdate) {
                    this.store.applyAvailability(this.spaceName, availabilityUpdate);
                    return;
                }
                const stateUpdate = toLiveCaptionStateUpdate(event.liveCaptionState);
                if (stateUpdate) {
                    this.store.applyState(this.spaceName, stateUpdate);
                }
            }),
            this.space.observePrivateEvent("liveCaptionSegment").subscribe((event) => {
                if (this.destroyed) {
                    return;
                }
                const segmentUpdate = toLiveCaptionSegmentUpdate(event.liveCaptionSegment);
                const speakerIsMember =
                    this.space.getSpaceUserBySpaceUserId(segmentUpdate.speakerSpaceUserId) !== undefined;
                this.store.applySegment(this.spaceName, segmentUpdate, speakerIsMember);
            }),
        ];
    }

    setInConversation(inConversation: boolean): void {
        if (!this.destroyed) {
            this.store.setInConversation(this.spaceName, inConversation);
        }
    }

    destroy(): void {
        this.destroyed = true;
        for (const subscription of this.subscriptions) {
            subscription.unsubscribe();
        }
        this.store.removeSpace(this.spaceName);
        this.controls.delete(this.spaceName);
    }

    private createControls(): LiveCaptionControls {
        const emit = (event: Parameters<LiveCaptionSpace["emitBackEvent"]>[0]["event"]) => {
            if (!this.destroyed) {
                this.space.emitBackEvent({ event });
            }
        };
        // OPS-499: nothing is sent before the back said captions work here (IDLE "available", or a
        // session it runs). An older back never hears of captions at all.
        const isCurrentSession = (sessionId: string) => {
            const session = this.store.getSession(this.spaceName);
            return session?.sessionId === sessionId && ["starting", "active", "paused"].includes(session.status);
        };
        return {
            start: () => {
                const spaceState = this.store.getSpace(this.spaceName);
                const running = isCurrentSession(spaceState?.session?.sessionId ?? "");
                if (spaceState?.availability === "available" && !running) {
                    emit({ $case: "liveCaptionStart", liveCaptionStart: {} });
                }
            },
            stop: (sessionId) => {
                if (isCurrentSession(sessionId)) {
                    emit({ $case: "liveCaptionStop", liveCaptionStop: { captionSessionId: sessionId } });
                }
            },
            setJoined: (sessionId, joined) => {
                if (isCurrentSession(sessionId)) {
                    emit({ $case: "liveCaptionJoin", liveCaptionJoin: { captionSessionId: sessionId, joined } });
                }
            },
            speakerName: (spaceUserId) => this.space.getSpaceUserBySpaceUserId(spaceUserId)?.name,
            isMe: (spaceUserId) => spaceUserId === this.space.mySpaceUserId,
            isMegaphone: () => this.space.getMetadata().get("isMegaphoneSpace") === true,
        };
    }
}
