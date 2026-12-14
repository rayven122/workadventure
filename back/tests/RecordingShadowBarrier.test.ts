import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { SpacesWatcher } from "../src/Model/SpacesWatcher";
import type { SpaceSocket } from "../src/SpaceManager";

afterEach(() => vi.unstubAllEnvs());
describe("shadow membership barriers", () => {
    it("only completes the matching barrier when the cursor is valid", async () => {
        vi.stubEnv("RAYVEN_RECORDING_EVIDENCE_SHADOW", "true");
        const socket = mock<SpaceSocket>({ write: vi.fn() });
        const watcher = new SpacesWatcher("watcher", socket);
        watcher.watchSpace("room");
        try {
            const result = watcher.requestShadowBarrier("room");
            const sent = vi.mocked(socket.write).mock.calls.at(-1)?.[0];
            if (sent?.message?.$case !== "recordingEvidenceBarrier") throw new Error("missing_barrier");
            watcher.membershipShadow.observe("room", { spaceName: "room", generation: "f438179d-97b5-4f07-95f0-01f8c2903478", sequence: 0 });
            watcher.acceptShadowBarrier("other", sent.message.recordingEvidenceBarrier.barrierId, true);
            watcher.acceptShadowBarrier("room", sent.message.recordingEvidenceBarrier.barrierId, true);
            await expect(result).resolves.toEqual({ generation: "f438179d-97b5-4f07-95f0-01f8c2903478", next: 1 });
        } finally { watcher.end(); }
    });
    it("rejects invalid cursors and disconnects", async () => {
        vi.stubEnv("RAYVEN_RECORDING_EVIDENCE_SHADOW", "true");
        const socket = mock<SpaceSocket>({ write: vi.fn() });
        const watcher = new SpacesWatcher("watcher", socket);
        watcher.watchSpace("room");
        const first = watcher.requestShadowBarrier("room");
        const sent = vi.mocked(socket.write).mock.calls.at(-1)?.[0];
        if (sent?.message?.$case !== "recordingEvidenceBarrier") throw new Error("missing_barrier");
        watcher.acceptShadowBarrier("room", sent.message.recordingEvidenceBarrier.barrierId, false);
        await expect(first).rejects.toThrow("membership_shadow_barrier_invalid");
        const second = watcher.requestShadowBarrier("room");
        watcher.end();
        await expect(second).rejects.toThrow("membership_shadow_disconnected");
    });
});
