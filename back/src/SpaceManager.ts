import type { SpaceManagerServer } from "@workadventure/messages/src/ts-proto-generated/services";
import { v4 as uuid } from "uuid";
import type {
    BackToPusherSpaceMessage,
    HandleLivekitWebhookRequest,
    PusherToBackSpaceMessage,
} from "@workadventure/messages";
import Debug from "debug";
import {
    status,
    type sendUnaryData,
    type ServerDuplexStream,
    type ServerUnaryCall,
    type ServiceError,
} from "@grpc/grpc-js";
import type { Empty } from "@workadventure/messages/src/ts-proto-generated/google/protobuf/empty";
import * as Sentry from "@sentry/node";
import { socketManager } from "./Services/SocketManager";
import { SpacesWatcher } from "./Model/SpacesWatcher";
import { RecordingMembershipQueue } from "./Model/RecordingMembershipQueue";
import { LivekitWebhookError } from "./Model/Services/LivekitService";

export type SpaceSocket = ServerDuplexStream<PusherToBackSpaceMessage, BackToPusherSpaceMessage>;

const debug = Debug("space");

/** Only membership operations enter the shadow queue; unrelated traffic stays live. */
function membershipSpace(message: PusherToBackSpaceMessage): string | undefined {
    const data = message.message;
    if (!data) return undefined;
    if (data.$case === "recordingEvidenceBarrier") return data.recordingEvidenceBarrier.spaceName;
    if (data.$case === "joinSpaceMessage") return data.joinSpaceMessage.spaceName;
    if (data.$case === "leaveSpaceMessage") return data.leaveSpaceMessage.spaceName;
    if (data.$case === "updateSpaceUserMessage") return data.updateSpaceUserMessage.spaceName;
    if (data.$case === "syncSpaceUsersMessage") return data.syncSpaceUsersMessage.spaceName;
    if (
        data.$case === "spaceQueryMessage" &&
        (data.spaceQueryMessage.query?.$case === "addSpaceUserQuery" ||
            data.spaceQueryMessage.query?.$case === "removeSpaceUserQuery")
    ) {
        return data.spaceQueryMessage.spaceName;
    }
    return undefined;
}

