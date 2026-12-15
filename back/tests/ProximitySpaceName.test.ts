import { describe, expect, it } from "vitest";
import { proximityGroupSpaceName } from "../src/Model/ProximitySpaceName";

describe("proximityGroupSpaceName", () => {
    it("strips the world prefix the pusher adds", () => {
        expect(proximityGroupSpaceName("rayven.https://office.example/_/room#3#1700000000000", "rayven")).toBe(
            "https://office.example/_/room#3#1700000000000",
        );
    });

    it("refuses a name from another world", () => {
        expect(proximityGroupSpaceName("other.https://office.example/_/room#3#1", "rayven")).toBeUndefined();
    });

    it("refuses a name without the prefix or an empty world", () => {
        expect(proximityGroupSpaceName("https://office.example/_/room#3#1", "rayven")).toBeUndefined();
        expect(proximityGroupSpaceName("rayven.room#3#1", "")).toBeUndefined();
        expect(proximityGroupSpaceName("rayven.", "rayven")).toBeUndefined();
    });
});
