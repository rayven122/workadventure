import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FilterType, SpaceUser } from "@workadventure/messages";
import { mock } from "vitest-mock-extended";
import type { AutomaticAudioJournal } from "../src/Model/AutomaticAudioJournal";
import {
    AutomaticAudioLifecycle,
    MAX_DEFERRED_AUDIO_STARTS,
    type AudioLifecycleDriver,
    type AudioParticipant,
} from "../src/Model/AutomaticAudioLifecycle";
import { CommunicationManager } from "../src/Model/CommunicationManager";
import type { EventProcessor } from "../src/Model/EventProcessor";
import type { ICommunicationSpace } from "../src/Model/Interfaces/ICommunicationSpace";
import type { ICommunicationState } from "../src/Model/Interfaces/ICommunicationState";
import type { ICommunicationStrategy } from "../src/Model/Interfaces/ICommunicationStrategy";
import type { IStateLifecycleManager } from "../src/Model/Interfaces/IStateLifecycleManager";
import { JournaledAudioDriver } from "../src/Model/JournaledAudioDriver";
import { DeferredAudioStart, recordingFailureCode } from "../src/Model/RecordingFailure";
import { UserRegistry } from "../src/Model/Services/UserRegistry";
import { Space } from "../src/Model/Space";
import type { SpacesWatcher } from "../src/Model/SpacesWatcher";
import { CommunicationType } from "../src/Model/Types/CommunicationTypes";

// OPS-490. Synthetic participants only.
const members: AudioParticipant[] = [
    { spaceUserId: "a", subject: "user:a", email: "a@example.test" },
    { spaceUserId: "b", subject: "user:b", email: "b@example.test" },
];

function journalFake() {
    return {
        scheduled: true,
        bindSchedule: vi.fn(),
        bindCoverage: vi.fn(),
        intent: vi.fn().mockResolvedValue(undefined),
        members: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        dirty: vi.fn().mockResolvedValue(undefined),
        closed: vi.fn().mockResolvedValue(undefined),
        recordingId: "00000000-0000-4000-8000-000000000000",
    };
}

describe("JournaledAudioDriver deferred start", () => {
    it("closes the intent as dirty and stays usable when only the intent raced a membership change", async () => {
        let revision = 0;
        const journals = [journalFake(), journalFake()];
        const first = journals[0];
        const second = journals[1];
        if (!first || !second) throw new Error("setup");
        first.intent.mockImplementationOnce(() => {
            revision++;
            return Promise.resolve();
        });
        const driver = { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) };
        let created = 0;
        const wrapped = new JournaledAudioDriver(
            driver,
            () => journals[created++] as unknown as AutomaticAudioJournal,
            () => "egress",
            () => revision,
        );
        const error = await wrapped.start(members).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(DeferredAudioStart);
        expect(recordingFailureCode(error)).toBe("audio_membership_changed_before_start");
        expect(driver.start).not.toHaveBeenCalled();
        expect(first.dirty).toHaveBeenCalledOnce();
        // A later start writes a new intent with a new journal; the old one is never reused.
        await wrapped.start(members);
        expect(created).toBe(2);
        expect(second.intent).toHaveBeenCalledOnce();
        expect(first.intent).toHaveBeenCalledOnce();
        expect(driver.start).toHaveBeenCalledOnce();
    });

    it("stays failed when the intent could not be closed as dirty", async () => {
        let revision = 0;
        const journal = journalFake();
        journal.intent.mockImplementationOnce(() => {
            revision++;
            return Promise.resolve();
        });
        journal.dirty.mockRejectedValue(new Error("ledger_down"));
        const driver = { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) };
        const wrapped = new JournaledAudioDriver(
            driver,
            () => journal as unknown as AutomaticAudioJournal,
            () => "egress",
            () => revision,
        );
        const error = await wrapped.start(members).catch((e: unknown) => e);
        expect(error).not.toBeInstanceOf(DeferredAudioStart);
        await expect(wrapped.start(members)).rejects.toThrow("audio_journal_unresolved");
        expect(driver.start).not.toHaveBeenCalled();
    });

    it("never defers a change that happens after Egress was requested", async () => {
        let revision = 0;
        const journal = journalFake();
        const driver = {
            start: vi.fn(() => {
                revision++;
                return Promise.resolve();
            }),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const wrapped = new JournaledAudioDriver(
            driver,
            () => journal as unknown as AutomaticAudioJournal,
            () => "egress",
            () => revision,
            () => ({ sha256: "a".repeat(64), key: "audio/test.m4a", bytes: 5 }),
        );
        const error = await wrapped.start(members).catch((e: unknown) => e);
        expect(error).not.toBeInstanceOf(DeferredAudioStart);
        expect(recordingFailureCode(error)).toBe("audio_membership_changed_during_start");
        await expect(wrapped.start(members)).rejects.toThrow("audio_journal_unresolved");
    });
});

