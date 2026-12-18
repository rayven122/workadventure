import { describe, expect, it, vi } from "vitest";
import { RecordingAdmissionCoordinator } from "../src/Model/RecordingAdmissionCoordinator";
import { withRecordingOperationLock } from "../src/Model/RecordingOperationLock";

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
}

describe("RecordingAdmissionCoordinator", () => {
    it("serializes issuance and start on the same space after both success and failure", async () => {
        const space = {};
        const active = deferred<void>();
        const later = vi.fn(async () => {});
        const first = withRecordingOperationLock(space, () => active.promise);
        const second = withRecordingOperationLock(space, later);
        await Promise.resolve();
        expect(later).not.toHaveBeenCalled();
        active.resolve();
        await Promise.all([first, second]);
        expect(later).toHaveBeenCalledOnce();
        await expect(withRecordingOperationLock(space, async () => { throw new Error("failed"); })).rejects.toThrow();
        await expect(withRecordingOperationLock(space, later)).resolves.toBeUndefined();
    });
    it("holds a new publisher until the exact recording is confirmed stopped", async () => {
        const c = new RecordingAdmissionCoordinator();
        await c.admit("a", async () => true, async () => {});
        await c.approve("a");
        await c.start("a", async () => {});
        const terminal = deferred<boolean>();
        const issued = vi.fn(async () => {});
        const pending = c.admit("b", () => terminal.promise, issued);
        await vi.waitFor(() => expect(issued).not.toHaveBeenCalled());
        terminal.resolve(true);
        await pending;
        expect(issued).toHaveBeenCalledOnce();
        await expect(c.start("a", async () => {})).rejects.toThrow();
    });

    it("serializes admission after a concurrent start and denies it if stop fails", async () => {
        const c = new RecordingAdmissionCoordinator();
        await c.admit("a", async () => true, async () => {});
        await c.approve("a");
        const started = deferred<void>();
        const starting = c.start("a", () => started.promise);
        const issue = vi.fn(async () => {});
        const joining = c.admit("b", async () => false, issue);
        started.resolve();
        await starting;
        await expect(joining).rejects.toThrow("not confirmed");
        expect(issue).not.toHaveBeenCalled();
        await expect(c.admit("c", async () => true, issue)).rejects.toThrow("quarantined");
    });

    it("quarantines uncertain starts and unconfirmed withdrawal stops", async () => {
        const c = new RecordingAdmissionCoordinator();
        await c.admit("a", async () => true, async () => {});
        await c.approve("a");
        await c.start("a", async () => {});
        await expect(c.withdraw("a", async () => false)).rejects.toThrow();
        await expect(c.start("a", async () => {})).rejects.toThrow("quarantined");

        const d = new RecordingAdmissionCoordinator();
        await d.admit("a", async () => true, async () => {});
        await d.approve("a");
        await expect(d.start("a", async () => { throw new Error("timeout"); })).rejects.toThrow();
        await expect(d.admit("b", async () => true, async () => {})).rejects.toThrow("quarantined");
    });
});
