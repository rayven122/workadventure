import { isDeferredAudioStart } from "./RecordingFailure";

/**
 * Reconciles automatic audio sessions against a trusted membership snapshot.
 * A caller must supply identities obtained from its authenticated server-side
 * membership source; names, client metadata and guessed email addresses are not
 * sufficient. This component alone does not establish snapshot authenticity.
 */
export type AudioParticipant = { spaceUserId: string; subject: string; email?: string };
/** OPS-289: short-lived R2 credentials the ledger issues for one recording's own objects. */
export type UploadMedia = "audio" | "video" | "screen";
export type UploadCredentials = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
    expiresAt: number;
    bucket: string;
    endpoint: string;
    region: string;
    keys: Partial<Record<UploadMedia, string>>;
};
export type AudioRecordingJournal = {
    room(roomName: string): Promise<void>;
    started(roomName: string, egressId: string): Promise<void>;
    /** OPS-289: never logged; valid only for this recording's keys and PutObject/HeadObject. */
    uploadCredentials?(media: readonly UploadMedia[]): Promise<UploadCredentials>;
};
export interface AudioLifecycleDriver {
    start(
        participants: readonly AudioParticipant[],
        recordingId?: string,
        journal?: AudioRecordingJournal,
    ): Promise<void>;
    /** Point-in-time check only. It is not a complete participant history. */
    verifyRunning?(): Promise<void>;
    /** Resolves only after Egress has stopped. Membership changes quarantine the
     * entire previous segment until exact access boundaries are verified. */
    stop(options: { quarantine: true; onStopped?: () => void }): Promise<void>;
}

/** OPS-490: consecutive deferred starts allowed before the lifecycle gives up as before. */
export const MAX_DEFERRED_AUDIO_STARTS = 3;

export class AutomaticAudioLifecycle {
    private activeKey: string | undefined;
    private deferredStarts = 0;
    private pending = Promise.resolve();
    private failed = false;
    /** Which driver call put this lifecycle into the failed state (for reason codes only). */
    private failure: "start" | "stop" | undefined;
    private closed = false;
    private closing: Promise<void> | undefined;

    constructor(private readonly driver: AudioLifecycleDriver) {}

    get failedAt(): "start" | "stop" | undefined {
        return this.failure;
    }

    /** Reconciliation is serialised so a membership change cannot race a start. */
    reconcile(snapshot: readonly AudioParticipant[]): Promise<void> {
        if (this.closed) return Promise.reject(new Error("audio_lifecycle_closed"));
        const members = snapshot.map((member) => ({ ...member }));
        const operation = this.pending.then(() => {
            // close() owns the final stop. Discard snapshots accepted before teardown.
            if (this.closed) return;
            return this.apply(members);
        });
        this.pending = operation.catch(() => undefined);
        return operation;
    }

    /** Called when the Space is destroyed. Wait for a pending start before
     * stopping; discard queued snapshots and reject new requests. */
    close(): Promise<void> {
        if (this.closed) return this.closing ?? this.pending;
        this.closed = true;
        const operation = this.pending.then(async () => {
            if (this.activeKey !== undefined) {
                try {
                    await this.driver.stop({ quarantine: true });
                } catch (error) {
                    this.failed = true;
                    this.failure = "stop";
                    throw error;
                }
                this.activeKey = undefined;
            }
        });
        this.closing = operation;
        this.pending = operation.catch(() => undefined);
        return operation;
    }

    private async apply(members: AudioParticipant[]): Promise<void> {
        if (this.failed) throw new Error("audio_lifecycle_unresolved");
        const ids = new Set<string>();
        const subjects = new Set<string>();
        const emails = new Set<string>();
        const valid = members.every((member) => {
            const email = member.email?.toLowerCase() ?? "";
            if (
                !member.spaceUserId ||
                !member.subject ||
                !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
                ids.has(member.spaceUserId) ||
                subjects.has(member.subject) ||
                emails.has(email)
            )
                return false;
            ids.add(member.spaceUserId);
            subjects.add(member.subject);
            emails.add(email);
            return true;
        });
        const ordered = [...members].sort((a, b) => a.spaceUserId.localeCompare(b.spaceUserId));
        const nextKey = valid && ordered.length >= 2 ? JSON.stringify(ordered) : undefined;
        if (valid && nextKey === this.activeKey) return;
        if (this.activeKey !== undefined) {
            try {
                await this.driver.stop({ quarantine: true });
            } catch (error) {
                this.failed = true;
                this.failure = "stop";
                throw error;
            }
            this.activeKey = undefined;
        }
        if (!valid) throw new Error("audio_membership_unverified");
        if (!nextKey) return;
        try {
            await this.driver.start(ordered);
            this.activeKey = nextKey;
            this.deferredStarts = 0;
        } catch (error) {
            // OPS-490: only a start proven to have requested nothing remote may be evaluated
            // again, and only a bounded number of times in a row.
            if (isDeferredAudioStart(error) && ++this.deferredStarts < MAX_DEFERRED_AUDIO_STARTS) throw error;
            // A failed request may have started Egress remotely. Never retry in
            // this instance until an external reconciliation proves it stopped.
            this.failed = true;
            this.failure = "start";
            throw error;
        }
    }
}