describe("AutomaticAudioLifecycle deferred start", () => {
    it("allows a bounded number of deferred starts in a row, then fails as before", async () => {
        const start = vi.fn().mockRejectedValue(new DeferredAudioStart());
        const driver: AudioLifecycleDriver = { start, stop: vi.fn().mockResolvedValue(undefined) };
        const lifecycle = new AutomaticAudioLifecycle(driver);
        for (let i = 1; i < MAX_DEFERRED_AUDIO_STARTS; i++) {
            // eslint-disable-next-line no-await-in-loop
            await expect(lifecycle.reconcile(members)).rejects.toBeInstanceOf(DeferredAudioStart);
            expect(lifecycle.failedAt).toBeUndefined();
        }
        await expect(lifecycle.reconcile(members)).rejects.toBeInstanceOf(DeferredAudioStart);
        expect(lifecycle.failedAt).toBe("start");
        await expect(lifecycle.reconcile(members)).rejects.toThrow("audio_lifecycle_unresolved");
        expect(start).toHaveBeenCalledTimes(MAX_DEFERRED_AUDIO_STARTS);
    });

    it("resets the count after a successful start and fails at once on any other error", async () => {
        const start = vi
            .fn()
            .mockRejectedValueOnce(new DeferredAudioStart())
            .mockRejectedValueOnce(new DeferredAudioStart())
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new DeferredAudioStart())
            .mockRejectedValueOnce(new DeferredAudioStart())
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error("audio_egress_unavailable"));
        const stop = vi.fn().mockResolvedValue(undefined);
        const lifecycle = new AutomaticAudioLifecycle({ start, stop });
        const three = [...members, { spaceUserId: "c", subject: "user:c", email: "c@example.test" }];
        await expect(lifecycle.reconcile(members)).rejects.toBeInstanceOf(DeferredAudioStart);
        await expect(lifecycle.reconcile(members)).rejects.toBeInstanceOf(DeferredAudioStart);
        await lifecycle.reconcile(members);
        await expect(lifecycle.reconcile(three)).rejects.toBeInstanceOf(DeferredAudioStart);
        await expect(lifecycle.reconcile(three)).rejects.toBeInstanceOf(DeferredAudioStart);
        await lifecycle.reconcile(three);
        expect(lifecycle.failedAt).toBeUndefined();
        await expect(lifecycle.reconcile(members)).rejects.toThrow("audio_egress_unavailable");
        expect(lifecycle.failedAt).toBe("start");
    });
});

