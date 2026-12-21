import crypto from "crypto";
import { HandleRecordingWebhookRequest, RecordingWebhookPhase, type SpaceUser } from "@workadventure/messages";
import {
    RoomServiceClient,
    AccessToken,
    TrackSource,
    EgressClient,
    EgressStatus,
    WebhookReceiver,
    TwirpError,
    EncodedFileOutput,
    S3Upload,
    EncodedFileType,
    ImageOutput,
    WebhookConfig,
    ParticipantInfo_State,
} from "livekit-server-sdk";
import type { CreateOptions, EgressInfo, EncodedOutputs, WebhookEvent } from "livekit-server-sdk";
import { ParticipantInfo_Kind } from "@livekit/protocol";
import * as Sentry from "@sentry/node";
import type { RecordingRoomAccess } from "../RecordingRoomAccess";
import { readFinalAudioArtifact, type FinalAudioArtifact } from "../AutomaticAudioArtifact";
import {
    LIVEKIT_RECORDING_S3_ENDPOINT,
    LIVEKIT_RECORDING_S3_BUCKET,
    LIVEKIT_RECORDING_S3_ACCESS_KEY,
    LIVEKIT_RECORDING_S3_SECRET_KEY,
    LIVEKIT_RECORDING_S3_REGION,
} from "../../Enum/EnvironmentVariable";
import { confirmEgressStopped } from "./ConfirmEgressStopped";

const defaultRoomServiceClient = (livekitHost: string, livekitApiKey: string, livekitApiSecret: string) =>
    new RoomServiceClient(livekitHost, livekitApiKey, livekitApiSecret);

const defaultEgressClient = (livekitHost: string, livekitApiKey: string, livekitApiSecret: string) =>
    new EgressClient(livekitHost, livekitApiKey, livekitApiSecret);

/**
 * Twirp's code is protocol metadata, unlike its message and metadata fields,
 * which can contain endpoint details, request content, or credentials. Keep
 * only this small, fixed allow-list available to automatic-recording logs.
 */
function safeEgressStartFailureCode(error: unknown): string {
    if (!(error instanceof TwirpError)) return "audio_egress_start_failed";
    const codes: Record<string, string> = {
        unavailable: "audio_egress_unavailable",
        unauthenticated: "audio_egress_unauthenticated",
        permission_denied: "audio_egress_permission_denied",
        invalid_argument: "audio_egress_invalid_argument",
        failed_precondition: "audio_egress_failed_precondition",
        resource_exhausted: "audio_egress_resource_exhausted",
        deadline_exceeded: "audio_egress_deadline_exceeded",
        not_found: "audio_egress_not_found",
    };
    return error.code && codes[error.code] ? codes[error.code] : "audio_egress_start_failed";
}

const TERMINAL_EGRESS_STATUSES = new Set<EgressStatus>([
    EgressStatus.EGRESS_COMPLETE,
    EgressStatus.EGRESS_FAILED,
    EgressStatus.EGRESS_ABORTED,
    EgressStatus.EGRESS_LIMIT_REACHED,
]);

const TERMINAL_EGRESS_STATUS_NAMES = ["EGRESS_COMPLETE", "EGRESS_FAILED", "EGRESS_ABORTED", "EGRESS_LIMIT_REACHED"];

type LivekitErrorLike = Error & {
    code?: string;
    status?: number;
    metadata?: Record<string, string>;
};

type EgressToStop = {
    egressId: string;
    status?: EgressStatus;
};

type ForwardedWebhookEvent = Extract<WebhookEvent["event"], "egress_started" | "egress_ended">;

type WebhookReceiverLike = Pick<WebhookReceiver, "receive">;

type CreateWebhookReceiver = (apiKey: string, apiSecret: string) => WebhookReceiverLike;

export interface RecordingStartInfo {
    egressId: string;
    roomName: string;
}

export class LivekitWebhookError extends Error {
    constructor(
        message: string,
        public readonly kind: "bad-request" | "unauthorized",
    ) {
        super(message);
    }
}

/** OPS-275: camera and screen share are recorded only when this is explicitly enabled. */
/**
 * OPS-275: the Egress page for one automatic media kind. RAYVEN_AUTO_MEDIA_TEMPLATE_URL is the
 * directory that holds camera.html and screen.html (served next to Egress, never to browsers).
 */
