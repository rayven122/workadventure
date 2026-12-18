import { afterEach, describe, expect, it, vi } from "vitest";
import { RecordingWebhookPhase, SpaceUser } from "@workadventure/messages";
import type { EgressInfo } from "livekit-server-sdk";
import { EgressStatus, TwirpError } from "livekit-server-sdk";
import type { LivekitWebhookError } from "../src/Model/Services/LivekitService";
import { automaticMediaTemplate, LiveKitService } from "../src/Model/Services/LivekitService";
import { RecordingRoomAccess } from "../src/Model/RecordingRoomAccess";

function createService(
    stopEgress = vi.fn(),
    startRoomCompositeEgress = vi.fn(),
    receive = vi.fn(),
    listEgress = vi.fn(),
    rooms = { deleteRoom: vi.fn(), listRooms: vi.fn() },
) {
    return new LiveKitService(
        "http://livekit.local",
        "api-key",
        "api-secret",
        "ws://livekit.local",
        "https://play.local",
        () =>
            ({
                listRooms: rooms.listRooms,
                createRoom: vi.fn(),
                deleteRoom: rooms.deleteRoom,
            }) as never,
        () =>
            ({
                stopEgress,
                startRoomCompositeEgress,
                listEgress,
            }) as never,
        () =>
            ({
                receive,
            }) as never,
    );
}

function trackRecording(service: LiveKitService, recording: Partial<EgressInfo> & { egressId: string }) {
    (
        service as unknown as {
            activeRecordings: Map<string, EgressInfo>;
        }
    ).activeRecordings.set(recording.egressId, recording as EgressInfo);
}

function getTrackedRecordings(service: LiveKitService): Map<string, EgressInfo> {
    return (service as unknown as { activeRecordings: Map<string, EgressInfo> }).activeRecordings;
}

