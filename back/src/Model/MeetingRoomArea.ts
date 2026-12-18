import { isTheLivekitAreaForSpace, type TrustedWorkAdventureArea } from "./WorkAdventureSchedule";

/**
 * The single WAM area whose LiveKit meeting room is this space, or undefined when
 * none or several match. Only server-held map data is used.
 */
export function findMeetingRoomArea(
    areas: readonly TrustedWorkAdventureArea[],
    roomUrl: string,
    localSpaceName: string,
): TrustedWorkAdventureArea | undefined {
    const matches = areas.filter((area) => isTheLivekitAreaForSpace(area, roomUrl, localSpaceName));
    return matches.length === 1 ? matches[0] : undefined;
}

/** Same inclusive rectangle test as the back's own area events (GameRoom.isPositionInArea). */
export function isPositionInsideArea(
    position: { x: number; y: number },
    area: Pick<TrustedWorkAdventureArea, "x" | "y" | "width" | "height">,
): boolean {
    return (
        Number.isFinite(position.x) &&
        Number.isFinite(position.y) &&
        position.x >= area.x &&
        position.x <= area.x + area.width &&
        position.y >= area.y &&
        position.y <= area.y + area.height
    );
}

type RoomMember = { isLogged: boolean; disconnected: boolean; getPosition(): { x: number; y: number } };

/**
 * A meeting-room participant is verified only when one of their connections in this
 * room is logged in, still connected, and its server-tracked position is inside the area.
 */
export function isVerifiedMeetingRoomMember(
    connections: Iterable<RoomMember>,
    area: TrustedWorkAdventureArea | undefined,
): boolean {
    if (!area) return false;
    for (const user of connections) {
        if (user.isLogged && !user.disconnected && isPositionInsideArea(user.getPosition(), area)) return true;
    }
    return false;
}