export function automaticMediaTemplate(kind: "camera" | "screen"): string | undefined {
    try {
        const base = new URL(process.env.RAYVEN_AUTO_MEDIA_TEMPLATE_URL ?? "");
        if (
            !["http:", "https:"].includes(base.protocol) ||
            base.username ||
            base.password ||
            base.search ||
            base.hash ||
            !base.pathname.endsWith("/")
        )
            return undefined;
        return new URL(`${kind}.html`, base).toString();
    } catch {
        return undefined;
    }
}

export function automaticVideoEnabled(): boolean {
    return process.env.RAYVEN_AUTO_AUDIO_ONLY === "true" && process.env.RAYVEN_AUTO_MEDIA_VIDEO === "true";
}

export function getLivekitRoomName(roomName: string): string {
    return roomName.length > 250
        ? crypto.createHash("sha256").update(roomName).digest("hex").substring(0, 250)
        : roomName;
}

export class LiveKitService {
    private roomServiceClient: RoomServiceClient;
    private egressClient: EgressClient;
    private readonly webhookReceiver: WebhookReceiverLike;
    private readonly activeRecordings = new Map<string, EgressInfo>();

    constructor(
        private livekitHost: string,
        private livekitApiKey: string,
        private livekitApiSecret: string,
        private livekitFrontendUrl: string,
        private recordingWebhookBaseUrl: string,
        createRoomServiceClient: (
            livekitHost: string,
            livekitApiKey: string,
            livekitApiSecret: string,
        ) => RoomServiceClient = defaultRoomServiceClient,
        createEgressClient: (
            livekitHost: string,
            livekitApiKey: string,
            livekitApiSecret: string,
        ) => EgressClient = defaultEgressClient,
        createWebhookReceiver: CreateWebhookReceiver = (apiKey, apiSecret) => new WebhookReceiver(apiKey, apiSecret),
    ) {
        if (!this.livekitHost || !this.livekitApiKey || !this.livekitApiSecret) {
            throw new Error("Livekit host, api key or secret is not set");
        }
        this.roomServiceClient = createRoomServiceClient(this.livekitHost, this.livekitApiKey, this.livekitApiSecret);
        this.egressClient = createEgressClient(this.livekitHost, this.livekitApiKey, this.livekitApiSecret);
        this.webhookReceiver = createWebhookReceiver(this.livekitApiKey, this.livekitApiSecret);
    }

    async createRoom(roomName: string): Promise<void> {
        // First check if the room already exists
        const livekitRoomName = getLivekitRoomName(roomName);
        const rooms = await this.roomServiceClient.listRooms([livekitRoomName]);
        if (rooms && rooms.length > 0) {
            return;
        }

        // Room doesn't exist, create it
        const createOptions: CreateOptions = {
            name: livekitRoomName,
        };

        await this.roomServiceClient.createRoom(createOptions);
    }

    async generateToken(roomName: string, user: SpaceUser, recordingOnly = false): Promise<string> {
        const livekitRoomName = getLivekitRoomName(roomName);

        const token = new AccessToken(this.livekitApiKey, this.livekitApiSecret, {
            identity: this.getParticipantIdentity(user.spaceUserId),
            name: user.name,
            // Limits the replay window; this alone does not revoke an issued token.
            ...(recordingOnly || process.env.RAYVEN_RECORDING_CONSENT_REQUIRED === "true" ? { ttl: "30s" } : {}),
            metadata: JSON.stringify({
                userId: user.spaceUserId,
                uuid: user.uuid,
            }),
        });

        token.addGrant({
            room: livekitRoomName,
            // Note: everyone can publish in Livekit, moderation is handled at application level. If a user should
            // not have published, its VideoBox will never be visible by anyone anyway.
            canPublish: true,
            canSubscribe: !recordingOnly,
            roomJoin: true,
            // OPS-275: with automatic video, a participant may also publish the camera and
            // screen share it already shows; the browser only sends tracks the user turned on.
            canPublishSources: recordingOnly
                ? automaticVideoEnabled()
                    ? [TrackSource.MICROPHONE, TrackSource.CAMERA, TrackSource.SCREEN_SHARE]
                    : [TrackSource.MICROPHONE]
                : [
                      TrackSource.CAMERA,
                      TrackSource.MICROPHONE,
                      TrackSource.SCREEN_SHARE,
                      TrackSource.SCREEN_SHARE_AUDIO,
                  ],
        });
        return token.toJwt();
    }

