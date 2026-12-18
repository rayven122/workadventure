import { createHash } from "node:crypto";
import { z } from "zod";
import { slugifyJitsiRoomName } from "@workadventure/shared-utils/src/Jitsi/slugify";

const scheduleResponse = z.object({
    items: z
        .array(
            z.object({
                scheduleId: z.string().uuid(),
                entry: z.string().max(200).nullable(),
                moveTo: z.string().max(200).nullable(),
                startsAt: z.string().datetime({ offset: true }),
                endsAt: z.string().datetime({ offset: true }),
            }),
        )
        .max(100),
});

export type ScheduledWorkAdventureRoom = {
    scheduleId: string;
    entry: string | undefined;
    moveTo: string | undefined;
    startsAt: number;
    endsAt: number;
};

export type TrustedWorkAdventureLocation = {
    mapUrl: string;
    entry: string | undefined;
    moveTo: string | undefined;
};

/** The small, server-owned WAM projection needed to prove a meeting location. */
export type TrustedWorkAdventureArea = {
    id: string;
    name: string;
    x: number;
    y: number;
    width: number;
    height: number;
    properties: readonly { type: string; id?: string; roomName?: string }[];
};

export type ResolvedScheduledWorkAdventureRoom = ScheduledWorkAdventureRoom & {
    location: TrustedWorkAdventureLocation;
};

function normalizeMapUrl(value: string): string {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash)
        throw new Error("workadventure_schedule_map_invalid");
    return url.toString();
}

/** This exact input is shared with the meetings ledger reservation matcher. */
export function workAdventureScheduleKey(location: TrustedWorkAdventureLocation): string {
    const mapUrl = normalizeMapUrl(location.mapUrl);
    return createHash("sha256")
        .update(`${mapUrl}\0${location.entry ?? ""}\0${location.moveTo ?? ""}`)
        .digest("hex");
}

/**
 * A schedule can start a recording only when server-side map/entry/position
 * resolution identifies exactly one currently active reservation. Client URL
 * fragments must never be passed here directly.
 */
export function matchScheduledWorkAdventureRoom(
    schedules: readonly ScheduledWorkAdventureRoom[],
    location: TrustedWorkAdventureLocation,
    now: number,
): ScheduledWorkAdventureRoom | undefined {
    if (!Number.isSafeInteger(now) || now <= 0) throw new Error("workadventure_schedule_time_invalid");
    const matches = schedules.filter(
        (schedule) =>
            schedule.entry === location.entry &&
            schedule.moveTo === location.moveTo &&
            schedule.startsAt <= now &&
            now <= schedule.endsAt,
    );
    return matches.length === 1 ? matches[0] : undefined;
}

function positionIsInsideArea(moveTo: string, area: TrustedWorkAdventureArea): boolean {
    const match = /^(?<x>-?\d+(?:\.\d+)?),(?<y>-?\d+(?:\.\d+)?)$/.exec(moveTo);
    if (!match?.groups) return false;
    const x = Number(match.groups.x);
    const y = Number(match.groups.y);
    return (
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        x >= area.x &&
        x < area.x + area.width &&
        y >= area.y &&
        y < area.y + area.height
    );
}

export function isTheLivekitAreaForSpace(area: TrustedWorkAdventureArea, roomUrl: string, spaceName: string): boolean {
    return area.properties.some((property) => {
        if (property.type !== "livekitRoomProperty") return false;
        // Keep a nonblank name byte-for-byte. The client only trims to decide
        // whether it must fall back to the property id; trimming before the
        // slug hash would select a different LiveKit room.
        const roomId = property.roomName?.trim() ? property.roomName : property.id;
        return roomId !== undefined && slugifyJitsiRoomName(roomId, roomUrl).trim() === spaceName;
    });
}

/**
 * Resolve the destination before considering its LiveKit property. A schedule
 * is proof for recording, so ambiguous coordinates, ids or names fail closed
 * rather than selecting a similarly named area for a different meeting.
 */
