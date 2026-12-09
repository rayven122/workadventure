import { describe, expect, it } from "vitest";
import { RecordingConsentGate } from "../src/Model/RecordingConsentGate";
import { recordingAvailable } from "../src/Model/RecordingAvailability";

describe("RecordingConsentGate", () => {
    it("disables native recording while RAYVEN requires consent enforcement", () => {
        expect(recordingAvailable("true")).toBe(false);
        expect(recordingAvailable(undefined)).toBe(true);
    });
    it("starts only after every current participant agrees", () => {
        const gate = new RecordingConsentGate();
        gate.beforeJoin("a");
        gate.beforeJoin("b");
        gate.approve("a");
        expect(() => gate.requestStart("a")).toThrow();
        expect(() => gate.approve("outsider")).toThrow();
        gate.approve("b");
        expect(gate.confirmStarted(gate.requestStart("a"))).toBe(true);
    });

    it("holds a newcomer out until recording is confirmed stopped", () => {
        const gate = new RecordingConsentGate();
        gate.beforeJoin("a");
        gate.approve("a");
        expect(gate.confirmStarted(gate.requestStart("a"))).toBe(true);
        expect(gate.beforeJoin("b")).toBe("stop-first");
        expect(gate.beforeJoin("b")).toBe("stop-first");
        gate.confirmStopped();
        expect(gate.beforeJoin("b")).toBe("allow");
        expect(() => gate.requestStart("a")).toThrow();
    });

    it("quarantines a start completed after membership changes", () => {
        const gate = new RecordingConsentGate();
        gate.beforeJoin("a");
        gate.approve("a");
        const revision = gate.requestStart("a");
        expect(gate.beforeJoin("b")).toBe("stop-first");
        expect(gate.confirmStarted(revision)).toBe(false);
        expect(gate.getPhase()).toBe("quarantined");
        expect(() => gate.confirmStopped()).toThrow();
    });

    it("fails closed when stop fails and invalidates consent on withdrawal", () => {
        const gate = new RecordingConsentGate();
        gate.beforeJoin("a");
        gate.approve("a");
        gate.withdraw("a");
        expect(() => gate.requestStart("a")).toThrow();
        gate.approve("a");
        expect(gate.confirmStarted(gate.requestStart("a"))).toBe(true);
        gate.withdraw("a");
        gate.stopFailed();
        expect(gate.beforeJoin("b")).toBe("stop-first");
        expect(gate.getPhase()).toBe("quarantined");
    });
});
