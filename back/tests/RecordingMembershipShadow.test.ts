import { describe, expect, it } from "vitest";
import { RecordingMembershipShadow } from "../src/Model/RecordingMembershipShadow";
// Producer generations increase strictly on one connection (OPS-547).
const generation = "000000000000000000000001-f8c2903478a";
const newer = "000000000000000000000002-a438179d97b";
const newest = "000000000000000000000003-0b2c4d6e8f1";
const cursor = (sequence: number, spaceName = "space", gen = generation) => ({ sequence, spaceName, generation: gen });
describe("RecordingMembershipShadow", () => {
    it("accepts producer cursors independently per space", () => {
        const observer = new RecordingMembershipShadow();
        expect(observer.observe("space", cursor(0))).toBe(true);
        expect(observer.observe("other", cursor(0, "other", newer))).toBe(true);
        expect(observer.observe("space", cursor(1))).toBe(true);
        expect(observer.observe("other", cursor(1, "other", newer))).toBe(true);
    });
    it("invalidates the generation when the transport closes", () => {
        const observer = new RecordingMembershipShadow();
        expect(observer.observe("space", cursor(0))).toBe(true);
        observer.close();
        expect(observer.observe("space", cursor(1))).toBe(false);
    });
    it("permanently rejects missing, skipped, replayed, wrong space and new generations", () => {
        for (const bad of [undefined, cursor(2), cursor(0), cursor(1, "other"), cursor(1, "space", newer)]) {
            const observer = new RecordingMembershipShadow();
            expect(observer.observe("space", cursor(0))).toBe(true);
            expect(observer.observe("space", bad)).toBe(false);
            expect(observer.observe("space", cursor(1))).toBe(false);
            expect(observer.retire("space")).toBeUndefined();
        }
    });
    it("OPS-547: an in-order leave ends the generation and re-entry starts a newer one", () => {
        const observer = new RecordingMembershipShadow();
        expect(observer.observe("space", cursor(0))).toBe(true);
        expect(observer.observe("space", cursor(1))).toBe(true);
        expect(observer.retire("space")).toEqual({ generation, next: 2 });
        expect(observer.snapshot("space")).toBeUndefined();
        expect(observer.observe("space", cursor(0, "space", newer))).toBe(true);
        expect(observer.snapshot("space")).toEqual({ generation: newer, next: 1 });
    });
    it("OPS-547: never restarts a space with an old or reused generation", () => {
        for (const stale of [generation, newer]) {
            const observer = new RecordingMembershipShadow();
            expect(observer.observe("space", cursor(0, "space", newer))).toBe(true);
            expect(observer.retire("space")).toEqual({ generation: newer, next: 1 });
            // the retired generation itself, or an older one, cannot start the space again
            expect(observer.observe("space", cursor(0, "space", stale))).toBe(false);
            expect(observer.observe("space", cursor(0, "space", newest))).toBe(false);
            expect(observer.retire("space")).toBeUndefined();
        }
        // a generation already used by another space on this connection is not newer either
        const observer = new RecordingMembershipShadow();
        expect(observer.observe("space", cursor(0, "space", newer))).toBe(true);
        expect(observer.observe("other", cursor(0, "other", newer))).toBe(false);
        expect(observer.observe("third", cursor(0, "third", generation))).toBe(false);
        expect(observer.observe("fourth", cursor(0, "fourth", newest))).toBe(true);
    });
    it("OPS-547: a malformed generation cannot block newer ones", () => {
        const observer = new RecordingMembershipShadow();
        expect(observer.observe("bad", cursor(0, "bad", "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"))).toBe(false);
        expect(observer.observe("space", cursor(0))).toBe(true);
    });
    it("OPS-547: an invalid space is never retired, so re-entry stays unproven until reconnect", () => {
        const observer = new RecordingMembershipShadow();
        expect(observer.observe("space", cursor(0))).toBe(true);
        observer.invalidate("space");
        expect(observer.retire("space")).toBeUndefined();
        expect(observer.observe("space", cursor(0, "space", newer))).toBe(false);
    });
    it("OPS-547: judges a space's start by the arrival order, not the processing order", () => {
        const observer = new RecordingMembershipShadow();
        const afterJoinA = observer.admit(cursor(0, "A", newer));
        const afterJoinB = observer.admit(cursor(0, "B", newest));
        const afterReplay = observer.admit(cursor(0, "C", generation));
        // B is processed first; A (arrived before B) still starts, the old replay does not
        expect(observer.observe("B", cursor(0, "B", newest), afterJoinB)).toBe(true);
        expect(observer.observe("A", cursor(0, "A", newer), afterJoinA)).toBe(true);
        expect(observer.observe("C", cursor(0, "C", generation), afterReplay)).toBe(false);
        // a malformed generation does not move the arrival order
        expect(observer.admit(cursor(0, "D", "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"))).toBe(newest);
        expect(observer.admit(undefined)).toBe(newest);
    });
});
