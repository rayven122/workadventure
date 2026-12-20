import type { RecordingShadowCursor } from "./RecordingMembershipShadow";

/**
 * OPS-547: shows that every producer (pusher connection) feeding a recorded space at its start
 * boundary was observed without a gap until after the Egress stop was confirmed. A producer ends
 * either by answering a barrier requested after that stop, or by an in-order leave of the same
 * generation, which is its last message for the space. Diagnostic evidence only: never an ACL.
 *
 * Unproven, as before: a producer added between start and the confirmed stop (including a
 * re-entry), a producer that went away without an in-order leave (disconnect, gap, replay,
 * rejected query), a different generation, or no confirmed stop at all.
 */
export class RecordingShadowInterval<Source> {
    private readonly terminals = new Map<Source, RecordingShadowCursor>();
    private broken = false;
    private additionsAtStop: number | undefined;

    constructor(
        private readonly start: ReadonlyMap<Source, RecordingShadowCursor>,
        private readonly additionsAtStart: number,
    ) {}

    /** A producer left the space, with the final cursor of an in-order leave when there was one. */
    depart(source: Source, final: RecordingShadowCursor | undefined): void {
        const start = this.start.get(source);
        if (!start || this.terminals.has(source)) return;
        if (!final || !RecordingShadowInterval.follows(start, final)) {
            this.broken = true;
            return;
        }
        this.terminals.set(source, final);
    }

    /** The Egress stop is confirmed; producers added after this point do not concern the recording. */
    stopped(additions: number): void {
        this.additionsAtStop ??= additions;
    }

    /** Start producers that have not ended and must answer a barrier now. */
    pending(): Source[] {
        return [...this.start.keys()].filter((source) => !this.terminals.has(source));
    }

    /** Throws unless every start producer is proven continuous past the confirmed stop. */
    prove(answers: ReadonlyMap<Source, RecordingShadowCursor>): void {
        if (this.broken || this.additionsAtStop === undefined || this.additionsAtStop !== this.additionsAtStart) {
            throw new Error("membership_shadow_interval_unproven");
        }
        for (const [source, start] of this.start) {
            const end = this.terminals.get(source) ?? answers.get(source);
            if (!end || !RecordingShadowInterval.follows(start, end)) {
                throw new Error("membership_shadow_interval_unproven");
            }
        }
    }

    /** Same generation, and at least one more message (the barrier or the leave) observed in order. */
    private static follows(start: RecordingShadowCursor, end: RecordingShadowCursor): boolean {
        return end.generation === start.generation && end.next >= start.next + 1;
    }
}
