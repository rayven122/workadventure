/**
 * Fail-closed validator for an eventual producer-ordered membership stream.
 * This is NOT connected to the pusher transport or an authorization decision.
 * Until every watcher supplies an authenticated generation, consecutive event
 * numbers, and an end barrier, callers must keep recordings quarantined.
 */
export class RecordingMembershipContinuity {
    private readonly sources = new Map<string, { generation: string; next: number; barrier: boolean }>();
    private invalid = false;
    private sealed = false;

    constructor(sources: readonly { source: string; generation: string; next: number }[]) {
        if (sources.length === 0) throw new Error("membership_sources_missing");
        for (const source of sources) {
            if (
                !source.source ||
                !source.generation ||
                !Number.isSafeInteger(source.next) ||
                source.next < 0 ||
                this.sources.has(source.source)
            ) {
                throw new Error("membership_source_invalid");
            }
            this.sources.set(source.source, { generation: source.generation, next: source.next, barrier: false });
        }
    }

    /** The event number is assigned by the producer, not by the receiver. */
    accept(source: string, generation: string, sequence: number, type: "event" | "barrier"): void {
        const entry = this.sources.get(source);
        if (
            this.invalid ||
            this.sealed ||
            !entry ||
            entry.barrier ||
            entry.generation !== generation ||
            !Number.isSafeInteger(sequence) ||
            sequence !== entry.next
        ) {
            this.invalid = true;
            throw new Error("membership_continuity_lost");
        }
        entry.next++;
        if (type === "barrier") entry.barrier = true;
    }

    /** Disconnect, a new source, or a changed source generation poisons this segment. */
    invalidate(): void {
        this.invalid = true;
    }

    /** A receiver-side snapshot alone is never enough: every source must fence. */
    seal(): void {
        if (this.invalid || this.sealed || [...this.sources.values()].some((source) => !source.barrier)) {
            this.invalid = true;
            throw new Error("membership_continuity_unproven");
        }
        this.sealed = true;
    }
}
