import type { AudioParticipant } from "./AutomaticAudioLifecycle";

type Interval = { subject: string; email: string; joinedAt: number; leftAt: number };
type Active = { subject: string; email: string; joinedAt: number };

/**
 * Candidate history from authenticated server snapshots. It is not independently
 * authoritative: the caller must also prove uninterrupted producer cursors,
 * barrier ordering and Egress identity before considering a signed receipt.
 */
export class RecordingMembershipHistory {
    private readonly active = new Map<string, Active>();
    private readonly closed: Interval[] = [];
    private lastAt: number;
    private invalid = false;
    private finished = false;
    private sealed = false;

    constructor(at: number, members: readonly AudioParticipant[]) {
        this.lastAt = at;
        this.observe(at, members);
    }

    observe(at: number, members: readonly AudioParticipant[]): void {
        if (this.sealed) return;
        if (this.invalid || this.finished || !Number.isSafeInteger(at) || at < this.lastAt || members.length > 50) {
            this.invalid = true;
            throw new Error("membership_history_unproven");
        }
        const incoming = new Map<string, Active>();
        const subjects = new Set<string>();
        const emails = new Set<string>();
        for (const member of members) {
            const email = member.email?.toLowerCase() ?? "";
            if (
                !member.spaceUserId ||
                !/^user:[A-Za-z0-9_.:@+-]{1,195}$/.test(member.subject) ||
                !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
                incoming.has(member.spaceUserId) ||
                subjects.has(member.subject) ||
                emails.has(email)
            ) {
                this.invalid = true;
                throw new Error("membership_history_unproven");
            }
            const previous = this.active.get(member.spaceUserId);
            if (previous && (previous.subject !== member.subject || previous.email !== email)) {
                this.invalid = true;
                throw new Error("membership_history_unproven");
            }
            subjects.add(member.subject);
            emails.add(email);
            incoming.set(member.spaceUserId, previous ?? { subject: member.subject, email, joinedAt: at });
        }
        for (const [id, previous] of this.active) {
            if (!incoming.has(id)) this.closed.push({ ...previous, leftAt: at });
        }
        if (this.closed.length > 500) {
            this.invalid = true;
            throw new Error("membership_history_unproven");
        }
        this.active.clear();
        for (const [id, value] of incoming) this.active.set(id, value);
        this.lastAt = at;
    }

    /**
     * OPS-547: the Egress stop is confirmed. Publishers are disconnected and nobody new is invited, so
     * later changes are outside the recorded media; they are not recorded (their timestamps can
     * fall after the file's end). finish() still rejects any observation after the file's end.
     */
    seal(): void {
        this.sealed = true;
    }

    invalidate(): void {
        this.invalid = true;
    }

    /** Clamp candidate intervals to the exact Egress file boundaries. */
    finish(startedAt: number, endedAt: number): Interval[] {
        if (
            this.invalid ||
            this.finished ||
            !Number.isSafeInteger(startedAt) ||
            !Number.isSafeInteger(endedAt) ||
            startedAt < 0 ||
            endedAt <= startedAt ||
            this.lastAt > endedAt
        ) {
            this.invalid = true;
            throw new Error("membership_history_unproven");
        }
        this.finished = true;
        const intervals = [
            ...this.closed,
            ...[...this.active.values()].map((member) => ({ ...member, leftAt: endedAt })),
        ];
        return intervals
            .map((value) => ({
                ...value,
                joinedAt: Math.max(value.joinedAt, startedAt),
                leftAt: Math.min(value.leftAt, endedAt),
            }))
            .filter((value) => value.joinedAt < value.leftAt);
    }
}
