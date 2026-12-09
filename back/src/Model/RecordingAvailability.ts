/** The required server-side consent and admission integration is not ready. */
export function recordingAvailable(consentRequired: string | undefined): boolean {
    return consentRequired !== "true";
}
