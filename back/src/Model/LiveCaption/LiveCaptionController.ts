import { randomUUID } from "node:crypto";
import {
    LiveCaptionState,
    LiveCaptionTranslationStatus,
    type LiveCaptionAudioChunk,
    type LiveCaptionSegmentMessage,
    type LiveCaptionStateMessage,
} from "@workadventure/messages";
import type { RecordingTarget } from "../RecordingSkipLog";
import type { LiveCaptionCapacity } from "./LiveCaptionCapacity";
import type { LiveCaptionConfigResult, LiveCaptionLimits } from "./LiveCaptionConfig";
import type { CaptionLanguage, LiveCaptionGateway } from "./LiveCaptionGateway";

export type LiveCaptionEvent =
    | { $case: "liveCaptionState"; liveCaptionState: LiveCaptionStateMessage }
    | { $case: "liveCaptionSegment"; liveCaptionSegment: LiveCaptionSegmentMessage };

/** What a space exposes to its live captions. Everything is read from server-held state. */
export interface LiveCaptionSpacePort {
    /** Bubble or meeting-room area, re-evaluated on every call. */
    target(): RecordingTarget | undefined;
    /**
     * Space users the back itself proves to be in this conversation (logged in, and in the
     * bubble or inside the meeting-room area). Watch-only users are never included.
     */
    verifiedMembers(): readonly string[];
    /**
     * Every user in the conversation (verified or not, never watch-only) and the live caption
     * version its connection declared when it joined (0 for an older tab).
     */
    participants(): readonly { spaceUserId: string; liveCaptionVersion: number }[];
    send(receiverSpaceUserId: string, event: LiveCaptionEvent): void;
}

export interface LiveCaptionDependencies {
    config: LiveCaptionConfigResult;
    gateway: LiveCaptionGateway | undefined;
    capacity: LiveCaptionCapacity | undefined;
    now?: () => number;
    /** Codes and counts only. Never audio, text, names or identifiers. */
    report?: (code: string) => void;
}

interface Job {
    generation: number;
    segmentId: string;
    speaker: string;
    audio: Uint8Array;
    mimeType: string;
    receivedAt: number;
    /** Times the gateway answered busy for this utterance; it is retried once. */
    attempts: number;
    /** Membership epochs at receipt: a result goes only to members who never left since. */
    members: ReadonlyMap<string, string>;
}

interface Session {
    id: string;
    generation: number;
    startedBy: string;
    expiresAtMs: number;
    state: LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE | LiveCaptionState.LIVE_CAPTION_STATE_PAUSED;
    joined: Set<string>;
    notified: Set<string>;
    queue: Job[];
    shed: number;
    failures: number;
    context: string[];
    buckets: Map<string, { tokens: number; at: number }>;
    expiryTimer: ReturnType<typeof setTimeout>;
    idleTimer: ReturnType<typeof setTimeout>;
    resumeTimer: ReturnType<typeof setTimeout> | undefined;
    shedNoticeAt: number;
    shedNoticeTimer: ReturnType<typeof setTimeout> | undefined;
    translationNoticeUntil: number;
}

const ALLOWED_MIME = /^audio\/(webm|ogg|wav)(;\s?codecs=(opus|"opus"|1))?$/;

/** Each chunk must carry its own container header; the gateway rejects anything else too. */
export function hasContainerHeader(audio: Uint8Array, mimeType: string): boolean {
    const ascii = (from: number, to: number) => String.fromCharCode(...audio.subarray(from, to));
    if (mimeType.startsWith("audio/webm"))
        return audio[0] === 0x1a && audio[1] === 0x45 && audio[2] === 0xdf && audio[3] === 0xa3;
    if (mimeType.startsWith("audio/ogg")) return ascii(0, 4) === "OggS";
    if (mimeType.startsWith("audio/wav")) return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE";
    return false;
}
const CONTEXT_SIZE = 2;
/** The contract version a client must declare (JoinSpaceQuery.liveCaptionVersion) to receive caption events. */
export const LIVE_CAPTION_CLIENT_VERSION = 1;

let nextGeneration = 1;

/**
 * OPS-479: live captions for one conversation space (docs/agent/live-caption.md).
 * Audio and text pass through memory only; nothing is stored or logged.
 */
