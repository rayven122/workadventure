import type { AreaData, WAMFileFormat } from "@workadventure/map-editor";
import { FilterType, JoinRoomMessage, PositionMessage_Direction, SpaceUser } from "@workadventure/messages";
import { afterEach, describe, expect, it, vi } from "vitest";
import { slugifyJitsiRoomName } from "@workadventure/shared-utils/src/Jitsi/slugify";
import {
    PARKED_POSITION,
    canShareProximity,
    canStandAt,
    canUseArea,
    isAreaBoundaryEnforced,
    restrictedZones,
} from "../src/Model/AreaBoundary";
import type { ConnectCallback, DisconnectCallback } from "../src/Model/GameRoom";
import { GameRoom } from "../src/Model/GameRoom";
import type { Group } from "../src/Model/Group";
import { WamManager } from "../src/Model/Services/WamManager";
import type { Space } from "../src/Model/Space";
import type { SpacesWatcher } from "../src/Model/SpacesWatcher";
import type { User, UserSocket } from "../src/Model/User";
import { Point } from "../src/Model/Websocket/MessageUserPosition";
import { SocketManager } from "../src/Services/SocketManager";
import { LivekitCommunicationStrategy } from "../src/Model/Strategies/LivekitCommunicationStrategy";
import { LiveKitService } from "../src/Model/Services/LivekitService";
import { WebRTCCommunicationStrategy } from "../src/Model/Strategies/WebRTCCommunicationStrategy";
import type { ICommunicationSpace } from "../src/Model/Interfaces/ICommunicationSpace";

// Synthetic map (OPS-485): an employee wing on top (0..1000 x 0..500) and an intern wing below it.
const EMPLOYEE = "rayven-employee";
const employeeWing: AreaData = {
    id: "employee-wing",
    name: "employee wing",
    x: 0,
    y: 0,
    width: 1000,
    height: 500,
    visible: true,
    properties: [{ id: "rights", type: "restrictedRightsPropertyData", readTags: [EMPLOYEE], writeTags: [] }],
};
const internLobby: AreaData = {
    id: "intern-lobby",
    name: "intern lobby",
    x: 0,
    y: 600,
    width: 1000,
    height: 400,
    visible: true,
    properties: [],
};

function wam(areas: AreaData[]): WAMFileFormat {
    return {
        version: "1",
        mapUrl: "https://office.example.com/maps/office.tmj",
        entities: {},
        areas,
        entityCollections: [],
        settings: {},
    };
}

const member = (x: number, y: number, tags: string[]) => ({ getPosition: () => ({ x, y }), tags });