describe("LiveKitService", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("propagates recording-room cleanup failure and confirms deletion", async () => {
        const rooms = {
            deleteRoom: vi.fn().mockResolvedValue(undefined),
            listRooms: vi.fn().mockResolvedValue([{ name: "rayven-recording-1" }]),
        };
        const service = createService(vi.fn(), vi.fn(), vi.fn(), vi.fn(), rooms);
        await expect(service.deleteRecordingRoomAndConfirm("ordinary-room")).rejects.toThrow();
        expect(rooms.deleteRoom).not.toHaveBeenCalled();
        await expect(service.deleteRecordingRoomAndConfirm("rayven-recording-1")).rejects.toThrow("not confirmed");
        rooms.listRooms.mockResolvedValueOnce([]);
        await expect(service.deleteRecordingRoomAndConfirm("rayven-recording-1")).resolves.toBeUndefined();
        rooms.deleteRoom.mockRejectedValueOnce(new Error("network"));
        await expect(service.deleteRecordingRoomAndConfirm("rayven-recording-1")).rejects.toThrow("network");
    });

    it("limits the lifetime of newly issued tokens in consent-required mode", async () => {
        vi.stubEnv("RAYVEN_RECORDING_CONSENT_REQUIRED", "true");
        const service = createService();
        const token = await service.generateToken("room", SpaceUser.fromPartial({ spaceUserId: "u1", name: "u" }));
        const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
        expect(payload.exp - payload.nbf).toBeLessThanOrEqual(30);
        expect(payload.exp - payload.nbf).toBeGreaterThan(0);
    });

    it("generates the recording-room token only for a participant in the approved snapshot", async () => {
        vi.stubEnv("RAYVEN_RECORDING_CONSENT_REQUIRED", "false");
        const service = createService();
        const access = new RecordingRoomAccess([{ spaceUserId: "one", uuid: "verified" }]);
        await expect(
            service.generateRecordingRoomToken(access, SpaceUser.fromPartial({ spaceUserId: "one", uuid: "wrong" })),
        ).rejects.toThrow();
        const token = await service.generateRecordingRoomToken(
            access,
            SpaceUser.fromPartial({ spaceUserId: "one", uuid: "verified" }),
        );
        const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
        expect(payload.video.room).toBe(access.getRoomName());
        expect(payload.sub).toBe("one");
        expect(payload.video.canSubscribe).toBe(false);
        expect(payload.video.canPublishSources).toEqual(["microphone"]);
        expect(payload.exp - payload.nbf).toBeGreaterThan(0);
        expect(payload.exp - payload.nbf).toBeLessThanOrEqual(30);
    });
    it("queries authoritative Egress state for the requested recording and room", async () => {
        const list = vi
            .fn()
            .mockResolvedValue([{ egressId: "e1", roomName: "room", status: EgressStatus.EGRESS_COMPLETE }]);
        const service = createService(vi.fn(), vi.fn(), vi.fn(), list);
        expect(await service.confirmRecordingStopped("e1", "room")).toBe(true);
        expect(list).toHaveBeenCalledWith({ egressId: "e1" });
        expect(await service.confirmRecordingStopped("e1", "other")).toBe(false);
    });
    it("ignores stop when the targeted egress is already complete locally", async () => {
        const stopEgress = vi.fn();
        const service = createService(stopEgress);

        trackRecording(service, {
            egressId: "egress-1",
            status: EgressStatus.EGRESS_COMPLETE,
        });

        await expect(service.stopRecording("egress-1")).resolves.toBeUndefined();
        expect(stopEgress).not.toHaveBeenCalled();
        expect(getTrackedRecordings(service).size).toBe(0);
    });

    it("treats terminal egress errors as an idempotent stop", async () => {
        const stopEgress = vi.fn().mockRejectedValue(new Error("egress is already in state EGRESS_COMPLETE"));
        const service = createService(stopEgress);

        trackRecording(service, {
            egressId: "egress-1",
            status: EgressStatus.EGRESS_ACTIVE,
        });

        await expect(service.stopRecording("egress-1")).resolves.toBeUndefined();
        expect(stopEgress).toHaveBeenCalledWith("egress-1");
        expect(getTrackedRecordings(service).size).toBe(0);
    });

    it("rethrows non-terminal stop errors", async () => {
        const stopEgress = vi.fn().mockRejectedValue(new Error("network timeout"));
        const service = createService(stopEgress);

        trackRecording(service, {
            egressId: "egress-1",
            status: EgressStatus.EGRESS_ACTIVE,
        });

        await expect(service.stopRecording("egress-1")).rejects.toThrow("network timeout");
        expect(getTrackedRecordings(service).has("egress-1")).toBe(true);
    });

    it("stops an explicit egress id even when the local tracking map is not hydrated yet", async () => {
        const stopEgress = vi.fn().mockResolvedValue(undefined);
        const service = createService(stopEgress);

        await expect(service.stopRecording("egress-early")).resolves.toBeUndefined();
        expect(stopEgress).toHaveBeenCalledWith("egress-early");
    });

    it("requires an explicit egressId when multiple recordings are tracked", async () => {
        const stopEgress = vi.fn();
        const service = createService(stopEgress);

        trackRecording(service, { egressId: "egress-1", status: EgressStatus.EGRESS_ACTIVE });
        trackRecording(service, { egressId: "egress-2", status: EgressStatus.EGRESS_ACTIVE });

        await expect(service.stopRecording()).rejects.toThrow(
            "Multiple active recordings found; egressId is required to stop a specific recording",
        );
        expect(stopEgress).not.toHaveBeenCalled();
    });

    it("passes webhook configuration with the recording session id when starting a recording", async () => {
        const startRoomCompositeEgress = vi.fn().mockResolvedValue({
            egressId: "egress-1",
            roomName: "test-space",
        });
        const service = createService(vi.fn(), startRoomCompositeEgress);

        const result = await service.startRecording(
            "test-space",
            {
                spaceUserId: "user-1",
                uuid: "uuid-1",
                name: "User 1",
            } as never,
            "folder-name",
            "session-1",
        );

        expect(result).toEqual({
            egressId: "egress-1",
            roomName: "test-space",
        });
        expect(startRoomCompositeEgress).toHaveBeenCalledWith(
            "test-space",
            expect.any(Object),
            expect.objectContaining({
                layout: "grid",
                webhooks: [
                    expect.objectContaining({
                        url: "https://play.local/livekit/egress/webhook?space=test-space&recordingSessionId=session-1",
                        signingKey: "api-key",
                    }),
                ],
            }),
        );
        expect(getTrackedRecordings(service).has("egress-1")).toBe(true);
    });

    it("requests audio only and never includes image output when audio-only mode is enabled", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_ENDPOINT", "https://quarantine.invalid");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_ACCESS_KEY", "test-key");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_SECRET_KEY", "test-secret");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_REGION", "test-region");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_BUCKET", "isolated-bucket");
        const start = vi.fn().mockResolvedValue({ egressId: "e1", roomName: "room" });
        const service = createService(vi.fn(), start);
        await service.startRecording(
            "room",
            SpaceUser.fromPartial({ spaceUserId: "u1", uuid: "u1" }),
            "folder",
            "session",
            undefined,
            true,
        );
        const [, outputs, options] = start.mock.calls[0];
        expect(outputs.file).toBeDefined();
        expect(outputs.images).toBeUndefined();
        expect(options.audioOnly).toBe(true);
        expect(options.layout).toBeUndefined();
    });

    it("rejects automatic recording before Egress when quarantine storage is missing", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_BUCKET", "");
        const start = vi.fn();
        const service = createService(vi.fn(), start);
        await expect(
            service.startRecording(
                "room",
                SpaceUser.fromPartial({ spaceUserId: "u", uuid: "u" }),
                "folder",
                "session",
                undefined,
                true,
            ),
        ).rejects.toThrow("audio_egress_start_failed");
        expect(start).not.toHaveBeenCalled();
    });

    it("classifies only a safe Twirp Egress code without exposing its message or metadata", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_ENDPOINT", "https://quarantine.invalid");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_ACCESS_KEY", "test-key");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_SECRET_KEY", "test-secret");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_REGION", "test-region");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_BUCKET", "isolated-bucket");
        const start = vi.fn().mockRejectedValue(
            new TwirpError("Service Unavailable", "secret endpoint and request body", 503, "unavailable", {
                authorization: "secret",
            }),
        );
        const service = createService(vi.fn(), start);
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            await expect(
                service.startRecording(
                    "room",
                    SpaceUser.fromPartial({ spaceUserId: "u", uuid: "u" }),
                    "folder",
                    "session",
                    undefined,
                    true,
                ),
            ).rejects.toThrow("audio_egress_unavailable");
            expect(log).toHaveBeenCalledWith("livekit_recording_start_failed");
        } finally {
            log.mockRestore();
        }
    });

    it("renders the camera and the screen share with separate Egress pages (OPS-275)", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        vi.stubEnv("RAYVEN_AUTO_MEDIA_VIDEO", "true");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_ENDPOINT", "https://quarantine.invalid");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_ACCESS_KEY", "test-key");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_SECRET_KEY", "test-secret");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_REGION", "test-region");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_S3_BUCKET", "isolated-bucket");
        vi.stubEnv("RAYVEN_AUTO_MEDIA_TEMPLATE_URL", "http://127.0.0.1:8088/");
        const start = vi.fn().mockResolvedValue({ egressId: "e1", roomName: "room" });
        const service = createService(vi.fn(), start);
        const user = SpaceUser.fromPartial({ spaceUserId: "u", uuid: "u" });
        await service.startRecording("room", user, "", "session", "grid", false, true);
        await service.startRecording("room", user, "", "session", "grid", false, true, true);
        const [, cameraOutputs, camera] = start.mock.calls[0];
        const [, screenOutputs, screen] = start.mock.calls[1];
        expect(camera).toMatchObject({ layout: "grid", customBaseUrl: "http://127.0.0.1:8088/camera.html" });
        expect(camera.videoOnly).toBeUndefined();
        expect(cameraOutputs.file.filepath).toBe("quarantine/session");
        expect(screen).toMatchObject({ customBaseUrl: "http://127.0.0.1:8088/screen.html", videoOnly: true });
        expect(screenOutputs.file.filepath).toBe("quarantine/session-screen");
        expect(screenOutputs.images).toBeUndefined();

        vi.stubEnv("RAYVEN_AUTO_MEDIA_TEMPLATE_URL", "");
        await expect(service.startRecording("room", user, "", "session", "grid", false, true)).rejects.toThrow(
            "audio_egress_start_failed",
        );
        await expect(service.startRecording("room", user, "", "session", "grid", false, false, true)).rejects.toThrow(
            "audio_egress_start_failed",
        );
        expect(start).toHaveBeenCalledTimes(2);
    });

    it("accepts only a plain directory URL for the Egress pages (OPS-275)", () => {
        vi.stubEnv("RAYVEN_AUTO_MEDIA_TEMPLATE_URL", "http://127.0.0.1:8088/pages/");
        expect(automaticMediaTemplate("screen")).toBe("http://127.0.0.1:8088/pages/screen.html");
        for (const value of [
            "http://127.0.0.1:8088/pages",
            "ftp://host/",
            "http://u:p@host/",
            "http://host/?x=1",
            "not a url",
        ]) {
            vi.stubEnv("RAYVEN_AUTO_MEDIA_TEMPLATE_URL", value);
            expect(automaticMediaTemplate("camera")).toBeUndefined();
        }
    });

    it("keeps manual video recording unchanged when automatic audio is enabled", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        const start = vi.fn().mockResolvedValue({ egressId: "e1", roomName: "room" });
        const service = createService(vi.fn(), start);
        await service.startRecording(
            "room",
            SpaceUser.fromPartial({ spaceUserId: "u", uuid: "u" }),
            "folder",
            "manual",
        );
        const [, outputs, options] = start.mock.calls[0];
        expect(outputs.images).toBeDefined();
        expect(options.layout).toBe("grid");
        expect(options.audioOnly).toBeUndefined();
    });

    it("normalizes signed LiveKit egress webhooks into recording webhook requests", async () => {
        const receive = vi.fn().mockResolvedValue({
            event: "egress_ended",
            id: "event-1",
            createdAt: 1234n,
            egressInfo: {
                egressId: "egress-1",
                roomName: "test-space",
                status: EgressStatus.EGRESS_ABORTED,
                error: "egress stopped remotely",
            },
        });
        const service = createService(vi.fn(), vi.fn(), receive);

        const result = await service.handleLivekitWebhook(Buffer.from("{}"), "jwt-token", "space-name", "session-1");

        expect(receive).toHaveBeenCalledWith("{}", "jwt-token");
        expect(result).toMatchObject({
            spaceName: "space-name",
            eventId: "event-1",
            recordingSessionId: "session-1",
            egressId: "egress-1",
            roomName: "test-space",
            phase: RecordingWebhookPhase.RECORDING_WEBHOOK_PHASE_ENDED,
            status: "EGRESS_ABORTED",
            error: "egress stopped remotely",
            createdAt: 1234,
        });
    });

    it("ignores signed LiveKit events that do not describe egress lifecycle", async () => {
        const receive = vi.fn().mockResolvedValue({
            event: "participant_joined",
            id: "event-1",
            createdAt: 1234n,
        });
        const service = createService(vi.fn(), vi.fn(), receive);

        await expect(
            service.handleLivekitWebhook(Buffer.from("{}"), "jwt-token", "space-name", "session-1"),
        ).resolves.toBe("ignored");
    });

    it("classifies LiveKit signature errors as unauthorized webhook errors", async () => {
        const receive = vi.fn().mockRejectedValue(new Error("sha256 checksum of body does not match"));
        const service = createService(vi.fn(), vi.fn(), receive);

        await expect(
            service.handleLivekitWebhook(Buffer.from("{}"), "jwt-token", "space-name", "session-1"),
        ).rejects.toMatchObject({
            kind: "unauthorized",
        } satisfies Partial<LivekitWebhookError>);
    });
});
