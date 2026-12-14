import { createHash } from "node:crypto";
import { jwtVerify } from "jose";
import { EgressStatus, type EgressClient, type EgressInfo, type RoomServiceClient } from "livekit-server-sdk";
import { describe, expect, it, vi } from "vitest";
import { AutomaticAudioRecovery } from "../src/Model/AutomaticAudioRecovery";

const key = "test-recovery-secret-at-least-32-bytes";
const now = 1_800_000_000;
const room = "rayven-recording-12345678-1234-4123-8123-123456789abc";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const row = { recordingHash: sha("recording"), roomHash: sha(room), egressHash: sha("workadventure-egress\0egress-1"),
    state: "recording", sequence: 3, occurredAt: now - 200 };
const candidate = { egressId: "egress-1", roomName: room, status: EgressStatus.EGRESS_ACTIVE,
    request: { case: "roomComposite", value: { audioOnly: true } } } as unknown as EgressInfo;
function setup() {
    const calls: string[] = [];
    const request = vi.fn<typeof fetch>(async (_url, init) => {
        const { payload } = await jwtVerify(String(init?.body), new TextEncoder().encode(key), { algorithms: ["HS256"],
            issuer: "rayven-workadventure-recovery", audience: "rayven-meetings-workadventure-recovery", currentDate: new Date(now * 1000) });
        calls.push(String(payload.kind));
        if (payload.kind === "list") return Response.json({ status: "ok", sessions: [row] });
        if (payload.kind === "claim") return Response.json({ status: "claimed", claimId: "12345678-1234-4123-8123-123456789abc", session: { ...row, state: undefined, occurredAt: now } });
        return Response.json({ status: "settled" });
    });
    const client = { listEgress: vi.fn(async (options?: { egressId?: string }) => options?.egressId
        ? [{ ...candidate, status: EgressStatus.EGRESS_COMPLETE }] : [candidate]), stopEgress: vi.fn().mockResolvedValue(undefined) };
    const rooms = { deleteRoom: vi.fn().mockResolvedValue(undefined), listRooms: vi.fn().mockResolvedValue([]) };
    const runner = new AutomaticAudioRecovery("https://mtg.example/", key, client as unknown as EgressClient, rooms as unknown as RoomServiceClient, request, () => now, async () => undefined);
    return { calls, request, client, rooms, runner };
}
describe("automatic audio recovery", () => {
    it("claims an expired matching session before stopping and confirms the exact Egress", async () => {
        const f = setup();
        expect(await f.runner.run()).toEqual({ claimed: 1, stopped: 1, unresolved: 0 });
        expect(f.calls).toEqual(["list", "claim", "settle"]);
        expect(f.client.stopEgress).toHaveBeenCalledWith("egress-1");
        expect(f.rooms.deleteRoom).toHaveBeenCalledWith(room);
    });
    it("matches only the camera composite when the journaled Egress was lost, never the screen share (OPS-275)", async () => {
        vi.stubEnv("RAYVEN_AUTO_MEDIA_VIDEO", "true");
        try {
            const f = setup();
            const lost = { ...row, egressHash: null };
            f.request.mockImplementation(async (_url, init) => {
                const { payload } = await jwtVerify(String(init?.body), new TextEncoder().encode(key), { algorithms: ["HS256"],
                    issuer: "rayven-workadventure-recovery", audience: "rayven-meetings-workadventure-recovery", currentDate: new Date(now * 1000) });
                f.calls.push(String(payload.kind));
                if (payload.kind === "list") return Response.json({ status: "ok", sessions: [lost] });
                return Response.json({ status: "claimed", claimId: "12345678-1234-4123-8123-123456789abc", session: { ...lost, state: undefined, occurredAt: now } });
            });
            const camera = { ...candidate, request: { case: "roomComposite", value: { audioOnly: false } } } as unknown as EgressInfo;
            const screen = { ...candidate, egressId: "egress-screen", request: { case: "roomComposite", value: { audioOnly: false, videoOnly: true } } } as unknown as EgressInfo;
            f.client.listEgress.mockImplementation(async (options?: { egressId?: string }) => options?.egressId
                ? [{ ...camera, status: EgressStatus.EGRESS_COMPLETE }] : [camera, screen]);
            // One camera match is claimed and stopped; a lost ACK still needs manual settlement.
            expect(await f.runner.run()).toEqual({ claimed: 1, stopped: 0, unresolved: 1 });
            expect(f.client.stopEgress).toHaveBeenCalledWith("egress-1");
            expect(f.client.stopEgress).not.toHaveBeenCalledWith("egress-screen");
        } finally { vi.unstubAllEnvs(); }
    });
    it("never stops an Egress when the room or Egress identity differs", async () => {
        const f = setup();
        f.client.listEgress.mockResolvedValue([{ ...candidate, roomName: "another-room" }]);
        expect(await f.runner.run()).toEqual({ claimed: 0, stopped: 0, unresolved: 1 });
        expect(f.calls).toEqual(["list"]);
        expect(f.client.stopEgress).not.toHaveBeenCalled();
    });
    it("does not stop when the owner heartbeat wins the claim race", async () => {
        const f = setup();
        f.request.mockImplementationOnce(async () => Response.json({ status: "ok", sessions: [row] }))
            .mockImplementationOnce(async () => new Response(null, { status: 409 }));
        expect(await f.runner.run()).toEqual({ claimed: 0, stopped: 0, unresolved: 1 });
        expect(f.client.stopEgress).not.toHaveBeenCalled();
    });
    it("does not mistake an absent Egress for confirmed termination", async () => {
        const f = setup();
        f.client.listEgress.mockImplementation(async (options?: { egressId?: string }) => options?.egressId ? [] : [candidate]);
        expect(await f.runner.run()).toEqual({ claimed: 1, stopped: 0, unresolved: 1 });
        expect(f.rooms.deleteRoom).not.toHaveBeenCalled();
        expect(f.calls).toEqual(["list", "claim"]);
    });
    it("does not settle if the room deletion cannot be confirmed", async () => {
        const f = setup();
        f.rooms.listRooms.mockResolvedValue([{ name: room }]);
        expect(await f.runner.run()).toEqual({ claimed: 1, stopped: 0, unresolved: 1 });
        expect(f.calls).toEqual(["list", "claim"]);
    });
});
