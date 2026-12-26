// OPS-791: how a recording ends in the ledger. Synthetic participants and identifiers only.
import { createHash } from "node:crypto";
import { decodeJwt } from "jose";
import { SpaceUser } from "@workadventure/messages";
import { EgressStatus, TwirpError } from "livekit-server-sdk";
import type { EgressClient, EgressInfo, RoomServiceClient } from "livekit-server-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { audioTargetKey } from "../src/Model/AutomaticAudioArtifact";
import { AutomaticAudioJournal } from "../src/Model/AutomaticAudioJournal";
import type { AudioLifecycleDriver, AudioRecordingJournal } from "../src/Model/AutomaticAudioLifecycle";
import { AutomaticAudioRecovery } from "../src/Model/AutomaticAudioRecovery";
import { DedicatedAudioRoomDriver } from "../src/Model/DedicatedAudioRoomDriver";
import type { ICommunicationSpace } from "../src/Model/Interfaces/ICommunicationSpace";
import { JournaledAudioDriver } from "../src/Model/JournaledAudioDriver";
import { deleteRoomAndConfirm } from "../src/Model/Services/DeleteRoomAndConfirm";
import type { LiveKitService } from "../src/Model/Services/LivekitService";

const key = "synthetic-test-key-of-at-least-32-bytes";
const room = "rayven-recording-12345678-1234-4123-8123-123456789abc";
const members = [
    { spaceUserId: "a", subject: "user:a", email: "a@example.test" },
    { spaceUserId: "b", subject: "user:b", email: "b@example.test" },
];
/** What CommunicationManager reports once the bubble dissolved: the last person is unverified. */
const unverified = [{ spaceUserId: "b", subject: "", email: "b@example.test" }];
const seconds = () => Math.floor(Date.now() / 1000);
const notFound = () => new TwirpError("Not Found", "room does not exist", 404, "not_found");

beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

/** A ledger that acknowledges events the way the real one does and remembers their kinds. */
function ledger() {
    const kinds: string[] = [];
    // Each recording has its own state: one dirty recording never affects the next one.
    const dirty = new Set<unknown>();
    const request = vi.fn<typeof fetch>((_url, init) => {
        const payload = decodeJwt(String(init?.body));
        const kind = String(payload.kind);
        kinds.push(kind);
        if (kind === "dirty") dirty.add(payload.recordingId);
        const status = dirty.has(payload.recordingId) ? "dirty" : kind === "closed" ? "closed" : "recording";
        return Promise.resolve(Response.json({ recordingId: payload.recordingId, sequence: payload.sequence, status }));
    });
    return { kinds, request };
}

/** The real journal and journaled driver around a synthetic room driver. */
function recording(inner: Partial<AudioLifecycleDriver> = {}) {
    const { kinds, request } = ledger();
    const journals: AutomaticAudioJournal[] = [];
    const driver = {
        start: vi.fn(async (_members: unknown, _id?: string, journal?: AudioRecordingJournal) => {
            await journal?.room(room);
            await journal?.started(room, "EG_1");
        }),
        stop: vi.fn(() => Promise.resolve()),
        ...inner,
    };
    const wrapped = new JournaledAudioDriver(
        driver,
        () => {
            const journal = new AutomaticAudioJournal("https://ledger.example/", key, "space", request);
            journals.push(journal);
            return journal;
        },
        () => "EG_1",
        () => 0,
        () => ({ sha256: "a".repeat(64), key: audioTargetKey(journals.at(-1)?.recordingId ?? ""), bytes: 5 }),
        undefined,
        undefined,
        true,
    );
    return { kinds, driver, wrapped };
}

