const PROBE_PATH = "/~/recording-probe/recording-probe.wam";

function parseUrl(value: string): URL | undefined {
    try {
        return new URL(value);
    } catch {
        return undefined;
    }
}

/**
 * OPS-434: only the two registered service principals can produce probe evidence.
 * A service token is never treated as a verified person in the normal office, and
 * the reserved `user:probe:` subjects can only be minted here.
 */
export function recordingProbeAccess(
    room: string,
    logged: boolean,
    subject: string | undefined,
    email: string | undefined,
    env: NodeJS.ProcessEnv,
): { subject: string; email: string } | undefined {
    const clients = [env.RECORDING_PROBE_CF_ACCESS_CLIENT_ID, env.RECORDING_WITNESS_CF_ACCESS_CLIENT_ID];
    const index = clients.findIndex((id) => id && subject === "service:" + id);
    if (subject?.startsWith("user:probe:")) throw new Error("probe_reserved_identity");
    const url = parseUrl(room);
    if (!url?.pathname.endsWith("/recording-probe.wam")) {
        if (index >= 0) throw new Error("probe_outside_map");
        return undefined;
    }
    if (
        !logged ||
        url.href !== env.RAYVEN_RECORDING_PROBE_MAP ||
        url.protocol !== "https:" ||
        url.pathname !== PROBE_PATH
    )
        throw new Error("probe_map_denied");
    // The operator may watch a manual run; the back never counts them as a probe subject.
    if (subject?.startsWith("user:") && email && email === env.RECORDING_PROBE_OPERATOR_EMAIL) return undefined;
    if (index < 0 || !clients.every((id) => id?.endsWith(".access")) || clients[0] === clients[1])
        throw new Error("probe_identity_denied");
    const role = index === 0 ? "speaker" : "witness";
    return { subject: "user:probe:" + role, email: role + "@recording-probe.invalid" };
}
