import type { SpaceUser } from "@workadventure/messages";
import type { ICommunicationSpace } from "./Interfaces/ICommunicationSpace";
import type {
    AudioLifecycleDriver,
    AudioParticipant,
    AudioRecordingJournal,
    UploadCredentials,
    UploadMedia,
} from "./AutomaticAudioLifecycle";
import { RecordingRoomAccess } from "./RecordingRoomAccess";
import { automaticVideoEnabled, getLivekitRoomName, type LiveKitService } from "./Services/LivekitService";
import type { FinalAudioArtifact } from "./AutomaticAudioArtifact";
import type { TransferredAutomaticMedia, TransferredMedia } from "./AutomaticAudioTransfer";
import type { AutomaticIceServer, AutomaticTurnIssuer } from "./CloudflareTurn";

/** Disposable-room transport. Recordings remain quarantined; this does not
 * attest membership during recording or authorize access to any artifact. */
export class DedicatedAudioRoomDriver implements AudioLifecycleDriver {
    private access: RecordingRoomAccess | undefined;
    private egressId: string | undefined;
    /** OPS-275: the separate screen-share composite; optional and never journaled. */
    private screenEgressId: string | undefined;
    private screenSeen = false;
    private screenAmbiguous = false;
    private started = false;
    private recordingId: string | undefined;
    private finalArtifact: FinalAudioArtifact | undefined;
    private transferred: TransferredAutomaticMedia | undefined;
    /** Fixed per recording so a flag change mid-recording cannot mix modes. */
    private video = false;
    private invited: string[] = [];
    private participants: AudioParticipant[] = [];
    private participantUuids = new Map<string, string>();
    private journal: AudioRecordingJournal | undefined;
    /** OPS-290: approved participants seen ACTIVE in the recording room during this recording. */
    private connected = new Set<string>();
    /** OPS-290: subjects never seen in the recording room, kept after stop for the receipt. */
    private missing: string[] | undefined;
    /** OPS-294: TURN usernames handed out for this recording, revoked when the publishers leave. */
    private turnUsernames: string[] = [];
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
            screen: FinalAudioArtifact | undefined,
            issue: (media: readonly UploadMedia[]) => Promise<UploadCredentials>,
        ) => Promise<TransferredAutomaticMedia>,
        private readonly turn?: AutomaticTurnIssuer,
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
        this.journal = journal;
        this.recordingId = recordingId;
        this.finalArtifact = undefined;
        this.transferred = undefined;
        this.video = automaticVideoEnabled();
        this.screenEgressId = undefined;
        this.screenSeen = false;
        this.screenAmbiguous = false;
        this.connected = new Set();
        this.missing = undefined;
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
                const iceServers = await this.issueIceServers();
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
                                iceServers,
                            },
                        },
                    },
                });
            }, Promise.resolve());
            // OPS-290: wait for everyone, but record whoever connected. Someone who cannot
            // reach the recording room is reported as missing instead of stopping everyone.
            const connected = await this.confirmParticipants(access, 15);
            if (connected.size === 0) throw new Error("audio_room_membership_unverified");
            this.connected = connected;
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
            if (this.video) await this.startScreen(room, owner, recordingId);
            this.participants = participants.map((participant) => ({ ...participant }));
            this.participantUuids = new Map(verified.map((user) => [user.spaceUserId, user.uuid]));
            this.started = true;
        } catch (error) {
            this.disconnectPublishers(recordingId);
            access.close();
            await this.stopScreen();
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

    private recordingEgressIds(): string[] {
        return [this.egressId, this.screenEgressId].filter((id): id is string => !!id);
    }

    async verifyRunning(): Promise<void> {
        const access = this.access;
        if (!this.started || !access || this.participants.length < 2 || !this.membersStillMatch()) {
            throw new Error("audio_membership_unverified");
        }
        const connected = await this.livekit.confirmRecordingRoomParticipants(access, this.recordingEgressIds());
        if (!this.membersStillMatch()) {
            throw new Error("audio_membership_unverified");
        }
        for (const id of connected) this.connected.add(id);
        if (this.video && this.screenEgressId) {
            // Sampled with the heartbeat. More than one share (or an unknown count) makes the
            // screen recording ambiguous, and the ledger then receives no screen at all.
            try {
                const shares = await this.livekit.countRecordingRoomScreenShares(access);
                if (shares > 0) this.screenSeen = true;
                if (shares > 1) this.screenAmbiguous = true;
            } catch {
                this.screenAmbiguous = true;
            }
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

    /** OPS-275: the private camera composite (with audio), present only for a video recording. */
    getTransferredVideo(): TransferredMedia | undefined {
        return this.transferred?.video;
    }

    /** OPS-275: the private screen-share recording, present only when exactly one share was seen. */
    getTransferredScreen(): TransferredMedia | undefined {
        return this.transferred?.screen;
    }

    async stop(options: { quarantine: true; onStopped?: () => void }): Promise<void> {
        const access = this.access;
        const egressId = this.egressId;
        const recordingId = this.recordingId;
        if (!access || !egressId || !recordingId || !this.started) throw new Error("audio_egress_identity_unavailable");
        // OPS-290: a last look before stopping; anyone never seen is reported as missing.
        try {
            for (const id of await this.livekit.confirmRecordingRoomParticipants(access, this.recordingEgressIds()))
                this.connected.add(id);
        } catch {
            /* the heartbeat already fails closed on a mismatch; keep what was seen */
        }
        this.missing = this.participants
            .filter((participant) => !this.connected.has(participant.spaceUserId))
            .map((participant) => participant.subject);
        this.disconnectPublishers(recordingId);
        const room = access.getRoomName();
        let screenArtifact: FinalAudioArtifact | undefined;
        await access.shutdown(
            async () => {
                // OPS-791: the Egress may already be ending because everyone left, and then refuses
                // the request. Only the confirmed terminal state below decides whether it stopped.
                let stopError: unknown;
                try {
                    await this.livekit.stopRecording(egressId);
                } catch (error) {
                    stopError = error;
                }
                const screen = await this.stopScreen();
                if (!(await this.confirmStopped(egressId, room, 15)))
                    throw new Error("audio_egress_stop_unconfirmed", { cause: stopError });
                try {
                    this.finalArtifact = await this.livekit.getFinalAudioArtifact(
                        egressId,
                        room,
                        recordingId,
                        this.video,
                    );
                } catch {
                    // The Egress is proven stopped: an unusable file must not leave the room behind.
                    return;
                }
                screenArtifact = await this.readScreen(screen, room, recordingId);
                options.onStopped?.();
            },
            (name) => this.livekit.deleteRecordingRoomAndConfirm(name),
        );
        const artifact = this.finalArtifact;
        const issue = this.journal?.uploadCredentials?.bind(this.journal);
        if (!artifact) throw new Error("audio_egress_not_complete");
        if (!this.transfer || !issue) throw new Error("audio_transfer_unavailable");
        const copied = await this.transfer(recordingId, artifact, screenArtifact, issue);
        if (this.video && !copied.video) throw new Error("video_transfer_unavailable");
        this.transferred = copied;
        this.access = undefined;
        this.egressId = undefined;
        this.screenEgressId = undefined;
        this.recordingId = undefined;
        this.journal = undefined;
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
        this.revokeTurn();
    }

    /** No relay is not a failure: people on the office network still connect directly. */
    private async issueIceServers(): Promise<AutomaticIceServer[]> {
        if (!this.turn) return [];
        try {
            const servers = await this.turn.issue();
            for (const server of servers) if (server.username) this.turnUsernames.push(server.username);
            return servers;
        } catch {
            console.error("automatic_turn_unavailable");
            return [];
        }
    }

    private revokeTurn(): void {
        const turn = this.turn;
        const usernames = [...new Set(this.turnUsernames)];
        this.turnUsernames = [];
        if (!turn) return;
        for (const username of usernames) {
            turn.revoke(username).catch(() => console.error("automatic_turn_revoke_failed"));
        }
    }

    /** A screen composite that fails to start only drops the optional screen recording. */
    private async startScreen(room: string, owner: SpaceUser, recordingId: string): Promise<void> {
        try {
            const screen = await this.livekit.startRecording(room, owner, "", recordingId, "grid", false, true, true);
            if (!screen.egressId) throw new Error("screen_egress_identity_unavailable");
            this.screenEgressId = screen.egressId;
            if (screen.roomName !== getLivekitRoomName(room)) throw new Error("screen_egress_room_mismatch");
        } catch (error) {
            this.screenAmbiguous = true;
            console.error("automatic_screen_unavailable", error);
        }
    }

    /** Stop the screen composite if one was started; returns its id for reading the result. */
    private async stopScreen(): Promise<string | undefined> {
        const screenEgressId = this.screenEgressId;
        if (!screenEgressId) return undefined;
        try {
            await this.livekit.stopRecording(screenEgressId);
        } catch {
            this.screenAmbiguous = true;
        }
        return screenEgressId;
    }

    /** The screen file is kept only when exactly one share was ever sampled and it ended cleanly. */
    private async readScreen(
        screenEgressId: string | undefined,
        room: string,
        recordingId: string,
    ): Promise<FinalAudioArtifact | undefined> {
        if (!screenEgressId || !this.screenSeen || this.screenAmbiguous) return undefined;
        try {
            if (!(await this.confirmStopped(screenEgressId, room, 15))) return undefined;
            return await this.livekit.getFinalAudioArtifact(screenEgressId, room, recordingId, "screen");
        } catch {
            return undefined;
        }
    }

    /**
     * OPS-290: the approved identities ACTIVE once everyone is in, or at the last try.
     * A failed last try (an unknown or mismatched participant) yields none: fail closed.
     */
    private async confirmParticipants(access: RecordingRoomAccess, remaining: number): Promise<Set<string>> {
        let connected = new Set<string>();
        try {
            connected = await this.livekit.confirmRecordingRoomParticipants(access);
            if (connected.size === this.invited.length) return connected;
        } catch {
            connected = new Set();
        }
        if (remaining <= 1) return connected;
        await this.wait();
        return this.confirmParticipants(access, remaining - 1);
    }

    /** OPS-290: subjects of this recording's participants who never reached the recording room. */
    getMissingSubjects(): string[] | undefined {
        return this.missing ? [...this.missing] : undefined;
    }

    private async confirmStopped(egressId: string, room: string, remaining: number): Promise<boolean> {
        try {
            if (await this.livekit.confirmRecordingStopped(egressId, room)) return true;
        } catch {
            /* OPS-791: a failed lookup proves nothing; ask again while tries remain */
        }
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