export class LiveCaptionController {
    private session: Session | undefined;
    private stateRevision = 0;
    private resetGeneration = 0;
    /** Last IDLE reason told to each participant, so availability is only re-sent on change. */
    private readonly lastAvailability = new Map<string, string>();
    private readonly memberCounters = new Map<string, number>();
    private readonly now: () => number;
    private readonly report: (code: string) => void;
    private readonly unsubscribe: (() => void) | undefined;
    /** Identity of this conversation in the shared capacity's line. */
    private readonly wake = () => this.pump();

    constructor(
        private readonly space: LiveCaptionSpacePort,
        private readonly deps: LiveCaptionDependencies,
    ) {
        this.now = deps.now ?? Date.now;
        this.report = deps.report ?? ((code) => console.info(`live_caption ${code}`));
        this.unsubscribe = deps.capacity?.onRelease(this.wake);
    }

    private get limits(): LiveCaptionLimits | undefined {
        return this.deps.config.enabled ? this.deps.config.config.limits : undefined;
    }

    public getSessionId(): string | undefined {
        return this.session?.id;
    }

    // ---- requests from clients (sender is the pusher-verified space user) ----

    public handleStart(sender: string): void {
        if (!this.isMember(sender)) return this.report("start_rejected_not_member");
        const config = this.deps.config;
        if (!config.enabled || !this.deps.gateway || !this.deps.capacity || !this.limits) {
            return this.replyFailure(sender, "disabled");
        }
        const target = this.space.target();
        if (!target || !config.config.targets.has(target)) return this.replyFailure(sender, "not_target");
        if (this.session) return this.sendStateTo(sender, this.session, "already_active");
        // Everyone must be told captions are on; a tab that cannot show that blocks the start.
        if (this.hasUnsupportedParticipant()) return this.replyFailure(sender, "unsupported_client");
        if (!this.deps.capacity.tryOpenSession()) return this.replyFailure(sender, "busy");
        const limits = this.limits;
        const session: Session = {
            id: randomUUID(),
            generation: nextGeneration++,
            startedBy: sender,
            expiresAtMs: this.now() + limits.maxSessionMs,
            state: LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE,
            joined: new Set(),
            notified: new Set(),
            queue: [],
            shed: 0,
            failures: 0,
            context: [],
            buckets: new Map(),
            expiryTimer: setTimeout(() => this.end("expired"), limits.maxSessionMs),
            idleTimer: setTimeout(() => this.end("idle"), limits.idleMs),
            resumeTimer: undefined,
            shedNoticeAt: 0,
            shedNoticeTimer: undefined,
            translationNoticeUntil: 0,
        };
        this.session = session;
        this.report(`started target=${target}`);
        // Everyone is told before any speech can be processed (audio needs a join after this).
        this.broadcast(session, LiveCaptionState.LIVE_CAPTION_STATE_STARTING, "started");
        this.broadcast(session, LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE, "started");
    }

    public handleStop(sender: string, captionSessionId: string): void {
        if (!this.isMember(sender)) return this.report("stop_rejected_not_member");
        const session = this.session;
        if (!session) return;
        if (session.id !== captionSessionId) return this.sendStateTo(sender, session, "stale_session");
        this.end("stopped");
    }

    public handleJoin(sender: string, captionSessionId: string, joined: boolean): void {
        if (!this.isMember(sender)) return this.report("join_rejected_not_member");
        const session = this.session;
        if (!session) return;
        if (session.id !== captionSessionId) return this.sendStateTo(sender, session, "stale_session");
        if (joined) {
            session.joined.add(sender);
        } else {
            session.joined.delete(sender);
            session.queue = session.queue.filter((job) => job.speaker !== sender);
        }
        this.sendStateTo(sender, session, joined ? "joined" : "left");
    }

