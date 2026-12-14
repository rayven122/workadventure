import { describe, expect, it, vi } from "vitest";
import type { AutomaticAudioJournal } from "../src/Model/AutomaticAudioJournal";
import { JournaledAudioDriver } from "../src/Model/JournaledAudioDriver";

const members = [{ spaceUserId: "a", subject: "user:a", email: "a@example.test" }, { spaceUserId: "b", subject: "user:b", email: "b@example.test" }];
const output = { sha256: "a".repeat(64), key: "audio/test.m4a", bytes: 5 };

function setup() {
    const journal = { scheduled: true, bindSchedule: vi.fn(), bindCoverage: vi.fn(), stageQuarantinedReceipt: vi.fn().mockResolvedValue(undefined), sendQuarantinedReceipt: vi.fn().mockResolvedValue(undefined), releaseQuarantinedReceipt: vi.fn().mockResolvedValue(undefined), intent: vi.fn().mockResolvedValue(undefined), members: vi.fn().mockResolvedValue(undefined), heartbeat: vi.fn().mockResolvedValue(undefined), dirty: vi.fn().mockResolvedValue(undefined), closed: vi.fn().mockResolvedValue(undefined) };
    const driver = { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined),
        verifyRunning: vi.fn().mockResolvedValue(undefined) };
    const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal, () => "egress", () => 0, () => output);
    return { journal, driver, wrapped };
}

