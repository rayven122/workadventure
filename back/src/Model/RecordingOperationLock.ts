/** Serializes recording starts and issuance of new media tokens per space. */
const tails = new WeakMap<object, Promise<void>>();

export function withRecordingOperationLock<T>(space: object, operation: () => Promise<T>): Promise<T> {
    const tail = tails.get(space) ?? Promise.resolve();
    const result = tail.then(operation);
    const settled = result.then(
        () => undefined,
        () => undefined,
    );
    tails.set(space, settled);
    settled.then(
        () => {
            if (tails.get(space) === settled) tails.delete(space);
        },
        () => undefined,
    );
    return result;
}