describe("restricted zones", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("is off unless explicitly enabled", () => {
        expect(isAreaBoundaryEnforced({})).toBe(false);
        expect(isAreaBoundaryEnforced({ RAYVEN_AREA_BOUNDARY_ENFORCED: "1" })).toBe(false);
        expect(isAreaBoundaryEnforced({ RAYVEN_AREA_BOUNDARY_ENFORCED: "true" })).toBe(true);
    });

    it("reads restricted areas from the map; empty tag lists restrict nothing; malformed ones close the area", () => {
        const open: AreaData = {
            ...employeeWing,
            id: "open",
            properties: [{ id: "r", type: "restrictedRightsPropertyData", readTags: [], writeTags: [] }],
        };
        const malformed = {
            ...employeeWing,
            id: "bad",
            properties: [{ id: "r", type: "restrictedRightsPropertyData", readTags: "oops" }],
        } as unknown as AreaData;
        const zones = restrictedZones([employeeWing, internLobby, open, malformed]);
        expect(zones).toHaveLength(2);
        expect(zones[0].tags).toEqual([EMPLOYEE]);
        expect(zones[1].tags).toEqual([]);
        expect(canStandAt([zones[1]], { x: 10, y: 10 }, [EMPLOYEE])).toBe(false);
    });

    it("lets only a tag holder stand inside; the border itself is outside", () => {
        const zones = restrictedZones([employeeWing]);
        expect(canStandAt(zones, { x: 500, y: 250 }, [])).toBe(false);
        expect(canStandAt(zones, { x: 500, y: 250 }, ["other"])).toBe(false);
        expect(canStandAt(zones, { x: 500, y: 250 }, [EMPLOYEE])).toBe(true);
        expect(canStandAt(zones, { x: 500, y: 500 }, [])).toBe(true);
        expect(canStandAt(zones, { x: 500, y: 700 }, [])).toBe(true);
        expect(canStandAt(zones, { x: Number.NaN, y: 700 }, [EMPLOYEE])).toBe(false);
    });

    it("a writeTag also grants access, as in the client", () => {
        const zones = restrictedZones([
            {
                ...employeeWing,
                properties: [{ id: "r", type: "restrictedRightsPropertyData", readTags: [], writeTags: ["admin"] }],
            },
        ]);
        expect(canStandAt(zones, { x: 10, y: 10 }, ["admin"])).toBe(true);
        expect(canStandAt(zones, { x: 10, y: 10 }, [EMPLOYEE])).toBe(false);
    });

    it("never pairs someone inside a zone with someone who cannot enter it, even across the wall", () => {
        const zones = restrictedZones([employeeWing]);
        const employeeInside = member(500, 495, [EMPLOYEE]);
        const employeeOutside = member(500, 505, [EMPLOYEE]);
        const internOutside = member(500, 505, []);
        const internFar = member(100, 800, []);
        expect(canShareProximity(zones, employeeInside, internOutside)).toBe(false);
        expect(canShareProximity(zones, internOutside, employeeInside)).toBe(false);
        expect(canShareProximity(zones, employeeInside, employeeOutside)).toBe(true);
        expect(canShareProximity(zones, employeeOutside, internOutside)).toBe(true);
        expect(canShareProximity(zones, internOutside, internFar)).toBe(true);
        expect(canShareProximity([], employeeInside, internOutside)).toBe(true);
    });

    it("closes a meeting-room area overlapping a zone to users without its tag", () => {
        const zones = restrictedZones([employeeWing]);
        const inside = { x: 100, y: 100, width: 50, height: 50 };
        const straddling = { x: 100, y: 480, width: 50, height: 50 };
        const internRoom = { x: 100, y: 700, width: 50, height: 50 };
        expect(canUseArea(zones, inside, [])).toBe(false);
        expect(canUseArea(zones, straddling, [])).toBe(false);
        expect(canUseArea(zones, inside, [EMPLOYEE])).toBe(true);
        expect(canUseArea(zones, internRoom, [])).toBe(true);
    });
});

function socket(): UserSocket {
    return { write: vi.fn().mockReturnValue(true), end: vi.fn() } as unknown as UserSocket;
}

function joinMessage(uuid: string, x: number, y: number, tags: string[]): JoinRoomMessage {
    return JoinRoomMessage.fromPartial({
        userUuid: uuid,
        IPAddress: "10.0.0.2",
        name: "synthetic",
        isLogged: true,
        tag: tags,
        positionMessage: { x, y, direction: PositionMessage_Direction.DOWN, moving: false },
    });
}

async function room(areas: AreaData[] | undefined) {
    const connected: { user: User; group: Group }[] = [];
    const connect: ConnectCallback = (user, group) => connected.push({ user, group });
    const disconnect: DisconnectCallback = () => {};
    const world = await GameRoom.create(
        "https://play.workadventu.re/_/global/localhost/test.json",
        connect,
        disconnect,
        160,
        160,
        () => {},
        () => {},
        () => {},
        () => {},
        () => {},
        () => {},
        () => {},
    );
    if (areas) (world as unknown as { wamManager: WamManager }).wamManager = new WamManager(wam(areas));
    return { world, connected };
}

