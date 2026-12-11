/** Diagnostic-only observation of producer cursors on one gRPC connection.
 * A valid cursor sequence is not proof of membership and must never grant ACLs.
 * Missing cursors, gaps, replay and generation changes poison that space until
 * the connection ends. Reconnect creates a fresh observer, never a continuation.
 */
export class RecordingMembershipShadow {
    private closed = false;
    private readonly spaces = new Map<string, { generation: string; next: number; invalid: boolean }>();

    observe(space: string, cursor: { spaceName: string; generation: string; sequence: number } | undefined): boolean {
        if (this.closed) return false;
        let current = this.spaces.get(space);
        if (!current) {
            current = { generation: cursor?.generation ?? "", next: 0, invalid: false };
            this.spaces.set(space, current);
        }
        if (
            current.invalid ||
            !cursor ||
            cursor.spaceName !== space ||
            !/^[0-9a-f-]{36}$/.test(cursor.generation) ||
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

    snapshot(space: string): { generation: string; next: number } | undefined {
        const current = this.spaces.get(space);
        if (this.closed || !current || current.invalid) return undefined;
        return { generation: current.generation, next: current.next };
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
