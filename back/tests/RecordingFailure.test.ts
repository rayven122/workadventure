import { describe, expect, it } from "vitest";
import { recordingFailureCode } from "../src/Model/RecordingFailure";

describe("録音失敗の安全な分類", () => {
    it("既知の失敗だけを符号で返す", () => {
        expect(recordingFailureCode(new Error("audio_journal_participants_invalid"))).toBe(
            "audio_journal_participants_invalid",
        );
        expect(recordingFailureCode(new Error("audio_journal_participants_email_invalid"))).toBe(
            "audio_journal_participants_email_invalid",
        );
        expect(recordingFailureCode(new Error("audio_journal_request_failed"))).toBe("audio_journal_request_failed");
        expect(recordingFailureCode(new Error("audio_egress_start_failed"))).toBe("audio_egress_start_failed");
        expect(recordingFailureCode(new Error("audio_egress_unavailable"))).toBe("audio_egress_unavailable");
        expect(
            recordingFailureCode(
                new Error("Failed to start recording", { cause: new Error("audio_egress_start_failed") }),
            ),
        ).toBe("audio_egress_start_failed");
    });

    it("秘密や参加者を含み得る未知の例外を出さない", () => {
        expect(recordingFailureCode(new Error("audio_journal_request_failed secret@example.test"))).toBe("unknown");
        expect(recordingFailureCode(new Error("outer", { cause: new Error("secret@example.test") }))).toBe("unknown");
        expect(recordingFailureCode({ message: "audio_journal_request_failed" })).toBe("unknown");
        expect(recordingFailureCode(null)).toBe("unknown");
    });
});
