import type { SpaceUser } from "@workadventure/messages";
import type { ICommunicationSpace } from "./Interfaces/ICommunicationSpace";
import type { AudioLifecycleDriver, AudioParticipant, AudioRecordingJournal } from "./AutomaticAudioLifecycle";
import { RecordingRoomAccess } from "./RecordingRoomAccess";
import { automaticVideoEnabled, getLivekitRoomName, type LiveKitService } from "./Services/LivekitService";
import type { FinalAudioArtifact } from "./AutomaticAudioArtifact";
import type { TransferredAutomaticMedia, TransferredMedia } from "./AutomaticAudioTransfer";

/** Disposable-room transport. Recordings remain quarantined; this does not
 * attest membership during recording or authorize access to any artifact. */
export class DedicatedAudioRoomDriver implements AudioLifecycleDriver {
    private access: RecordingRoomAccess | undefined;
    private egressId: string | undefined;
    private started = false;
    private recordingId: string | undefined;
    private finalArtifact: FinalAudioArtifact | undefined;
    private transferred: TransferredAutomaticMedia | undefined;
    /** Fixed per recording so a flag change mid-recording cannot mix modes. */
    private video = false;
    private invited: string[] = [];
    private participants: AudioParticipant[] = [];
    private participantUuids = new Map<string, string>();
    constructor(
        private readonly space: ICommunicationSpace,
        private readonly livekit: LiveKitService,
        private readonly resolveUser: (id: string, subject: string) => SpaceUser | undefined,
        private readonly wait: () => Promise<void> = () =>
            new Promise((resolve) => {
                setTimeout(resolve, 1_000);
            }),
        private readonly transfer?: (
            recordingId: string,
            artifact: FinalAudioArtifact,
        ) => Promise<TransferredAutomaticMedia>,
    ) {}

    async start(
        participants: readonly AudioParticipant[],
        recordingId?: string,
        journal?: AudioRecordingJournal,
    ): Promise<void> {
        if (this.started || this.access) throw new Error("audio_room_unresolved");
        if (process.env.RAYVEN_AUTO_AUDIO_ONLY !== "true") throw new Error("audio_only_required");
        if (!recordingId || !/^[0-9a-f-]{36}$/.test(recordingId)) throw new Error("audio_recording_identity_invalid");
        if (!journal) throw new Error("audio_journal_unavailable");
        this.recordingId = recordingId;
        this.finalArtifact = undefined;
        this.transferred = undefined;
        this.video = automaticVideoEnabled();
        const users = participants.map((member) => this.resolveUser(member.spaceUserId, member.subject));
        if (users.length < 2 || users.some((user) => !user || !user.uuid))
            throw new Error("audio_membership_unverified");
        const verified = users as SpaceUser[];
        const access = new RecordingRoomAccess(
            verified.map((user) => ({ spaceUserId: user.spaceUserId, uuid: user.uuid })),
        );
        this.access = access;
        const room = access.getRoomName();
        let requested = false;
        try {
            // Persist the random room identity before any remote operation so an
            // external recovery worker can reconcile a crash after Egress starts.
            await journal.room(room);
            await this.livekit.createRoom(room);
            await verified.reduce(async (previous, user, i) => {
                await previous;
                const member = participants[i];
                if (!user || !member || this.resolveUser(member.spaceUserId, member.subject)?.uuid !== user.uuid)
                    throw new Error("audio_membership_changed");
                const token = await this.livekit.generateRecordingRoomToken(access, user);
                this.invited.push(user.spaceUserId);
                this.space.dispatchPrivateEvent({
                    spaceName: this.space.getSpaceName(),
                    receiverUserId: user.spaceUserId,
                    senderUserId: user.spaceUserId,
                    spaceEvent: {
                        event: {
                            $case: "automaticAudioInvitationMessage",
                            automaticAudioInvitationMessage: {
                                recordingId,
                                token,
                                serverUrl: this.livekit.getLivekitFrontendUrl(),
                            },
                        },
                    },
                });
            }, Promise.resolve());
            if (!(await this.confirmParticipants(access, 15))) {
                throw new Error("audio_room_membership_unverified");
            }
            if (
                participants.some(
                    (member, i) => this.resolveUser(member.spaceUserId, member.subject)?.uuid !== verified[i]?.uuid,
                )
            ) {
                throw new Error("audio_membership_changed");
            }
            // Once the request leaves this process, failure may still have created
            // an Egress. Never delete or reuse the room without reconciliation.
            requested = true;
            const owner = verified[0];
            if (!owner) throw new Error("audio_membership_unverified");
            const result = this.video
                ? await this.livekit.startRecording(room, owner, "", recordingId, "grid", false, true)
                : await this.livekit.startRecording(room, owner, "", recordingId, "grid", true);
            if (!result.egressId) throw new Error("audio_egress_identity_unavailable");
            this.egressId = result.egressId;
            if (result.roomName !== getLivekitRoomName(room)) throw new Error("audio_egress_room_mismatch");
            await journal.started(room, result.egressId);
            this.participants = participants.map((participant) => ({ ...participant }));
            this.participantUuids = new Map(verified.map((user) => [user.spaceUserId, user.uuid]));
            this.started = true;
        } catch (error) {
            this.disconnectPublishers(recordingId);
            access.close();
            if (this.egressId) {
                // If Egress returned an identity but failed our checks, stop it
                // even though the room and outcome still require reconciliation.
                try {
                    await this.livekit.stopRecording(this.egressId);
                } catch {
                    /* remain quarantined */
                }
            }
            if (!requested) {
                try {
                    await this.livekit.deleteRecordingRoomAndConfirm(room);
                } catch {
                    /* keep quarantined for reconciliation */
                }
            }
            throw error;
        }
    }