describe("GameRoom with the area boundary", () => {
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it("keeps the last valid position when a user without the tag moves inside", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
        const { world } = await room([employeeWing, internLobby]);
        const intern = await world.join(socket(), joinMessage("intern", 500, 700, []));

        world.updatePosition(intern, new Point(500, 450));
        world.updatePosition(intern, new Point(500, 300));
        expect(intern.getPosition()).toMatchObject({ x: 500, y: 700 });
        // Logged once per connection, with no identity.
        expect(info.mock.calls.filter((call) => call[0] === "area_boundary_move_rejected")).toHaveLength(1);

        world.updatePosition(intern, new Point(800, 800));
        expect(intern.getPosition()).toMatchObject({ x: 800, y: 800 });
    });

    it("lets an employee move inside and keeps the behaviour when disabled or without restricted areas", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        const { world } = await room([employeeWing]);
        const employee = await world.join(socket(), joinMessage("employee", 500, 700, [EMPLOYEE]));
        world.updatePosition(employee, new Point(500, 300));
        expect(employee.getPosition()).toMatchObject({ x: 500, y: 300 });

        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "false");
        const intern = await world.join(socket(), joinMessage("intern", 500, 700, []));
        world.updatePosition(intern, new Point(500, 300));
        expect(intern.getPosition()).toMatchObject({ x: 500, y: 300 });

        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        const { world: plain } = await room(undefined);
        const other = await plain.join(socket(), joinMessage("intern-2", 500, 300, []));
        plain.updatePosition(other, new Point(510, 300));
        expect(other.getPosition()).toMatchObject({ x: 510, y: 300 });
    });

    it("parks a (re)connection that starts inside a zone the user cannot enter", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "info").mockImplementation(() => undefined);
        const { world, connected } = await room([employeeWing, internLobby]);
        const employee = await world.join(socket(), joinMessage("employee", 500, 300, [EMPLOYEE]));
        const intern = await world.join(socket(), joinMessage("intern", 510, 300, []));

        expect(employee.getPosition()).toMatchObject({ x: 500, y: 300 });
        expect(intern.getPosition()).toMatchObject({ x: PARKED_POSITION.x, y: PARKED_POSITION.y, moving: false });
        expect(connected).toHaveLength(0);

        // Still parked while it keeps reporting positions inside, released on the first valid one.
        world.updatePosition(intern, new Point(505, 300));
        expect(intern.getPosition()).toMatchObject({ x: PARKED_POSITION.x });
        world.updatePosition(intern, new Point(500, 700));
        expect(intern.getPosition()).toMatchObject({ x: 500, y: 700 });
    });

    it("never groups users parked on the same off-map spot, until a valid move releases them", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "info").mockImplementation(() => undefined);
        const { world, connected } = await room([employeeWing, internLobby]);
        const first = await world.join(socket(), joinMessage("intern-1", 100, 100, []));
        const second = await world.join(socket(), joinMessage("intern-2", 900, 400, []));
        expect(first.getPosition()).toMatchObject({ x: PARKED_POSITION.x, y: PARKED_POSITION.y });
        expect(second.getPosition()).toMatchObject({ x: PARKED_POSITION.x, y: PARKED_POSITION.y });
        expect(first.group).toBeUndefined();
        expect(second.group).toBeUndefined();
        expect(connected).toHaveLength(0);

        // One released next to the lobby: still no bubble with the one left parked.
        world.updatePosition(first, new Point(500, 700));
        expect(first.group).toBeUndefined();
        // Both released next to each other: a normal bubble.
        world.updatePosition(second, new Point(510, 700));
        expect(second.group).toBeDefined();
        expect(second.group).toBe(first.group);
    });

    it("does not form a bubble across the zone's wall, but does between two employees", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        const { world, connected } = await room([employeeWing]);
        const employee = await world.join(socket(), joinMessage("employee", 500, 480, [EMPLOYEE]));
        const intern = await world.join(socket(), joinMessage("intern", 500, 520, []));
        world.updatePosition(intern, new Point(500, 510));
        expect(intern.group).toBeUndefined();
        expect(employee.group).toBeUndefined();

        // A colleague outside the wing may talk with the intern; the employee inside stays out of that bubble.
        const colleague = await world.join(socket(), joinMessage("colleague", 500, 520, [EMPLOYEE]));
        expect(colleague.group).toBeDefined();
        expect(colleague.group?.getUsers()).toEqual(expect.arrayContaining([colleague, intern]));
        expect(colleague.group?.getUsers()).not.toContain(employee);
        expect(employee.group).toBeUndefined();
        expect(connected.map((entry) => entry.user)).not.toContain(employee);
    });

    it("an employee who walks into the zone leaves a bubble shared with an intern", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        const { world } = await room([employeeWing]);
        const employee = await world.join(socket(), joinMessage("employee", 500, 560, [EMPLOYEE]));
        const intern = await world.join(socket(), joinMessage("intern", 500, 580, []));
        world.updatePosition(intern, new Point(500, 575));
        expect(employee.group).toBeDefined();
        expect(employee.group).toBe(intern.group);

        world.updatePosition(employee, new Point(500, 490));
        expect(employee.group).toBeUndefined();
        expect(intern.group).toBeUndefined();
    });

    it("keeps forming bubbles as before without restricted areas", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        const { world } = await room([internLobby]);
        const a = await world.join(socket(), joinMessage("a", 500, 700, []));
        const b = await world.join(socket(), joinMessage("b", 520, 700, []));
        world.updatePosition(b, new Point(510, 700));
        expect(a.group).toBeDefined();
        expect(a.group).toBe(b.group);
    });
});

