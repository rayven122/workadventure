import { createHash } from "node:crypto";
import { z } from "zod";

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