    public handleAudio(sender: string, chunk: LiveCaptionAudioChunk): void {
        const session = this.session;
        const limits = this.limits;
        const capacity = this.deps.capacity;
        if (!session || !limits || !capacity || session.id !== chunk.captionSessionId) return;
        if (!session.joined.has(sender) || !this.isMember(sender)) return this.report("audio_rejected_not_joined");
        if (
            chunk.audio.length === 0 ||
            chunk.audio.length > limits.maxChunkBytes ||
            chunk.durationMs < limits.minChunkMs ||
            chunk.durationMs > limits.maxChunkMs ||
            chunk.mimeType.length > 64 ||
            !ALLOWED_MIME.test(chunk.mimeType) ||
            !hasContainerHeader(chunk.audio, chunk.mimeType)
        )
            return this.report("audio_rejected_invalid");
        if (!this.takeToken(session, sender, limits)) return this.shed(session, "rate");
        clearTimeout(session.idleTimer);
        session.idleTimer = setTimeout(() => this.end("idle"), limits.idleMs);
        session.queue.push({
            generation: session.generation,
            segmentId: randomUUID(),
            speaker: sender,
            audio: chunk.audio,
            mimeType: chunk.mimeType,
            receivedAt: this.now(),
            attempts: 0,
            members: this.snapshotMembers(),
        });
        // While the gateway is busy, utterances wait here instead of being dropped; only the
        // oldest beyond the bound is lost.
        while (session.queue.length > limits.maxQueuePerSession) {
            session.queue.shift();
            this.shed(session, "queue");
        }
        this.pump();
    }

    // ---- membership, driven by the space ----

    public onMemberAdded(spaceUserId: string): void {
        this.bumpEpoch(spaceUserId);
        const session = this.session;
        if (session) {
            // A newcomer who cannot be told (older tab) stops the captions for everyone.
            if (!this.supports(spaceUserId)) return this.end("unsupported_client");
            this.sendStateTo(spaceUserId, session, "started");
            return;
        }
        this.announceAvailability();
    }

    public onMemberRemoved(spaceUserId: string): void {
        this.bumpEpoch(spaceUserId);
        const session = this.session;
        if (!session) return;
        session.joined.delete(spaceUserId);
        session.notified.delete(spaceUserId);
        session.buckets.delete(spaceUserId);
        session.queue = session.queue.filter((job) => job.speaker !== spaceUserId);
        if (this.space.verifiedMembers().length === 0) this.end("empty");
    }

    /** Without a session, a departure can make captions available (e.g. the older tab left). */
    public onMemberLeft(): void {
        if (!this.session) this.announceAvailability();
    }

    /** The pusher resynced the whole user list: no previous membership can be trusted. */
    public onMembershipReset(): void {
        this.resetGeneration++;
        this.memberCounters.clear();
        const session = this.session;
        if (!session) return this.announceAvailability();
        session.joined.clear();
        session.notified.clear();
        session.queue = [];
        if (this.space.verifiedMembers().length === 0) return this.end("empty");
        if (this.hasUnsupportedParticipant()) return this.end("unsupported_client");
        this.broadcast(session, session.state, "resync");
    }

    /** The space is being destroyed: nobody is left to notify. */
    public close(): void {
        this.end("closed", LiveCaptionState.LIVE_CAPTION_STATE_STOPPED, false);
        this.unsubscribe?.();
    }

    // ---- internals ----

    private supports(spaceUserId: string): boolean {
        return this.space
            .participants()
            .some((p) => p.spaceUserId === spaceUserId && p.liveCaptionVersion >= LIVE_CAPTION_CLIENT_VERSION);
    }

    private hasUnsupportedParticipant(): boolean {
        return this.space.participants().some((p) => !(p.liveCaptionVersion >= LIVE_CAPTION_CLIENT_VERSION));
    }

    /** Participants whose tab can show caption events. Nobody else ever receives one. */
    private notifiable(): string[] {
        return this.space
            .participants()
            .filter((p) => p.liveCaptionVersion >= LIVE_CAPTION_CLIENT_VERSION)
            .map((p) => p.spaceUserId);
    }

    /** Why this receiver may or may not start, or undefined when captions are closed here. */
    private availability(receiver: string): string | undefined {
        const config = this.deps.config;
        const target = this.space.target();
        if (!config.enabled || !this.deps.gateway || !this.deps.capacity) return undefined;
        if (!target || !config.config.targets.has(target)) return undefined;
        if (this.hasUnsupportedParticipant()) return "unsupported_client";
        if (!this.isMember(receiver)) return "not_member";
        return "available";
    }

