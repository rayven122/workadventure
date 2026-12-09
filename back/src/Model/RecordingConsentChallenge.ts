import { randomUUID } from "node:crypto";

/** One explicit consent request for a fixed set of authenticated participants.
 * A challenge is not itself authority to start Egress. Callers must serialize
 * this with admission and recording, and persist an auditable history first. */
export class RecordingConsentChallenge {
    private current: { id: string; subjects: Set<string>; approved: Set<string>; expiresAt: number } | undefined;

    public begin(subjects: readonly string[], now: number, ttlMs: number): { id: string; expiresAt: number } {
        const unique = new Set(subjects);
        if (!Number.isSafeInteger(now) || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 ||
            unique.size === 0 || unique.size !== subjects.length || subjects.some((subject) => !subject)) {
            throw new Error("Invalid consent request");
        }
        const expiresAt = now + ttlMs;
        if (!Number.isSafeInteger(expiresAt)) throw new Error("Invalid consent deadline");
        this.current = { id: randomUUID(), subjects: unique, approved: new Set(), expiresAt };
        return { id: this.current.id, expiresAt };
    }

    public approve(challengeId: string, authenticatedSubject: string, now: number): void {
        const request = this.requireCurrent(challengeId, now);
        if (!request.subjects.has(authenticatedSubject)) throw new Error("Participant not in consent request");
        request.approved.add(authenticatedSubject);
    }

    public isComplete(challengeId: string, now: number): boolean {
        const request = this.requireCurrent(challengeId, now);
        return request.subjects.size === request.approved.size;
    }

    public checkMembership(subjects: readonly string[]): void {
        const current = this.current;
        const set = new Set(subjects);
        if (!current || set.size !== subjects.length || set.size !== current.subjects.size ||
            [...set].some((subject) => !current.subjects.has(subject))) {
            this.invalidate();
            throw new Error("Consent participants changed");
        }
    }

    /** Must be called on every change in membership, withdrawal or disconnect. */
    public invalidate(): void { this.current = undefined; }

    private requireCurrent(id: string, now: number) {
        const request = this.current;
        if (!request || request.id !== id || !Number.isSafeInteger(now) || now >= request.expiresAt) {
            throw new Error("Consent request is no longer valid");
        }
        return request;
    }
}