describe("journaled automatic audio", () => {
    it("stops and quarantines when a recording-room participant disappears", async () => {
        vi.useFakeTimers();
        try {
            const { journal, driver, wrapped } = setup();
            driver.verifyRunning.mockRejectedValue(new Error("participant_missing"));
            await wrapped.start(members);
            await vi.advanceTimersByTimeAsync(30_000);
            expect(driver.verifyRunning).toHaveBeenCalledOnce();
            expect(journal.heartbeat).not.toHaveBeenCalled();
            expect(journal.dirty).toHaveBeenCalledOnce();
            expect(driver.stop).toHaveBeenCalledOnce();
            await expect(wrapped.start(members)).rejects.toThrow("audio_journal_unresolved");
        } finally { vi.useRealTimers(); }
    });
    it("stops and prevents restart when a heartbeat fails", async () => {
        vi.useFakeTimers();
        try {
            const { journal, driver, wrapped } = setup();
            journal.heartbeat.mockRejectedValue(new Error("lease_lost"));
            await wrapped.start(members);
            await vi.advanceTimersByTimeAsync(30_000);
            expect(journal.heartbeat).toHaveBeenCalledOnce();
            expect(driver.stop).toHaveBeenCalledOnce();
            expect(journal.dirty).toHaveBeenCalledOnce();
            await expect(wrapped.start(members)).rejects.toThrow("audio_journal_unresolved");
        } finally { vi.useRealTimers(); }
    });
    it("acknowledges intent before starting and marks changed membership dirty before closing", async () => {
        const { journal, driver, wrapped } = setup();
        await wrapped.start(members);
        await wrapped.stop({ quarantine: true });
        expect(journal.intent.mock.invocationCallOrder[0]).toBeLessThan(driver.start.mock.invocationCallOrder[0]);
        expect(journal.dirty.mock.invocationCallOrder[0]).toBeLessThan(driver.stop.mock.invocationCallOrder[0]);
        expect(driver.stop.mock.invocationCallOrder[0]).toBeLessThan(journal.closed.mock.invocationCallOrder[0]);
        expect(journal.closed).toHaveBeenCalledWith("egress", output);
    });

    it("observes a shadow barrier after stopping and keeps the journal dirty even if it fails", async () => {
        const { journal, driver } = setup();
        const barrier = vi.fn().mockRejectedValue(new Error("disconnected"));
        const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal,
                () => "egress", () => 0, () => output, barrier);
            await wrapped.start(members);
            await wrapped.stop({ quarantine: true });
            expect(driver.stop.mock.invocationCallOrder[0]).toBeLessThan(barrier.mock.invocationCallOrder[0]);
            expect(barrier.mock.invocationCallOrder[0]).toBeLessThan(journal.closed.mock.invocationCallOrder[0]);
            expect(journal.dirty).toHaveBeenCalledOnce();
        } finally { quiet.mockRestore(); }
    });

    it("observes start and stop barriers around Egress without publishing a clean recording", async () => {
        const { journal, driver } = setup();
        const begin = vi.fn().mockResolvedValue(undefined);
        const end = vi.fn().mockResolvedValue(undefined);
        const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal,
            () => "egress", () => 0, () => output, end, begin);
        await wrapped.start(members);
        await wrapped.stop({ quarantine: true });
        expect(begin.mock.invocationCallOrder[0]).toBeLessThan(driver.start.mock.invocationCallOrder[0]);
        expect(driver.stop.mock.invocationCallOrder[0]).toBeLessThan(end.mock.invocationCallOrder[0]);
        expect(journal.dirty).toHaveBeenCalledOnce();
    });

    it("journals changed membership before stopping and does not duplicate snapshots", async () => {
        const { journal, wrapped } = setup();
        await wrapped.start(members);
        wrapped.observeMembers(members, 100);
        expect(journal.members).not.toHaveBeenCalled();
        wrapped.observeMembers([members[1]], 101);
        await wrapped.stop({ quarantine: true });
        expect(journal.members).toHaveBeenCalledOnce();
        expect(journal.members).toHaveBeenCalledWith([members[1]], 101);
        expect(journal.members.mock.invocationCallOrder[0]).toBeLessThan(journal.dirty.mock.invocationCallOrder[0]);
    });

    it("records membership changes while Egress is stopping in shadow mode, then stays dirty", async () => {
        const { journal, driver } = setup();
        let finish!: () => void;
        const gate = new Promise<void>((resolve) => { finish = resolve; });
        driver.stop.mockImplementationOnce(async () => { await gate; });
        const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal,
            () => "egress", () => 0, () => output, undefined, undefined, true);
        await wrapped.start(members);
        const stopping = wrapped.stop({ quarantine: true });
        wrapped.observeMembers([members[1]], 101);
        expect(journal.members).toHaveBeenCalledOnce();
        expect(journal.dirty).not.toHaveBeenCalled();
        finish();
        await stopping;
        expect(journal.members.mock.invocationCallOrder[0]).toBeLessThan(journal.dirty.mock.invocationCallOrder[0]);
        expect(journal.dirty).toHaveBeenCalledOnce();
    });

    it("only sends a quarantine receipt when the complete boundary proof succeeds", async () => {
        const { journal, driver } = setup();
        const proof = { startedAt: 10, endedAt: 20, participants: [{ subject: "user:a", joinedAt: 10, leftAt: 20, authenticated: true as const }] };
        const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal,
            () => "egress", () => 0, () => output, async () => proof, async () => undefined, true, true);
        await wrapped.start(members);
        await wrapped.stop({ quarantine: true });
        expect(journal.dirty).not.toHaveBeenCalled();
        expect(journal.sendQuarantinedReceipt).toHaveBeenCalledWith(proof, output, undefined, undefined);
        expect(journal.closed.mock.invocationCallOrder[0]).toBeLessThan(journal.sendQuarantinedReceipt.mock.invocationCallOrder[0]);
    });

    it("requests release only after the quarantine receipt has succeeded", async () => {
        const { journal, driver } = setup();
        const proof = { startedAt: 10, endedAt: 20, participants: [{ subject: "user:a", joinedAt: 10, leftAt: 20, authenticated: true as const }] };
        const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal,
            () => "egress", () => 0, () => output, async () => proof, async () => undefined, true, true, true);
        await wrapped.start(members);
        await wrapped.stop({ quarantine: true });
        expect(journal.sendQuarantinedReceipt).toHaveBeenCalledWith(proof, output, undefined, undefined);
        expect(journal.releaseQuarantinedReceipt).toHaveBeenCalledWith(proof, output, undefined, undefined);
        expect(journal.sendQuarantinedReceipt.mock.invocationCallOrder[0]).toBeLessThan(journal.releaseQuarantinedReceipt.mock.invocationCallOrder[0]);
    });

    it("stages an unscheduled recording for administrators and never releases it (OPS-275)", async () => {
        const { journal, driver } = setup();
        journal.scheduled = false;
        const proof = { startedAt: 10, endedAt: 20, participants: [{ subject: "user:a", joinedAt: 10, leftAt: 20, authenticated: true as const }] };
        const video = { sha256: "b".repeat(64), key: "video/x.mp4", bytes: 9 };
        const resolveSchedule = vi.fn().mockResolvedValue(undefined);
        const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal,
            () => "egress", () => 0, () => output, async () => proof, async () => undefined, true, true, true,
            { getTransferredVideo: () => video, resolveSchedule, allowStage: true });
        await wrapped.start(members);
        await wrapped.stop({ quarantine: true });
        expect(resolveSchedule).toHaveBeenCalledOnce();
        expect(journal.bindSchedule).not.toHaveBeenCalled();
        expect(journal.sendQuarantinedReceipt).toHaveBeenCalledWith(proof, output, video, undefined);
        expect(journal.stageQuarantinedReceipt).toHaveBeenCalledWith(proof, output, video, undefined);
        expect(journal.releaseQuarantinedReceipt).not.toHaveBeenCalled();
    });

    it("sends the separate screen share only together with the camera video (OPS-275)", async () => {
        const proof = { startedAt: 10, endedAt: 20, participants: [{ subject: "user:a", joinedAt: 10, leftAt: 20, authenticated: true as const }] };
        const video = { sha256: "b".repeat(64), key: "video/x.mp4", bytes: 9 };
        const screen = { sha256: "c".repeat(64), key: "screen/x.mp4", bytes: 7 };
        const run = async (withVideo: boolean) => {
            const { journal, driver } = setup();
            journal.scheduled = false;
            const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal,
                () => "egress", () => 0, () => output, async () => proof, async () => undefined, true, true, true,
                { getTransferredVideo: () => (withVideo ? video : undefined), getTransferredScreen: () => screen, allowStage: true });
            await wrapped.start(members);
            await wrapped.stop({ quarantine: true });
            return journal;
        };
        const withVideo = await run(true);
        expect(withVideo.sendQuarantinedReceipt).toHaveBeenCalledWith(proof, output, video, screen);
        expect(withVideo.stageQuarantinedReceipt).toHaveBeenCalledWith(proof, output, video, screen);
        const withoutVideo = await run(false);
        expect(withoutVideo.sendQuarantinedReceipt).toHaveBeenCalledWith(proof, output, undefined, undefined);
    });

    it("binds who was not recorded before sending the receipt (OPS-290)", async () => {
        const { journal, driver } = setup();
        journal.scheduled = false;
        const proof = { startedAt: 10, endedAt: 20, participants: [{ subject: "user:a", joinedAt: 10, leftAt: 20, authenticated: true as const }] };
        const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal,
            () => "egress", () => 0, () => output, async () => proof, async () => undefined, true, true, true,
            { getMissingSubjects: () => ["user:b"], allowStage: true });
        await wrapped.start(members);
        await wrapped.stop({ quarantine: true });
        expect(journal.bindCoverage).toHaveBeenCalledWith(["user:b"]);
        expect(journal.bindCoverage.mock.invocationCallOrder[0]).toBeLessThan(journal.sendQuarantinedReceipt.mock.invocationCallOrder[0]);
        expect(journal.closed.mock.invocationCallOrder[0]).toBeLessThan(journal.bindCoverage.mock.invocationCallOrder[0]);
    });

    it("binds a resolved reservation before the intent and releases it (OPS-275)", async () => {
        const { journal, driver } = setup();
        const proof = { startedAt: 10, endedAt: 20, participants: [{ subject: "user:a", joinedAt: 10, leftAt: 20, authenticated: true as const }] };
        const schedule = { scheduleId: "12345678-1234-4123-8123-123456789abc", scheduleKey: "c".repeat(64) };
        const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal,
            () => "egress", () => 0, () => output, async () => proof, async () => undefined, true, true, true,
            { resolveSchedule: async () => schedule, allowStage: true });
        await wrapped.start(members);
        expect(journal.bindSchedule).toHaveBeenCalledWith(schedule);
        expect(journal.bindSchedule.mock.invocationCallOrder[0]).toBeLessThan(journal.intent.mock.invocationCallOrder[0]);
        await wrapped.stop({ quarantine: true });
        expect(journal.releaseQuarantinedReceipt).toHaveBeenCalledWith(proof, output, undefined, undefined);
        expect(journal.stageQuarantinedReceipt).not.toHaveBeenCalled();
    });

    it("records unscheduled when the reservation lookup fails (OPS-275)", async () => {
        const { journal, driver } = setup();
        const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal,
            () => "egress", () => 0, () => output, undefined, undefined, false, false, false,
            { resolveSchedule: async () => { throw new Error("unavailable"); } });
        await wrapped.start(members);
        expect(journal.bindSchedule).not.toHaveBeenCalled();
        expect(journal.intent).toHaveBeenCalledOnce();
    });

    it("keeps a recording private if release confirmation fails", async () => {
        const { journal, driver } = setup();
        const proof = { startedAt: 10, endedAt: 20, participants: [{ subject: "user:a", joinedAt: 10, leftAt: 20, authenticated: true as const }] };
        journal.releaseQuarantinedReceipt.mockRejectedValueOnce(new Error("identity_unverified"));
        const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal,
                () => "egress", () => 0, () => output, async () => proof, async () => undefined, true, true, true);
            await wrapped.start(members);
            await expect(wrapped.stop({ quarantine: true })).resolves.toBeUndefined();
            expect(journal.sendQuarantinedReceipt).toHaveBeenCalledWith(proof, output, undefined, undefined);
            expect(journal.releaseQuarantinedReceipt).toHaveBeenCalledWith(proof, output, undefined, undefined);
        } finally { quiet.mockRestore(); }
    });

    it("keeps the recording dirty and sends no receipt after a failed boundary", async () => {
        const { journal, driver } = setup();
        const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal,
                () => "egress", () => 0, () => output, async () => { throw new Error("gap"); }, async () => undefined, true, true);
            await wrapped.start(members);
            await wrapped.stop({ quarantine: true });
            expect(journal.dirty).toHaveBeenCalledOnce();
            expect(journal.sendQuarantinedReceipt).not.toHaveBeenCalled();
        } finally { quiet.mockRestore(); }
    });

    it("does not start or retry when the intent response is ambiguous", async () => {
        const { journal, driver, wrapped } = setup();
        journal.intent.mockRejectedValueOnce(new Error("timeout"));
        await expect(wrapped.start(members)).rejects.toThrow("timeout");
        await expect(wrapped.start(members)).rejects.toThrow("audio_journal_unresolved");
        expect(driver.start).not.toHaveBeenCalled();
    });

    it("still stops recording when recording the dirty state fails", async () => {
        const { journal, driver, wrapped } = setup();
        await wrapped.start(members);
        journal.dirty.mockRejectedValueOnce(new Error("timeout"));
        await expect(wrapped.stop({ quarantine: true })).rejects.toThrow("audio_journal_unresolved");
        expect(driver.stop).toHaveBeenCalledOnce();
        expect(journal.closed).not.toHaveBeenCalled();
        await expect(wrapped.start(members)).rejects.toThrow("audio_journal_unresolved");
    });

    it("does not start if membership changes while the intent is being committed", async () => {
        let revision = 0;
        const { journal, driver } = setup();
        journal.intent.mockImplementationOnce(async () => { revision++; });
        const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal, () => "egress", () => revision, () => output);
        await expect(wrapped.start(members)).rejects.toThrow("audio_membership_changed_before_start");
        expect(driver.start).not.toHaveBeenCalled();
        expect(journal.dirty).toHaveBeenCalledOnce();
    });

    it("stops and quarantines if membership changes while Egress is starting", async () => {
        let revision = 0;
        const { journal, driver } = setup();
        driver.start.mockImplementationOnce(async () => { revision++; });
        const wrapped = new JournaledAudioDriver(driver, () => journal as unknown as AutomaticAudioJournal, () => "egress", () => revision, () => output);
        await expect(wrapped.start(members)).rejects.toThrow("audio_membership_changed_during_start");
        expect(journal.dirty).toHaveBeenCalledOnce();
        expect(driver.stop).toHaveBeenCalledOnce();
        expect(journal.closed).toHaveBeenCalledOnce();
        await expect(wrapped.start(members)).rejects.toThrow("audio_journal_unresolved");
    });
});
