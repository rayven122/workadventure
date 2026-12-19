import type { Subscription } from "rxjs";
import type { Readable, Unsubscriber } from "svelte/store";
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
import type { UtteranceRecorderFactory } from "./LiveCaptionAudioSender";
import { LiveCaptionAudioSender } from "./LiveCaptionAudioSender";

/** OPS-488: the conversation microphone, as seen by the caption sender. */
export interface LiveCaptionMicrophoneState {
    microphoneOn: boolean;
    track: MediaStreamTrack | undefined;
    speaking: boolean;
}

export interface LiveCaptionAudioOptions {
    microphone: Readable<LiveCaptionMicrophoneState>;
    createRecorder: UtteranceRecorderFactory;
}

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
    private readonly unsubscribers: Unsubscriber[] = [];
    private readonly spaceName: string;
    private destroyed = false;
    /**
     * The session for which the user pressed "caption my speech" in this space, since joining it.
     * Never restored after a reconnect or re-entry: the user has to choose again.
     */
    private joinedSessionId: string | undefined;
    private readonly audioSender: LiveCaptionAudioSender | undefined;
    /** Sessions for which this client already told the back it does not caption its speech. */
    private readonly leftSessionIds = new Set<string>();

    constructor(
        private readonly space: LiveCaptionSpace,
        private readonly store: LiveCaptionStore = liveCaptionStore,
        private readonly controls: Map<string, LiveCaptionControls> = liveCaptionControls,
        audio?: LiveCaptionAudioOptions,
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

        if (audio) {
            this.audioSender = new LiveCaptionAudioSender({
                createRecorder: audio.createRecorder,
                send: (chunk) =>
                    this.emit({
                        $case: "liveCaptionAudio",
                        liveCaptionAudio: {
                            captionSessionId: chunk.sessionId,
                            sequence: chunk.sequence,
                            audio: chunk.audio,
                            mimeType: chunk.mimeType,
                            durationMs: chunk.durationMs,
                        },
                    }),
            });
            let microphone: LiveCaptionMicrophoneState = { microphoneOn: false, track: undefined, speaking: false };
            this.unsubscribers.push(
                audio.microphone.subscribe((value) => {
                    microphone = value;
                    this.updateAudio(microphone);
                }),
                this.store.subscribe(() => this.updateAudio(microphone)),
            );
        }
    }

    private updateAudio(microphone: LiveCaptionMicrophoneState): void {
        const session = this.store.getSession(this.spaceName);
        // The user's choice lives for the whole running session (they may join while it is still starting).
        const running =
            session !== undefined &&
            (session.status === "starting" || session.status === "active" || session.status === "paused");
        if (session && this.joinedSessionId !== undefined && this.joinedSessionId !== session.sessionId) {
            // A new session needs a new explicit choice.
            this.joinedSessionId = undefined;
        }
        if (!running) {
            this.joinedSessionId = undefined;
        }
        if (session && running && session.joined && this.joinedSessionId === undefined) {
            // The back still counts this user in (e.g. after a reconnect), but they did not choose it here:
            // never rejoin automatically.
            this.leaveOnBackOnce(session.sessionId);
        }
        this.audioSender?.update({
            sessionId: running ? session.sessionId : undefined,
            // Only while active: before (starting) and while paused the back does not process audio.
            joinedOnBack: session?.status === "active" && session.joined,
            joinedLocally: session !== undefined && this.joinedSessionId === session.sessionId,
            microphoneOn: microphone.microphoneOn,
            track: microphone.track,
            speaking: microphone.speaking,
        });
    }

    private leaveOnBackOnce(sessionId: string): void {
        if (this.leftSessionIds.has(sessionId)) {
            return;
        }
        this.leftSessionIds.add(sessionId);
        this.emit({ $case: "liveCaptionJoin", liveCaptionJoin: { captionSessionId: sessionId, joined: false } });
    }

    private emit(event: Parameters<LiveCaptionSpace["emitBackEvent"]>[0]["event"]): void {
        if (!this.destroyed) {
            this.space.emitBackEvent({ event });
        }
    }

    setInConversation(inConversation: boolean): void {
        if (!this.destroyed) {
            this.store.setInConversation(this.spaceName, inConversation);
        }
    }

    destroy(): void {
        this.destroyed = true;
        this.audioSender?.destroy();
        for (const subscription of this.subscriptions) {
            subscription.unsubscribe();
        }
        for (const unsubscribe of this.unsubscribers) {
            unsubscribe();
        }
        this.store.removeSpace(this.spaceName);
        this.controls.delete(this.spaceName);
    }

    private createControls(): LiveCaptionControls {
        const emit = (event: Parameters<LiveCaptionSpace["emitBackEvent"]>[0]["event"]) => this.emit(event);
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
                if (!isCurrentSession(sessionId)) {
                    return;
                }
                // The explicit choice of this user, in this space, for this session only.
                this.joinedSessionId = joined ? sessionId : undefined;
                if (joined) {
                    this.leftSessionIds.delete(sessionId);
                }
                emit({ $case: "liveCaptionJoin", liveCaptionJoin: { captionSessionId: sessionId, joined } });
            },
            speakerName: (spaceUserId) => this.space.getSpaceUserBySpaceUserId(spaceUserId)?.name,
            isMe: (spaceUserId) => spaceUserId === this.space.mySpaceUserId,
            isMegaphone: () => this.space.getMetadata().get("isMegaphoneSpace") === true,
        };
    }
}
