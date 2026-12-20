import type { AreaData } from "@workadventure/map-editor";
import { RestrictedRightsPropertyData } from "@workadventure/map-editor";
import { slugifyJitsiRoomName } from "@workadventure/shared-utils/src/Jitsi/slugify";
import type { TrustedWorkAdventureArea } from "./WorkAdventureSchedule";
import { isTheLivekitAreaForSpace } from "./WorkAdventureSchedule";

/**
 * Server-side enforcement of WAM areas restricted by tags (OPS-485, docs/agent/intern-boundary.md).
 *
 * The map's `restrictedRightsPropertyData` (readTags / writeTags) is otherwise enforced only by the
 * client's collision layer. When `RAYVEN_AREA_BOUNDARY_ENFORCED=true`, the back also refuses positions,
 * proximity bubbles and meeting-room spaces inside an area to a user who holds none of its tags.
 * The tags come from the pusher (the trusted role source), never from the client.
 */

type Rect = Pick<AreaData, "x" | "y" | "width" | "height">;
type Point = { x: number; y: number };

export interface RestrictedZone {
    readonly rect: Rect;
    /** Any one of these tags grants access. Empty means nobody may enter (malformed property). */
    readonly tags: readonly string[];
}

/** Where a user is held when their first position is inside a zone they cannot enter: off the map, alone. */
export const PARKED_POSITION: Readonly<Point> = Object.freeze({ x: -100000, y: -100000 });

export function isAreaBoundaryEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.RAYVEN_AREA_BOUNDARY_ENFORCED === "true";
}

/**
 * Restricted zones of the map. Mirrors GameMapAreas.getAreaRightPropertyData: a property whose tag
 * lists are both empty restricts nothing. A property that fails to parse fails closed (nobody enters).
 */
export function restrictedZones(areas: Iterable<AreaData>): RestrictedZone[] {
    const zones: RestrictedZone[] = [];
    for (const area of areas) {
        for (const property of area.properties ?? []) {
            if (property.type !== "restrictedRightsPropertyData") continue;
            const parsed = RestrictedRightsPropertyData.safeParse(property);
            if (!parsed.success) {
                zones.push({ rect: area, tags: [] });
                continue;
            }
            const tags = [...parsed.data.readTags, ...parsed.data.writeTags];
            if (tags.length > 0) zones.push({ rect: area, tags });
        }
    }
    return zones;
}

/** Strictly inside: a player standing exactly on the border (next to the client's collision) stays outside. */
export function isStrictlyInside(position: Point, rect: Rect): boolean {
    return (
        position.x > rect.x &&
        position.x < rect.x + rect.width &&
        position.y > rect.y &&
        position.y < rect.y + rect.height
    );
}

function rectsOverlap(a: Rect, b: Rect): boolean {
    return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

export function canEnterZone(zone: RestrictedZone, userTags: readonly string[]): boolean {
    return zone.tags.some((tag) => userTags.includes(tag));
}

/** The zones containing this position that the user cannot enter. */
function forbiddenZonesAt(
    zones: readonly RestrictedZone[],
    position: Point,
    userTags: readonly string[],
): RestrictedZone[] {
    return zones.filter((zone) => isStrictlyInside(position, zone.rect) && !canEnterZone(zone, userTags));
}

/** A non-finite coordinate is never accepted. */
export function canStandAt(zones: readonly RestrictedZone[], position: Point, userTags: readonly string[]): boolean {
    if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) return false;
    return forbiddenZonesAt(zones, position, userTags).length === 0;
}

export interface BoundaryMember {
    getPosition(): Point;
    readonly tags: readonly string[];
}

/**
 * Two users may share a bubble only if each can enter every restricted zone the other stands in.
 * This blocks conversations across a zone's wall while keeping two members of the zone free.
 */
export function canShareProximity(zones: readonly RestrictedZone[], a: BoundaryMember, b: BoundaryMember): boolean {
    if (zones.length === 0) return true;
    return canStandAt(zones, b.getPosition(), a.tags) && canStandAt(zones, a.getPosition(), b.tags);
}

/** A meeting-room area that overlaps a zone the user cannot enter is closed to that user. */
export function canUseArea(zones: readonly RestrictedZone[], area: Rect, userTags: readonly string[]): boolean {
    return zones.every((zone) => !rectsOverlap(area, zone.rect) || canEnterZone(zone, userTags));
}

/**
 * OPS-529: whether this area's LiveKit meeting room is this space, as the browser names it. The front keeps a
 * non-blank room name untrimmed (AreasPropertiesListener.handleLivekitRoomPropertyOnEnter) while the shared
 * matcher trims it, so a name with leading or trailing spaces would slip past the boundary. Either form counts.
 */
export function isMeetingRoomAreaForSpace(area: TrustedWorkAdventureArea, roomUrl: string, spaceName: string): boolean {
    if (isTheLivekitAreaForSpace(area, roomUrl, spaceName)) return true;
    return area.properties.some((property) => {
        if (property.type !== "livekitRoomProperty") return false;
        const roomName = property.roomName ?? "";
        const roomId = roomName.trim().length === 0 ? property.id : roomName;
        return roomId !== undefined && slugifyJitsiRoomName(roomId, roomUrl).trim() === spaceName;
    });
}
