import { S3Client } from "@aws-sdk/client-s3";
import { transferAutomaticAudio, type Destination, type TransferredAutomaticMedia } from "./AutomaticAudioTransfer";
import type { UploadCredentials, UploadMedia } from "./AutomaticAudioLifecycle";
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

/**
 * OPS-289: resolve an S3 client per object from ledger-issued credentials. They are
 * refreshed when fewer than 10 minutes remain, and refused unless they point at the
 * configured private bucket and endpoint and cover the object being written.
 */
export function createUploadDestination(
    issue: (media: readonly UploadMedia[]) => Promise<UploadCredentials>,
    media: readonly UploadMedia[],
    target: { bucket: string; endpoint: string; region: string },
    now: () => number = () => Math.floor(Date.now() / 1000),
): Destination {
    type Entry = { client: S3Client; credentials: UploadCredentials };
    let latest: Entry | undefined;
    const load = async (): Promise<Entry> => {
        const credentials = await issue(media);
        if (
            credentials.bucket !== target.bucket ||
            endpoint(credentials.endpoint, true) !== target.endpoint ||
            credentials.expiresAt - now() < 10 * 60
        )
            throw new Error("audio_upload_credentials_mismatch");
        const fresh = {
            credentials,
            client: new S3Client({
                endpoint: target.endpoint,
                region: target.region,
                forcePathStyle: true,
                credentials: {
                    accessKeyId: credentials.accessKeyId,
                    secretAccessKey: credentials.secretAccessKey,
                    sessionToken: credentials.sessionToken,
                },
            }),
        };
        latest = fresh;
        return fresh;
    };
    return async (kind) => {
        const entry = latest && latest.credentials.expiresAt - now() >= 10 * 60 ? latest : await load();
        if (!entry.credentials.keys[kind]) throw new Error("audio_upload_credentials_mismatch");
        return { client: entry.client, bucket: target.bucket };
    };
}

/** Invalid or missing dedicated secrets leave automatic recording disabled. */
export function createAutomaticAudioTransfer(
    env: NodeJS.ProcessEnv,
    now: () => number = () => Math.floor(Date.now() / 1000),
):
    | ((
          id: string,
          artifact: FinalAudioArtifact,
          screen: FinalAudioArtifact | undefined,
          issue: (media: readonly UploadMedia[]) => Promise<UploadCredentials>,
      ) => Promise<TransferredAutomaticMedia>)
    | undefined {
    const sourceEndpoint = endpoint(env.RAYVEN_AUTO_AUDIO_S3_ENDPOINT, false);
    const destinationEndpoint = endpoint(env.RAYVEN_AUTO_AUDIO_R2_ENDPOINT, true);
    const sourceBucket = env.RAYVEN_AUTO_AUDIO_S3_BUCKET;
    const destinationBucket = env.RAYVEN_AUTO_AUDIO_R2_BUCKET;
    const sourceAccess = env.RAYVEN_AUTO_AUDIO_S3_ACCESS_KEY;
    const sourceSecret = env.RAYVEN_AUTO_AUDIO_S3_SECRET_KEY;
    const sourceRegion = env.RAYVEN_AUTO_AUDIO_S3_REGION;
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
        !destinationRegion
    )
        return undefined;
    const source = new S3Client({
        endpoint: sourceEndpoint,
        region: sourceRegion,
        forcePathStyle: true,
        credentials: { accessKeyId: sourceAccess, secretAccessKey: sourceSecret },
    });
    const video = env.RAYVEN_AUTO_AUDIO_ONLY === "true" && env.RAYVEN_AUTO_MEDIA_VIDEO === "true";
    return (recordingId, artifact, screen, issue) => {
        // OPS-289: the office holds no R2 key. The ledger issues credentials scoped to this
        // recording's objects; they must point at the configured bucket and endpoint.
        const media: UploadMedia[] = [
            "audio",
            ...(video ? (["video"] as const) : []),
            ...(screen ? (["screen"] as const) : []),
        ];
        const destination = createUploadDestination(
            (kinds) => issue(kinds),
            media,
            { bucket: destinationBucket, endpoint: destinationEndpoint, region: destinationRegion },
            now,
        );
        return transferAutomaticAudio({
            source,
            destination,
            sourceBucket,
            recordingId,
            artifact,
            video,
            ...(screen ? { screen } : {}),
        });
    };
}
