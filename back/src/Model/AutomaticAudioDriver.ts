import type { SpaceUser } from "@workadventure/messages";
import type { AudioLifecycleDriver, AudioParticipant } from "./AutomaticAudioLifecycle";
import type { IRecordingManager } from "./RecordingManager";

/**
 * Connects the lifecycle to the existing Egress recording manager.  Its output
 * must be directed to dedicated quarantine storage by the Egress configuration.
 * This driver does not publish artifacts or attest participant history.
 */
export class AutomaticAudioDriver implements AudioLifecycleDriver {
    private egressId: string | undefined;

    constructor(
        private readonly recordings: IRecordingManager,
        private readonly resolveUser: (spaceUserId: string, subject: string) => SpaceUser | undefined,
        private readonly confirmStopped: (egressId: string) => Promise<boolean>,
        private readonly wait: () => Promise<void> = () =>
            new Promise((resolve) => {
                setTimeout(resolve, 1_000);
            }),
    ) {}

    async start(participants: readonly AudioParticipant[]): Promise<void> {
        if (this.egressId || this.recordings.isRecording) throw new Error("recording_already_active");
        if (process.env.RAYVEN_AUTO_AUDIO_ONLY !== "true") throw new Error("audio_only_required");
        // Resolve every subject again immediately before starting, not merely
        // the participant used as the recording manager's owner.
        const users = participants.map((member) => this.resolveUser(member.spaceUserId, member.subject));
        if (users.length < 2 || users.some((user) => !user)) throw new Error("audio_membership_unverified");
        const owner = users[0];
        if (!owner) throw new Error("audio_membership_unverified");
        await this.recordings.startRecording(owner, true);
        const egressId = this.recordings.getRecordingEgressId?.();
        if (!egressId) throw new Error("audio_egress_identity_unavailable");
        this.egressId = egressId;
    }

    async stop(_options: { quarantine: true }): Promise<void> {
        const egressId = this.egressId;
        if (!egressId) throw new Error("audio_egress_identity_unavailable");
        await this.recordings.stopRecordingByServer();
        if (await this.confirmStop(egressId, 15)) {
            this.egressId = undefined;
            return;
        }
        // The lifecycle will stay failed; an operator must reconcile this ID.
        throw new Error("audio_egress_stop_unconfirmed");
    }

    private async confirmStop(egressId: string, remaining: number): Promise<boolean> {
        if (await this.confirmStopped(egressId)) return true;
        if (remaining <= 1) return false;
        await this.wait();
        return this.confirmStop(egressId, remaining - 1);
    }
}
