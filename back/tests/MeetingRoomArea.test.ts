import { describe, expect, it } from "vitest";
import { slugifyJitsiRoomName } from "@workadventure/shared-utils/src/Jitsi/slugify";
import { findMeetingRoomArea, isPositionInsideArea, isVerifiedMeetingRoomMember } from "../src/Model/MeetingRoomArea";

const roomUrl = "https://office.example.com/~/office/office.wam";
const area = {
    id: "area-1",
    name: "会議室",
    x: 100,
    y: 100,
    width: 50,
    height: 40,
    properties: [{ type: "livekitRoomProperty", id: "prop-1", roomName: "meeting" }],
};
const localSpaceName = slugifyJitsiRoomName("meeting", roomUrl).trim();
const member = (x: number, y: number, isLogged = true, disconnected = false) => ({
    isLogged,
    disconnected,
    getPosition: () => ({ x, y }),
});

describe("meeting-room area", () => {
    it("finds the one LiveKit area of the space from the server-held WAM", () => {
        expect(findMeetingRoomArea([area], roomUrl, localSpaceName)).toBe(area);
        // A space name salted with another room URL is not this room's meeting room.
        expect(
            findMeetingRoomArea([area], roomUrl, slugifyJitsiRoomName("meeting", "https://other.example.com/x").trim()),
        ).toBeUndefined();
        // The pusher's "<world>." prefix must be removed before matching.
        expect(findMeetingRoomArea([area], roomUrl, `world.${localSpaceName}`)).toBeUndefined();
        // Ambiguous maps never match.
        expect(findMeetingRoomArea([area, { ...area, id: "area-2" }], roomUrl, localSpaceName)).toBeUndefined();
        // An area without a LiveKit room is not a meeting room.
        expect(
            findMeetingRoomArea(
                [{ ...area, properties: [{ type: "jitsiRoomProperty", roomName: "meeting" }] }],
                roomUrl,
                localSpaceName,
            ),
        ).toBeUndefined();
    });

    it("uses the area id when the LiveKit room has no name", () => {
        const unnamed = { ...area, properties: [{ type: "livekitRoomProperty", id: "prop-1", roomName: " " }] };
        expect(findMeetingRoomArea([unnamed], roomUrl, slugifyJitsiRoomName("prop-1", roomUrl).trim())).toBe(unnamed);
    });

    it("checks positions with the same inclusive rectangle as the back's area events", () => {
        expect(isPositionInsideArea({ x: 100, y: 100 }, area)).toBe(true);
        expect(isPositionInsideArea({ x: 150, y: 140 }, area)).toBe(true);
        expect(isPositionInsideArea({ x: 151, y: 120 }, area)).toBe(false);
        expect(isPositionInsideArea({ x: Number.NaN, y: 120 }, area)).toBe(false);
    });

    it("verifies only logged-in, connected members whose server position is inside the area", () => {
        expect(isVerifiedMeetingRoomMember([member(120, 120)], area)).toBe(true);
        expect(isVerifiedMeetingRoomMember([member(10, 10)], area)).toBe(false);
        expect(isVerifiedMeetingRoomMember([member(120, 120, false)], area)).toBe(false);
        expect(isVerifiedMeetingRoomMember([member(120, 120, true, true)], area)).toBe(false);
        expect(isVerifiedMeetingRoomMember([member(10, 10), member(120, 120)], area)).toBe(true);
        expect(isVerifiedMeetingRoomMember([], area)).toBe(false);
        expect(isVerifiedMeetingRoomMember([member(120, 120)], undefined)).toBe(false);
    });
});