describe("a participant who can no longer be verified", () => {
    it("still lets the stopped recording reach the ledger as dirty and closed", async () => {
        const { kinds, driver, wrapped } = recording();
        await wrapped.start(members);
        wrapped.observeMembers(unverified, seconds());
        await wrapped.stop({ quarantine: true });
        expect(driver.stop).toHaveBeenCalledOnce();
        expect(kinds).toEqual(["intent", "room", "started", "dirty", "closed"]);
    });

    it("allows the next recording of the same space", async () => {
        const { kinds, wrapped } = recording();
        await wrapped.start(members);
        wrapped.observeMembers(unverified, seconds());
        await wrapped.stop({ quarantine: true });
        await wrapped.start(members);
        expect(kinds.slice(-3)).toEqual(["intent", "room", "started"]);
        await wrapped.stop({ quarantine: true });
    });

    it("gets no recording room when noticed before one exists, and leaves the intent dirty", async () => {
        const { kinds, request } = ledger();
        const journal = new AutomaticAudioJournal("https://ledger.example/", key, "space", request);
        await journal.intent(members);
        await expect(journal.members(unverified, seconds())).rejects.toThrow("audio_journal_members_invalid");
        await expect(journal.room(room)).rejects.toThrow("audio_journal_room_invalid");
        await journal.dirty();
        expect(kinds).toEqual(["intent", "dirty"]);
    });

    it("fails closed when closing is attempted without dirty first", async () => {
        const { kinds, request } = ledger();
        const journal = new AutomaticAudioJournal("https://ledger.example/", key, "space", request);
        const output = { sha256: "a".repeat(64), key: audioTargetKey(journal.recordingId), bytes: 5 };
        await journal.intent(members);
        await journal.room(room);
        await journal.started(room, "EG_1");
        await expect(journal.members(unverified, seconds())).rejects.toThrow("audio_journal_members_invalid");
        await expect(journal.closed("EG_1", output)).rejects.toThrow("audio_journal_state_invalid");
        await expect(journal.dirty()).rejects.toThrow("audio_journal_unresolved");
        expect(kinds).toEqual(["intent", "room", "started"]);
    });

    it("keeps every other refused transition final", async () => {
        const { kinds, request } = ledger();
        const journal = new AutomaticAudioJournal("https://ledger.example/", key, "space", request);
        await journal.intent(members);
        await expect(journal.room("ordinary-room")).rejects.toThrow("audio_journal_room_invalid");
        await expect(journal.dirty()).rejects.toThrow("audio_journal_unresolved");
        expect(kinds).toEqual(["intent"]);
    });

    it("never extends the lease and never signs a receipt", async () => {
        const { kinds, request } = ledger();
        const journal = new AutomaticAudioJournal("https://ledger.example/", key, "space", request);
        const output = { sha256: "a".repeat(64), key: audioTargetKey(journal.recordingId), bytes: 5 };
        await journal.intent(members);
        await journal.room(room);
        await journal.started(room, "EG_1");
        await expect(journal.members(unverified, seconds())).rejects.toThrow("audio_journal_members_invalid");
        await expect(journal.heartbeat()).rejects.toThrow("audio_journal_state_invalid");
        await journal.dirty();
        await journal.closed("EG_1", output);
        await expect(
            journal.sendQuarantinedReceipt(
                {
                    startedAt: seconds() - 10,
                    endedAt: seconds() - 1,
                    participants: [
                        {
                            subject: "user:a",
                            joinedAt: seconds() - 10,
                            leftAt: seconds() - 1,
                            authenticated: true,
                        },
                    ],
                },
                output,
            ),
        ).rejects.toThrow("audio_receipt_invalid");
        expect(kinds).toEqual(["intent", "room", "started", "dirty", "closed"]);
    });
});

describe("a stop that fails or overlaps a heartbeat", () => {
    it.each(["audio_egress_stop_unconfirmed", "audio_transfer_unavailable"])(
        "reports dirty, never closed, after %s",
        async (code) => {
            const { kinds, wrapped } = recording({ stop: vi.fn(() => Promise.reject(new Error(code))) });
            await wrapped.start(members);
            await expect(wrapped.stop({ quarantine: true })).rejects.toThrow(code);
            expect(kinds).toEqual(["intent", "room", "started", "dirty"]);
        },
    );

    it.each(["passes", "fails"])("is not disturbed by a check in flight that %s", async (outcome) => {
        vi.useFakeTimers();
        let settle!: () => void;
        const verifyRunning = vi.fn(
            () =>
                new Promise<void>((resolve, reject) => {
                    settle = () => (outcome === "passes" ? resolve() : reject(new Error("room_closed")));
                }),
        );
        let finishStop!: () => void;
        const stop = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    finishStop = resolve;
                }),
        );
        const { kinds, wrapped } = recording({ verifyRunning, stop });
        await wrapped.start(members);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(verifyRunning).toHaveBeenCalledOnce();
        const stopping = wrapped.stop({ quarantine: true });
        settle();
        await vi.advanceTimersByTimeAsync(0);
        finishStop();
        await stopping;
        expect(kinds).toEqual(["intent", "room", "started", "dirty", "closed"]);
        await expect(wrapped.start(members)).resolves.toBeUndefined();
    });
});

