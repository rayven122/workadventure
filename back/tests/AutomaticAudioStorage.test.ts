import { describe, expect, it, vi } from "vitest";
import { createAutomaticAudioTransfer, createUploadDestination } from "../src/Model/AutomaticAudioStorage";
import type { UploadCredentials } from "../src/Model/AutomaticAudioLifecycle";

const valid = {
    RAYVEN_AUTO_AUDIO_S3_ENDPOINT: "http://minio.internal:9000", RAYVEN_AUTO_AUDIO_S3_BUCKET: "quarantine",
    RAYVEN_AUTO_AUDIO_S3_ACCESS_KEY: "source", RAYVEN_AUTO_AUDIO_S3_SECRET_KEY: "source-secret", RAYVEN_AUTO_AUDIO_S3_REGION: "us-east-1",
    RAYVEN_AUTO_AUDIO_R2_ENDPOINT: "https://r2.example.test", RAYVEN_AUTO_AUDIO_R2_BUCKET: "ledger-private",
    RAYVEN_AUTO_AUDIO_R2_REGION: "auto",
};
const target = { bucket: "ledger-private", endpoint: "https://r2.example.test/", region: "auto" };
function credentials(overrides: Partial<UploadCredentials> = {}): UploadCredentials {
    return {
        accessKeyId: "temporary", secretAccessKey: "temporary-secret", sessionToken: "session", expiresAt: 10_000,
        bucket: "ledger-private", endpoint: "https://r2.example.test", region: "auto",
        keys: { audio: "audio/a.m4a", video: "video/a.mp4" }, ...overrides,
    };
}
describe("automatic audio storage configuration", () => {
    it("requires isolated, explicit storage settings and no static R2 key (OPS-289)", () => {
        expect(createAutomaticAudioTransfer({})).toBeUndefined();
        expect(createAutomaticAudioTransfer({ ...valid, RAYVEN_AUTO_AUDIO_R2_BUCKET: "quarantine" })).toBeUndefined();
        expect(createAutomaticAudioTransfer({ ...valid, RAYVEN_AUTO_AUDIO_R2_ENDPOINT: "http://r2.example.test" })).toBeUndefined();
        expect(createAutomaticAudioTransfer({ ...valid, RAYVEN_AUTO_AUDIO_S3_ENDPOINT: "http://u:p@minio.internal:9000" })).toBeUndefined();
        expect(createAutomaticAudioTransfer(valid)).toBeTypeOf("function");
    });
});
describe("ledger-issued upload credentials (OPS-289)", () => {
    it("issues once and reuses the client for each covered object", async () => {
        const issue = vi.fn(async () => credentials());
        const destination = createUploadDestination(issue, ["audio", "video"], target, () => 1_000);
        const first = await destination("audio");
        const second = await destination("video");
        expect(issue).toHaveBeenCalledTimes(1);
        expect(issue).toHaveBeenCalledWith(["audio", "video"]);
        expect(first.bucket).toBe("ledger-private");
        expect(second.client).toBe(first.client);
    });
    it("refreshes credentials that expire within ten minutes", async () => {
        let at = 1_000;
        const issue = vi.fn(async () => credentials({ expiresAt: at + 3_600 }));
        const destination = createUploadDestination(issue, ["audio", "video"], target, () => at);
        await destination("audio");
        at += 3_100;
        await destination("video");
        expect(issue).toHaveBeenCalledTimes(2);
    });
    it("refuses credentials for another bucket or endpoint, nearly expired ones and uncovered objects", async () => {
        for (const bad of [credentials({ bucket: "rayven-meetings-other" }), credentials({ endpoint: "https://evil.example.test" }), credentials({ expiresAt: 1_100 })]) {
            const destination = createUploadDestination(async () => bad, ["audio"], target, () => 1_000);
            await expect(destination("audio")).rejects.toThrow("audio_upload_credentials_mismatch");
        }
        const destination = createUploadDestination(async () => credentials(), ["audio", "video"], target, () => 1_000);
        await expect(destination("screen")).rejects.toThrow("audio_upload_credentials_mismatch");
    });
});
