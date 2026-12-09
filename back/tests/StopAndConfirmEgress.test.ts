import { describe, expect, it, vi } from "vitest";
import { stopAndConfirmEgress } from "../src/Model/Services/StopAndConfirmEgress";

describe("stopAndConfirmEgress", () => {
    it("waits for terminal confirmation after the stop request", async () => {
        const stop = vi.fn().mockResolvedValue(undefined);
        const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        await stopAndConfirmEgress(stop, confirm, 500, 1);
        expect(stop).toHaveBeenCalledOnce();
        expect(confirm).toHaveBeenCalledTimes(2);
    });

    it("denies admission when the stop or status API hangs", async () => {
        const never = () => new Promise<never>(() => {});
        await expect(stopAndConfirmEgress(never, async () => true, 10, 1)).rejects.toThrow("timed out");
        await expect(stopAndConfirmEgress(async () => {}, never, 10, 1)).rejects.toThrow("timed out");
    });
});
