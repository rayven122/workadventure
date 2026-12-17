import { describe, expect, it, vi } from "vitest";
import { AutomaticAudioLifecycle } from "../src/Model/AutomaticAudioLifecycle";

const one = { spaceUserId: "1", subject: "a", email: "one@example.test" };
const two = { spaceUserId: "2", subject: "b", email: "two@example.test" };
const three = { spaceUserId: "3", subject: "c", email: "three@example.test" };

describe("automatic audio lifecycle", () => {
    it("stops on close and refuses future reconciliation", async () => {
        const driver = { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) };
        const lifecycle = new AutomaticAudioLifecycle(driver);
        await lifecycle.reconcile([one, two]);
        await lifecycle.close();
        expect(driver.stop).toHaveBeenCalledOnce();
        await expect(lifecycle.reconcile([one, two])).rejects.toThrow("audio_lifecycle_closed");
    });
    it("waits for a start already in progress before stopping on close", async () => {
        let finishStart: (() => void) | undefined;
        const driver = { start: vi.fn(() => new Promise<void>((resolve) => { finishStart = resolve; })), stop: vi.fn().mockResolvedValue(undefined) };
        const lifecycle = new AutomaticAudioLifecycle(driver);
        const starting = lifecycle.reconcile([one, two]);
        await Promise.resolve();
        const closing = lifecycle.close();
        expect(driver.stop).not.toHaveBeenCalled();
        if (!finishStart) throw new Error("start_not_called");
        finishStart();
        await starting;
        await closing;
        expect(driver.stop).toHaveBeenCalledOnce();
    });
    it("starts for two participants, avoids duplicates, and stops when conversation ends", async () => {
        const driver = { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) };
        const lifecycle = new AutomaticAudioLifecycle(driver);
        await lifecycle.reconcile([one]);
        await lifecycle.reconcile([two, one]);
        await lifecycle.reconcile([one, two]);
        await lifecycle.reconcile([one]);
        expect(driver.start).toHaveBeenCalledTimes(1);
        expect(driver.stop).toHaveBeenCalledTimes(1);
        expect(driver.stop).toHaveBeenCalledWith({ quarantine: true });
    });
    it("serializes membership changes and stops before starting the next segment", async () => {
        const order: string[] = [];
        const driver = { start: vi.fn(async () => { order.push("start"); }), stop: vi.fn(async () => { order.push("stop"); }) };
        const lifecycle = new AutomaticAudioLifecycle(driver);
        await Promise.all([lifecycle.reconcile([one, two]), lifecycle.reconcile([one, two, three]), lifecycle.reconcile([])]);
        expect(order).toEqual(["start", "stop", "start", "stop"]);
    });
    it("stops and rejects an invalid participant snapshot", async () => {
        const driver = { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) };
        const lifecycle = new AutomaticAudioLifecycle(driver);
        await lifecycle.reconcile([one, two]);
        await expect(lifecycle.reconcile([one, { spaceUserId: "2", subject: "" }])).rejects.toThrow("audio_membership_unverified");
        expect(driver.stop).toHaveBeenCalledTimes(1);
    });
    it("does not poison a lifecycle for incomplete or duplicate authenticated emails", async () => {
        const driver = { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) };
        const lifecycle = new AutomaticAudioLifecycle(driver);
        await expect(lifecycle.reconcile([{ spaceUserId: "1", subject: "a" }, two])).rejects.toThrow(
            "audio_membership_unverified",
        );
        await expect(lifecycle.reconcile([one, { ...two, email: one.email }])).rejects.toThrow(
            "audio_membership_unverified",
        );
        await lifecycle.reconcile([one, two]);
        expect(driver.start).toHaveBeenCalledOnce();
    });
    it("does not restart if the previous stop cannot be confirmed", async () => {
        const driver = { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockRejectedValue(new Error("unconfirmed")) };
        const lifecycle = new AutomaticAudioLifecycle(driver);
        await lifecycle.reconcile([one, two]);
        await expect(lifecycle.reconcile([one, two, three])).rejects.toThrow("unconfirmed");
        await expect(lifecycle.reconcile([one, two])).rejects.toThrow("audio_lifecycle_unresolved");
        expect(driver.start).toHaveBeenCalledTimes(1);
    });
    it("does not retry after an ambiguous start failure", async () => {
        const driver = { start: vi.fn().mockRejectedValue(new Error("timeout")), stop: vi.fn() };
        const lifecycle = new AutomaticAudioLifecycle(driver);
        await expect(lifecycle.reconcile([one, two])).rejects.toThrow("timeout");
        await expect(lifecycle.reconcile([one, two])).rejects.toThrow("audio_lifecycle_unresolved");
        expect(driver.start).toHaveBeenCalledTimes(1);
    });
});
