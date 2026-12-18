import { describe, expect, it, vi } from "vitest";
import { RecordingSkipLog } from "../src/Model/RecordingSkipLog";

describe("RecordingSkipLog", () => {
    it("writes each reason once per space, with codes and a hashed space only", () => {
        const write = vi.fn();
        const log = new RecordingSkipLog("world.abc123-朝会", "meeting_room", write);
        log.report("single_participant");
        log.report("single_participant");
        log.report("config_missing", ["journal", "RAYVEN_AUTO_AUDIO_TURN"]);

        expect(write).toHaveBeenCalledTimes(2);
        const first = JSON.parse(write.mock.calls[0]?.[0] as string) as Record<string, unknown>;
        expect(first).toEqual({
            event: "automatic_audio_skipped",
            reason: "single_participant",
            target: "meeting_room",
            space: expect.stringMatching(/^[0-9a-f]{12}$/),
        });
        expect(JSON.parse(write.mock.calls[1]?.[0] as string)).toMatchObject({
            reason: "config_missing",
            settings: ["journal", "RAYVEN_AUTO_AUDIO_TURN"],
        });
        expect(write.mock.calls.join("\n")).not.toContain("朝会");
    });

    it("dedupes per space, not across spaces", () => {
        const write = vi.fn();
        new RecordingSkipLog("a", "bubble", write).report("start_failed");
        new RecordingSkipLog("b", "bubble", write).report("start_failed");
        expect(write).toHaveBeenCalledTimes(2);
    });

    it("reports changed membership counts without identities", () => {
        const write = vi.fn();
        const log = new RecordingSkipLog("world.abc123-朝会", "bubble", write);
        const state = {
            members: 2,
            logged: 2,
            verified: 1,
            subjectPresent: 1,
            subjectUserPrefixed: 1,
            emailPresent: 1,
        };
        log.reportMembershipState(state);
        log.reportMembershipState(state);
        log.reportMembershipState({ ...state, verified: 2 });

        expect(write).toHaveBeenCalledTimes(2);
        expect(JSON.parse(write.mock.calls[0]?.[0] as string)).toEqual({
            event: "automatic_audio_membership_state",
            target: "bubble",
            space: expect.stringMatching(/^[0-9a-f]{12}$/),
            ...state,
        });
        expect(write.mock.calls.join("\n")).not.toContain("朝会");
    });
});