describe("CommunicationManager deferred start", () => {
    const user = (id: string) => SpaceUser.fromPartial({ spaceUserId: id, uuid: `uuid-${id}`, name: "synthetic" });
    const state = (): ICommunicationState<ICommunicationStrategy> => ({
        communicationType: CommunicationType.WEBRTC,
        init: vi.fn().mockResolvedValue(undefined),
        finalize: vi.fn(),
        switchState: vi.fn(),
        handleUserAdded: vi.fn().mockResolvedValue(undefined),
        handleUserDeleted: vi.fn().mockResolvedValue(undefined),
        handleUserUpdated: vi.fn().mockResolvedValue(undefined),
        handleUserToNotifyAdded: vi.fn().mockResolvedValue(undefined),
        handleUserToNotifyDeleted: vi.fn().mockResolvedValue(undefined),
        handleMeetingConnectionRestartMessage: vi.fn().mockResolvedValue(undefined),
    });
    const space = (): ICommunicationSpace =>
        ({
            getAllUsers: () => [],
            getUsersInFilter: () => [],
            getUsersToNotify: () => [],
            getRecordingState: () => ({ isRecording: false, recorder: null, status: "idle" }),
            dispatchPrivateEvent: vi.fn(),
            dispatchPublicEvent: vi.fn().mockResolvedValue(undefined),
            getSpaceName: () => "test-space",
            getPropertiesToSync: () => [],
            publishMetadata: vi.fn(),
            stopRecordingByServer: vi.fn().mockResolvedValue(undefined),
            getUser: vi.fn(),
        }) as unknown as ICommunicationSpace;

    function setup(start: AudioLifecycleDriver["start"]) {
        const subjects = new Map<string, string>([
            ["a", "user:a"],
            ["b", "user:b"],
        ]);
        const emails = new Map<string, string>([
            ["a", "a@example.test"],
            ["b", "b@example.test"],
            ["c", "c@example.test"],
        ]);
        const driver = { start: vi.fn(start), stop: vi.fn().mockResolvedValue(undefined) };
        const reportSkip = vi.fn();
        const s = state();
        const manager = new CommunicationManager(space(), {
            userRegistry: new UserRegistry(),
            lifecycleManager: {
                getCurrentState: () => s,
                transitionTo: vi.fn().mockResolvedValue(undefined),
                dispatchSwitchEvent: vi.fn(),
                dispose: vi.fn(),
            } as unknown as IStateLifecycleManager,
            policy: { shouldTransition: () => false, getNextStateType: () => null },
            automaticAudio: {
                lifecycle: new AutomaticAudioLifecycle(driver),
                authenticatedSubject: (id) => subjects.get(id),
                authenticatedEmail: (id) => emails.get(id),
                reportSkip,
            },
        });
        return { manager, driver, subjects, reportSkip };
    }

    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, "error").mockImplementation(() => undefined);
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("evaluates the latest participants again once they settled, exactly once", async () => {
        const t = setup(vi.fn().mockRejectedValueOnce(new DeferredAudioStart()).mockResolvedValue(undefined));
        await t.manager.handleUserAdded(user("a"));
        await t.manager.handleUserAdded(user("b"));
        await vi.advanceTimersByTimeAsync(0);
        expect(t.driver.start).toHaveBeenCalledOnce();
        // A state update during the wait only pushes the evaluation back.
        await vi.advanceTimersByTimeAsync(2_000);
        await t.manager.handleUserUpdated(user("b"));
        await vi.advanceTimersByTimeAsync(2_999);
        expect(t.driver.start).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(t.driver.start).toHaveBeenCalledTimes(2);
        expect(t.driver.start.mock.calls[1]?.[0].map((m: AudioParticipant) => m.spaceUserId)).toEqual(["a", "b"]);
        // Later events with the same participants do not start a second recording.
        await t.manager.handleUserUpdated(user("a"));
        await vi.advanceTimersByTimeAsync(10_000);
        expect(t.driver.start).toHaveBeenCalledTimes(2);
        expect(t.reportSkip).not.toHaveBeenCalledWith("start_failed");
    });

    it("never waits longer than the maximum, even if participants keep changing", async () => {
        const t = setup(vi.fn().mockRejectedValueOnce(new DeferredAudioStart()).mockResolvedValue(undefined));
        await t.manager.handleUserAdded(user("a"));
        await t.manager.handleUserAdded(user("b"));
        await vi.advanceTimersByTimeAsync(0);
        for (let elapsed = 0; elapsed < 14_000; elapsed += 2_000) {
            // eslint-disable-next-line no-await-in-loop
            await vi.advanceTimersByTimeAsync(2_000);
            // eslint-disable-next-line no-await-in-loop
            await t.manager.handleUserUpdated(user("a"));
        }
        await vi.advanceTimersByTimeAsync(1_000);
        expect(t.driver.start).toHaveBeenCalledTimes(2);
    });

    it("checks a third person who arrived during the wait, and does not start without their identity", async () => {
        const t = setup(vi.fn().mockRejectedValueOnce(new DeferredAudioStart()).mockResolvedValue(undefined));
        await t.manager.handleUserAdded(user("a"));
        await t.manager.handleUserAdded(user("b"));
        await vi.advanceTimersByTimeAsync(0);
        await t.manager.handleUserAdded(user("c")); // no authenticated subject
        await vi.advanceTimersByTimeAsync(3_000);
        expect(t.driver.start).toHaveBeenCalledOnce();
        // Once c is verified, all three are checked together.
        t.subjects.set("c", "user:c");
        t.manager.handleAutomaticIdentityChanged();
        await vi.advanceTimersByTimeAsync(0);
        expect(t.driver.start).toHaveBeenCalledTimes(2);
        expect(t.driver.start.mock.calls[1]?.[0].map((m: AudioParticipant) => m.spaceUserId)).toEqual(["a", "b", "c"]);
    });

    it("stops evaluating after the bound and reports the failure like before", async () => {
        const t = setup(vi.fn().mockRejectedValue(new DeferredAudioStart()));
        await t.manager.handleUserAdded(user("a"));
        await t.manager.handleUserAdded(user("b"));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(t.driver.start).toHaveBeenCalledTimes(MAX_DEFERRED_AUDIO_STARTS);
        expect(t.reportSkip).toHaveBeenCalledWith("start_failed");
        await t.manager.handleUserUpdated(user("a"));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(t.driver.start).toHaveBeenCalledTimes(MAX_DEFERRED_AUDIO_STARTS);
    });

    it("never starts after the space is destroyed", async () => {
        const t = setup(vi.fn().mockRejectedValueOnce(new DeferredAudioStart()).mockResolvedValue(undefined));
        await t.manager.handleUserAdded(user("a"));
        await t.manager.handleUserAdded(user("b"));
        await vi.advanceTimersByTimeAsync(0);
        t.manager.destroy();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(t.driver.start).toHaveBeenCalledOnce();
    });
});

