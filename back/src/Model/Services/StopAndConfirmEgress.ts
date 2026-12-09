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
        timer = setTimeout(() => { cancelled = true; reject(new Error("Egress stop confirmation timed out")); }, timeoutMs);
    });
    const check = async () => {
        await stop();
        while (!cancelled) {
            if (await confirm()) return;
            if (cancelled) return;
            await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
        }
    };
    try {
        await Promise.race([check(), deadline]);
    } finally {
        cancelled = true;
        if (timer) clearTimeout(timer);
    }
}
