import { describe, expect, it, vi } from "vitest";
import { slugifyJitsiRoomName } from "@workadventure/shared-utils/src/Jitsi/slugify";
import {
    matchScheduledWorkAdventureRoom,
    resolveScheduledWorkAdventureRoom,
    WorkAdventureScheduleClient,
    workAdventureScheduleKey,
} from "../src/Model/WorkAdventureSchedule";

const location = {
    mapUrl: "https://office.rayven.cloud/~/rayven-office/rayven-office.wam",
    entry: "start",
    moveTo: "345,196",
};

const roomUrl = "https://office.rayven.cloud/~/rayven-office/rayven-office.wam";

describe("WorkAdventure scheduled recording", () => {
    it("uses the ledger's exact normalized schedule-key input", () => {
        expect(workAdventureScheduleKey(location)).toMatch(/^[a-f0-9]{64}$/);
        expect(workAdventureScheduleKey({ ...location, entry: undefined })).not.toBe(
            workAdventureScheduleKey(location),
        );
        expect(() => workAdventureScheduleKey({ ...location, mapUrl: `${location.mapUrl}#start` })).toThrow(
            "workadventure_schedule_map_invalid",
        );
    });

    it("starts only for one exact active reservation", () => {
        const schedule = {
            scheduleId: "12345678-1234-4123-8123-123456789abc",
            entry: "start",
            moveTo: "345,196",
            startsAt: 100,
            endsAt: 200,
        };
        expect(matchScheduledWorkAdventureRoom([schedule], location, 150)).toEqual(schedule);
        expect(matchScheduledWorkAdventureRoom([schedule], { ...location, moveTo: "346,196" }, 150)).toBeUndefined();
        expect(matchScheduledWorkAdventureRoom([schedule, schedule], location, 150)).toBeUndefined();
        expect(matchScheduledWorkAdventureRoom([schedule], location, 201)).toBeUndefined();
    });

    it("resolves a reservation only from the trusted WAM area and LiveKit space", () => {
        const schedule = {
            scheduleId: "12345678-1234-4123-8123-123456789abc",
            entry: "start",
            moveTo: "345,196",
            startsAt: 100,
            endsAt: 200,
        };
        const area = {
            id: "morning-room",
            name: "朝会",
            x: 340,
            y: 190,
            width: 10,
            height: 10,
            properties: [{ type: "livekitRoomProperty", id: "livekit-property", roomName: "morning" }],
        };
        const spaceName = slugifyJitsiRoomName("morning", roomUrl);
        const resolved = resolveScheduledWorkAdventureRoom(
            [schedule],
            [area],
            roomUrl,
            location.mapUrl,
            spaceName,
            150,
        );
        expect(resolved).toMatchObject({ scheduleId: schedule.scheduleId, location });
        expect(
            resolveScheduledWorkAdventureRoom([schedule, schedule], [area], roomUrl, location.mapUrl, spaceName, 150),
        ).toBeUndefined();
        expect(
            resolveScheduledWorkAdventureRoom([schedule], [area], roomUrl, location.mapUrl, "untrusted-space", 150),
        ).toBeUndefined();
    });

    it("fails closed when a reservation destination is ambiguous outside the requested LiveKit room", () => {
        const schedule = {
            scheduleId: "12345678-1234-4123-8123-123456789abc",
            entry: "start",
            moveTo: "daily",
            startsAt: 100,
            endsAt: 200,
        };
        const requested = {
            id: "requested",
            name: "daily",
            x: 0,
            y: 0,
            width: 10,
            height: 10,
            properties: [{ type: "livekitRoomProperty", id: "livekit-requested", roomName: "requested" }],
        };
        const other = {
            ...requested,
            id: "other",
            properties: [{ type: "livekitRoomProperty", id: "livekit-other", roomName: "other" }],
        };
        expect(
            resolveScheduledWorkAdventureRoom(
                [schedule],
                [requested, other],
                roomUrl,
                location.mapUrl,
                slugifyJitsiRoomName("requested", roomUrl),
                150,
            ),
        ).toBeUndefined();
    });

    it("keeps a nonblank LiveKit room name unchanged when deriving its space", () => {
        const schedule = {
            scheduleId: "12345678-1234-4123-8123-123456789abc",
            entry: "start",
            moveTo: "area-1",
            startsAt: 100,
            endsAt: 200,
        };
        const area = {
            id: "area-1",
            name: "daily",
            x: 0,
            y: 0,
            width: 10,
            height: 10,
            properties: [{ type: "livekitRoomProperty", id: "fallback", roomName: " morning" }],
        };
        expect(
            resolveScheduledWorkAdventureRoom(
                [schedule],
                [area],
                roomUrl,
                location.mapUrl,
                slugifyJitsiRoomName(" morning", roomUrl),
                150,
            ),
        ).toMatchObject({ scheduleId: schedule.scheduleId });
    });

    it("sends only the canonical map URL and rejects malformed schedule responses", async () => {
        const request = vi.fn<typeof fetch>((url, init) => {
            const requestedUrl = url instanceof URL ? url.toString() : url instanceof Request ? url.url : url;
            expect(requestedUrl).toBe(
                "https://meetings.rayven.cloud/v2/workadventure/schedules?map=https%3A%2F%2Foffice.rayven.cloud%2F%7E%2Frayven-office%2Frayven-office.wam",
            );
            expect(init?.headers).toEqual({
                authorization: "Bearer test-key-with-at-least-thirty-two-bytes",
                "CF-Access-Client-Id": "test-client-id",
                "CF-Access-Client-Secret": "test-client-secret",
            });
            return Promise.resolve(
                Response.json({
                    items: [
                        {
                            scheduleId: "12345678-1234-4123-8123-123456789abc",
                            entry: "start",
                            moveTo: "345,196",
                            startsAt: "2026-12-14T00:00:00.000Z",
                            endsAt: "2026-12-14T01:00:00.000Z",
                        },
                    ],
                }),
            );
        });
        const client = new WorkAdventureScheduleClient(
            "https://meetings.rayven.cloud/",
            "test-key-with-at-least-thirty-two-bytes",
            request,
            { clientId: "test-client-id", clientSecret: "test-client-secret" },
        );
        await expect(client.list(location.mapUrl)).resolves.toMatchObject([{ entry: "start", moveTo: "345,196" }]);
        await expect(client.list(`${location.mapUrl}#start`)).rejects.toThrow("workadventure_schedule_map_invalid");
    });
});
