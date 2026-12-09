import { describe, expect, it } from "vitest";
import { RecordingConsentChallenge } from "../src/Model/RecordingConsentChallenge";

describe("RecordingConsentChallenge", () => {
    it("requires every authenticated participant, rejects outsiders and duplicate approvals", () => {
        const request = new RecordingConsentChallenge();
        const challenge = request.begin(["a", "b"], 1_000, 1_000);
        request.approve(challenge.id, "a", 1_001);
        request.approve(challenge.id, "a", 1_002);
        expect(request.isComplete(challenge.id, 1_003)).toBe(false);
        expect(() => request.approve(challenge.id, "c", 1_003)).toThrow();
        request.approve(challenge.id, "b", 1_004);
        expect(request.isComplete(challenge.id, 1_005)).toBe(true);
    });
    it("rejects expired, replaced and invalidated challenges", () => {
        const request = new RecordingConsentChallenge();
        const first = request.begin(["a"], 1_000, 100);
        expect(() => request.approve(first.id, "a", 1_100)).toThrow();
        const second = request.begin(["a"], 1_100, 100);
        expect(() => request.approve(first.id, "a", 1_101)).toThrow();
        request.invalidate();
        expect(() => request.approve(second.id, "a", 1_101)).toThrow();
    });
    it("invalidates consent if any participant changes", () => {
        const request = new RecordingConsentChallenge();
        const challenge = request.begin(["a", "b"], 1_000, 1_000);
        request.approve(challenge.id, "a", 1_001);
        expect(() => request.checkMembership(["a", "c"])).toThrow();
        expect(() => request.approve(challenge.id, "b", 1_002)).toThrow();
    });
    it("rejects missing, duplicate, or invalid participants and deadlines", () => {
        const request = new RecordingConsentChallenge();
        expect(() => request.begin([], 0, 100)).toThrow();
        expect(() => request.begin(["a", "a"], 0, 100)).toThrow();
        expect(() => request.begin([""], 0, 100)).toThrow();
        expect(() => request.begin(["a"], 0, 0)).toThrow();
        expect(() => request.begin(["a"], Number.MAX_SAFE_INTEGER, 1)).toThrow();
    });
});
