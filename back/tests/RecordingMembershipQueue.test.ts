import { describe, expect, it, vi } from "vitest";
import { RecordingMembershipQueue } from "../src/Model/RecordingMembershipQueue";

describe("RecordingMembershipQueue", () => {
    it("orders events and the end barrier while another space can progress", async () => {
        const invalid = vi.fn();
        const queue = new RecordingMembershipQueue(invalid);
        const other = new RecordingMembershipQueue(invalid);
        const seen: string[] = [];
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const first = queue.enqueue(async () => { seen.push("start"); await gate; seen.push("end"); });
        const barrier = queue.barrier(async () => { seen.push("barrier"); });
        await other.enqueue(async () => { seen.push("other"); });
        expect(seen).toEqual(["start", "other"]);
        release();
        await Promise.all([first, barrier]);
        expect(seen).toEqual(["start", "other", "end", "barrier"]);
        expect(invalid).not.toHaveBeenCalled();
    });
    it("invalidates and discards pending work on disconnect", async () => {
        const invalid = vi.fn();
        const queue = new RecordingMembershipQueue(invalid);
        const seen = vi.fn();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const active = queue.enqueue(async () => { await gate; });
        const queued = queue.enqueue(async () => { seen(); });
        queue.close();
        release();
        await expect(active).rejects.toThrow("membership_queue_closed");
        await expect(queued).rejects.toThrow("membership_queue_closed");
        await expect(queue.barrier(async () => undefined)).rejects.toThrow("membership_queue_closed");
        expect(invalid).toHaveBeenCalledOnce();
        expect(seen).not.toHaveBeenCalled();
    });
    it("invalidates after a failed event or a bounded queue overflows", async () => {
        const invalid = vi.fn();
        const queue = new RecordingMembershipQueue(invalid, 1);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const first = queue.enqueue(async () => { await gate; });
        await expect(queue.enqueue(async () => undefined)).rejects.toThrow("membership_queue_overflow");
        release();
        await expect(first).rejects.toThrow("membership_queue_closed");
        expect(invalid).toHaveBeenCalledOnce();
        const failed = new RecordingMembershipQueue(invalid);
        await expect(failed.enqueue(async () => { throw new Error("failed"); })).rejects.toThrow("failed");
        await expect(failed.barrier(async () => undefined)).rejects.toThrow("membership_queue_closed");
    });
});