    /** Tells each notifiable participant whether captions can be started here (only on change). */
    private announceAvailability(): void {
        for (const receiver of this.notifiable()) {
            const reasonCode = this.availability(receiver);
            if (reasonCode === undefined || this.lastAvailability.get(receiver) === reasonCode) continue;
            this.lastAvailability.set(receiver, reasonCode);
            this.space.send(receiver, {
                $case: "liveCaptionState",
                liveCaptionState: {
                    captionSessionId: "",
                    state: LiveCaptionState.LIVE_CAPTION_STATE_IDLE,
                    reasonCode,
                    startedBySpaceUserId: "",
                    joined: false,
                    expiresAtMs: 0,
                    stateRevision: ++this.stateRevision,
                    shedCount: 0,
                },
            });
        }
        const present = new Set(this.space.participants().map((p) => p.spaceUserId));
        for (const id of this.lastAvailability.keys()) if (!present.has(id)) this.lastAvailability.delete(id);
    }

    private isMember(spaceUserId: string): boolean {
        return this.space.verifiedMembers().includes(spaceUserId);
    }

    private epochOf(spaceUserId: string): string {
        return `${this.resetGeneration}:${this.memberCounters.get(spaceUserId) ?? 0}`;
    }

    private bumpEpoch(spaceUserId: string): void {
        this.memberCounters.set(spaceUserId, (this.memberCounters.get(spaceUserId) ?? 0) + 1);
    }

    private snapshotMembers(): Map<string, string> {
        return new Map(this.space.verifiedMembers().map((id) => [id, this.epochOf(id)]));
    }

    /** Members at receipt who are still verified now and never left in between. */
    private recipients(job: Job): string[] {
        return this.space.verifiedMembers().filter((id) => job.members.get(id) === this.epochOf(id));
    }

    private takeToken(session: Session, sender: string, limits: LiveCaptionLimits): boolean {
        const now = this.now();
        const bucket = session.buckets.get(sender) ?? { tokens: limits.chunkBurst, at: now };
        const refill = Math.floor((now - bucket.at) / limits.chunkIntervalMs);
        if (refill > 0) {
            bucket.tokens = Math.min(limits.chunkBurst, bucket.tokens + refill);
            bucket.at += refill * limits.chunkIntervalMs;
        }
        session.buckets.set(sender, bucket);
        if (bucket.tokens <= 0) return false;
        bucket.tokens--;
        return true;
    }

    /** Counts a lost utterance and tells members (throttled) so the screen can say so. */
    private shed(session: Session, code: "rate" | "queue" | "busy" | "stale"): void {
        session.shed++;
        this.report(`shed ${code}`);
        const interval = this.limits?.shedNoticeIntervalMs ?? 0;
        const wait = session.shedNoticeAt + interval - this.now();
        if (wait <= 0) {
            session.shedNoticeAt = this.now();
            this.broadcast(session, session.state, "shed");
        } else if (!session.shedNoticeTimer) {
            session.shedNoticeTimer = setTimeout(() => {
                session.shedNoticeTimer = undefined;
                if (this.session !== session) return;
                session.shedNoticeAt = this.now();
                this.broadcast(session, session.state, "shed");
            }, wait);
        }
    }

    private pause(session: Session, wait: number): void {
        if (session.state === LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE) {
            session.state = LiveCaptionState.LIVE_CAPTION_STATE_PAUSED;
            this.broadcast(session, LiveCaptionState.LIVE_CAPTION_STATE_PAUSED, "busy");
        }
        if (!session.resumeTimer) {
            session.resumeTimer = setTimeout(() => {
                session.resumeTimer = undefined;
                this.pump();
            }, wait);
        }
    }

    private pump(): void {
        const session = this.session;
        const capacity = this.deps.capacity;
        const limits = this.limits;
        if (!session || !capacity || !limits) return;
        const wait = capacity.busyFor("transcription");
        if (wait > 0) {
            if (session.queue.length > 0 || session.state === LiveCaptionState.LIVE_CAPTION_STATE_PAUSED)
                this.pause(session, wait);
            return;
        }
        if (session.state === LiveCaptionState.LIVE_CAPTION_STATE_PAUSED) {
            session.state = LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE;
            this.broadcast(session, LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE, "resumed");
        }
        while (session.queue.length > 0 && this.session === session) {
            const head = session.queue[0];
            if (head && this.now() - head.receivedAt > limits.maxDelayMs) {
                session.queue.shift();
                this.shed(session, "stale");
                continue;
            }
            if (!capacity.tryAcquire(this.wake)) break;
            const job = session.queue.shift();
            if (!job) {
                capacity.release();
                break;
            }
            this.process(job)
                .catch(() => this.report("process_failed"))
                .finally(() => capacity.release());
        }
    }

