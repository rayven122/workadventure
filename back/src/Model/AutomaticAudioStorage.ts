import { S3Client } from "@aws-sdk/client-s3";
import { transferAutomaticAudio, type TransferredAutomaticMedia } from "./AutomaticAudioTransfer";
import type { FinalAudioArtifact } from "./AutomaticAudioArtifact";

function endpoint(value: string | undefined, requireTls: boolean): string | undefined {
    try {
        const url = new URL(value ?? "");
        if (
            (requireTls ? url.protocol !== "https:" : !["http:", "https:"].includes(url.protocol)) ||
            url.username ||
            url.password ||
            url.search ||
            url.hash ||
            url.pathname !== "/"
        )
            return undefined;
        return url.toString();
    } catch {
        return undefined;
    }
}

/** Invalid or missing dedicated secrets leave automatic recording disabled. */
export function createAutomaticAudioTransfer(
    env: NodeJS.ProcessEnv,
):
    | ((id: string, artifact: FinalAudioArtifact, screen?: FinalAudioArtifact) => Promise<TransferredAutomaticMedia>)
    | undefined {
    const sourceEndpoint = endpoint(env.RAYVEN_AUTO_AUDIO_S3_ENDPOINT, false);
    const destinationEndpoint = endpoint(env.RAYVEN_AUTO_AUDIO_R2_ENDPOINT, true);
    const sourceBucket = env.RAYVEN_AUTO_AUDIO_S3_BUCKET;
    const destinationBucket = env.RAYVEN_AUTO_AUDIO_R2_BUCKET;
    const sourceAccess = env.RAYVEN_AUTO_AUDIO_S3_ACCESS_KEY;
    const sourceSecret = env.RAYVEN_AUTO_AUDIO_S3_SECRET_KEY;
    const sourceRegion = env.RAYVEN_AUTO_AUDIO_S3_REGION;
    const destinationAccess = env.RAYVEN_AUTO_AUDIO_R2_ACCESS_KEY;
    const destinationSecret = env.RAYVEN_AUTO_AUDIO_R2_SECRET_KEY;
    const destinationRegion = env.RAYVEN_AUTO_AUDIO_R2_REGION;
    if (
        !sourceEndpoint ||
        !destinationEndpoint ||
        !sourceBucket ||
        !destinationBucket ||
        sourceBucket === destinationBucket ||
        !sourceAccess ||
        !sourceSecret ||
        !sourceRegion ||
        !destinationAccess ||
        !destinationSecret ||
        !destinationRegion
    )
        return undefined;
    const source = new S3Client({
        endpoint: sourceEndpoint,
        region: sourceRegion,
        forcePathStyle: true,
        credentials: { accessKeyId: sourceAccess, secretAccessKey: sourceSecret },
    });
    const destination = new S3Client({
        endpoint: destinationEndpoint,
        region: destinationRegion,
        forcePathStyle: true,
        credentials: { accessKeyId: destinationAccess, secretAccessKey: destinationSecret },
    });
    return (recordingId, artifact, screen) =>
        transferAutomaticAudio({
            source,
            destination,
            sourceBucket,
            destinationBucket,
            recordingId,
            artifact,
            video: env.RAYVEN_AUTO_AUDIO_ONLY === "true" && env.RAYVEN_AUTO_MEDIA_VIDEO === "true",
            ...(screen ? { screen } : {}),
        });
}
