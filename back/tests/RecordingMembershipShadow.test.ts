import { describe, expect, it } from "vitest";
import { RecordingMembershipShadow } from "../src/Model/RecordingMembershipShadow";
const generation = "f438179d-97b5-4f07-95f0-01f8c2903478";
const cursor = (sequence: number, spaceName = "space", gen = generation) => ({ sequence, spaceName, generation: gen });
describe("RecordingMembershipShadow", () => {
    it("accepts producer cursors independently per space", () => {
        const observer = new RecordingMembershipShadow();
        expect(observer.observe("space", cursor(0))).toBe(true);
        expect(observer.observe("other", cursor(0, "other"))).toBe(true);
        expect(observer.observe("space", cursor(1))).toBe(true);
    });
    it("invalidates the generation when the transport closes", () => {
        const observer = new RecordingMembershipShadow();
        expect(observer.observe("space", cursor(0))).toBe(true);
        observer.close();
        expect(observer.observe("space", cursor(1))).toBe(false);
    });
    it("permanently rejects missing, skipped, replayed, wrong space and new generations", () => {
        for (const bad of [undefined, cursor(2), cursor(0), cursor(1, "other"), cursor(1, "space", "a438179d-97b5-4f07-95f0-01f8c2903478")]) {
            const observer = new RecordingMembershipShadow();
            expect(observer.observe("space", cursor(0))).toBe(true);
            expect(observer.observe("space", bad)).toBe(false);
            expect(observer.observe("space", cursor(1))).toBe(false);
        }
    });
});