describe("stopping the dedicated room", () => {
    const recordingId = "12345678-1234-4123-8123-123456789abc";
    async function started() {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        vi.stubEnv("RAYVEN_AUTO_MEDIA_VIDEO", "false");
        const livekit = {
            createRoom: vi.fn().mockResolvedValue(undefined),
            generateRecordingRoomToken: vi.fn().mockResolvedValue("token"),
            getLivekitFrontendUrl: vi.fn().mockReturnValue("wss://livekit.invalid"),
            confirmRecordingRoomParticipants: vi.fn().mockResolvedValue(new Set(["a", "b"])),
            startRecording: vi.fn((name: string) => Promise.resolve({ egressId: "EG_1", roomName: name })),
            stopRecording: vi.fn().mockResolvedValue(undefined),
            confirmRecordingStopped: vi.fn().mockResolvedValue(true),
            getFinalAudioArtifact: vi
                .fn()
                .mockResolvedValue({ sourceKey: `quarantine/${recordingId}.mp4`, bytes: 5, startedAt: 10, endedAt: 15 }),
            deleteRecordingRoomAndConfirm: vi.fn().mockResolvedValue(undefined),
        };
        const transfer = vi.fn().mockResolvedValue({ sha256: "a".repeat(64), key: "audio/x.m4a", bytes: 5 });
        const driver = new DedicatedAudioRoomDriver(
            { getSpaceName: () => "space", dispatchPrivateEvent: vi.fn() } as unknown as ICommunicationSpace,
            livekit as unknown as LiveKitService,
            (id) => SpaceUser.fromPartial({ spaceUserId: id, uuid: id }),
            () => Promise.resolve(),
            transfer,
        );
        await driver.start(members, recordingId, {
            room: vi.fn().mockResolvedValue(undefined),
            started: vi.fn().mockResolvedValue(undefined),
            uploadCredentials: vi.fn(),
        });
        return { livekit, transfer, driver };
    }

    it("accepts a refused stop request only once the Egress is confirmed as ended", async () => {
        const ended = await started();
        ended.livekit.stopRecording.mockRejectedValue(new Error("egress is ending"));
        ended.livekit.confirmRecordingStopped.mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce(false);
        await ended.driver.stop({ quarantine: true });
        expect(ended.livekit.confirmRecordingStopped).toHaveBeenCalledTimes(3);
        expect(ended.transfer).toHaveBeenCalledOnce();

        const running = await started();
        running.livekit.stopRecording.mockRejectedValue(new Error("unavailable"));
        running.livekit.confirmRecordingStopped.mockResolvedValue(false);
        await expect(running.driver.stop({ quarantine: true })).rejects.toThrow("audio_egress_stop_unconfirmed");
        expect(running.livekit.deleteRecordingRoomAndConfirm).not.toHaveBeenCalled();
        expect(running.transfer).not.toHaveBeenCalled();
    });

    it("removes the room of a stopped Egress that left no usable file, without reporting a clean end", async () => {
        const { livekit, transfer, driver } = await started();
        livekit.getFinalAudioArtifact.mockRejectedValue(new Error("audio_egress_not_complete"));
        const onStopped = vi.fn();
        await expect(driver.stop({ quarantine: true, onStopped })).rejects.toThrow("audio_egress_not_complete");
        expect(livekit.deleteRecordingRoomAndConfirm).toHaveBeenCalledOnce();
        expect(onStopped).not.toHaveBeenCalled();
        expect(transfer).not.toHaveBeenCalled();
    });
});

describe("deleting a room that may already be gone", () => {
    it("trusts only the listing after a deletion or a not_found answer", async () => {
        const rooms = { deleteRoom: vi.fn().mockRejectedValue(notFound()), listRooms: vi.fn().mockResolvedValue([]) };
        const client = rooms as unknown as RoomServiceClient;
        await expect(deleteRoomAndConfirm(client, room)).resolves.toBe(true);
        rooms.listRooms.mockResolvedValue([{ name: room }]);
        await expect(deleteRoomAndConfirm(client, room)).resolves.toBe(false);
        rooms.deleteRoom.mockRejectedValue(new TwirpError("Unavailable", "down", 503, "unavailable"));
        await expect(deleteRoomAndConfirm(client, room)).rejects.toThrow("down");
    });
});