describe("Space membership revision", () => {
    const revisionOf = (space: Space) =>
        (space as unknown as { audioMembershipRevision: number }).audioMembershipRevision;

    it("is not changed by a state-only update, but is by identity and filter changes", () => {
        const space = new Space("revision", FilterType.LIVE_STREAMING_USERS, mock<EventProcessor>(), [], "world");
        const watcher = mock<SpacesWatcher>({ id: "watcher", write: vi.fn() });
        space.addWatcher(watcher);
        space.addUser(
            watcher,
            SpaceUser.fromPartial({ spaceUserId: "a", uuid: "uuid-a", isLogged: true, megaphoneState: true }),
        );
        const afterJoin = revisionOf(space);
        space.updateUser(watcher, SpaceUser.fromPartial({ spaceUserId: "a", availabilityStatus: 2 }), [
            "availabilityStatus",
        ]);
        space.updateUser(watcher, SpaceUser.fromPartial({ spaceUserId: "a", microphoneState: true }), [
            "microphoneState",
        ]);
        expect(revisionOf(space)).toBe(afterJoin);
        // Leaving the filter (megaphone off) changes who is in the conversation.
        space.updateUser(watcher, SpaceUser.fromPartial({ spaceUserId: "a", megaphoneState: false }), [
            "megaphoneState",
        ]);
        expect(revisionOf(space)).toBe(afterJoin + 1);
        space.updateUser(watcher, SpaceUser.fromPartial({ spaceUserId: "a", isLogged: false }), ["isLogged"]);
        expect(revisionOf(space)).toBe(afterJoin + 2);
        space.destroy();
    });
});
