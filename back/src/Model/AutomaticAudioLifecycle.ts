/**
 * Reconciles automatic audio sessions against a trusted membership snapshot.
 * A caller must supply identities obtained from its authenticated server-side
 * membership source; names, client metadata and guessed email addresses are not
 * sufficient. This component alone does not establish snapshot authenticity.
 */
export type AudioParticipant = { spaceUserId: string; subject: string; email?: string };
export type AudioRecordingJournal = { room(roomName: string): Promise<void>; started(roomName: string, egressId: string): Promise<void> };
export interface AudioLifecycleDriver {
    start(participants: readonly AudioParticipant[], recordingId?: string, journal?: AudioRecordingJournal): Promise<void>;
    /** Resolves only after Egress has stopped. Membership changes quarantine the
     * entire previous segment until exact access boundaries are verified. */
    stop(options: { quarantine: true }): Promise<void>;
}

export class AutomaticAudioLifecycle {
    private activeKey: string | undefined;
    private pending = Promise.resolve();
    private failed = false;

    constructor(private readonly driver: AudioLifecycleDriver) {}

    /** Reconciliation is serialised so a membership change cannot race a start. */
    reconcile(snapshot: readonly AudioParticipant[]): Promise<void> {
        const members = snapshot.map((member) => ({ ...member }));
        const operation = this.pending.then(() => this.apply(members));
        this.pending = operation.catch(() => undefined);
        return operation;
    }

    private async apply(members: AudioParticipant[]): Promise<void> {
        if (this.failed) throw new Error("audio_lifecycle_unresolved");
        const ids = new Set<string>();
        const subjects = new Set<string>();
        const valid = members.every((member) => {
            if (!member.spaceUserId || !member.subject || ids.has(member.spaceUserId) || subjects.has(member.subject)) return false;
            ids.add(member.spaceUserId);
            subjects.add(member.subject);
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
                throw error;
            }
            this.activeKey = undefined;
        }
        if (!valid) throw new Error("audio_membership_unverified");
        if (!nextKey) return;
        try {
            await this.driver.start(ordered);
            this.activeKey = nextKey;
        } catch (error) {
            // A failed request may have started Egress remotely. Never retry in
            // this instance until an external reconciliation proves it stopped.
            this.failed = true;
            throw error;
        }
    }
}
