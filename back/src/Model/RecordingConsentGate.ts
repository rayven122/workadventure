/**
 * In-memory consent for one communication space. This does not start or stop
 * Egress: the caller must serialize membership, consent and recording changes
 * and must block media admission until stop is confirmed.
 */
export class RecordingConsentGate {
    private readonly participants = new Set<string>();
    private readonly approvals = new Set<string>();
    private revision = 0;
    private phase: "idle" | "starting" | "recording" | "stopping" | "quarantined" = "idle";

    /** Call before granting a verified participant access to media. */
    public beforeJoin(subject: string): "allow" | "stop-first" {
        if (!subject || this.participants.has(subject)) throw new Error("Invalid participant");
        if (this.phase !== "idle") {
            this.phase = this.phase === "quarantined" ? "quarantined" : "stopping";
            this.invalidate();
            return "stop-first";
        }
        this.participants.add(subject);
        this.invalidate();
        return "allow";
    }

    public leave(subject: string): void {
        if (!this.participants.delete(subject)) throw new Error("Unknown participant");
        this.invalidate();
        if (this.phase !== "idle" && this.phase !== "quarantined") this.phase = "stopping";
    }

    /** Subject must come from the server's authenticated connection, never the request body. */
    public approve(subject: string): void {
        if (this.phase !== "idle" || !this.participants.has(subject)) throw new Error("Cannot approve");
        this.approvals.add(subject);
    }

    public withdraw(subject: string): void {
        if (!this.participants.has(subject)) throw new Error("Unknown participant");
        this.invalidate();
        if (this.phase !== "idle" && this.phase !== "quarantined") this.phase = "stopping";
    }

    /** Returns a revision that must be checked again after the external start. */
    public requestStart(subject: string): number {
        if (
            this.phase !== "idle" ||
            !this.participants.has(subject) ||
            this.participants.size === 0 ||
            this.approvals.size !== this.participants.size
        )
            throw new Error("Consent is incomplete");
        this.phase = "starting";
        return this.revision;
    }

    /** False means the caller must stop Egress and quarantine any captured media. */
    public confirmStarted(revision: number): boolean {
        if (this.phase !== "starting" || revision !== this.revision) {
            this.phase = "quarantined";
            return false;
        }
        this.phase = "recording";
        return true;
    }

    public requestStop(): void {
        if (this.phase !== "idle" && this.phase !== "quarantined") this.phase = "stopping";
        this.invalidate();
    }

    /** Call only after Egress reports it has stopped, not when a stop is requested. */
    public confirmStopped(): void {
        if (this.phase !== "stopping") throw new Error("Stop was not requested");
        this.phase = "idle";
        this.invalidate();
    }

    public stopFailed(): void {
        this.phase = "quarantined";
        this.invalidate();
    }

    public getPhase(): string {
        return this.phase;
    }

    private invalidate(): void {
        this.revision++;
        this.approvals.clear();
    }
}
