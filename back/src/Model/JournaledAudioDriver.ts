import type { AudioLifecycleDriver, AudioParticipant } from "./AutomaticAudioLifecycle";
import type { AutomaticAudioJournal, QuarantinedAudioProof, RecordingSchedule } from "./AutomaticAudioJournal";
import { DeferredAudioStart } from "./RecordingFailure";

/**
 * Coordinates recording with a durable quarantine journal. The journal is not
 * an attestation that the recorded interval has complete membership; its
 * records must never themselves grant access to media.
 */
export class JournaledAudioDriver implements AudioLifecycleDriver {
    private current: AutomaticAudioJournal | undefined;
    private failed = false;
    private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    private heartbeatPending = false;
    private stopPromise: Promise<void> | undefined;
    private lastMembers = "";
    private egressStopped = false;
    private evidencePoisoned = false;

    constructor(
        private readonly driver: AudioLifecycleDriver,
        private readonly createJournal: () => AutomaticAudioJournal,
        private readonly getEgressId: () => string | undefined,
        private readonly membershipRevision: () => number = () => 0,
        private readonly getTransferred: () => { sha256: string; key: string; bytes: number } | undefined = () =>
            undefined,
        private readonly observeStoppedBoundary?: () => Promise<QuarantinedAudioProof | void>,
        private readonly observeStartedBoundary?: (participants: readonly AudioParticipant[]) => Promise<void>,
        private readonly captureDuringStop = false,
        private readonly allowQuarantinedReceipt = false,
        private readonly allowRelease = false,
        private readonly media: {
            /** OPS-275: the private video object copied with the audio, if any. */
            getTransferredVideo?: () => { sha256: string; key: string; bytes: number } | undefined;
            /** OPS-275: the separate screen-share MP4, present only when exactly one share was seen. */
            getTransferredScreen?: () => { sha256: string; key: string; bytes: number } | undefined;
            /** Resolve the reservation at start; a missing or failed lookup records unscheduled (admin-only). */
            resolveSchedule?: () => Promise<RecordingSchedule | undefined>;
            /** Create the admin-only ledger meeting when the receipt is not released. */
            allowStage?: boolean;
            /** OPS-290: subjects who never reached the recording room. */
            getMissingSubjects?: () => string[] | undefined;
            /** OPS-547: the Egress stop is confirmed (called once per stop, before the transfer when the driver reports it). */
            onEgressStopped?: () => void;
        } = {},
    ) {}

    async start(participants: readonly AudioParticipant[]): Promise<void> {
        if (this.failed || this.current) throw new Error("audio_journal_unresolved");
        let schedule: RecordingSchedule | undefined;
        try {
            schedule = await this.media.resolveSchedule?.();
        } catch {
            schedule = undefined;
        }
        const journal = this.createJournal();
        if (schedule) journal.bindSchedule(schedule);
        const revision = this.membershipRevision();
        // No Egress request is allowed until the durable intent is acknowledged.
        try {
            await journal.intent(participants);
        } catch (error) {
            // Even a timeout can have committed an intent remotely.
            this.failed = true;
            throw error;
        }
        this.current = journal;
        this.egressStopped = false;
        this.evidencePoisoned = false;
        this.lastMembers = this.membersKey(participants);
        if (this.membershipRevision() !== revision) {
            let intentClosed = false;
            try {
                await journal.dirty();
                intentClosed = true;
            } catch {
                /* leave intent for reconciliation */
            }
            if (!intentClosed) {
                this.failed = true;
                throw new Error("audio_membership_changed_before_start");
            }
            // OPS-490: no Egress was requested and the intent is closed as dirty, so this
            // driver holds nothing remote. A later start uses a new journal and recordingId.
            this.current = undefined;
            this.lastMembers = "";
            throw new DeferredAudioStart();
        }
        if (this.observeStartedBoundary) {
            try {
                await this.observeStartedBoundary(participants);
            } catch {
                this.evidencePoisoned = true;
                console.error("automatic_audio_shadow_start_unproven");
            }
        }
        try {
            await this.driver.start(participants, journal.recordingId, {
                room: (name) => journal.room(name),
                started: (name, id) => journal.started(name, id),
                uploadCredentials: (media) => journal.uploadCredentials(media),
            });
        } catch (error) {
            // A failed start may still have created an Egress remotely. It is
            // unsafe to retry or mark closed without authoritative recovery.
            this.failed = true;
            try {
                await journal.dirty();
            } catch {
                /* leave intent for reconciliation */
            }
            throw error;
        }
        if (this.membershipRevision() !== revision) {
            // A mutation happened while Egress was starting. Stop regardless
            // of audit outcome; this segment can never establish membership.
            this.evidencePoisoned = true;
            try {
                await this.stop({ quarantine: true });
            } finally {
                this.failed = true;
            }
            throw new Error("audio_membership_changed_during_start");
        }
        // A recovery process may stop an Egress after the durable lease expires.
        // If we lose the lease, stop immediately and never restart locally.
        this.heartbeatTimer = setInterval(() => {
            if (this.heartbeatPending) return;
            this.heartbeatPending = true;
            // OPS-791: a check still in flight when the stop begins sees the closed room. The stop
            // owns the outcome then; this check must neither journal nor fail the driver.
            const stopping = () => this.current !== journal || this.stopPromise !== undefined;
            (async () => {
                await this.driver.verifyRunning?.();
                if (!stopping()) await journal.heartbeat();
            })()
                .catch(async () => {
                    if (stopping()) return;
                    try {
                        await this.stop({ quarantine: true });
                    } catch {
                        /* reconciliation is required */
                    }
                    this.failed = true;
                })
                .finally(() => {
                    this.heartbeatPending = false;
                });
        }, 30_000);
        this.heartbeatTimer.unref();
    }

