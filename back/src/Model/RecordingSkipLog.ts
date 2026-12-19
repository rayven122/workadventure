import { createHash } from "node:crypto";

/** What kind of conversation a space carries, as proven by the back's own state. */
export type RecordingTarget = "bubble" | "meeting_room";

export type RecordingSkipReason =
    /** The space is neither a proximity bubble nor a meeting-room area. */
    | "not_target"
    /** The room's map (WAM) is not loaded, so a meeting-room area cannot be proven. */
    | "map_unavailable"
    /** A required setting is missing or invalid; `settings` names which (codes only). */
    | "config_missing"
    /** A participant is not logged in, has left, or is not proven to be in the bubble / area. */
    | "unverified_participant"
    /** A configured bot (not a person) was left out of the participants; codes only. */
    | "bot_participant_excluded"
    /** Only one participant: nothing to record. */
    | "single_participant"
    /** Starting the recording failed (Egress, journal, credentials...). */
    | "start_failed"
    /** Stopping the previous segment failed; this space will not record again. */
    | "stop_failed"
    /** An earlier failure in this space blocks any further recording. */
    | "previous_failure";

type Write = (line: string) => void;

/**
 * Counts only. This is deliberately insufficient to identify a person or to
 * reconstruct a membership list.
 */
export type RecordingMembershipState = {
    members: number;
    logged: number;
    verified: number;
    subjectPresent: number;
    subjectUserPrefixed: number;
    emailPresent: number;
};

/**
 * Logs why a space was not recorded, once per (space, reason), with codes only:
 * never a user name, email, meeting title or room URL. The space is identified by
 * a short one-way hash so log lines of one space can be correlated.
 */
export class RecordingSkipLog {
    private readonly seen = new Set<RecordingSkipReason>();
    private readonly space: string;
    private membershipState: string | undefined;

    constructor(
        spaceName: string,
        private readonly target: RecordingTarget | "none",
        private readonly write: Write = (line) => console.log(line),
    ) {
        this.space = createHash("sha256").update(spaceName).digest("hex").slice(0, 12);
    }

    report(reason: RecordingSkipReason, settings?: readonly string[]): void {
        if (this.seen.has(reason)) return;
        this.seen.add(reason);
        this.write(
            JSON.stringify({
                event: "automatic_audio_skipped",
                reason,
                target: this.target,
                space: this.space,
                ...(settings && settings.length > 0 ? { settings: [...settings] } : {}),
            }),
        );
    }

    /**
     * Emits a changed aggregate at most once. It never includes an identity,
     * a claim value, a user id, or an email address.
     */
    reportMembershipState(state: RecordingMembershipState): void {
        const key = JSON.stringify(state);
        if (this.membershipState === key) return;
        this.membershipState = key;
        this.write(
            JSON.stringify({
                event: "automatic_audio_membership_state",
                target: this.target,
                space: this.space,
                ...state,
            }),
        );
    }
}