function resolveScheduledArea(
    moveTo: string,
    areas: readonly TrustedWorkAdventureArea[],
): TrustedWorkAdventureArea | undefined {
    const isPosition = /^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/.test(moveTo);
    const matches = isPosition
        ? areas.filter((area) => positionIsInsideArea(moveTo, area))
        : areas.filter((area) => area.id === moveTo);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return undefined;
    const named = areas.filter((area) => area.name === moveTo);
    return named.length === 1 ? named[0] : undefined;
}

/**
 * Resolves the scheduled room exclusively from server-held map data. Neither a
 * browser fragment nor a client-provided coordinate participates in this decision.
 */
export function resolveScheduledWorkAdventureRoom(
    schedules: readonly ScheduledWorkAdventureRoom[],
    areas: readonly TrustedWorkAdventureArea[],
    roomUrl: string,
    mapUrl: string,
    spaceName: string,
    now: number,
): ResolvedScheduledWorkAdventureRoom | undefined {
    if (!Number.isSafeInteger(now) || now <= 0) throw new Error("workadventure_schedule_time_invalid");
    let normalizedMapUrl: string;
    try {
        normalizedMapUrl = normalizeMapUrl(mapUrl);
        // The room URL is only used as the salt for the already established LiveKit space name.
        if (new URL(roomUrl).protocol !== "https:") return undefined;
    } catch {
        return undefined;
    }
    const matches = schedules.filter((schedule) => {
        if (schedule.startsAt > now || now > schedule.endsAt || schedule.moveTo === undefined) return false;
        const area = resolveScheduledArea(schedule.moveTo, areas);
        return area !== undefined && isTheLivekitAreaForSpace(area, roomUrl, spaceName);
    });
    if (matches.length !== 1) return undefined;
    const schedule = matches[0];
    if (!schedule) return undefined;
    return {
        ...schedule,
        location: { mapUrl: normalizedMapUrl, entry: schedule.entry, moveTo: schedule.moveTo },
    };
}

/** Server-only client for the minimal schedule projection; it never receives invitees or titles. */
export class WorkAdventureScheduleClient {
    private readonly origin: URL;

    constructor(
        serviceOrigin: string,
        private readonly key: string,
        private readonly request: typeof fetch = fetch,
        private readonly access?: { clientId: string; clientSecret: string },
    ) {
        this.origin = new URL(serviceOrigin);
        if (
            this.origin.protocol !== "https:" ||
            this.origin.username ||
            this.origin.password ||
            this.origin.pathname !== "/" ||
            this.origin.search ||
            this.origin.hash ||
            Buffer.byteLength(key, "utf8") < 32
        )
            throw new Error("workadventure_schedule_config_invalid");
    }

    async list(mapUrl: string): Promise<ScheduledWorkAdventureRoom[]> {
        const normalizedMapUrl = normalizeMapUrl(mapUrl);
        const url = new URL("/v2/workadventure/schedules", this.origin);
        url.searchParams.set("map", normalizedMapUrl);
        const response = await this.request(url, {
            headers: {
                authorization: `Bearer ${this.key}`,
                ...(this.access
                    ? {
                          "CF-Access-Client-Id": this.access.clientId,
                          "CF-Access-Client-Secret": this.access.clientSecret,
                      }
                    : {}),
            },
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error("workadventure_schedule_unavailable");
        const parsed = scheduleResponse.safeParse(await response.json());
        if (!parsed.success) throw new Error("workadventure_schedule_response_invalid");
        return parsed.data.items.map((item) => {
            const startsAt = Math.floor(Date.parse(item.startsAt) / 1000);
            const endsAt = Math.floor(Date.parse(item.endsAt) / 1000);
            if (!Number.isSafeInteger(startsAt) || !Number.isSafeInteger(endsAt) || startsAt >= endsAt)
                throw new Error("workadventure_schedule_response_invalid");
            return {
                scheduleId: item.scheduleId,
                entry: item.entry ?? undefined,
                moveTo: item.moveTo ?? undefined,
                startsAt,
                endsAt,
            };
        });
    }
}
