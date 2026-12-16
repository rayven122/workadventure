/** 安全にログへ出せる既知の符号だけを返す。未知の例外には個人情報や秘密が含まれ得る。 */
export function recordingFailureCode(error: unknown): string {
    const known = new Set([
        "audio_journal_participants_invalid",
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
        "audio_lifecycle_closed",
        "audio_lifecycle_unresolved",
    ]);
    return error instanceof Error && known.has(error.message) ? error.message : "unknown";
}