    /** Token issuance only; callers must independently verify current identities. */
    async generateRecordingRoomToken(access: RecordingRoomAccess, authenticatedUser: SpaceUser): Promise<string> {
        return access.issueToken(authenticatedUser, (roomName, user) => this.generateToken(roomName, user, true));
    }

    /** OPS-275: how many screen shares are published in the recording room right now. */
    async countRecordingRoomScreenShares(access: RecordingRoomAccess): Promise<number> {
        const participants = await this.roomServiceClient.listParticipants(getLivekitRoomName(access.getRoomName()));
        return participants.reduce(
            (count, participant) =>
                count + participant.tracks.filter((track) => track.source === TrackSource.SCREEN_SHARE).length,
            0,
        );
    }

    /** Point-in-time verification only; this is not complete membership history. */
    async confirmRecordingRoomParticipants(
        access: RecordingRoomAccess,
        egressIds: readonly string[] = [],
    ): Promise<Set<string>> {
        return access.confirmInitialParticipants(async (name) => {
            const participants = await this.roomServiceClient.listParticipants(getLivekitRoomName(name));
            // LiveKit lists our composite recorders alongside the approved publishers.
            // Only a known, receive-only recorder can be omitted from the membership check.
            const expected = new Set(egressIds);
            return participants
                .filter((participant) => {
                    if (participant.kind !== ParticipantInfo_Kind.EGRESS) return true;
                    if (
                        !expected.delete(participant.identity) ||
                        participant.permission?.canPublish !== false ||
                        participant.tracks.length !== 0
                    ) {
                        throw new Error("Recording room participants differ");
                    }
                    return false;
                })
                .map((participant) => ({
                    identity: participant.identity,
                    metadata: participant.metadata,
                    active: participant.state === ParticipantInfo_State.ACTIVE,
                }));
        });
    }

    /** OPS-485: removes one participant from a room; a participant already gone is not an error. */
    async removeParticipant(roomName: string, spaceUserId: string): Promise<void> {
        try {
            await this.roomServiceClient.removeParticipant(
                getLivekitRoomName(roomName),
                this.getParticipantIdentity(spaceUserId),
            );
        } catch (error) {
            if (error instanceof Error && /not.?found/i.test(error.message)) return;
            throw error;
        }
    }

    async deleteRoom(roomName: string): Promise<void> {
        try {
            await this.roomServiceClient.deleteRoom(getLivekitRoomName(roomName));
        } catch (error) {
            console.error(`Error deleting room ${roomName}:`, error);
            // Comment this out to avoid spamming Sentry with errors when rooms are deleted
            // Sentry.captureException(error);
        }
    }

    /** Recording-only cleanup: unlike best-effort deleteRoom, failures propagate. */
    async deleteRecordingRoomAndConfirm(roomName: string): Promise<void> {
        if (!roomName.startsWith("rayven-recording-")) throw new Error("Not a recording room");
        const name = getLivekitRoomName(roomName);
        await this.roomServiceClient.deleteRoom(name);
        const rooms = await this.roomServiceClient.listRooms([name]);
        if (rooms.some((room) => room.name === name)) throw new Error("Recording room deletion was not confirmed");
    }

    private getParticipantIdentity(participantName: string): string {
        return participantName;
    }

    getLivekitFrontendUrl(): string {
        if (!this.livekitFrontendUrl) {
            throw new Error("Livekit frontend URL is not set");
        }
        return this.livekitFrontendUrl;
    }

