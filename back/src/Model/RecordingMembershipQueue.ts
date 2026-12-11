/**
 * A bounded per-(watcher, space) queue for the future membership evidence path.
 * This does not change ordinary conversation traffic or authorize a recording.
 * Close/failure permanently invalidates the queue; queued work is discarded.
 */
export class RecordingMembershipQueue {
    private tail: Promise<void> = Promise.resolve();
    private pending = 0;
    private closed = false;

    constructor(
        private readonly onInvalid: () => void,
        private readonly limit = 128,
    ) {
        if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("membership_queue_limit_invalid");
    }

    enqueue(operation: () => Promise<void>): Promise<void> {
        if (this.closed) return Promise.reject(new Error("membership_queue_closed"));
        if (this.pending >= this.limit) {
            this.close();
            return Promise.reject(new Error("membership_queue_overflow"));
        }
        const startNow = this.pending === 0;
        this.pending++;
        const execute = async () => {
            if (this.closed) throw new Error("membership_queue_closed");
            await operation();
            if (this.closed) throw new Error("membership_queue_closed");
        };
        // Start an idle queue synchronously, preserving the existing handling
        // order for unrelated traffic that may follow on the same stream.
        const result = startNow ? execute() : this.tail.then(execute);
        this.tail = result
            .then(
                () => undefined,
                () => {
                    this.close();
                },
            )
            .finally(() => {
                this.pending--;
            });
        return result;
    }

    /** An ordered barrier is valid only if the producer has also fenced its stream. */
    barrier(operation: () => Promise<void>): Promise<void> {
        return this.enqueue(operation);
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.onInvalid();
    }
}
