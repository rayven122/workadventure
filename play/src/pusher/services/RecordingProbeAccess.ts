/** Only the two registered service principals can produce probe evidence.
 * Never treat a service token as a verified person in the normal office. */
export function recordingProbeAccess(
    room: string,
    logged: boolean,
    subject: string | undefined,
    email: string | undefined,
    env: NodeJS.ProcessEnv,
) {
    const clients = [env.RECORDING_PROBE_CF_ACCESS_CLIENT_ID, env.RECORDING_WITNESS_CF_ACCESS_CLIENT_ID];
    const index = clients.findIndex((id) => id && subject === "service:" + id);
    if (subject?.startsWith("user:probe:")) throw new Error("probe_reserved_identity");
    const url = new URL(room);
    if (!url.pathname.endsWith("/recording-probe.wam")) {
        if (index >= 0) throw new Error("probe_outside_map");
        return;
    }
    if (!logged || url.href !== env.RAYVEN_RECORDING_PROBE_MAP || url.protocol !== "https:" ||
        url.pathname !== "/~/recording-probe/recording-probe.wam") throw new Error("probe_map_denied");
    if (subject?.startsWith("user:") && email && email === env.RECORDING_PROBE_OPERATOR_EMAIL) return;
    if (index < 0 || !clients.every((id) => id?.endsWith(".access")) || clients[0] === clients[1])
        throw new Error("probe_identity_denied");
    const role = index === 0 ? "speaker" : "witness";
    return { subject: "user:probe:" + role, email: role + "@recording-probe.invalid" };
}
