import { expect, it } from "vitest";
import { recordingProbe } from "../src/Model/RecordingProbe";

it("requires the configured map, verified area and two distinct subjects", () => {
    const map = "https://office.example/~/recording-probe/recording-probe.wam";
    const area = {
        id: "8cb19fd5-adba-513e-b491-f78bf5826a89",
        name: "",
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        properties: [{ type: "livekitRoomProperty", roomName: "recording-probe-only" }],
    };
    expect(recordingProbe(map, area, map)).toEqual(["user:probe:speaker", "user:probe:witness"]);
    expect(recordingProbe(map, undefined, map)).toBe(false);
    expect(recordingProbe(map, area, undefined)).toBe(false);
    expect(recordingProbe(map, area, map + "x")).toBe(false);
    expect(recordingProbe(map, { ...area, properties: [] }, map)).toBe(false);
    expect(recordingProbe(map, { ...area, id: "other" }, map)).toBe(false);
    const insecure = map.replace("https:", "http:");
    expect(recordingProbe(insecure, area, insecure)).toBe(false);
    expect(recordingProbe("not a url/recording-probe.wam", area, map)).toBe(false);
    expect(recordingProbe("https://office.example/normal.wam", area, map)).toBeUndefined();
    expect(recordingProbe("not a url", area, map)).toBeUndefined();
    expect(recordingProbe(undefined, area, map)).toBeUndefined();
});
