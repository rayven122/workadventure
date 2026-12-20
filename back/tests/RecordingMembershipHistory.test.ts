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
            try {
                action(history);
            } catch {
                /* failure itself invalidates */
            }
            expect(() => history.finish(10, 20)).toThrow("membership_history_unproven");
        }
    });
    it("never emits an interval outside the exact recording", () => {
        const history = new RecordingMembershipHistory(1, [a]);
        history.observe(2, []);
        history.observe(5, [b]);
        expect(history.finish(4, 8)).toEqual([{ subject: "user:b", email: "b@example.test", joinedAt: 5, leftAt: 8 }]);
    });
    it("OPS-547: records changes until the Egress stop is confirmed, then nothing", () => {
        const history = new RecordingMembershipHistory(10, [a, b]);
        history.observe(14, [b]); // the stop is requested here
        history.observe(15, [b, c]); // still before the confirmed stop: recorded
        history.seal(); // the Egress stop is confirmed
        history.observe(30, []); // later departures are outside the file
        history.observe(31, [{ ...a, email: undefined }]);
        expect(history.finish(10, 20)).toEqual([
            { subject: "user:a", email: "a@example.test", joinedAt: 10, leftAt: 14 },
            { subject: "user:b", email: "b@example.test", joinedAt: 10, leftAt: 20 },
            { subject: "user:c", email: "c@example.test", joinedAt: 15, leftAt: 20 },
        ]);
    });
    it("OPS-547: still rejects a change observed after the file ended but before the confirmed stop", () => {
        const history = new RecordingMembershipHistory(10, [a, b]);
        history.observe(14, [b]);
        history.observe(21, []); // arrived after the file's end (20)
        history.seal();
        expect(() => history.finish(10, 20)).toThrow("membership_history_unproven");
    });
    it("OPS-547: an invalid notification while stopping keeps the history unproven after the seal", () => {
        const history = new RecordingMembershipHistory(10, [a, b]);
        history.observe(14, [b]);
        expect(() => history.observe(15, [b, { ...c, email: undefined }])).toThrow("membership_history_unproven");
        history.seal();
        history.observe(16, [b]);
        expect(() => history.finish(10, 20)).toThrow("membership_history_unproven");
    });
    it("OPS-547: a notification arriving out of order while stopping stays unproven", () => {
        const history = new RecordingMembershipHistory(10, [a, b]);
        history.observe(15, [b]);
        expect(() => history.observe(14, [])).toThrow("membership_history_unproven");
        history.seal();
        expect(() => history.finish(10, 20)).toThrow("membership_history_unproven");
    });
});