const spaceManager = {
    watchSpace: (call: SpaceSocket): void => {
        debug("watchSpace => called");
        const pusherUuid = uuid();
        const pusher = new SpacesWatcher(pusherUuid, call);
        const membershipShadow = pusher.membershipShadow;
        const membershipQueues = new Map<string, RecordingMembershipQueue>();
        let disconnected = false;

        const handleMessage = async (
            message: PusherToBackSpaceMessage,
            queued: boolean,
            arrivedAfter?: string,
        ): Promise<void> => {
            try {
                if (!message.message) {
                    console.error("Empty message received");
                    Sentry.captureException("Empty message received");
                    return;
                }

                // Shadow-only protocol diagnostics. Never use this as ACL evidence:
                // the producer barrier and recording boundary are not connected.
                let shadowValid = false;
                if (process.env.RAYVEN_RECORDING_EVIDENCE_SHADOW === "true") {
                    const evidenceSpace = membershipSpace(message);
                    if (evidenceSpace) {
                        shadowValid = membershipShadow.observe(
                            evidenceSpace,
                            message.recordingMembershipCursor,
                            arrivedAfter,
                        );
                        if (!shadowValid) console.error("recording_membership_shadow_invalid");
                    }
                }
                switch (message.message.$case) {
                    case "joinSpaceMessage": {
                        await socketManager.handleJoinSpaceMessage(pusher, message.message.joinSpaceMessage);
                        break;
                    }
                    case "leaveSpaceMessage": {
                        // OPS-547: an in-order leave is the producer's last message of its generation
                        // for this space (its end barrier). Anything else leaves no final cursor.
                        const final = shadowValid
                            ? membershipShadow.retire(message.message.leaveSpaceMessage.spaceName)
                            : undefined;
                        socketManager.handleLeaveSpaceMessage(pusher, message.message.leaveSpaceMessage, final);
                        break;
                    }
                    case "updateSpaceUserMessage": {
                        socketManager.handleUpdateSpaceUserMessage(pusher, message.message.updateSpaceUserMessage);
                        break;
                    }
                    case "updateSpaceMetadataPusherToBackMessage": {
                        socketManager.handleUpdateSpaceMetadataMessage(
                            pusher,
                            message.message.updateSpaceMetadataPusherToBackMessage,
                        );
                        break;
                    }
                    case "pongMessage": {
                        pusher.clearPongTimeout();
                        break;
                    }
                    // FIXME: kickOffMessage should go through the room (unless we plan to ban from the user list). If so, it should be a private message.
                    case "kickOffMessage": {
                        socketManager.handleKickSpaceUserMessage(pusher, message.message.kickOffMessage);
                        break;
                    }
                    case "publicEvent": {
                        socketManager.handlePublicEvent(pusher, message.message.publicEvent);
                        break;
                    }
                    case "privateEvent": {
                        socketManager.handlePrivateEvent(pusher, message.message.privateEvent);
                        break;
                    }
                    case "backEvent": {
                        socketManager.handleBackEvent(pusher, message.message.backEvent);
                        break;
                    }
                    case "syncSpaceUsersMessage": {
                        socketManager.handleSyncSpaceUsersMessage(pusher, message.message.syncSpaceUsersMessage);
                        break;
                    }
                    case "spaceQueryMessage": {
                        if (queued) {
                            const ok = await socketManager.handleSpaceQueryMessage(
                                pusher,
                                message.message.spaceQueryMessage,
                            );
                            if (!ok) throw new Error("membership_query_unconfirmed");
                        } else {
                            socketManager
                                .handleSpaceQueryMessage(pusher, message.message.spaceQueryMessage)
                                .catch((e) => {
                                    console.error("Error while handling space query message", e);
                                });
                        }
                        break;
                    }
                    case "recordingEvidenceBarrier": {
                        // Shadow protocol only. Not connected to recording release or ACL.
                        pusher.acceptShadowBarrier(
                            message.message.recordingEvidenceBarrier.spaceName,
                            message.message.recordingEvidenceBarrier.barrierId,
                            shadowValid,
                        );
                        break;
                    }
                    case "addSpaceUserToNotifyMessage": {
                        socketManager.handleAddSpaceUserToNotifyMessage(
                            pusher,
                            message.message.addSpaceUserToNotifyMessage,
                        );
                        break;
                    }
                    case "deleteSpaceUserToNotifyMessage": {
                        socketManager.handleDeleteSpaceUserToNotifyMessage(
                            pusher,
                            message.message.deleteSpaceUserToNotifyMessage,
                        );
                        break;
                    }
                    default: {
                        const _exhaustiveCheck: never = message.message;
                    }
                }
            } catch (e) {
                if (!message.message) {
                    console.error("Empty message received");
                    Sentry.captureException("Empty message received");
                    return;
                }

                console.error(
                    "An error occurred while managing a message of type PusherToBackSpaceMessage:" +
                        message.message.$case,
                    e,
                );
                Sentry.captureException(e);
                // Note: We do not close the back connection on every error to avoid excessive reconnections.
                // When 'end' is triggered, the callback below will handle cleanup.
                // 'error' and 'end' events may not always be triggered together; handle both cases.
                // Consider revising the reconnection logic in pusher to avoid reconnecting to the same back repeatedly.
                //call.end();
                if (queued) throw e;
            }
        };

        call.on("data", (message: PusherToBackSpaceMessage) => {
            const space =
                process.env.RAYVEN_RECORDING_EVIDENCE_SHADOW === "true" ? membershipSpace(message) : undefined;
            if (!space) {
                handleMessage(message, false).catch(() => console.error("recording_membership_message_failed"));
                return;
            }
            // OPS-547: the generation order is the arrival order, taken before the per-space queues
            // (which may run spaces out of order); each space keeps its own processing order.
            const arrivedAfter = membershipShadow.admit(message.recordingMembershipCursor);
            let queue = membershipQueues.get(space);
            if (!queue) {
                queue = new RecordingMembershipQueue(() => membershipShadow.invalidate(space));
                membershipQueues.set(space, queue);
            }
            let started = false;
            queue
                .enqueue(async () => {
                    started = true;
                    await handleMessage(message, true, arrivedAfter);
                })
                .catch(() => {
                    console.error("recording_membership_queue_invalid");
                    // Evidence is poisoned, but don't lose normal membership traffic.
                    // A disconnected transport must never resurrect its users.
                    if (!started && !disconnected)
                        handleMessage(message, false, arrivedAfter).catch(() =>
                            console.error("recording_membership_message_failed"),
                        );
                });
        })
            .on("error", (e) => {
                disconnected = true;
                membershipShadow.close();
                for (const queue of membershipQueues.values()) queue.close();
                pusher.closeShadowBarriers();
                console.error("Error on watchSpace", e);
                Sentry.captureException(e);
                socketManager.handleUnwatchAllSpaces(pusher);
            })
            .on("end", () => {
                disconnected = true;
                membershipShadow.close();
                for (const queue of membershipQueues.values()) queue.close();
                pusher.closeShadowBarriers();
                socketManager.handleUnwatchAllSpaces(pusher);
                pusher.end();
                debug("watchSpace => ended %s", pusher.id);
                call.end();
            });
    },
    handleLivekitWebhook: (
        call: ServerUnaryCall<HandleLivekitWebhookRequest, Empty>,
        callback: sendUnaryData<Empty>,
    ): void => {
        socketManager
            .handleLivekitWebhook(call.request)
            .then(() => callback(null, {}))
            .catch((error) => callback(toGrpcLivekitWebhookError(error), null));
    },
} satisfies SpaceManagerServer;

function toGrpcLivekitWebhookError(error: unknown): ServiceError {
    const message = error instanceof Error ? error.message : "Unexpected LiveKit webhook error";

    if (error instanceof LivekitWebhookError) {
        // Invalid payloads/signatures are permanent failures; pusher maps these to non-retryable HTTP statuses.
        return Object.assign(new Error(message), {
            code: error.kind === "unauthorized" ? status.UNAUTHENTICATED : status.INVALID_ARGUMENT,
        }) as ServiceError;
    }

    // Unknown back errors stay retryable; pusher maps this to HTTP 500 so LiveKit can retry.
    return Object.assign(new Error(message), { code: status.UNKNOWN }) as ServiceError;
}

export { spaceManager };
