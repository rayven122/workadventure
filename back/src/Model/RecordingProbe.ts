import type { TrustedWorkAdventureArea } from "./WorkAdventureSchedule";

/** OPS-434: the only two subjects a probe recording may contain (minted by the pusher). */
export type ProbeSubjects = readonly [string, string];

const PROBE_MAP_FILE = "/recording-probe.wam";
const PROBE_PATH = "/~/recording-probe/recording-probe.wam";
const PROBE_AREA_ID = "8cb19fd5-adba-513e-b491-f78bf5826a89";
const PROBE_LIVEKIT_ROOM = "recording-probe-only";

function parseUrl(value: string): URL | undefined {
    try {
        return new URL(value);
    } catch {
        return undefined;
    }
}

/**
 * `undefined`: an ordinary map, recorded under the normal rules.
 * `false`: looks like the probe map but is not exactly the configured one; never record.
 * A dedicated map must never fall back to an ordinary recording.
 */
export function recordingProbe(
    roomUrl: string | undefined,
    area: TrustedWorkAdventureArea | undefined,
    expectedMap: string | undefined,
): ProbeSubjects | false | undefined {
    if (!roomUrl) return undefined;
    const map = parseUrl(roomUrl);
    if (!map) return roomUrl.includes(PROBE_MAP_FILE) ? false : undefined;
    if (!map.pathname.endsWith(PROBE_MAP_FILE)) return undefined;
    if (
        map.href !== expectedMap ||
        map.protocol !== "https:" ||
        map.pathname !== PROBE_PATH ||
        area?.id !== PROBE_AREA_ID ||
        !area.properties.some(
            (property) => property.type === "livekitRoomProperty" && property.roomName === PROBE_LIVEKIT_ROOM,
        )
    )
        return false;
    return ["user:probe:speaker", "user:probe:witness"];
}