describe("recovering leftovers", () => {
    const sha = (value: string) => createHash("sha256").update(value).digest("hex");
    const roomOf = (n: number) => `rayven-recording-12345678-1234-4123-8123-12345678900${n}`;
    const egress = (n: number, status: EgressStatus, id = `EG_${n}`) =>
        ({
            egressId: id,
            roomName: roomOf(n),
            status,
            request: { case: "roomComposite", value: { audioOnly: true } },
        }) as unknown as EgressInfo;
    const row = (n: number, overrides: Record<string, unknown> = {}) => ({
        recordingHash: sha(`recording-${n}`),
        roomHash: sha(roomOf(n)),
        egressHash: sha(`workadventure-egress\0EG_${n}`),
        sequence: 3,
        occurredAt: seconds() - 600,
        state: "recording",
        ...overrides,
    });
    function runner(sessions: ReturnType<typeof row>[], known: EgressInfo[]) {
        const kinds: string[] = [];
        const request = vi.fn<typeof fetch>((_url, init) => {
            const kind = String(decodeJwt(String(init?.body)).kind);
            kinds.push(kind);
            if (kind === "list") return Promise.resolve(Response.json({ status: "ok", sessions }));
            if (kind === "claim")
                return Promise.resolve(
                    Response.json({
                        status: "claimed",
                        claimId: "12345678-1234-4123-8123-123456789abc",
                        session: sessions[0],
                    }),
                );
            return Promise.resolve(Response.json({ status: "settled" }));
        });
        const client = {
            listEgress: vi.fn((options?: { egressId?: string }) =>
                Promise.resolve(known.filter((info) => !options?.egressId || info.egressId === options.egressId)),
            ),
            stopEgress: vi.fn().mockResolvedValue(undefined),
        };
        const rooms = { deleteRoom: vi.fn().mockRejectedValue(notFound()), listRooms: vi.fn().mockResolvedValue([]) };
        const recovery = new AutomaticAudioRecovery(
            "https://ledger.example/",
            key,
            client as unknown as EgressClient,
            rooms as unknown as RoomServiceClient,
            request,
            undefined,
            () => Promise.resolve(),
        );
        return { recovery, kinds, client, rooms };
    }

    it("settles an ended Egress whose room already closed by itself", async () => {
        const f = runner([row(1)], [egress(1, EgressStatus.EGRESS_COMPLETE)]);
        expect(await f.recovery.run()).toEqual({ claimed: 1, stopped: 1, unresolved: 0 });
        expect(f.kinds).toEqual(["list", "claim", "settle"]);
        expect(f.client.stopEgress).not.toHaveBeenCalled();
    });

    it("does not settle an Egress that still runs after a refused stop request", async () => {
        const f = runner([row(1)], [egress(1, EgressStatus.EGRESS_ACTIVE)]);
        f.client.stopEgress.mockRejectedValue(new Error("unavailable"));
        expect(await f.recovery.run()).toEqual({ claimed: 1, stopped: 0, unresolved: 1 });
        expect(f.kinds).toEqual(["list", "claim"]);
        expect(f.rooms.deleteRoom).not.toHaveBeenCalled();
    });

    it("counts leftovers by what is still known, without changing anything", async () => {
        const f = runner(
            [
                row(1),
                row(2),
                row(3),
                row(4, { state: "dirty", egressHash: null }),
                row(5, { egressHash: null }),
                row(6, { roomHash: null, egressHash: null }),
            ],
            [
                egress(1, EgressStatus.EGRESS_ACTIVE),
                egress(2, EgressStatus.EGRESS_COMPLETE),
                egress(5, EgressStatus.EGRESS_ACTIVE),
                egress(5, EgressStatus.EGRESS_COMPLETE, "EG_other"),
            ],
        );
        expect(await f.recovery.classify()).toEqual({
            "recording:egress_active": 1,
            "recording:egress_ended": 1,
            "recording:egress_absent": 1,
            "dirty:unrecorded_egress_absent": 1,
            "recording:ambiguous": 1,
            "recording:no_room": 1,
        });
        expect(f.kinds).toEqual(["list"]);
        expect(f.client.stopEgress).not.toHaveBeenCalled();
        expect(f.rooms.deleteRoom).not.toHaveBeenCalled();
    });
});
