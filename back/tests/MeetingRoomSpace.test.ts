import { afterEach, describe, expect, it, vi } from "vitest";
import { FilterType } from "@workadventure/messages";
import { slugifyJitsiRoomName } from "@workadventure/shared-utils/src/Jitsi/slugify";
import { SocketManager } from "../src/Services/SocketManager";
import type { SpacesWatcher } from "../src/Model/SpacesWatcher";
import type { Space } from "../src/Model/Space";

const roomUrl = "https://office.example.com/~/office/office.wam";
const local = slugifyJitsiRoomName("meeting", roomUrl).trim();
const area = {
    id: "area-1",
    name: "meeting",
    x: 100,
    y: 100,
    width: 50,
    height: 40,
    properties: [{ type: "livekitRoomProperty", id: "prop-1", roomName: "meeting" }],
};

type Connection = { uuid: string; isLogged: boolean; disconnected: boolean; getPosition(): { x: number; y: number } };

function setup(wam: { areas: (typeof area)[] } | undefined, connections: Connection[]) {
    const manager = new SocketManager();
    const room = {
        roomUrl,
        mapUrl: "https://office.example.com/map-storage/office/office.tmj",
        getWam: () => wam,
        getUsersByUuid: (uuid: string) => new Set(connections.filter((user) => user.uuid === uuid)),
    };
    (manager as unknown as { resolvedRooms: Map<string, unknown> }).resolvedRooms.set(roomUrl, room);
    const pusher = { watchSpace: vi.fn(), unwatchSpace: vi.fn() } as unknown as SpacesWatcher;
    return { manager, pusher };
}

const join = async (manager: SocketManager, pusher: SpacesWatcher, spaceName: string) => {
    vi.spyOn((await import("../src/Model/Space")).Space.prototype, "addWatcher").mockImplementation(() => undefined);
    await manager.handleJoinSpaceMessage(pusher, {
        spaceName,
        world: "world",
        roomUrl,
        filterType: FilterType.ALL_USERS,
        propertiesToSync: [],
    });
    const space = (manager as unknown as { spaces: Map<string, Space> }).spaces.get(spaceName);
    if (!space) throw new Error("space not created");
    return (space as unknown as { isVerifiedMember(uuid: string): boolean }).isVerifiedMember.bind(space);
};

const skipped = (log: { mock: { calls: unknown[][] } }): Record<string, unknown>[] =>
    log.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("automatic_audio_skipped"))
        .map((line) => JSON.parse(line) as Record<string, unknown>);

describe("meeting-room space", () => {
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it("treats a LiveKit area of the room's WAM as a recording target and verifies members by server position", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ENABLED", "true");
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const position = { x: 120, y: 120 };
        const { manager, pusher } = setup({ areas: [area] }, [
            { uuid: "inside", isLogged: true, disconnected: false, getPosition: () => position },
            { uuid: "outside", isLogged: true, disconnected: false, getPosition: () => ({ x: 0, y: 0 }) },
            { uuid: "guest", isLogged: false, disconnected: false, getPosition: () => ({ x: 120, y: 120 }) },
        ]);
        const isVerifiedMember = await join(manager, pusher, `world.${local}`);

        expect(skipped(log)[0]).toMatchObject({ target: "meeting_room", reason: "config_missing" });
        expect(isVerifiedMember("inside")).toBe(true);
        expect(isVerifiedMember("outside")).toBe(false);
        expect(isVerifiedMember("guest")).toBe(false);
        expect(isVerifiedMember("unknown")).toBe(false);
        // The position is re-read: leaving the area drops the proof.
        position.x = 0;
        expect(isVerifiedMember("inside")).toBe(false);
    });

    it("does not treat a space without a LiveKit area as a target", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ENABLED", "true");
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        const { manager, pusher } = setup({ areas: [area] }, [
            { uuid: "inside", isLogged: true, disconnected: false, getPosition: () => ({ x: 120, y: 120 }) },
        ]);
        const isVerifiedMember = await join(manager, pusher, "world.some-other-space");
        expect(skipped(log)[0]).toMatchObject({ target: "none", reason: "not_target" });
        expect(isVerifiedMember("inside")).toBe(false);
    });

    it("reports a room whose map is not loaded", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ENABLED", "true");
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        const { manager, pusher } = setup(undefined, []);
        await join(manager, pusher, `world.${local}`);
        expect(skipped(log)[0]).toMatchObject({ target: "none", reason: "map_unavailable" });
    });

    it("re-evaluates a meeting-room target when its WAM becomes available after the first join", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ENABLED", "true");
        const wam: { areas: (typeof area)[] | undefined } = { areas: undefined };
        const { manager, pusher } = setup(undefined, [
            { uuid: "inside", isLogged: true, disconnected: false, getPosition: () => ({ x: 120, y: 120 }) },
        ]);
        const room = (manager as unknown as { resolvedRooms: Map<string, { getWam(): unknown }> }).resolvedRooms.get(roomUrl);
        if (!room) throw new Error("room missing");
        room.getWam = () => (wam.areas ? { areas: wam.areas } : undefined);

        const isVerifiedMember = await join(manager, pusher, `world.${local}`);
        expect(isVerifiedMember("inside")).toBe(false);
        wam.areas = [area];
        await manager.handleJoinSpaceMessage(pusher, {
            spaceName: `world.${local}`,
            world: "world",
            roomUrl,
            filterType: FilterType.ALL_USERS,
            propertiesToSync: [],
        });
        expect(isVerifiedMember("inside")).toBe(true);
    });

    it("keeps verifying a bubble by its proximity group, as before", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ENABLED", "true");
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const { manager, pusher } = setup({ areas: [area] }, []);
        const members = [
            { uuid: "member", isLogged: true, disconnected: false },
            { uuid: "guest", isLogged: false, disconnected: false },
        ];
        (manager as unknown as { proximityGroups: Map<string, unknown> }).proximityGroups.set("bubble-1", {
            getUsers: () => members,
        });
        const isVerifiedMember = await join(manager, pusher, "world.bubble-1");
        expect(skipped(log)[0]).toMatchObject({ target: "bubble", reason: "config_missing" });
        expect(isVerifiedMember("member")).toBe(true);
        expect(isVerifiedMember("guest")).toBe(false);
        expect(isVerifiedMember("unknown")).toBe(false);
    });

    it("re-evaluates a bubble target when its proximity group appears after the first join", async () => {
        vi.stubEnv("RAYVEN_AUTO_AUDIO_ENABLED", "true");
        const { manager, pusher } = setup({ areas: [area] }, []);
        const isVerifiedMember = await join(manager, pusher, "world.bubble-late");
        expect(isVerifiedMember("member")).toBe(false);
        (manager as unknown as { proximityGroups: Map<string, unknown> }).proximityGroups.set("bubble-late", {
            getUsers: () => [{ uuid: "member", isLogged: true, disconnected: false }],
        });
        await manager.handleJoinSpaceMessage(pusher, {
            spaceName: "world.bubble-late",
            world: "world",
            roomUrl,
            filterType: FilterType.ALL_USERS,
            propertiesToSync: [],
        });
        expect(isVerifiedMember("member")).toBe(true);
    });
});