// The staff building as the map tool writes it (rayven-office-map OPS-486: x0 y0 1664x896, readTags rayven-employee).
describe("the office map's staff building", () => {
    const staffBuilding: AreaData = {
        ...employeeWing,
        id: "staff-building",
        name: "Staff building",
        width: 1664,
        height: 896,
    };

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it("parks an intern who opens the map without #intern-entrance and lands on the default start inside", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "info").mockImplementation(() => undefined);
        const { world, connected } = await room([staffBuilding]);
        const employee = await world.join(socket(), joinMessage("employee", 800, 400, [EMPLOYEE]));
        const intern = await world.join(socket(), joinMessage("intern", 810, 400, []));
        expect(employee.getPosition()).toMatchObject({ x: 800, y: 400 });
        expect(intern.getPosition()).toMatchObject({ x: PARKED_POSITION.x, y: PARKED_POSITION.y });
        expect(intern.group).toBeUndefined();
        expect(connected).toHaveLength(0);

        // Same tab reconnecting at the saved position inside: parked again, the stale connection is dropped.
        const again = await world.join(
            socket(),
            JoinRoomMessage.fromPartial({ ...joinMessage("intern", 810, 400, []), tabId: "tab-1" }),
        );
        const reconnected = await world.join(
            socket(),
            JoinRoomMessage.fromPartial({ ...joinMessage("intern", 820, 400, []), tabId: "tab-1" }),
        );
        expect(again.disconnected).toBe(true);
        expect(reconnected.getPosition()).toMatchObject({ x: PARKED_POSITION.x });

        // Walking out through the south door releases it.
        world.updatePosition(reconnected, new Point(800, 1000));
        expect(reconnected.getPosition()).toMatchObject({ x: 800, y: 1000 });
    });

    it("no bubble across the west or south wall with an employee inside the archive", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        const { world } = await room([staffBuilding]);
        const archive = await world.join(socket(), joinMessage("employee", 16, 400, [EMPLOYEE]));
        const westWall = await world.join(socket(), joinMessage("intern-west", -16, 400, []));
        world.updatePosition(westWall, new Point(0, 400));
        expect(archive.group).toBeUndefined();
        expect(westWall.group).toBeUndefined();

        const south = await world.join(socket(), joinMessage("employee-south", 800, 880, [EMPLOYEE]));
        const southWall = await world.join(socket(), joinMessage("intern-south", 800, 910, []));
        world.updatePosition(southWall, new Point(800, 900));
        expect(south.group).toBeUndefined();
        expect(southWall.group).toBeUndefined();
    });
});

