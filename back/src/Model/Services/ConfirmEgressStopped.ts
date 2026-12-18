import { EgressStatus } from "livekit-server-sdk";

type EgressState = { egressId: string; roomName: string; status: EgressStatus };

/** A stop request alone is not evidence that recording has stopped. */
export async function confirmEgressStopped(
    expectedId: string,
    expectedRoom: string,
    listEgress: () => Promise<EgressState[]>,
): Promise<boolean> {
    if (!expectedId || !expectedRoom) return false;
    const entries = (await listEgress()).filter((entry) => entry.egressId === expectedId);
    if (entries.length !== 1 || entries[0].roomName !== expectedRoom) return false;
    return [
        EgressStatus.EGRESS_COMPLETE,
        EgressStatus.EGRESS_FAILED,
        EgressStatus.EGRESS_ABORTED,
        EgressStatus.EGRESS_LIMIT_REACHED,
    ].includes(entries[0].status);
}
