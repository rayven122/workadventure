import { createHash } from "node:crypto";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it, vi } from "vitest";
import { encodeAutomaticAudio, transferAutomaticAudio } from "../src/Model/AutomaticAudioTransfer";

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
    // OPS-289: the destination is resolved per object (short-lived, per-recording credentials).
    const kinds: string[] = [];
    const destination = vi.fn(async (kind: "audio" | "video" | "screen") => {
        kinds.push(kind);
        return { client: dest as unknown as S3Client, bucket: "private-ledger" };
    });
    return { source, dest, head, kinds, options: { source: source as unknown as S3Client, destination,
        sourceBucket: "quarantine", recordingId: id, artifact, encode: copyFile } };
}
describe("private audio transfer", () => {
    it.skipIf(spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status !== 0 || spawnSync("ffprobe", ["-version"], { stdio: "ignore" }).status !== 0)("converts synthetic PCM to playable AAC", async () => {
        const directory = await mkdtemp(join(tmpdir(), "wa-encode-test-"));
        const input = join(directory, "input.mp4");
        const output = join(directory, "output.m4a");
        try {
            const generated = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "pcm_s16le", input], { stdio: "ignore" });
            expect(generated.status).toBe(0);
            await encodeAutomaticAudio(input, output);
            const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_name", "-of", "default=noprint_wrappers=1:nokey=1", output], { encoding: "utf8" });
            expect(probe.status).toBe(0);
            expect(probe.stdout.trim()).toBe("aac");
        } finally { await rm(directory, { recursive: true, force: true }); }
    });
    it("hashes exact streamed bytes, writes without overwriting and verifies the destination", async () => {
        const f = setup();
        const result = await transferAutomaticAudio(f.options);
        expect(result.sha256).toBe(createHash("sha256").update(body).digest("hex"));
        expect(result.key).toMatch(/^audio\/.*\.m4a$/);
        expect(result.bytes).toBe(body.length);
    });
    it("checksums and records the converted bytes rather than the source", async () => {
        const f = setup();
        const converted = Buffer.from("converted aac bytes different from input");
        const expected = createHash("sha256").update(converted).digest("base64");
        f.dest.send.mockImplementation(async (command: unknown) => {
            if (command instanceof PutObjectCommand) {
                expect(command.input.ContentLength).toBe(converted.length);
                expect(command.input.ChecksumSHA256).toBe(expected);
                const chunks: Buffer[] = [];
                for await (const chunk of command.input.Body as Readable) chunks.push(Buffer.from(chunk));
                expect(Buffer.concat(chunks)).toEqual(converted);
                return {};
            }
            if (command instanceof HeadObjectCommand) return { ContentLength: converted.length, ChecksumSHA256: expected };
            throw new Error("unexpected command");
        });
        const result = await transferAutomaticAudio({ ...f.options, encode: async (_input, output) => { await writeFile(output, converted); } });
        expect(result.bytes).toBe(converted.length);
        expect(result.sha256).toBe(createHash("sha256").update(converted).digest("hex"));
    });
    it("copies the untouched source MP4 to the private video key with its checksum (OPS-275)", async () => {
        const f = setup();
        const keys: string[] = [];
        f.dest.send.mockImplementation(async (command: unknown) => {
            if (command instanceof PutObjectCommand) {
                keys.push(String(command.input.Key));
                expect(command.input.IfNoneMatch).toBe("*");
                expect(command.input.ChecksumSHA256).toBe(checksum);
                return {};
            }
            if (command instanceof HeadObjectCommand) return { ContentLength: body.length, ChecksumSHA256: checksum };
            throw new Error("unexpected command");
        });
        const result = await transferAutomaticAudio({ ...f.options, video: true });
        expect(keys[0]).toMatch(/^audio\/.*\.m4a$/);
        expect(keys[1]).toBe(result.video?.key);
        expect(result.video).toEqual({ sha256: createHash("sha256").update(body).digest("hex"), key: expect.stringMatching(/^video\/[0-9a-f-]{36}\.mp4$/), bytes: body.length });
        expect(result.video?.key.slice(6)).toBe(result.key.slice(6, -4) + ".mp4");
    });
    it("copies the separate screen share to its own private key, only with the camera video (OPS-275)", async () => {
        const f = setup();
        const keys: string[] = [];
        const read: string[] = [];
        f.source.send.mockImplementation(async (command: unknown) => {
            if (!(command instanceof GetObjectCommand)) throw new Error("unexpected command");
            read.push(String(command.input.Key));
            return { Body: Readable.from([body]), ContentLength: body.length };
        });
        f.dest.send.mockImplementation(async (command: unknown) => {
            if (command instanceof PutObjectCommand) {
                keys.push(String(command.input.Key));
                return {};
            }
            if (command instanceof HeadObjectCommand) return { ContentLength: body.length, ChecksumSHA256: checksum };
            throw new Error("unexpected command");
        });
        const screen = { ...artifact, sourceKey: `quarantine/${id}-screen.mp4` };
        const result = await transferAutomaticAudio({ ...f.options, video: true, screen });
        expect(read).toEqual([`quarantine/${id}.mp4`, `quarantine/${id}-screen.mp4`]);
        expect(keys).toHaveLength(3);
        expect(result.screen).toEqual({ sha256: createHash("sha256").update(body).digest("hex"), key: expect.stringMatching(/^screen\/[0-9a-f-]{36}\.mp4$/), bytes: body.length });
        expect(result.screen?.key.slice(7)).toBe(result.video?.key.slice(6));
        expect(f.kinds).toEqual(["audio", "video", "screen"]);
        await expect(transferAutomaticAudio({ ...setup().options, screen })).rejects.toThrow("audio_transfer_config_invalid");
        await expect(transferAutomaticAudio({ ...setup().options, video: true, screen: artifact })).rejects.toThrow("audio_transfer_config_invalid");
    });
    it("never copies a video from an audio-only m4a source (OPS-275)", async () => {
        const f = setup();
        const m4a = { ...artifact, sourceKey: `quarantine/${id}.m4a` };
        await expect(transferAutomaticAudio({ ...f.options, artifact: m4a, video: true })).rejects.toThrow("video_source_invalid");
    });
    it("does not publish when conversion fails", async () => {
        const f = setup();
        await expect(transferAutomaticAudio({ ...f.options, encode: async () => { throw new Error("encode_failed"); } })).rejects.toThrow("encode_failed");
        expect(f.dest.send).not.toHaveBeenCalled();
    });
    it("does not upload a source with the wrong size", async () => {
        const f = setup();
        await expect(transferAutomaticAudio({ ...f.options, artifact: { ...artifact, bytes: body.length + 1 } })).rejects.toThrow("audio_source_invalid");
        expect(f.dest.send).not.toHaveBeenCalled();
    });
    it("rejects a foreign object before reading", async () => {
        const f = setup();
        await expect(transferAutomaticAudio({ ...f.options, artifact: { ...artifact, sourceKey: "other/private.mp4" } })).rejects.toThrow("audio_transfer_config_invalid");
        expect(f.source.send).not.toHaveBeenCalled();
        expect(f.options.destination).not.toHaveBeenCalled();
    });
    it("rejects a destination whose recorded checksum differs", async () => {
        const f = setup();
        f.head.checksum = "different";
        await expect(transferAutomaticAudio(f.options)).rejects.toThrow("media_destination_checksum_mismatch");
    });
});