    private isCurrent(job: Job): Session | undefined {
        const session = this.session;
        return session && session.generation === job.generation ? session : undefined;
    }

    /** The speaker withdrew (left the conversation or un-joined): drop their pending results. */
    private speakerStillConsents(session: Session, job: Job): boolean {
        return session.joined.has(job.speaker) && job.members.get(job.speaker) === this.epochOf(job.speaker);
    }

    private async process(job: Job): Promise<void> {
        const gateway = this.deps.gateway;
        if (!gateway) return;
        const transcription = await gateway.transcribe(job.audio, job.mimeType);
        let session = this.isCurrent(job);
        if (!session) return this.report("late_result_dropped");
        if (!transcription.ok) return this.handleTranscriptionFailure(session, job, transcription);
        session.failures = 0;
        if (this.now() - job.receivedAt > (this.limits?.maxDelayMs ?? Infinity)) return this.shed(session, "stale");
        const text = transcription.value.text;
        if (!text) return;
        if (!this.speakerStillConsents(session, job)) return this.report("late_result_dropped");
        const language = transcription.value.language;
        const target: CaptionLanguage = language === "ja" ? "en" : language === "en" ? "ja" : "";
        const first = this.recipients(job);
        if (first.length === 0) return;
        this.sendSegment(session, first, job, {
            revision: 1,
            sourceLanguage: language,
            sourceText: text,
            targetLanguage: target,
            translatedText: "",
            translationStatus: target
                ? LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_PENDING
                : LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_SKIPPED,
        });
        if (!target) return;
        const context = session.context.slice(-CONTEXT_SIZE);
        session.context = [...context, text].slice(-CONTEXT_SIZE);
        const translation = await this.translate(text, context, job);
        session = this.isCurrent(job);
        if (!session || !this.speakerStillConsents(session, job)) return this.report("late_result_dropped");
        if (!translation.ok && translation.reason === "busy") this.noticeTranslationBusy(session);
        const second = this.recipients(job);
        if (second.length === 0) return;
        this.sendSegment(session, second, job, {
            revision: 2,
            sourceLanguage: language,
            sourceText: text,
            targetLanguage: translation.ok && translation.value ? translation.value.target || target : target,
            translatedText: translation.ok && translation.value ? translation.value.translation : "",
            translationStatus: !translation.ok
                ? LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_FAILED
                : translation.value
                  ? LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_DONE
                  : LiveCaptionTranslationStatus.LIVE_CAPTION_TRANSLATION_STATUS_SKIPPED,
        });
    }

    /** A busy translator never holds back source captions: skip or retry once, then mark FAILED. */
    private async translate(text: string, context: readonly string[], job: Job) {
        const gateway = this.deps.gateway;
        const capacity = this.deps.capacity;
        const limits = this.limits;
        if (!gateway || !capacity || !limits) return { ok: false as const, reason: "failed" as const };
        const waiting = capacity.busyFor("translation");
        if (waiting > 0) return { ok: false as const, reason: "busy" as const, retryAfterMs: waiting };
        const first = await gateway.translate(text, context);
        if (first.ok || first.reason !== "busy") return first;
        capacity.markBusy("translation", first.retryAfterMs);
        if (first.retryAfterMs > limits.translationRetryMaxWaitMs || !this.isCurrent(job)) return first;
        await new Promise<void>((resolve) => {
            setTimeout(resolve, first.retryAfterMs);
        });
        if (!this.isCurrent(job)) return first;
        const second = await gateway.translate(text, context);
        if (!second.ok && second.reason === "busy") capacity.markBusy("translation", second.retryAfterMs);
        return second;
    }

    private noticeTranslationBusy(session: Session): void {
        const capacity = this.deps.capacity;
        if (!capacity || this.now() < session.translationNoticeUntil) return;
        session.translationNoticeUntil = this.now() + Math.max(capacity.busyFor("translation"), 1_000);
        this.report("translation_busy");
        this.broadcast(session, session.state, "translation_busy");
    }

