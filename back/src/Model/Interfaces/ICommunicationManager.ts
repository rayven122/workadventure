import type { HandleLivekitWebhookRequest, MeetingConnectionRestartMessage, SpaceUser } from "@workadventure/messages";
import type { ManagedRecordingState } from "../RecordingManager";

export interface ICommunicationManager {
    handleAutomaticIdentityChanged?(): void;
    handleAutomaticTargetChanged?(): void;
    getRecordingEgressId?(): string | undefined;
    approveRecordingFor(user: SpaceUser): void;
    getRecordingState(): ManagedRecordingState;
    handleUserAdded(user: SpaceUser): Promise<void>;
    handleUserDeleted(user: SpaceUser): Promise<void>;
    /** OPS-485: the area boundary revoked this user; cut their media server-side as well. */
    handleUserRevoked?(user: SpaceUser): void;
    handleUserUpdated(user: SpaceUser): Promise<void>;
    handleStartRecording(user: SpaceUser): Promise<void>;
    handleStopRecording(user: SpaceUser): Promise<void>;
    handleRecorderLeftSpace(spaceUserId: string): Promise<boolean>;
    handleServerStopRecording(): Promise<boolean>;
    handleLivekitWebhook(request: HandleLivekitWebhookRequest): Promise<void>;
    handleUserToNotifyAdded(user: SpaceUser): Promise<void>;
    handleUserToNotifyDeleted(user: SpaceUser): Promise<void>;
    handleMeetingConnectionRestartMessage(
        meetingConnectionRestartMessage: MeetingConnectionRestartMessage,
        senderUserId: string,
    ): void;
    destroy(): void;
}
