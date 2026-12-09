import { randomUUID } from "crypto";
import type { SpaceUser } from "@workadventure/messages";

type ApprovedParticipant = { spaceUserId: string; uuid: string };

/**
 * Prototype for a disposable recording-only LiveKit room. The caller must
 * obtain this snapshot from authenticated, current, unanimous consent; this
 * class does not collect consent, move tracks or stop Egress.
 */
export class RecordingRoomAccess {
    private readonly roomName = `rayven-recording-${randomUUID()}`;
    private readonly approved = new Map<string, string>();
    private readonly issued = new Set<string>();
    private closed = false;
    private shutdownPromise: Promise<void> | undefined;
    private destroyed = false;

    constructor(participants: readonly ApprovedParticipant[]) {
        if (participants.length === 0) throw new Error("Recording participants are required");
        const identities = new Set<string>();
        for (const participant of participants) {
            if (!participant.spaceUserId || !participant.uuid || this.approved.has(participant.spaceUserId) || identities.has(participant.uuid)) {
                throw new Error("Recording participants must be uniquely authenticated");
            }
            this.approved.set(participant.spaceUserId, participant.uuid);
            identities.add(participant.uuid);
        }
    }

    public getRoomName(): string {
        return this.roomName;
    }

    public async issueToken(
        authenticatedUser: SpaceUser,
        generateToken: (roomName: string, user: SpaceUser) => Promise<string>,
    ): Promise<string> {
        const { spaceUserId, uuid } = authenticatedUser;
        if (this.closed || !uuid || this.approved.get(spaceUserId) !== uuid || this.issued.has(spaceUserId)) {
            throw new Error("Recording room admission denied");
        }
        // Mark before awaiting so two requests cannot obtain simultaneous tokens.
        // A failed issuance is not retried for the same room: create a new room.
        this.issued.add(spaceUserId);
        const token = await generateToken(this.roomName, authenticatedUser);
        // Consent might have been withdrawn while token generation was in flight.
        if (this.closed) throw new Error("Recording room admission denied");
        return token;
    }

    /** Stops future issuance only. Issued tokens are not revoked. */
    public close(): void {
        this.closed = true;
    }

    /**
     * Withdraw access immediately; destroy this room only after the exact Egress
     * is known to be terminal. The caller must supply authenticated operations.
     */
    public async shutdown(stopAndConfirm: () => Promise<void>, destroyRoom: (name: string) => Promise<void>): Promise<void> {
        this.close();
        if (this.destroyed) return;
        if (this.shutdownPromise) return this.shutdownPromise;
        const operation = (async () => {
            await stopAndConfirm();
            await destroyRoom(this.roomName);
            this.destroyed = true;
        })();
        this.shutdownPromise = operation;
        try {
            await operation;
        } finally {
            if (this.shutdownPromise === operation) this.shutdownPromise = undefined;
        }
    }
}