    private handleTranscriptionFailure(
        session: Session,
        job: Job,
        failure: { ok: false; reason: "busy"; retryAfterMs: number } | { ok: false; reason: "failed" },
    ): void {
        if (failure.reason === "busy") {
            this.deps.capacity?.markBusy("transcription", failure.retryAfterMs);
            // Retry this utterance once, ahead of newer ones, when the gateway says it can.
            if (job.attempts < 1) {
                job.attempts++;
                session.queue.unshift(job);
            } else {
                this.shed(session, "busy");
            }
            return this.pause(session, failure.retryAfterMs);
        }
        session.failures++;
        this.report("gateway_failed");
        if (session.failures >= (this.limits?.maxConsecutiveFailures ?? 1))
            this.end("unavailable", LiveCaptionState.LIVE_CAPTION_STATE_FAILED);
    }

    private sendSegment(
        session: Session,
        recipients: readonly string[],
        job: Job,
        fields: Pick<
            LiveCaptionSegmentMessage,
            "revision" | "sourceLanguage" | "sourceText" | "targetLanguage" | "translatedText" | "translationStatus"
        >,
    ): void {
        for (const receiver of recipients) {
            if (!this.supports(receiver)) continue;
            // A caption never reaches someone who has not been told captions are on.
            if (!session.notified.has(receiver)) this.sendStateTo(receiver, session, "started");
            this.space.send(receiver, {
                $case: "liveCaptionSegment",
                liveCaptionSegment: {
                    captionSessionId: session.id,
                    segmentId: job.segmentId,
                    isFinal: true,
                    speakerSpaceUserId: job.speaker,
                    spokenAtMs: job.receivedAt,
                    ...fields,
                },
            });
        }
    }

    private stateMessage(
        session: Pick<Session, "id" | "startedBy" | "expiresAtMs" | "shed" | "joined">,
        receiver: string,
        state: LiveCaptionState,
        reasonCode: string,
    ): LiveCaptionEvent {
        return {
            $case: "liveCaptionState",
            liveCaptionState: {
                captionSessionId: session.id,
                state,
                reasonCode,
                startedBySpaceUserId: session.startedBy,
                joined: session.joined.has(receiver),
                expiresAtMs: session.expiresAtMs,
                stateRevision: ++this.stateRevision,
                shedCount: session.shed,
            },
        };
    }

    private sendStateTo(receiver: string, session: Session, reasonCode: string): void {
        if (!this.supports(receiver)) return;
        session.notified.add(receiver);
        this.space.send(receiver, this.stateMessage(session, receiver, session.state, reasonCode));
    }

    private broadcast(session: Session, state: LiveCaptionState, reasonCode: string): void {
        for (const receiver of this.notifiable()) {
            session.notified.add(receiver);
            this.space.send(receiver, this.stateMessage(session, receiver, state, reasonCode));
        }
    }

    private replyFailure(receiver: string, reasonCode: string): void {
        this.report(`start_rejected_${reasonCode}`);
        if (!this.supports(receiver)) return;
        this.space.send(
            receiver,
            this.stateMessage(
                { id: "", startedBy: "", expiresAtMs: 0, shed: 0, joined: new Set() },
                receiver,
                LiveCaptionState.LIVE_CAPTION_STATE_FAILED,
                reasonCode,
            ),
        );
    }

    private end(
        reasonCode: string,
        state: LiveCaptionState = LiveCaptionState.LIVE_CAPTION_STATE_STOPPED,
        notify = true,
    ): void {
        const session = this.session;
        if (!session) return;
        this.session = undefined;
        clearTimeout(session.expiryTimer);
        clearTimeout(session.idleTimer);
        clearTimeout(session.resumeTimer);
        clearTimeout(session.shedNoticeTimer);
        session.queue = [];
        this.deps.capacity?.closeSession();
        this.report(`ended ${reasonCode} shed=${session.shed}`);
        if (!notify) return;
        for (const receiver of this.notifiable()) {
            this.space.send(receiver, this.stateMessage(session, receiver, state, reasonCode));
        }
        this.lastAvailability.clear();
        this.announceAvailability();
    }
}
