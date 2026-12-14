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

export type TransferredMedia = { sha256: string; key: string; bytes: number };
/** OPS-289: the private bucket and a client allowed to write only this recording's `kind` object. */
export type Destination = (kind: "audio" | "video" | "screen") => Promise<{ client: S3Client; bucket: string }>;
export type TransferredAutomaticMedia = TransferredMedia & { video?: TransferredMedia; screen?: TransferredMedia };

async function sha256Of(path: string): Promise<Buffer> {
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(path)) digest.update(chunk as Buffer);
    return digest.digest();
}

/** Upload once with IfNoneMatch and accept a retry only when the stored full-object checksum matches. */
async function putImmutable(
    resolve: Destination,
    kind: "audio" | "video" | "screen",
    key: string,
    path: string,
    bytes: number,
    contentType: string,
): Promise<TransferredMedia> {
    const sha = await sha256Of(path);
    const checksum = sha.toString("base64");
    // OPS-289: resolved per object, so short-lived credentials are fresh for each upload.
    const { client: destination, bucket } = await resolve(kind);
    try {
        await destination.send(
            new PutObjectCommand({
                Bucket: bucket,
                Key: key,
                Body: createReadStream(path),
                ContentLength: bytes,
                ContentType: contentType,
                ChecksumSHA256: checksum,
                IfNoneMatch: "*",
            }),
        );
    } catch (error) {
        // A retry may see a previously uploaded immutable object. Never
        // overwrite it; accept only the exact full-object checksum.
        const head = await destination.send(
            new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: "ENABLED" }),
        );
        if (head.ContentLength !== bytes || head.ChecksumSHA256 !== checksum) throw error;
    }
    const head = await destination.send(new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: "ENABLED" }));
    if (head.ContentLength !== bytes || head.ChecksumSHA256 !== checksum)
        throw new Error("media_destination_checksum_mismatch");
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

/** Stream one completed quarantine object to a private temporary file, checking its exact size. */
async function download(source: S3Client, bucket: string, artifact: FinalAudioArtifact, path: string): Promise<number> {
    const input = await source.send(new GetObjectCommand({ Bucket: bucket, Key: artifact.sourceKey }));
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
    return bytes;
}

/** Convert completed quarantine bytes to AAC in the private ledger bucket. This does not
 * attest membership, issue receipts, or grant access to the output. */
export async function transferAutomaticAudio(options: {
    source: S3Client;
    sourceBucket: string;
    destination: Destination;
    recordingId: string;
    artifact: FinalAudioArtifact;
    encode?: (input: string, output: string) => Promise<void>;
    /** OPS-275: also copy the source MP4 as the private video object. */
    video?: boolean;
    /** OPS-275: the separate screen-share MP4, copied only with a video recording. */
    screen?: FinalAudioArtifact;
}): Promise<TransferredAutomaticMedia> {
    const { source, destination, sourceBucket, recordingId, artifact } = options;
    if (
        !sourceBucket ||
        !Number.isSafeInteger(artifact.bytes) ||
        artifact.bytes <= 0 ||
        // A single R2 PUT is limited to 5 GiB; a longer video stays in quarantine.
        artifact.bytes > (options.video ? 4.5 : 2) * 1024 ** 3 ||
        ![`quarantine/${recordingId}.mp4`, `quarantine/${recordingId}.m4a`].includes(artifact.sourceKey) ||
        (options.screen &&
            (!options.video ||
                options.screen.sourceKey !== `quarantine/${recordingId}-screen.mp4` ||
                !Number.isSafeInteger(options.screen.bytes) ||
                options.screen.bytes <= 0 ||
                options.screen.bytes > 4.5 * 1024 ** 3))
    ) {
        throw new Error("audio_transfer_config_invalid");
    }
    const key = audioTargetKey(recordingId);
    const directory = await mkdtemp(join(tmpdir(), "workadventure-audio-"));
    const path = join(directory, "source.mp4");
    const encodedPath = join(directory, "audio.m4a");
    try {
        const bytes = await download(source, sourceBucket, artifact, path);
        await (options.encode ?? encodeAutomaticAudio)(path, encodedPath);
        const encodedBytes = (await stat(encodedPath)).size;
        if (!Number.isSafeInteger(encodedBytes) || encodedBytes <= 0 || encodedBytes > 2 * 1024 ** 3)
            throw new Error("audio_encoded_size_invalid");
        const audio = await putImmutable(destination, "audio", key, encodedPath, encodedBytes, "audio/mp4");
        // OPS-275: the camera/screen composite is copied byte-for-byte; never re-encoded.
        if (!options.video) return audio;
        if (!artifact.sourceKey.endsWith(".mp4")) throw new Error("video_source_invalid");
        const video = await putImmutable(
            destination,
            "video",
            mediaTargetKey(recordingId, "video"),
            path,
            bytes,
            "video/mp4",
        );
        if (!options.screen) return { ...audio, video };
        const screenPath = join(directory, "screen.mp4");
        const screenBytes = await download(source, sourceBucket, options.screen, screenPath);
        const screen = await putImmutable(
            destination,
            "screen",
            mediaTargetKey(recordingId, "screen"),
            screenPath,
            screenBytes,
            "video/mp4",
        );
        return { ...audio, video, screen };
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}