    async startRecording(
        roomName: string,
        user: SpaceUser,
        folderName: string,
        recordingSessionId: string,
        layout = "grid",
        audioOnly = false,
        automaticVideo = false,
        /** OPS-275: record only the screen share, as a separate video-only composite. */
        screen = false,
    ): Promise<RecordingStartInfo> {
        try {
            const livekitRoomName = getLivekitRoomName(roomName);

            if (!this.recordingWebhookBaseUrl) {
                throw new Error("Livekit recording webhook base URL is not set");
            }

            if (audioOnly && process.env.RAYVEN_AUTO_AUDIO_ONLY !== "true") throw new Error("audio_only_not_enabled");
            if (automaticVideo && (audioOnly || !automaticVideoEnabled()))
                throw new Error("automatic_video_not_enabled");
            if (screen && !automaticVideo) throw new Error("automatic_video_not_enabled");
            // OPS-275: the camera composite (with audio) and the screen share are rendered by separate
            // pages so that each private MP4 contains only what the ledger expects.
            const template = automaticVideo ? automaticMediaTemplate(screen ? "screen" : "camera") : undefined;
            if (automaticVideo && !template) throw new Error("automatic_video_template_unavailable");
            // Automatic recordings (audio only, or OPS-275 video) always use quarantine storage.
            const automatic = audioOnly || automaticVideo;
            // Automatic audio is quarantined in a dedicated bucket, inaccessible
            // through the existing user's manual-recording list and CDN.
            const endpoint = automatic ? process.env.RAYVEN_AUTO_AUDIO_S3_ENDPOINT : LIVEKIT_RECORDING_S3_ENDPOINT;
            const accessKey = automatic ? process.env.RAYVEN_AUTO_AUDIO_S3_ACCESS_KEY : LIVEKIT_RECORDING_S3_ACCESS_KEY;
            const secret = automatic ? process.env.RAYVEN_AUTO_AUDIO_S3_SECRET_KEY : LIVEKIT_RECORDING_S3_SECRET_KEY;
            const region = automatic ? process.env.RAYVEN_AUTO_AUDIO_S3_REGION : LIVEKIT_RECORDING_S3_REGION;
            const bucket = automatic ? process.env.RAYVEN_AUTO_AUDIO_S3_BUCKET : LIVEKIT_RECORDING_S3_BUCKET;
            if (
                automatic &&
                (!endpoint || !accessKey || !secret || !region || !bucket || bucket === LIVEKIT_RECORDING_S3_BUCKET)
            ) {
                throw new Error("Automatic audio quarantine storage is not configured");
            }

            const timestamp = new Date().toISOString().slice(0, 19);

            const videoFilepath = automatic
                ? `quarantine/${recordingSessionId}${screen ? "-screen" : ""}`
                : `${folderName}/recording-${timestamp}`;
            const thumbnailFilepath = `${folderName}/thumbnail-${timestamp}`;

            const s3Config = new S3Upload({
                endpoint,
                accessKey,
                region,
                secret,
                bucket,
                forcePathStyle: true,
            });
            const videoOutput = new EncodedFileOutput({
                fileType: EncodedFileType.MP4,
                filepath: videoFilepath,
                output: {
                    case: "s3",
                    value: s3Config,
                },
                disableManifest: true,
            });

            const thumbnailOutput = new ImageOutput({
                captureInterval: 10,
                width: 320,
                height: 180,
                filenamePrefix: thumbnailFilepath,
                output: {
                    case: "s3",
                    value: s3Config,
                },
            });

            // 自動収録ではサムネイルを保存しない (映像は OPS-275 の隔離された mp4 だけ)。手動録画の既存動作は維持する。
            const outputs: EncodedOutputs = automatic
                ? { file: videoOutput }
                : { file: videoOutput, images: thumbnailOutput };

            const webhookUrl = new URL("/livekit/egress/webhook", this.recordingWebhookBaseUrl);
            webhookUrl.searchParams.set("space", roomName);
            webhookUrl.searchParams.set("recordingSessionId", recordingSessionId);

            const result = await this.egressClient.startRoomCompositeEgress(livekitRoomName, outputs, {
                ...(audioOnly ? { audioOnly: true } : { layout }),
                ...(template ? { customBaseUrl: template } : {}),
                ...(screen ? { videoOnly: true } : {}),
                webhooks: [new WebhookConfig({ url: webhookUrl.toString(), signingKey: this.livekitApiKey })],
            });

            this.activeRecordings.set(result.egressId, result);
            return {
                egressId: result.egressId,
                roomName: result.roomName,
            };
        } catch (error) {
            // The LiveKit SDK error may contain an endpoint, a request body, or
            // credentials. Keep it as a cause for local control flow only and
            // expose the fixed stage code to the automatic-recording logger.
            console.error("livekit_recording_start_failed");
            Sentry.captureMessage("livekit_recording_start_failed");
            throw new Error(safeEgressStartFailureCode(error), { cause: error });
        }
    }

    /** Resolve true only from authoritative LiveKit state for the exact room and egress. */
    async confirmRecordingStopped(egressId: string, spaceName: string): Promise<boolean> {
        const roomName = getLivekitRoomName(spaceName);
        return confirmEgressStopped(egressId, roomName, () => this.egressClient.listEgress({ egressId }));
    }

