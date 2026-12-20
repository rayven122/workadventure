import { describe, expect, it, vi } from "vitest";
import type { AutomaticAudioJournal } from "../src/Model/AutomaticAudioJournal";
import { JournaledAudioDriver } from "../src/Model/JournaledAudioDriver";

const members = [
    { spaceUserId: "a", subject: "user:a", email: "a@example.test" },
    { spaceUserId: "b", subject: "user:b", email: "b@example.test" },
];
const output = { sha256: "a".repeat(64), key: "audio/test.m4a", bytes: 5 };

function setup() {
    const journal = {
        scheduled: true,
        bindSchedule: vi.fn(),
        bindCoverage: vi.fn(),
        intent: vi.fn().mockResolvedValue(undefined),
        members: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        dirty: vi.fn().mockResolvedValue(undefined),
        closed: vi.fn().mockResolvedValue(undefined),
    };
    const driver = {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        verifyRunning: vi.fn().mockResolvedValue(undefined),
    };
    return { journal, driver };
}

describe("OPS-547: the confirmed Egress stop", () => {
    it("is reported once, before the transfer and the end boundary", async () => {
        const order: string[] = [];
        const { journal, driver } = setup();
        driver.stop.mockImplementation((options: { onStopped?: () => void }) => {
            order.push("egress_stop_confirmed");
            options.onStopped?.();
            order.push("transfer");
            return Promise.resolve();
        });
        const egressStopped = vi.fn(() => order.push("egress_stopped"));
        const boundary = vi.fn(() => {
            order.push("end_boundary");
            return Promise.resolve();
        });
        const wrapped = new JournaledAudioDriver(
            driver,
            () => journal as unknown as AutomaticAudioJournal,
            () => "egress",
            () => 0,
            () => output,
            boundary,
            () => Promise.resolve(),
            true,
            false,
            false,
            { onEgressStopped: egressStopped },
        );
        await wrapped.start(members);
        await wrapped.stop({ quarantine: true });
        expect(order).toEqual(["egress_stop_confirmed", "egress_stopped", "transfer", "end_boundary"]);
        expect(egressStopped).toHaveBeenCalledOnce();
    });

    it("is never reported, and no end boundary is taken, when the stop is not confirmed", async () => {
        const { journal, driver } = setup();
        driver.stop.mockRejectedValue(new Error("audio_egress_stop_unconfirmed"));
        const egressStopped = vi.fn();
        const boundary = vi.fn();
        const wrapped = new JournaledAudioDriver(
            driver,
            () => journal as unknown as AutomaticAudioJournal,
            () => "egress",
            () => 0,
            () => output,
            boundary,
            () => Promise.resolve(),
            true,
            false,
            false,
            { onEgressStopped: egressStopped },
        );
        await wrapped.start(members);
        await expect(wrapped.stop({ quarantine: true })).rejects.toThrow("audio_egress_stop_unconfirmed");
        expect(egressStopped).not.toHaveBeenCalled();
        expect(boundary).not.toHaveBeenCalled();
    });

    it("counts a driver that resolves without reporting as stopped only once it resolved", async () => {
        const { journal, driver } = setup();
        const order: string[] = [];
        driver.stop.mockImplementation(() => {
            order.push("stop_resolved");
            return Promise.resolve();
        });
        const wrapped = new JournaledAudioDriver(
            driver,
            () => journal as unknown as AutomaticAudioJournal,
            () => "egress",
            () => 0,
            () => output,
            () => {
                order.push("end_boundary");
                return Promise.resolve();
            },
            () => Promise.resolve(),
            true,
            false,
            false,
            { onEgressStopped: () => order.push("egress_stopped") },
        );
        await wrapped.start(members);
        await wrapped.stop({ quarantine: true });
        expect(order).toEqual(["stop_resolved", "egress_stopped", "end_boundary"]);
    });
});
