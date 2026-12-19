import type { TrustedWorkAdventureArea } from "./WorkAdventureSchedule";

export type ProbeSubjects = readonly [string, string];

/** A dedicated map must never fall back to an ordinary recording. */
export function recordingProbe(
    roomUrl: string | undefined,
    area: TrustedWorkAdventureArea | undefined,
    expectedMap: string | undefined,
): ProbeSubjects | false | undefined {
    if (!roomUrl) return undefined;
    if (!URL.canParse(roomUrl)) return false;
    const map = new URL(roomUrl);
    if (!map.pathname.endsWith("/recording-probe.wam")) return undefined;
    if (
        map.href !== expectedMap ||
        map.protocol !== "https:" ||
        map.pathname !== "/~/recording-probe/recording-probe.wam" ||
        area?.id !== "8cb19fd5-adba-513e-b491-f78bf5826a89" ||
        !area.properties.some((p) => p.type === "livekitRoomProperty" && p.roomName === "recording-probe-only")
    ) return false;
    return ["user:probe:speaker", "user:probe:witness"];
}
