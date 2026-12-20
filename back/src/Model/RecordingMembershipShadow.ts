export type RecordingShadowCursor = { generation: string; next: number };

/** Diagnostic-only observation of producer cursors on one gRPC connection.
 * A valid cursor sequence is not proof of membership and must never grant ACLs.
 * Missing cursors, gaps, replay and generation changes poison that space until
 * the connection ends. Reconnect creates a fresh observer, never a continuation.
 * The only way to end a generation is an in-order leave (retire): the producer
 * then starts the space again with a new generation at sequence 0.
 * OPS-547: generations on one connection strictly increase (the producer issues them
 * in order), so an old generation can never start again, with constant memory.
 */
export class RecordingMembershipShadow {
    private closed = false;
    private readonly spaces = new Map<string, { generation: string; next: number; invalid: boolean }>();
    /** Highest generation that has started a space on this connection. */
    private latestGeneration = "";

    observe(space: string, cursor: { spaceName: string; generation: string; sequence: number } | undefined): boolean {
        if (this.closed) return false;
        let current = this.spaces.get(space);
        const wellFormed = cursor !== undefined && /^[0-9a-f-]{36}$/.test(cursor.generation);
        if (!current) {
            const generation = cursor?.generation ?? "";
            // A space (re)starts only with a generation newer than any seen on this connection.
            const newer = wellFormed && generation > this.latestGeneration;
            current = { generation, next: 0, invalid: !newer };
            if (newer) this.latestGeneration = generation;
            this.spaces.set(space, current);
        }
        if (
            current.invalid ||
            !cursor ||
            !wellFormed ||
            cursor.spaceName !== space ||
            cursor.generation !== current.generation ||
            !Number.isSafeInteger(cursor.sequence) ||
            cursor.sequence !== current.next
        ) {
            current.invalid = true;
            return false;
        }
        current.next++;
        return true;
    }

    snapshot(space: string): RecordingShadowCursor | undefined {
        const current = this.spaces.get(space);
        if (this.closed || !current || current.invalid) return undefined;
        return { generation: current.generation, next: current.next };
    }

    /**
     * OPS-547: the producer's in-order leave was just observed; it is the last message of this
     * generation. Returns its final cursor and forgets the space so that re-entry starts a new
     * generation. An invalid space stays poisoned (and is not retired) until the connection ends.
     */
    retire(space: string): RecordingShadowCursor | undefined {
        const final = this.snapshot(space);
        if (!final) return undefined;
        this.spaces.delete(space);
        return final;
    }

    invalidate(space: string): void {
        const current = this.spaces.get(space);
        if (current) current.invalid = true;
        else this.spaces.set(space, { generation: "", next: 0, invalid: true });
    }

    /** Closing a transport invalidates every cursor of that generation. */
    close(): void {
        this.closed = true;
    }
}
