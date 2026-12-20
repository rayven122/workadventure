export type GatewayStage = "transcription" | "translation";

/**
 * OPS-479: process-wide limits shared by every space's live captions, so a few busy
 * conversations cannot take the shared speech gateway away from meeting transcription.
 */
export class LiveCaptionCapacity {
    private sessions = 0;
    private inflight = 0;
    private readonly busyUntil: Record<GatewayStage, number> = { transcription: 0, translation: 0 };
    private waiters: (() => void)[] = [];

    constructor(
        private readonly maxSessions: number,
        private readonly maxInflight: number,
        private readonly now: () => number = Date.now,
    ) {}

    tryOpenSession(): boolean {
        if (this.sessions >= this.maxSessions) return false;
        this.sessions++;
        return true;
    }

    closeSession(): void {
        this.sessions = Math.max(0, this.sessions - 1);
    }

    /**
     * Takes a slot. The conversation that got it moves to the back of the line, so when a slot
     * frees the others are offered it first and a busy conversation cannot starve them.
     */
    tryAcquire(owner?: () => void): boolean {
        if (this.inflight >= this.maxInflight) return false;
        this.inflight++;
        if (owner && this.waiters.includes(owner)) this.waiters = [...this.waiters.filter((w) => w !== owner), owner];
        return true;
    }

    release(): void {
        this.inflight = Math.max(0, this.inflight - 1);
        for (const wake of [...this.waiters]) {
            if (this.inflight >= this.maxInflight) break;
            wake();
        }
    }

    /** Called back whenever a slot frees; each controller drains its own queue. */
    onRelease(wake: () => void): () => void {
        this.waiters.push(wake);
        return () => {
            this.waiters = this.waiters.filter((w) => w !== wake);
        };
    }

    /** Speech recognition and translation back off separately: a busy translator never stops source captions. */
    markBusy(stage: GatewayStage, retryAfterMs: number): void {
        this.busyUntil[stage] = Math.max(this.busyUntil[stage], this.now() + retryAfterMs);
    }

    /** Milliseconds until the stage may be called again (0 when it is not busy). */
    busyFor(stage: GatewayStage): number {
        return Math.max(0, this.busyUntil[stage] - this.now());
    }
}
