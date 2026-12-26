/** 安全にログへ出せる既知の符号だけを返す。未知の例外には個人情報や秘密が含まれ得る。 */
export function recordingFailureCode(error: unknown): string {
    const known = new Set([
        "audio_journal_participants_invalid",
        "audio_journal_participants_count_invalid",
        "audio_journal_participants_subject_duplicate",
        "audio_journal_participants_subject_invalid",
        "audio_journal_participants_email_duplicate",
        "audio_journal_participants_email_invalid",
        "audio_journal_request_failed",
        "audio_journal_ack_invalid",
        "audio_journal_state_invalid",
        "audio_journal_room_invalid",
        "audio_journal_unresolved",
        "audio_room_unresolved",
        "audio_only_required",
        "audio_recording_identity_invalid",
        "audio_journal_unavailable",
        "audio_membership_unverified",
        "audio_membership_changed",
        "audio_membership_changed_before_start",
        "audio_membership_changed_during_start",
        "audio_room_membership_unverified",
        "audio_egress_identity_unavailable",
        "audio_egress_room_mismatch",
        "audio_egress_start_failed",
        "audio_egress_unavailable",
        "audio_egress_unauthenticated",
        "audio_egress_permission_denied",
        "audio_egress_invalid_argument",
        "audio_egress_failed_precondition",
        "audio_egress_resource_exhausted",
        "audio_egress_deadline_exceeded",
        "audio_egress_not_found",
        "audio_egress_stop_unconfirmed",
        "audio_egress_not_complete",
        "audio_transfer_unavailable",
        "video_transfer_unavailable",
        "audio_lifecycle_closed",
        "audio_lifecycle_unresolved",
    ]);
    // Bound the traversal and only use a message that exactly matches the
    // allow-list. SDK errors can carry endpoint details or credentials in both
    // their message and their cause, so neither is ever emitted directly.
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
        if (known.has(current.message)) return current.message;
        current = current.cause;
    }
    return "unknown";
}

/**
 * OPS-490: the participants changed while the durable intent was being written, before any
 * Egress was requested, and the intent was closed as dirty. Nothing remote is left running,
 * so the lifecycle may evaluate the latest participants again (bounded, after they settle).
 * Every other start failure stays final.
 */
export class DeferredAudioStart extends Error {
    readonly deferred = true;
    constructor() {
        super("audio_membership_changed_before_start");
    }
}

export function isDeferredAudioStart(error: unknown): error is DeferredAudioStart {
    return error instanceof DeferredAudioStart;
}
