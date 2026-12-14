import { describe, expect, it } from "vitest";
import { RecordingMembershipContinuity } from "../src/Model/RecordingMembershipContinuity";

const sources = [{ source: "pusher-a", generation: "generation-a", next: 10 }, { source: "pusher-b", generation: "generation-b", next: 0 }];

describe("RecordingMembershipContinuity", () => {
    it("requires consecutive producer events and a barrier from every source", () => {
        const evidence = new RecordingMembershipContinuity(sources);
        evidence.accept("pusher-a", "generation-a", 10, "event");
        evidence.accept("pusher-b", "generation-b", 0, "event");
        evidence.accept("pusher-a", "generation-a", 11, "barrier");
        evidence.accept("pusher-b", "generation-b", 1, "barrier");
        expect(() => evidence.seal()).not.toThrow();
    });
    it.each([9, 11])("permanently rejects a duplicate or missing sequence (%s)", (number) => {
        const evidence = new RecordingMembershipContinuity(sources);
        expect(() => evidence.accept("pusher-a", "generation-a", number, "event")).toThrow();
        expect(() => evidence.seal()).toThrow();
    });
    it("rejects reconnects, unknown sources and missing barriers", () => {
        for (const action of [
            (e: RecordingMembershipContinuity) => e.accept("pusher-a", "new-generation", 10, "event"),
            (e: RecordingMembershipContinuity) => e.accept("unknown", "generation-a", 10, "event"),
            (e: RecordingMembershipContinuity) => e.seal(),
        ]) {
            const evidence = new RecordingMembershipContinuity(sources);
            expect(() => action(evidence)).toThrow();
            expect(() => evidence.seal()).toThrow();
        }
    });
    it("does not allow events after a barrier or disconnection", () => {
        const evidence = new RecordingMembershipContinuity(sources);
        evidence.accept("pusher-a", "generation-a", 10, "barrier");
        expect(() => evidence.accept("pusher-a", "generation-a", 11, "event")).toThrow();
        const disconnected = new RecordingMembershipContinuity(sources);
        disconnected.invalidate();
        expect(() => disconnected.accept("pusher-a", "generation-a", 10, "barrier")).toThrow();
    });
});