    /** Queue membership evidence before reconciliation can request a stop. */
    observeMembers(participants: readonly AudioParticipant[], observedAt: number): void {
        const journal = this.current;
        if (!journal || this.failed || (this.stopPromise && (!this.captureDuringStop || this.egressStopped))) return;
        const key = this.membersKey(participants);
        if (key === this.lastMembers) return;
        this.lastMembers = key;
        journal.members(participants, observedAt).catch(() => {
            // The journal poisons itself on ambiguous writes. stop() will still
            // stop Egress and retain dirty/quarantined state.
            this.evidencePoisoned = true;
            console.error("automatic_audio_members_journal_unproven");
        });
    }

    invalidateEvidence(): void {
        this.evidencePoisoned = true;
    }

    private membersKey(participants: readonly AudioParticipant[]): string {
        return JSON.stringify(
            participants
                .map((member) => ({ id: member.spaceUserId, subject: member.subject, email: member.email ?? "" }))
                .sort((a, b) => a.id.localeCompare(b.id)),
        );
    }

    async stop(options: { quarantine: true }): Promise<void> {
        if (this.stopPromise) return this.stopPromise;
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = undefined;
        const operation = this.stopOnce(options);
        this.stopPromise = operation;
        try {
            await operation;
        } finally {
            if (this.stopPromise === operation) this.stopPromise = undefined;
        }
    }

    private async stopOnce(options: { quarantine: true }): Promise<void> {
        const journal = this.current;
        const egressId = this.getEgressId();
        if (!journal || !egressId || this.failed) throw new Error("audio_journal_unresolved");
        let journalFailed = false;
        let needsDirty = true;
        const markDirty = async (): Promise<boolean> => {
            needsDirty = false;
            try {
                await journal.dirty();
                return true;
            } catch {
                return false;
            }
        };
        let egressStopReported = false;
        const markEgressStopped = () => {
            this.egressStopped = true;
            if (egressStopReported) return;
            egressStopReported = true;
            this.media.onEgressStopped?.();
        };
        if (!this.captureDuringStop) journalFailed = !(await markDirty());
        try {
            // Stop even if journaling failed; never leave recording running just
            // because the audit service is unavailable.
            await this.driver.stop({ ...options, onStopped: markEgressStopped });
            markEgressStopped();
            let proof: QuarantinedAudioProof | void = undefined;
            if (this.observeStoppedBoundary) {
                try {
                    proof = await this.observeStoppedBoundary();
                } catch {
                    this.evidencePoisoned = true;
                    console.error("automatic_audio_shadow_boundary_unproven");
                }
            }
            const eligible =
                this.allowQuarantinedReceipt && this.captureDuringStop && !this.evidencePoisoned && Boolean(proof);
            if (this.captureDuringStop && !eligible) journalFailed = !(await markDirty());
            if (journalFailed) throw new Error("audio_journal_unresolved");
            const output = this.getTransferred();
            if (!output) throw new Error("audio_transfer_unavailable");
            await journal.closed(egressId, output);
            needsDirty = false;
            // Receipt acceptance alone remains private. Publication independently
            // checks Access identity and the active ATS directory.
            const video = this.media.getTransferredVideo?.();
            const screen = video ? this.media.getTransferredScreen?.() : undefined;
            const missing = this.media.getMissingSubjects?.();
            if (missing) journal.bindCoverage(missing);
            if (eligible && proof && !this.evidencePoisoned)
                await journal.sendQuarantinedReceipt(proof, output, video, screen);
            if (eligible && proof && !this.evidencePoisoned) {
                // Only a reservation-bound recording may ask for publication (which also
                // stages it). An unscheduled one is staged for administrators only.
                if (journal.scheduled && this.allowRelease) {
                    try {
                        await journal.releaseQuarantinedReceipt(proof, output, video, screen);
                    } catch {
                        console.error("automatic_audio_release_pending");
                    }
                } else if (this.media.allowStage) {
                    try {
                        await journal.stageQuarantinedReceipt(proof, output, video, screen);
                    } catch {
                        console.error("automatic_audio_stage_pending");
                    }
                }
            }
            this.current = undefined;
        } catch (error) {
            this.failed = true;
            // OPS-791: an unconfirmed stop or a failed transfer must not stay "recording" in the
            // ledger. Dirty claims nothing about the stop; recovery still has to prove it.
            if (needsDirty) await markDirty();
            throw error;
        }
    }
}
