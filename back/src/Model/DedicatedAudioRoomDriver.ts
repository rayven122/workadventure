import type { SpaceUser } from "@workadventure/messages";
import type { ICommunicationSpace } from "./Interfaces/ICommunicationSpace";
import type { AudioLifecycleDriver, AudioParticipant } from "./AutomaticAudioLifecycle";
import { RecordingRoomAccess } from "./RecordingRoomAccess";
import { getLivekitRoomName, type LiveKitService } from "./Services/LivekitService";

/** Disposable-room transport. Recordings remain quarantined; this does not
 * attest membership during recording or authorize access to any artifact. */
export class DedicatedAudioRoomDriver implements AudioLifecycleDriver {
    private access: RecordingRoomAccess | undefined;
    private egressId: string | undefined;
    private started = false;
    constructor(
        private readonly space: ICommunicationSpace,
        private readonly livekit: LiveKitService,
        private readonly resolveUser: (id: string, subject: string) => SpaceUser | undefined,
        private readonly wait: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 1_000)),
    ) {}

    async start(participants: readonly AudioParticipant[], recordingId?: string): Promise<void> {
        if (this.started || this.access) throw new Error("audio_room_unresolved");
        if (process.env.RAYVEN_AUTO_AUDIO_ONLY !== "true") throw new Error("audio_only_required");
        if (!recordingId || !/^[0-9a-f-]{36}$/.test(recordingId)) throw new Error("audio_recording_identity_invalid");
        const users = participants.map((member) => this.resolveUser(member.spaceUserId, member.subject));
        if (users.length < 2 || users.some((user) => !user || !user.uuid)) throw new Error("audio_membership_unverified");
        const verified = users as SpaceUser[];
        const access = new RecordingRoomAccess(verified.map((user) => ({ spaceUserId: user.spaceUserId, uuid: user.uuid })));
        this.access = access;
        const room = access.getRoomName();
        let requested = false;
        try {
            await this.livekit.createRoom(room);
            for (let i = 0; i < verified.length; i++) {
                const user = verified[i];
                const member = participants[i];
                if (!user || !member || this.resolveUser(member.spaceUserId, member.subject)?.uuid !== user.uuid) throw new Error("audio_membership_changed");
                const token = await this.livekit.generateRecordingRoomToken(access, user);
                this.space.dispatchPrivateEvent({ spaceName: this.space.getSpaceName(), receiverUserId: user.spaceUserId,
                    senderUserId: user.spaceUserId, spaceEvent: { event: { $case: "livekitInvitationMessage",
                        livekitInvitationMessage: { token, serverUrl: this.livekit.getLivekitFrontendUrl() } } } });
            }
            let ready = false;
            for (let i = 0; i < 15; i++) {
                try { await this.livekit.confirmRecordingRoomParticipants(access); ready = true; break; }
                catch { if (i === 14) throw new Error("audio_room_membership_unverified"); await this.wait(); }
            }
            if (!ready || participants.some((member, i) => this.resolveUser(member.spaceUserId, member.subject)?.uuid !== verified[i]?.uuid)) {
                throw new Error("audio_membership_changed");
            }
            // Once the request leaves this process, failure may still have created
            // an Egress. Never delete or reuse the room without reconciliation.
            requested = true;
            const owner = verified[0];
            if (!owner) throw new Error("audio_membership_unverified");
            const result = await this.livekit.startRecording(room, owner, "", recordingId, "grid", true);
            if (!result.egressId) throw new Error("audio_egress_identity_unavailable");
            this.egressId = result.egressId;
            if (result.roomName !== getLivekitRoomName(room)) throw new Error("audio_egress_room_mismatch");
            this.started = true;
        } catch (error) {
            access.close();
            if (this.egressId) {
                // If Egress returned an identity but failed our checks, stop it
                // even though the room and outcome still require reconciliation.
                try { await this.livekit.stopRecording(this.egressId); } catch { /* remain quarantined */ }
            }
            if (!requested) {
                try { await this.livekit.deleteRecordingRoomAndConfirm(room); } catch { /* keep quarantined for reconciliation */ }
            }
            throw error;
        }
    }

    getEgressId(): string | undefined {
        return this.egressId;
    }

    async stop(_options: { quarantine: true }): Promise<void> {
        const access = this.access;
        const egressId = this.egressId;
        if (!access || !egressId || !this.started) throw new Error("audio_egress_identity_unavailable");
        const room = access.getRoomName();
        await access.shutdown(async () => {
            await this.livekit.stopRecording(egressId);
            for (let i = 0; i < 15; i++) {
                if (await this.livekit.confirmRecordingStopped(egressId, room)) return;
                await this.wait();
            }
            throw new Error("audio_egress_stop_unconfirmed");
        }, (name) => this.livekit.deleteRecordingRoomAndConfirm(name));
        this.access = undefined;
        this.egressId = undefined;
        this.started = false;
    }
}