    getEgressId(): string | undefined {
        return this.egressId;
    }

    async verifyRunning(): Promise<void> {
        const access = this.access;
        if (!this.started || !access || this.participants.length < 2 || !this.membersStillMatch()) {
            throw new Error("audio_membership_unverified");
        }
        await this.livekit.confirmRecordingRoomParticipants(access);
        if (!this.membersStillMatch()) {
            throw new Error("audio_membership_unverified");
        }
    }

    getFinalArtifact(): FinalAudioArtifact | undefined {
        return this.finalArtifact;
    }

    /** The private audio object; this is what the journal's closed event and receipt hash. */
    getTransferred(): TransferredMedia | undefined {
        const transferred = this.transferred;
        return transferred ? { sha256: transferred.sha256, key: transferred.key, bytes: transferred.bytes } : undefined;
    }

    /** OPS-275: the private camera/screen composite, present only for a video recording. */
    getTransferredVideo(): TransferredMedia | undefined {
        return this.transferred?.video;
    }

    async stop(options: { quarantine: true; onStopped?: () => void }): Promise<void> {
        const access = this.access;
        const egressId = this.egressId;
        const recordingId = this.recordingId;
        if (!access || !egressId || !recordingId || !this.started) throw new Error("audio_egress_identity_unavailable");
        this.disconnectPublishers(recordingId);
        const room = access.getRoomName();
        await access.shutdown(
            async () => {
                await this.livekit.stopRecording(egressId);
                if (!(await this.confirmStopped(egressId, room, 15))) throw new Error("audio_egress_stop_unconfirmed");
                this.finalArtifact = await this.livekit.getFinalAudioArtifact(egressId, room, recordingId, this.video);
                options.onStopped?.();
            },
            (name) => this.livekit.deleteRecordingRoomAndConfirm(name),
        );
        const artifact = this.finalArtifact;
        if (!artifact || !this.transfer) throw new Error("audio_transfer_unavailable");
        const copied = await this.transfer(recordingId, artifact);
        if (this.video && !copied.video) throw new Error("video_transfer_unavailable");
        this.transferred = copied;
        this.access = undefined;
        this.egressId = undefined;
        this.recordingId = undefined;
        this.participants = [];
        this.participantUuids.clear();
        this.started = false;
    }

    private disconnectPublishers(recordingId: string): void {
        for (const spaceUserId of this.invited) {
            try {
                this.space.dispatchPrivateEvent({
                    spaceName: this.space.getSpaceName(),
                    receiverUserId: spaceUserId,
                    senderUserId: spaceUserId,
                    spaceEvent: {
                        event: {
                            $case: "automaticAudioDisconnectMessage",
                            automaticAudioDisconnectMessage: { recordingId },
                        },
                    },
                });
            } catch {
                /* room deletion and Egress shutdown must still be attempted */
            }
        }
        this.invited = [];
    }

    private async confirmParticipants(access: RecordingRoomAccess, remaining: number): Promise<boolean> {
        try {
            await this.livekit.confirmRecordingRoomParticipants(access);
            return true;
        } catch {
            if (remaining <= 1) return false;
            await this.wait();
            return this.confirmParticipants(access, remaining - 1);
        }
    }

    private async confirmStopped(egressId: string, room: string, remaining: number): Promise<boolean> {
        if (await this.livekit.confirmRecordingStopped(egressId, room)) return true;
        if (remaining <= 1) return false;
        await this.wait();
        return this.confirmStopped(egressId, room, remaining - 1);
    }

    private membersStillMatch(): boolean {
        return this.participants.every((participant) => {
            const user = this.resolveUser(participant.spaceUserId, participant.subject);
            return Boolean(user && user.uuid && this.participantUuids.get(participant.spaceUserId) === user.uuid);
        });
    }
}