describe("space admission with the area boundary", () => {
    const roomUrl = "https://office.example.com/~/office/office.wam";
    const meetingArea = (name: string, x: number, y: number) => ({
        id: `area-${name}`,
        name,
        x,
        y,
        width: 50,
        height: 40,
        visible: true,
        properties: [{ type: "livekitRoomProperty", id: `prop-${name}`, roomName: name }],
    });

    function setup(areas: unknown[], groups: Map<string, unknown> = new Map()) {
        const manager = new SocketManager();
        const office = {
            roomUrl,
            mapUrl: "https://office.example.com/map-storage/office/office.tmj",
            getWam: () => ({ areas }),
            getUsersByUuid: () => new Set(),
            boundaryZones: () => (isAreaBoundaryEnforced() ? restrictedZones(areas as AreaData[]) : []),
        };
        (manager as unknown as { resolvedRooms: Map<string, unknown> }).resolvedRooms.set(roomUrl, office);
        const proximity = (manager as unknown as { proximityGroups: Map<string, unknown> }).proximityGroups;
        for (const [name, group] of groups) proximity.set(name, group);
        const pusher = {
            watchSpace: vi.fn(),
            unwatchSpace: vi.fn(),
            write: vi.fn(),
            id: "pusher",
        } as unknown as SpacesWatcher;
        return { manager, pusher };
    }

    async function admit(manager: SocketManager, pusher: SpacesWatcher, spaceName: string, fromRoom = roomUrl) {
        vi.spyOn((await import("../src/Model/Space")).Space.prototype, "addWatcher").mockImplementation(
            () => undefined,
        );
        await manager.handleJoinSpaceMessage(pusher, {
            spaceName,
            world: "world",
            roomUrl: fromRoom,
            filterType: FilterType.ALL_USERS,
            propertiesToSync: [],
        });
        const space = (manager as unknown as { spaces: Map<string, Space> }).spaces.get(spaceName);
        if (!space) throw new Error("space not created");
        return (tags: string[]) =>
            (space as unknown as { admitUser(user: SpaceUser): boolean }).admitUser(
                SpaceUser.fromPartial({ spaceUserId: "s", uuid: "u", tags }),
            );
    }

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it("refuses a meeting room in the employee wing to a user without the tag, re-reading the map", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        const employeeRoom = meetingArea("board", 100, 100);
        const internRoom = meetingArea("tumiki", 100, 700);
        const { manager, pusher } = setup([employeeWing, employeeRoom, internRoom]);

        const board = await admit(manager, pusher, `world.${slugifyJitsiRoomName("board", roomUrl).trim()}`);
        expect(board([])).toBe(false);
        expect(board(["other"])).toBe(false);
        expect(board([EMPLOYEE])).toBe(true);

        const tumiki = await admit(manager, pusher, `world.${slugifyJitsiRoomName("tumiki", roomUrl).trim()}`);
        expect(tumiki([])).toBe(true);

        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "false");
        expect(board([])).toBe(true);
    });

    it("refuses a bubble holding someone inside the wing to a user without the tag", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        const position = { x: 500, y: 300 };
        const group = {
            getRoomUrl: () => roomUrl,
            getUsers: () => [{ getPosition: () => position, uuid: "e", isLogged: true }],
        };
        const { manager, pusher } = setup([employeeWing], new Map([["room#1#1", group]]));

        const bubble = await admit(manager, pusher, "world.room#1#1");
        expect(bubble([])).toBe(false);
        expect(bubble([EMPLOYEE])).toBe(true);
        // Re-read on every admission: once the group stands outside the wing, it is open again.
        position.y = 700;
        expect(bubble([])).toBe(true);
    });

    it("Space.addUser rejects a refused user and a pusher resync drops them", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.spyOn(console, "info").mockImplementation(() => undefined);
        const { manager, pusher } = setup([employeeWing, meetingArea("board", 100, 100)]);
        const name = `world.${slugifyJitsiRoomName("board", roomUrl).trim()}`;
        await admit(manager, pusher, name);
        const space = (manager as unknown as { spaces: Map<string, Space> }).spaces.get(name);
        if (!space) throw new Error("space not created");

        const intern = SpaceUser.fromPartial({ spaceUserId: "intern", uuid: "i", tags: [] });
        const employee = SpaceUser.fromPartial({ spaceUserId: "employee", uuid: "e", tags: [EMPLOYEE] });
        expect(() => space.addUser(pusher, intern)).toThrow("Space admission denied by the area boundary");
        space.syncUsersFromPusher(pusher, [intern, employee]);
        expect([...space.getAllUsers()].map((user) => user.spaceUserId)).toEqual(["employee"]);
    });

    it("judges a meeting room by the room that owns it, not by the room of whoever created the space", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        const { manager, pusher } = setup([employeeWing, meetingArea("board", 100, 100)]);
        const board = await admit(
            manager,
            pusher,
            `world.${slugifyJitsiRoomName("board", roomUrl).trim()}`,
            "https://office.example.com/~/elsewhere/other.wam",
        );
        expect(board([])).toBe(false);
        expect(board([EMPLOYEE])).toBe(true);
    });

    it("matches a room name with surrounding spaces the way the browser names the space (OPS-529)", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        const padded = {
            ...meetingArea("board", 100, 100),
            properties: [{ type: "livekitRoomProperty", id: "prop-board", roomName: " board " }],
        };
        const { manager, pusher } = setup([employeeWing, padded]);
        // The browser keeps a non-blank name untrimmed before slugifying it.
        const browserName = `world.${slugifyJitsiRoomName(" board ", roomUrl).trim()}`;
        const board = await admit(manager, pusher, browserName);
        expect(board([])).toBe(false);
        expect(board([EMPLOYEE])).toBe(true);
        // The trimmed form (used elsewhere in the back) is still closed too.
        const trimmed = await admit(manager, pusher, `world.${slugifyJitsiRoomName("board", roomUrl).trim()}`);
        expect(trimmed([])).toBe(false);
    });

    it("checks every meeting-room area that shares the name, not only a single match", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        const inside = meetingArea("board", 100, 100);
        const outside = { ...meetingArea("board", 100, 700), id: "area-board-2" };
        const { manager, pusher } = setup([employeeWing, inside, outside]);
        const board = await admit(manager, pusher, `world.${slugifyJitsiRoomName("board", roomUrl).trim()}`);
        expect(board([])).toBe(false);
        expect(board([EMPLOYEE])).toBe(true);
    });

    it("revokes a participant once the bubble moves into the zone, and after a move of a member", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
        const position = { x: 500, y: 700 };
        const group = {
            spaceName: "room#1#1",
            getRoomUrl: () => roomUrl,
            getUsers: () => [{ getPosition: () => position, uuid: "e", isLogged: true }],
        };
        const { manager, pusher } = setup([employeeWing], new Map([["room#1#1", group]]));
        await admit(manager, pusher, "world.room#1#1");
        const space = (manager as unknown as { spaces: Map<string, Space> }).spaces.get("world.room#1#1");
        if (!space) throw new Error("space not created");
        (space as unknown as { users: Map<SpacesWatcher, Map<string, SpaceUser>> }).users.set(pusher, new Map());
        (space as unknown as { usersToNotify: Map<SpacesWatcher, Map<string, SpaceUser>> }).usersToNotify.set(
            pusher,
            new Map(),
        );
        // Record who is still a member when the media is cut: the revoked user must still be there.
        const membersWhenRevoked: string[][] = [];
        const handleUserRevoked = vi.fn((_user: SpaceUser) => {
            membersWhenRevoked.push(space.getAllUsers().map((user) => user.spaceUserId));
        });
        const communication = (
            space as unknown as {
                communicationManager: {
                    handleUserRevoked: typeof handleUserRevoked;
                    handleUserToNotifyDeleted: (user: SpaceUser) => Promise<void>;
                };
            }
        ).communicationManager;
        communication.handleUserRevoked = handleUserRevoked;
        const handleUserToNotifyDeleted = vi
            .spyOn(communication, "handleUserToNotifyDeleted")
            .mockResolvedValue(undefined);
        const former = SpaceUser.fromPartial({ spaceUserId: "former", uuid: "i", tags: [] });
        space.addUser(pusher, former);
        space.addUserToNotify(pusher, former);
        space.addUser(pusher, SpaceUser.fromPartial({ spaceUserId: "employee", uuid: "e", tags: [EMPLOYEE] }));
        expect([...space.getAllUsers()].map((user) => user.spaceUserId)).toEqual(["former", "employee"]);

        // The remaining member walks inside; a former member whose client ignored "leave" is dropped on that move.
        position.y = 300;
        const office = { boundaryZones: () => restrictedZones([employeeWing]) } as unknown as GameRoom;
        vi.spyOn(office, "boundaryZones");
        const updatePosition = vi.fn();
        (office as unknown as { updatePosition: typeof updatePosition }).updatePosition = updatePosition;
        manager.handleUserMovesMessage(office, { group } as unknown as User, {
            position: { x: 500, y: 300, direction: PositionMessage_Direction.UP, moving: false },
            viewport: { left: 0, top: 0, right: 100, bottom: 100 },
        });
        expect(updatePosition).toHaveBeenCalledOnce();
        expect([...space.getAllUsers()].map((user) => user.spaceUserId)).toEqual(["employee"]);
        expect(info.mock.calls).toContainEqual(["area_boundary_space_revoked count=1"]);
        // The media session is cut server-side too, not only by asking the client to leave.
        expect(handleUserRevoked).toHaveBeenCalledOnce();
        expect(handleUserRevoked.mock.calls[0][0]).toMatchObject({ spaceUserId: "former" });
        expect(membersWhenRevoked).toEqual([["former", "employee"]]);
        // The notification registry of the communication manager is cleared as well.
        expect(handleUserToNotifyDeleted).toHaveBeenCalledWith(expect.objectContaining({ spaceUserId: "former" }));
        expect(space.getUsersToNotify().map((user) => user.spaceUserId)).toEqual([]);
    });

    it("sends and accepts live captions only for members the boundary admits right now", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        const position = { x: 500, y: 700 };
        const member = (uuid: string) => ({ getPosition: () => position, uuid, isLogged: true, disconnected: false });
        const group = { spaceName: "room#1#1", getRoomUrl: () => roomUrl, getUsers: () => [member("e"), member("i")] };
        const { manager, pusher } = setup([employeeWing], new Map([["room#1#1", group]]));
        await admit(manager, pusher, "world.room#1#1");
        const space = (manager as unknown as { spaces: Map<string, Space> }).spaces.get("world.room#1#1");
        if (!space) throw new Error("space not created");
        const users = new Map<string, SpaceUser>([
            ["employee", SpaceUser.fromPartial({ spaceUserId: "employee", uuid: "e", tags: [EMPLOYEE] })],
            ["intern", SpaceUser.fromPartial({ spaceUserId: "intern", uuid: "i", tags: [] })],
        ]);
        (space as unknown as { users: Map<SpacesWatcher, Map<string, SpaceUser>> }).users.set(pusher, users);
        const captions = (
            space as unknown as {
                liveCaptions: {
                    space: { verifiedMembers(): readonly string[]; participants(): { spaceUserId: string }[] };
                };
            }
        ).liveCaptions.space;
        expect(captions.verifiedMembers()).toEqual(["employee", "intern"]);
        // The bubble now stands inside the wing: the intern neither sends nor receives captions, even before a revoke.
        position.y = 300;
        expect(captions.verifiedMembers()).toEqual(["employee"]);
        expect(captions.participants().map((member) => member.spaceUserId)).toEqual(["employee"]);
    });

    it("records caption versions only for the members a resync admits", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.spyOn(console, "info").mockImplementation(() => undefined);
        const { manager, pusher } = setup([employeeWing, meetingArea("board", 100, 100)]);
        const name = `world.${slugifyJitsiRoomName("board", roomUrl).trim()}`;
        await admit(manager, pusher, name);
        const space = (manager as unknown as { spaces: Map<string, Space> }).spaces.get(name);
        if (!space) throw new Error("space not created");
        space.syncUsersFromPusher(pusher, [
            SpaceUser.fromPartial({ spaceUserId: "intern", uuid: "i", tags: [], liveCaptionVersion: 1 }),
            SpaceUser.fromPartial({ spaceUserId: "employee", uuid: "e", tags: [EMPLOYEE], liveCaptionVersion: 1 }),
        ]);
        const versions = (space as unknown as { liveCaptionVersions: Map<string, number> }).liveCaptionVersions;
        expect([...versions.keys()]).toEqual(["employee"]);
    });

    it("names a watch-only revoked user as the sender only for the server's revocation", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        const { manager, pusher } = setup([employeeWing]);
        await admit(manager, pusher, "world.room#1#1");
        const space = (manager as unknown as { spaces: Map<string, Space> }).spaces.get("world.room#1#1");
        if (!space) throw new Error("space not created");
        (space as unknown as { users: Map<SpacesWatcher, Map<string, SpaceUser>> }).users.set(
            pusher,
            new Map([["employee", SpaceUser.fromPartial({ spaceUserId: "employee", uuid: "e", tags: [EMPLOYEE] })]]),
        );
        (space as unknown as { usersToNotify: Map<SpacesWatcher, Map<string, SpaceUser>> }).usersToNotify.set(
            pusher,
            new Map([["watcher", SpaceUser.fromPartial({ spaceUserId: "watcher", uuid: "w", tags: [] })]]),
        );
        const disconnect = {
            spaceName: "world.room#1#1",
            senderUserId: "watcher",
            receiverUserId: "employee",
            spaceEvent: {
                event: { $case: "webRtcDisconnectMessage" as const, webRtcDisconnectMessage: { userId: "watcher" } },
            },
        };
        expect(() => space.dispatchPrivateEvent(disconnect)).toThrow("Sender watcher not found");
        const write = (pusher as unknown as { write: ReturnType<typeof vi.fn> }).write;
        write.mockClear();
        space.dispatchPrivateEvent(disconnect, true);
        expect(write).toHaveBeenCalledOnce();
    });

    it("re-checks earlier participants when someone joins, e.g. after the owning room was loaded", async () => {
        vi.stubEnv("RAYVEN_AREA_BOUNDARY_ENFORCED", "true");
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.spyOn(console, "info").mockImplementation(() => undefined);
        const { manager, pusher } = setup([employeeWing, meetingArea("board", 100, 100)]);
        const rooms = (manager as unknown as { resolvedRooms: Map<string, unknown> }).resolvedRooms;
        const office = rooms.get(roomUrl);
        rooms.clear();
        const name = `world.${slugifyJitsiRoomName("board", roomUrl).trim()}`;
        await admit(manager, pusher, name, "https://office.example.com/~/elsewhere/other.wam");
        const space = (manager as unknown as { spaces: Map<string, Space> }).spaces.get(name);
        if (!space) throw new Error("space not created");
        (space as unknown as { users: Map<SpacesWatcher, Map<string, SpaceUser>> }).users.set(pusher, new Map());
        (space as unknown as { usersToNotify: Map<SpacesWatcher, Map<string, SpaceUser>> }).usersToNotify.set(
            pusher,
            new Map(),
        );
        // The owning room is not loaded yet: nothing to judge against.
        space.addUser(pusher, SpaceUser.fromPartial({ spaceUserId: "early", uuid: "i", tags: [] }));
        rooms.set(roomUrl, office);
        space.addUser(pusher, SpaceUser.fromPartial({ spaceUserId: "employee", uuid: "e", tags: [EMPLOYEE] }));
        expect([...space.getAllUsers()].map((user) => user.spaceUserId)).toEqual(["employee"]);
    });
});

