import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { FilterType } from "@workadventure/messages";
import { automaticAudioMissingSettings, Space } from "../src/Model/Space";
import type { EventProcessor } from "../src/Model/EventProcessor";

const allSet = {
    scheduled: false,
    turnValid: true,
    journal: true,
    livekit: true,
    playUrl: true,
    frontendUrl: true,
    transfer: true,
    videoTemplate: true,
};

const skipped = (log: { mock: { calls: unknown[][] } }): Record<string, unknown>[] =>
    log.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("automatic_audio_skipped"))
        .map((line) => JSON.parse(line) as Record<string, unknown>);

const createSpace = (target: "bubble" | "meeting_room" | undefined, mapUnavailable = false, name = "world.space") =>
    new Space(
        name,
        FilterType.ALL_USERS,
        mock<EventProcessor>(),
        [],
        "world",
        undefined,
        () => true,
        () => target,
        false,
        undefined,
        mapUnavailable,
    );

describe("Space recording target", () => {
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it("needs the same settings for a meeting room as for a bubble", () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_DEDICATED_ROOM", "true");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_UNSCHEDULED_ENABLED", "true");
        expect(automaticAudioMissingSettings(allSet)).toEqual([]);
        vi.stubEnv("RAYVEN_AUTO_AUDIO_UNSCHEDULED_ENABLED", "false");
        // A meeting matched to a reservation does not need unscheduled recording.
        expect(automaticAudioMissingSettings({ ...allSet, scheduled: true })).toEqual([]);
        expect(automaticAudioMissingSettings(allSet)).toEqual(["RAYVEN_AUTO_AUDIO_UNSCHEDULED_ENABLED"]);
        expect(automaticAudioMissingSettings({ ...allSet, scheduled: true, journal: false, turnValid: false })).toEqual(
            ["RAYVEN_AUTO_AUDIO_TURN", "journal"],
        );
    });

    it("logs the missing settings of a meeting room once, by code", () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ENABLED", "true");
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "false");
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        createSpace("meeting_room", false, "world.abcd-board-meeting");
        const lines = skipped(log);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({ reason: "config_missing", target: "meeting_room" });
        expect(lines[0]?.settings).toContain("RAYVEN_AUTO_AUDIO_ONLY");
        expect(JSON.stringify(lines)).not.toContain("board-meeting");
    });

    it("tells a space that is not a target from a room whose map is not loaded", () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ENABLED", "true");
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        createSpace(undefined);
        createSpace(undefined, true);
        expect(skipped(log).map((line) => line.reason)).toEqual(["not_target", "map_unavailable"]);
    });

    it("stays silent while automatic recording is off", () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ENABLED", "false");
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        createSpace("meeting_room");
        createSpace(undefined);
        expect(skipped(log)).toEqual([]);
    });
});
