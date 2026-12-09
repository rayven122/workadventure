import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { audioTargetKey, type FinalAudioArtifact } from "./AutomaticAudioArtifact";

/** Copy completed quarantine bytes to the private ledger bucket. This does not
 * attest membership, issue receipts, or grant access to the output. */
export async function transferAutomaticAudio(options: {
    source: S3Client; sourceBucket: string; destination: S3Client; destinationBucket: string;
    recordingId: string; artifact: FinalAudioArtifact;
}): Promise<{ sha256: string; key: string }> {
    const { source, destination, sourceBucket, destinationBucket, recordingId, artifact } = options;
    if (!sourceBucket || !destinationBucket || sourceBucket === destinationBucket || !Number.isSafeInteger(artifact.bytes) ||
        artifact.bytes <= 0 || artifact.bytes > 2 * 1024 ** 3 ||
        ![`quarantine/${recordingId}.mp4`, `quarantine/${recordingId}.m4a`].includes(artifact.sourceKey)) {
        throw new Error("audio_transfer_config_invalid");
    }
    const key = audioTargetKey(recordingId);
    const directory = await mkdtemp(join(tmpdir(), "workadventure-audio-"));
    const path = join(directory, "audio");
    try {
        const input = await source.send(new GetObjectCommand({ Bucket: sourceBucket, Key: artifact.sourceKey }));
        if (!(input.Body instanceof Readable) || (input.ContentLength !== undefined && input.ContentLength !== artifact.bytes)) throw new Error("audio_source_invalid");
        const digest = createHash("sha256");
        let bytes = 0;
        const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
            bytes += chunk.length;
            if (bytes > artifact.bytes) return callback(new Error("audio_source_size_mismatch"));
            digest.update(chunk);
            callback(null, chunk);
        } });
        await pipeline(input.Body, meter, createWriteStream(path, { flags: "wx", mode: 0o600 }));
        if (bytes !== artifact.bytes) throw new Error("audio_source_size_mismatch");
        const sha = digest.digest();
        const checksum = sha.toString("base64");
        try {
            await destination.send(new PutObjectCommand({ Bucket: destinationBucket, Key: key, Body: createReadStream(path),
                ContentLength: bytes, ContentType: "audio/mp4", ChecksumSHA256: checksum, IfNoneMatch: "*" }));
        } catch (error) {
            // A retry may see a previously uploaded immutable object. Never
            // overwrite it; accept only the exact full-object checksum.
            const head = await destination.send(new HeadObjectCommand({ Bucket: destinationBucket, Key: key, ChecksumMode: "ENABLED" }));
            if (head.ContentLength !== bytes || head.ChecksumSHA256 !== checksum) throw error;
        }
        const head = await destination.send(new HeadObjectCommand({ Bucket: destinationBucket, Key: key, ChecksumMode: "ENABLED" }));
        if (head.ContentLength !== bytes || head.ChecksumSHA256 !== checksum) throw new Error("audio_destination_checksum_mismatch");
        return { sha256: sha.toString("hex"), key };
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}