describe("cutting the media of a revoked user (OPS-485)", () => {
    afterEach(() => vi.restoreAllMocks());

    it("removes the participant from the LiveKit room on the server", async () => {
        const removeParticipant = vi.fn().mockResolvedValue(undefined);
        const space = { getSpaceName: () => "world.board" } as unknown as ICommunicationSpace;
        const strategy = new LivekitCommunicationStrategy(space, { removeParticipant } as never);
        strategy.revokeUser(SpaceUser.fromPartial({ spaceUserId: "former", uuid: "i" }));
        await vi.waitFor(() => expect(removeParticipant).toHaveBeenCalledWith("world.board", "former"));
    });

    it("calls the LiveKit room service with the participant identity and tolerates one already gone", async () => {
        const removeParticipant = vi.fn().mockResolvedValue(undefined);
        const service = new LiveKitService(
            "http://livekit.local",
            "api-key",
            "api-secret",
            "ws://livekit.local",
            "https://play.local",
            () => ({ removeParticipant }) as never,
            () => ({}) as never,
            () => ({}) as never,
        );
        await service.removeParticipant("world.board", "former");
        expect(removeParticipant).toHaveBeenCalledWith(expect.any(String), "former");

        removeParticipant.mockRejectedValueOnce(new Error("participant not found"));
        await expect(service.removeParticipant("world.board", "former")).resolves.toBeUndefined();
        removeParticipant.mockRejectedValueOnce(new Error("unavailable"));
        await expect(service.removeParticipant("world.board", "former")).rejects.toThrow("unavailable");
    });

    it("tells every P2P peer to close its connection with the revoked user, in either direction", async () => {
        const dispatchPrivateEvent = vi.fn();
        const space = { getSpaceName: () => "world.room#1#1", dispatchPrivateEvent } as unknown as ICommunicationSpace;
        const user = (id: string) => SpaceUser.fromPartial({ spaceUserId: id, uuid: id });
        const everyone = new Map([
            ["former", user("former")],
            ["a", user("a")],
            ["b", user("b")],
        ]);
        const strategy = new WebRTCCommunicationStrategy(space, everyone, everyone);
        await strategy.initialize(everyone, everyone);
        dispatchPrivateEvent.mockClear();

        strategy.revokeUser(user("former"));
        const calls = dispatchPrivateEvent.mock.calls as [unknown, boolean | undefined][];
        const disconnects = calls.map(([event, serverRevocation]) => ({
            sender: (event as { senderUserId: string }).senderUserId,
            receiver: (event as { receiverUserId: string }).receiverUserId,
            kind: (event as { spaceEvent: { event: { $case: string } } }).spaceEvent.event.$case,
            serverRevocation,
        }));
        expect(disconnects).toEqual(
            expect.arrayContaining([
                { sender: "former", receiver: "a", kind: "webRtcDisconnectMessage", serverRevocation: true },
                { sender: "former", receiver: "b", kind: "webRtcDisconnectMessage", serverRevocation: true },
            ]),
        );
        expect(disconnects.every((entry) => entry.sender === "former")).toBe(true);
        const has = (a: string, b: string) =>
            (strategy as unknown as { hasExistingConnection(a: string, b: string): boolean }).hasExistingConnection(
                a,
                b,
            );
        expect(has("former", "a") || has("a", "former") || has("former", "b") || has("b", "former")).toBe(false);
        expect(has("a", "b") || has("b", "a")).toBe(true);
    });
});