    /** Read exact terminal Egress metadata, never treating a stop request as a finished file. */
    async getFinalAudioArtifact(
        egressId: string,
        roomName: string,
        recordingId: string,
        video: boolean | "screen" = false,
    ): Promise<FinalAudioArtifact> {
        const entries = await this.egressClient.listEgress({ egressId });
        if (entries.length !== 1 || !entries[0]) throw new Error("audio_egress_not_complete");
        return readFinalAudioArtifact(entries[0], egressId, getLivekitRoomName(roomName), recordingId, video);
    }

    async stopRecording(egressId?: string): Promise<void> {
        const recording = this.resolveRecordingToStop(egressId);
        if (!recording) {
            console.warn("No recording to stop");
            return;
        }

        const recordingEgressId = recording.egressId;
        if (this.isTerminalEgressStatus(recording.status)) {
            this.activeRecordings.delete(recordingEgressId);
            return;
        }

        try {
            await this.egressClient.stopEgress(recordingEgressId);
            this.activeRecordings.delete(recordingEgressId);
        } catch (error) {
            if (this.isAlreadyStoppedEgressError(error)) {
                this.activeRecordings.delete(recordingEgressId);
                return;
            }
            throw error;
        }
    }

    async handleLivekitWebhook(
        rawBody: Buffer | Uint8Array,
        authHeader: string | undefined,
        spaceName: string,
        recordingSessionId: string,
    ): Promise<HandleRecordingWebhookRequest | "ignored"> {
        if (rawBody.length === 0) {
            throw new LivekitWebhookError("Missing webhook body", "bad-request");
        }

        const event = await this.receiveWebhook(rawBody, authHeader);
        if (!this.isForwardedEvent(event.event)) {
            return "ignored";
        }

        const egressInfo = event.egressInfo;
        if (!egressInfo?.egressId || !egressInfo.roomName) {
            throw new LivekitWebhookError("Missing egress information in webhook payload", "bad-request");
        }

        return HandleRecordingWebhookRequest.fromPartial({
            spaceName,
            eventId: event.id,
            recordingSessionId,
            egressId: egressInfo.egressId,
            roomName: egressInfo.roomName,
            phase: this.toWebhookPhase(event.event),
            status: this.toStatusName(egressInfo.status),
            error: egressInfo.error,
            createdAt: Number(event.createdAt),
        });
    }

    private async receiveWebhook(rawBody: Buffer | Uint8Array, authHeader: string | undefined): Promise<WebhookEvent> {
        try {
            return await this.webhookReceiver.receive(Buffer.from(rawBody).toString("utf-8"), authHeader);
        } catch (error) {
            const message = error instanceof Error ? error.message : "Invalid LiveKit webhook";
            if (
                message.includes("authorization header") ||
                message.includes("sha256 checksum") ||
                message.includes("invalid JWT") ||
                message.includes("could not verify")
            ) {
                throw new LivekitWebhookError(message, "unauthorized");
            }
            throw new LivekitWebhookError(message, "bad-request");
        }
    }

    private isForwardedEvent(eventName: WebhookEvent["event"]): eventName is ForwardedWebhookEvent {
        return eventName === "egress_started" || eventName === "egress_ended";
    }

    private toWebhookPhase(eventName: ForwardedWebhookEvent): RecordingWebhookPhase {
        return eventName === "egress_started"
            ? RecordingWebhookPhase.RECORDING_WEBHOOK_PHASE_STARTED
            : RecordingWebhookPhase.RECORDING_WEBHOOK_PHASE_ENDED;
    }

    private toStatusName(status: EgressStatus | undefined): string {
        if (status === undefined) {
            return "";
        }

        return EgressStatus[status] ?? "";
    }

    private resolveRecordingToStop(egressId?: string): EgressToStop | undefined {
        if (egressId) {
            const trackedRecording = this.activeRecordings.get(egressId);
            if (trackedRecording) {
                return trackedRecording;
            }

            return {
                egressId,
                status: undefined,
            };
        }

        if (this.activeRecordings.size === 1) {
            return this.activeRecordings.values().next().value;
        }

        if (this.activeRecordings.size > 1) {
            throw new Error("Multiple active recordings found; egressId is required to stop a specific recording");
        }

        return undefined;
    }

    private isTerminalEgressStatus(status: EgressStatus | undefined): boolean {
        return status !== undefined && TERMINAL_EGRESS_STATUSES.has(status);
    }

    private isAlreadyStoppedEgressError(error: unknown): error is LivekitErrorLike {
        if (!(error instanceof Error)) {
            return false;
        }

        const message = error.message.toUpperCase();
        return TERMINAL_EGRESS_STATUS_NAMES.some((status) => message.includes(status));
    }
}
