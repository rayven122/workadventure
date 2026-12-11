import { RecordingConsentGate } from "./RecordingConsentGate";

/**
 * Serializes recording and media admission within a single space. The caller
 * must invoke admit before issuing a publish token, and start before Egress.
 * This component is not connected to Space yet; native recording remains off.
 */
export class RecordingAdmissionCoordinator {
    private readonly gate = new RecordingConsentGate();
    private tail: Promise<void> = Promise.resolve();
    private quarantined = false;

    private serialize<T>(fn: () => Promise<T>): Promise<T> {
        const result = this.tail.then(fn);
        this.tail = result.then(
            () => undefined,
            () => undefined,
        );
        return result;
    }

    /** stopAndConfirm must resolve only after the matching Egress is terminal. */
    public admit(
        subject: string,
        stopAndConfirm: () => Promise<boolean>,
        issueMediaAccess: () => Promise<void>,
    ): Promise<void> {
        return this.serialize(async () => {
            this.assertAvailable();
            if (this.gate.beforeJoin(subject) === "stop-first") {
                try {
                    if (!(await stopAndConfirm())) throw new Error("Egress stop was not confirmed");
                    this.gate.confirmStopped();
                    if (this.gate.beforeJoin(subject) !== "allow") throw new Error("Admission remains blocked");
                } catch (error) {
                    this.quarantined = true;
                    this.gate.stopFailed();
                    throw error;
                }
            }
            try {
                await issueMediaAccess();
            } catch (error) {
                // The caller may have issued a token before the error reached us.
                this.quarantined = true;
                this.gate.stopFailed();
                throw error;
            }
        });
    }

    public approve(subject: string): Promise<void> {
        return this.serialize(() => {
            this.assertAvailable();
            this.gate.approve(subject);
            return Promise.resolve();
        });
    }

    public start(subject: string, startEgress: () => Promise<void>): Promise<void> {
        return this.serialize(async () => {
            this.assertAvailable();
            const revision = this.gate.requestStart(subject);
            try {
                await startEgress();
                if (!this.gate.confirmStarted(revision)) throw new Error("Recording start is unverified");
            } catch (error) {
                // An error or timeout may still have started an Egress.
                this.quarantined = true;
                this.gate.stopFailed();
                throw error;
            }
        });
    }

    public withdraw(subject: string, stopAndConfirm: () => Promise<boolean>): Promise<void> {
        return this.serialize(async () => {
            this.assertAvailable();
            this.gate.withdraw(subject);
            await this.stopIfRequired(stopAndConfirm);
        });
    }

    public leave(subject: string, stopAndConfirm: () => Promise<boolean>): Promise<void> {
        return this.serialize(async () => {
            this.assertAvailable();
            this.gate.leave(subject);
            await this.stopIfRequired(stopAndConfirm);
        });
    }

    private async stopIfRequired(stopAndConfirm: () => Promise<boolean>): Promise<void> {
        if (this.gate.getPhase() !== "stopping") return;
        try {
            if (!(await stopAndConfirm())) throw new Error("Egress stop was not confirmed");
            this.gate.confirmStopped();
        } catch (error) {
            this.quarantined = true;
            this.gate.stopFailed();
            throw error;
        }
    }

    private assertAvailable(): void {
        if (this.quarantined) throw new Error("Recording state is quarantined");
    }
}
