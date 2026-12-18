import { afterEach, describe, expect, it, vi } from "vitest";
import { SpaceUser } from "@workadventure/messages";
import { AutomaticAudioDriver } from "../src/Model/AutomaticAudioDriver";
import type { IRecordingManager } from "../src/Model/RecordingManager";
const members = [{ spaceUserId: "one", subject: "user:a" }, { spaceUserId: "two", subject: "user:b" }];
function setup() {
    const startRecording = vi.fn().mockResolvedValue(undefined);
    const stopRecordingByServer = vi.fn().mockResolvedValue(null);
    const recordings = { isRecording: false, startRecording, stopRecordingByServer, getRecordingEgressId: () => "e1" } as unknown as IRecordingManager;
    const resolve = vi.fn((id: string, subject: string) => members.some((m) => m.spaceUserId === id && m.subject === subject) ? SpaceUser.fromPartial({ spaceUserId: id, uuid: id }) : undefined);
    const confirm = vi.fn().mockResolvedValue(true);
    return { driver: new AutomaticAudioDriver(recordings, resolve, confirm, async () => undefined), startRecording, stopRecordingByServer, resolve, confirm };
}
describe("automatic audio Egress driver", () => {
    afterEach(() => vi.unstubAllEnvs());
    it("resolves all participants and waits for terminal Egress confirmation", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        const f = setup();
        f.confirm.mockResolvedValueOnce(false);
        await f.driver.start(members);
        await f.driver.stop({ quarantine: true });
        expect(f.resolve).toHaveBeenCalledTimes(2);
        expect(f.stopRecordingByServer).toHaveBeenCalledOnce();
        expect(f.confirm).toHaveBeenCalledTimes(2);
        expect(f.confirm).toHaveBeenCalledWith("e1");
    });
    it("does not start when any participant cannot be resolved", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        const f = setup();
        await expect(f.driver.start([members[0], { ...members[1], subject: "user:unknown" }])).rejects.toThrow("audio_membership_unverified");
        expect(f.startRecording).not.toHaveBeenCalled();
    });
    it("does not start when audio-only isolation is not enabled", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "false");
        const f = setup();
        await expect(f.driver.start(members)).rejects.toThrow("audio_only_required");
        expect(f.startRecording).not.toHaveBeenCalled();
    });
    it("reports a stop that Egress never confirms", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ONLY", "true");
        const f = setup();
        f.confirm.mockResolvedValue(false);
        await f.driver.start(members);
        await expect(f.driver.stop({ quarantine: true })).rejects.toThrow("audio_egress_stop_unconfirmed");
    });
});
