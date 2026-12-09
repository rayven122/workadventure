import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it, vi } from "vitest";
import { transferAutomaticAudio } from "../src/Model/AutomaticAudioTransfer";

const id = "12345678-1234-4123-8123-123456789abc";
const body = Buffer.from("audio bytes");
const checksum = createHash("sha256").update(body).digest("base64");
const artifact = { sourceKey: `quarantine/${id}.mp4`, bytes: body.length, startedAt: 1, endedAt: 2 };
function setup() {
    const head = { checksum };
    const source = { send: vi.fn(async (command: unknown) => {
        if (!(command instanceof GetObjectCommand)) throw new Error("unexpected command");
        return { Body: Readable.from([body]), ContentLength: body.length };
    }) };
    const dest = { send: vi.fn(async (command: unknown) => {
        if (command instanceof PutObjectCommand) {
            expect(command.input.IfNoneMatch).toBe("*");
            expect(command.input.ChecksumSHA256).toBe(checksum);
            const chunks: Buffer[] = [];
            for await (const chunk of command.input.Body as Readable) chunks.push(Buffer.from(chunk));
            expect(Buffer.concat(chunks)).toEqual(body);
            return {};
        }
        if (command instanceof HeadObjectCommand) return { ContentLength: body.length, ChecksumSHA256: head.checksum };
        throw new Error("unexpected command");
    }) };
    return { source, dest, head, options: { source: source as unknown as S3Client, destination: dest as unknown as S3Client,
        sourceBucket: "quarantine", destinationBucket: "private-ledger", recordingId: id, artifact } };
}
describe("private audio transfer", () => {
    it("hashes exact streamed bytes, writes without overwriting and verifies the destination", async () => {
        const f = setup();
        const result = await transferAutomaticAudio(f.options);
        expect(result.sha256).toBe(createHash("sha256").update(body).digest("hex"));
        expect(result.key).toMatch(/^audio\/.*\.m4a$/);
    });
    it("does not upload a source with the wrong size", async () => {
        const f = setup();
        await expect(transferAutomaticAudio({ ...f.options, artifact: { ...artifact, bytes: body.length + 1 } })).rejects.toThrow("audio_source_invalid");
        expect(f.dest.send).not.toHaveBeenCalled();
    });
    it("rejects a foreign object and a non-isolated bucket before reading", async () => {
        const f = setup();
        await expect(transferAutomaticAudio({ ...f.options, artifact: { ...artifact, sourceKey: "other/private.mp4" } })).rejects.toThrow("audio_transfer_config_invalid");
        await expect(transferAutomaticAudio({ ...f.options, destinationBucket: "quarantine" })).rejects.toThrow("audio_transfer_config_invalid");
        expect(f.source.send).not.toHaveBeenCalled();
    });
    it("rejects a destination whose recorded checksum differs", async () => {
        const f = setup();
        f.head.checksum = "different";
        await expect(transferAutomaticAudio(f.options)).rejects.toThrow("audio_destination_checksum_mismatch");
    });
});
