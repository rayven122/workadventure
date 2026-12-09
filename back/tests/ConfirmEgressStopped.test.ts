import { EgressStatus } from "livekit-server-sdk";
import { describe, expect, it } from "vitest";
import { confirmEgressStopped } from "../src/Model/Services/ConfirmEgressStopped";

describe("confirmEgressStopped", () => {
    it("accepts only the matching egress and room in a terminal state", async () => {
        const item = { egressId: "one", roomName: "room", status: EgressStatus.EGRESS_COMPLETE };
        expect(await confirmEgressStopped("one", "room", async () => [item])).toBe(true);
        expect(await confirmEgressStopped("one", "room", async () => [{ ...item, status: EgressStatus.EGRESS_ACTIVE }])).toBe(false);
        expect(await confirmEgressStopped("one", "room", async () => [{ ...item, roomName: "other" }])).toBe(false);
        expect(await confirmEgressStopped("one", "room", async () => [])).toBe(false);
        expect(await confirmEgressStopped("one", "room", async () => [item, item])).toBe(false);
    });

    it("does not treat API failure as a confirmed stop", async () => {
        await expect(confirmEgressStopped("one", "room", async () => { throw new Error("network"); })).rejects.toThrow();
    });
});
