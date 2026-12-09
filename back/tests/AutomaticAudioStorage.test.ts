import { describe, expect, it } from "vitest";
import { createAutomaticAudioTransfer } from "../src/Model/AutomaticAudioStorage";

const valid = {
    RAYVEN_AUTO_AUDIO_S3_ENDPOINT: "http://minio.internal:9000", RAYVEN_AUTO_AUDIO_S3_BUCKET: "quarantine",
    RAYVEN_AUTO_AUDIO_S3_ACCESS_KEY: "source", RAYVEN_AUTO_AUDIO_S3_SECRET_KEY: "source-secret", RAYVEN_AUTO_AUDIO_S3_REGION: "us-east-1",
    RAYVEN_AUTO_AUDIO_R2_ENDPOINT: "https://r2.example.test", RAYVEN_AUTO_AUDIO_R2_BUCKET: "ledger-private",
    RAYVEN_AUTO_AUDIO_R2_ACCESS_KEY: "destination", RAYVEN_AUTO_AUDIO_R2_SECRET_KEY: "destination-secret", RAYVEN_AUTO_AUDIO_R2_REGION: "auto",
};
describe("automatic audio storage configuration", () => {
    it("requires isolated, explicit storage credentials", () => {
        expect(createAutomaticAudioTransfer({})).toBeUndefined();
        expect(createAutomaticAudioTransfer({ ...valid, RAYVEN_AUTO_AUDIO_R2_BUCKET: "quarantine" })).toBeUndefined();
        expect(createAutomaticAudioTransfer({ ...valid, RAYVEN_AUTO_AUDIO_R2_ENDPOINT: "http://r2.example.test" })).toBeUndefined();
        expect(createAutomaticAudioTransfer({ ...valid, RAYVEN_AUTO_AUDIO_S3_ENDPOINT: "http://u:p@minio.internal:9000" })).toBeUndefined();
        expect(createAutomaticAudioTransfer(valid)).toBeTypeOf("function");
    });
});
