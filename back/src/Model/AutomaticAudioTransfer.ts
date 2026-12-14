import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { audioTargetKey, mediaTargetKey, type FinalAudioArtifact } from "./AutomaticAudioArtifact";

/** Transfers an already-isolated MP4 without re-encoding, using immutable R2 writes. */
export async function transferAutomaticVideo(options: {
    source: S3Client; sourceBucket: string; destination: S3Client; destinationBucket: string;
    recordingId: string; sourceKey: string; bytes: number; kind: "video" | "screen";
}): Promise<{ sha256: string; key: string; bytes: number }> {
    const { source, destination, sourceBucket, destinationBucket, recordingId, sourceKey, bytes, kind } = options;
    if (!sourceBucket || !destinationBucket || sourceBucket === destinationBucket || !sourceKey.startsWith("quarantine/") || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 2 * 1024 ** 3)
        throw new Error("video_transfer_config_invalid");
    const input = await source.send(new GetObjectCommand({ Bucket: sourceBucket, Key: sourceKey }));
    if (!(input.Body instanceof Readable) || (input.ContentLength !== undefined && input.ContentLength !== bytes)) throw new Error("video_source_invalid");
    const chunks: Buffer[] = []; let received = 0;
    for await (const chunk of input.Body) { const value = Buffer.from(chunk); received += value.length; if (received > bytes) throw new Error("video_source_size_mismatch"); chunks.push(value); }
    if (received !== bytes) throw new Error("video_source_size_mismatch");
    const body = Buffer.concat(chunks); const sha = createHash("sha256").update(body).digest(); const checksum = sha.toString("base64"); const key = mediaTargetKey(recordingId, kind);
    try { await destination.send(new PutObjectCommand({ Bucket: destinationBucket, Key: key, Body: body, ContentLength: bytes, ContentType: "video/mp4", ChecksumSHA256: checksum, IfNoneMatch: "*" })); }
    catch (error) { const head = await destination.send(new HeadObjectCommand({ Bucket: destinationBucket, Key: key, ChecksumMode: "ENABLED" })); if (head.ContentLength !== bytes || head.ChecksumSHA256 !== checksum) throw error; }
    const head = await destination.send(new HeadObjectCommand({ Bucket: destinationBucket, Key: key, ChecksumMode: "ENABLED" }));
    if (head.ContentLength !== bytes || head.ChecksumSHA256 !== checksum) throw new Error("video_destination_checksum_mismatch");
    return { sha256: sha.toString("hex"), key, bytes };
}

/** Encode in a private temporary directory; never log file names or audio data. */
export function encodeAutomaticAudio(input: string, output: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(
            "ffmpeg",
            ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-vn", "-c:a", "aac", "-b:a", "96k", output],
            { stdio: "ignore", signal: AbortSignal.timeout(30 * 60 * 1000) },
        );
        child.once("error", () => reject(new Error("audio_encode_failed")));
        child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("audio_encode_failed"))));
    });
}

/** Convert completed quarantine bytes to AAC in the private ledger bucket. This does not
 * attest membership, issue receipts, or grant access to the output. */
export async function transferAutomaticAudio(options: {
    source: S3Client;
    sourceBucket: string;
    destination: S3Client;
    destinationBucket: string;
    recordingId: string;
    artifact: FinalAudioArtifact;
    encode?: (input: string, output: string) => Promise<void>;
}): Promise<{ sha256: string; key: string; bytes: number }> {
    const { source, destination, sourceBucket, destinationBucket, recordingId, artifact } = options;
    if (
        !sourceBucket ||
        !destinationBucket ||
        sourceBucket === destinationBucket ||
        !Number.isSafeInteger(artifact.bytes) ||
        artifact.bytes <= 0 ||
        artifact.bytes > 2 * 1024 ** 3 ||
        ![`quarantine/${recordingId}.mp4`, `quarantine/${recordingId}.m4a`].includes(artifact.sourceKey)
    ) {
        throw new Error("audio_transfer_config_invalid");
    }
    const key = audioTargetKey(recordingId);
    const directory = await mkdtemp(join(tmpdir(), "workadventure-audio-"));
    const path = join(directory, "source.mp4");
    const encodedPath = join(directory, "audio.m4a");
    try {
        const input = await source.send(new GetObjectCommand({ Bucket: sourceBucket, Key: artifact.sourceKey }));
        if (
            !(input.Body instanceof Readable) ||
            (input.ContentLength !== undefined && input.ContentLength !== artifact.bytes)
        )
            throw new Error("audio_source_invalid");
        let bytes = 0;
        const meter = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
                bytes += chunk.length;
                if (bytes > artifact.bytes) return callback(new Error("audio_source_size_mismatch"));
                callback(null, chunk);
            },
        });
        await pipeline(input.Body, meter, createWriteStream(path, { flags: "wx", mode: 0o600 }));
        if (bytes !== artifact.bytes) throw new Error("audio_source_size_mismatch");
        await (options.encode ?? encodeAutomaticAudio)(path, encodedPath);
        const encodedBytes = (await stat(encodedPath)).size;
        if (!Number.isSafeInteger(encodedBytes) || encodedBytes <= 0 || encodedBytes > 2 * 1024 ** 3)
            throw new Error("audio_encoded_size_invalid");
        const digest = createHash("sha256");
        for await (const chunk of createReadStream(encodedPath)) digest.update(chunk as Buffer);
        const sha = digest.digest();
        const checksum = sha.toString("base64");
        try {
            await destination.send(
                new PutObjectCommand({
                    Bucket: destinationBucket,
                    Key: key,
                    Body: createReadStream(encodedPath),
                    ContentLength: encodedBytes,
                    ContentType: "audio/mp4",
                    ChecksumSHA256: checksum,
                    IfNoneMatch: "*",
                }),
            );
        } catch (error) {
            // A retry may see a previously uploaded immutable object. Never
            // overwrite it; accept only the exact full-object checksum.
            const head = await destination.send(
                new HeadObjectCommand({ Bucket: destinationBucket, Key: key, ChecksumMode: "ENABLED" }),
            );
            if (head.ContentLength !== encodedBytes || head.ChecksumSHA256 !== checksum) throw error;
        }
        const head = await destination.send(
            new HeadObjectCommand({ Bucket: destinationBucket, Key: key, ChecksumMode: "ENABLED" }),
        );
        if (head.ContentLength !== encodedBytes || head.ChecksumSHA256 !== checksum)
            throw new Error("audio_destination_checksum_mismatch");
        return { sha256: sha.toString("hex"), key, bytes: encodedBytes };
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}
