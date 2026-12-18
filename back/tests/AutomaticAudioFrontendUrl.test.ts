import { describe, expect, it } from "vitest";
import { automaticAudioFrontendUrl } from "../src/Model/AutomaticAudioFrontendUrl";

describe("automatic audio browser endpoint", () => {
    it("accepts an explicit TLS WebSocket URL", () => {
        expect(automaticAudioFrontendUrl("wss://livekit.example.test/rtc")).toBe("wss://livekit.example.test/rtc");
    });
    it("rejects missing, non-TLS or credential-bearing endpoints", () => {
        for (const value of [undefined, "", "http://localhost:7880", "ws://localhost:7880", "wss://u:p@example.test", "wss://example.test/?token=x", "wss://example.test/#token"]) {
            expect(automaticAudioFrontendUrl(value)).toBeUndefined();
        }
    });
});
