/** Stop is a request; permit admission only after LiveKit reports a terminal state. */
export async function stopAndConfirmEgress(
    stop: () => Promise<void>,
    confirm: () => Promise<boolean>,
    timeoutMs = 10_000,
    intervalMs = 250,
): Promise<void> {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            cancelled = true;
            reject(new Error("Egress stop confirmation timed out"));
        }, timeoutMs);
    });
    const check = async (remaining: number, sendStop = true): Promise<void> => {
        if (sendStop) await stop();
        if (cancelled || (await confirm())) return;
        if (remaining <= 1) return;
        await new Promise<void>((resolve) => {
            setTimeout(resolve, intervalMs);
        });
        return check(remaining - 1, false);
    };
    try {
        await Promise.race([check(Math.ceil(timeoutMs / intervalMs)), deadline]);
    } finally {
        cancelled = true;
        if (timer) clearTimeout(timer);
    }
}
