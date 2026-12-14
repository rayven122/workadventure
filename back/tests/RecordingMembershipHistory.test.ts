import { describe, expect, it } from "vitest";
import { RecordingMembershipHistory } from "../src/Model/RecordingMembershipHistory";
const a = { spaceUserId: "a", subject: "user:a", email: "A@example.test" };
const b = { spaceUserId: "b", subject: "user:b", email: "b@example.test" };
const c = { spaceUserId: "c", subject: "user:c", email: "c@example.test" };
describe("RecordingMembershipHistory", () => {
    it("tracks departures and arrivals and clamps intervals to the recording", () => {
        const history = new RecordingMembershipHistory(8, [a, b]);
        history.observe(12, [b, c]);
        history.observe(17, [b]);
        expect(history.finish(10, 20)).toEqual([
            { subject: "user:a", email: "a@example.test", joinedAt: 10, leftAt: 12 },
            { subject: "user:c", email: "c@example.test", joinedAt: 12, leftAt: 17 },
            { subject: "user:b", email: "b@example.test", joinedAt: 10, leftAt: 20 },
        ]);
    });
    it("rejects unknown identities, duplicate subjects, time reversal and explicit invalidation", () => {
        for (const action of [
            (history: RecordingMembershipHistory) => history.observe(11, [{ ...a, email: undefined }]),
            (history: RecordingMembershipHistory) => history.observe(11, [a, { ...a, spaceUserId: "other" }]),
            (history: RecordingMembershipHistory) => history.observe(9, [a]),
            (history: RecordingMembershipHistory) => history.invalidate(),
        ]) {
            const history = new RecordingMembershipHistory(10, [a]);
            try { action(history); } catch { /* failure itself invalidates */ }
            expect(() => history.finish(10, 20)).toThrow("membership_history_unproven");
        }
    });
    it("never emits an interval outside the exact recording", () => {
        const history = new RecordingMembershipHistory(1, [a]);
        history.observe(2, []);
        history.observe(5, [b]);
        expect(history.finish(4, 8)).toEqual([{ subject: "user:b", email: "b@example.test", joinedAt: 5, leftAt: 8 }]);
    });
});
