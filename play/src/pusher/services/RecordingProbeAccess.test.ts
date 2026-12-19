import { expect, it } from "vitest";
import { recordingProbeAccess } from "./RecordingProbeAccess";

it("isolates registered probe principals from the normal office", () => {
    const room = "https://office.example/~/recording-probe/recording-probe.wam";
    const env = {
        RECORDING_PROBE_CF_ACCESS_CLIENT_ID: "a.access",
        RECORDING_WITNESS_CF_ACCESS_CLIENT_ID: "b.access",
        RAYVEN_RECORDING_PROBE_MAP: room,
    };
    const enter = (id: string, url = room) => recordingProbeAccess(url, true, id, undefined, env);
    expect(enter("service:a.access")?.subject).toBe("user:probe:speaker");
    expect(enter("service:b.access")?.subject).toBe("user:probe:witness");
    expect(() => enter("service:c.access")).toThrow();
    expect(() => enter("user:a")).toThrow();
    expect(() => enter("user:probe:speaker", "https://office.example/normal")).toThrow();
    expect(() => recordingProbeAccess(room, false, "service:a.access", undefined, env)).toThrow();
    expect(() =>
        recordingProbeAccess(room, true, "service:a.access", undefined, {
            ...env,
            RECORDING_WITNESS_CF_ACCESS_CLIENT_ID: "a.access",
        }),
    ).toThrow();
    expect(() => enter("service:a.access", "https://office.example/normal")).toThrow();
    expect(enter("user:a", "https://office.example/normal")).toBeUndefined();
    expect(enter("user:a", "not a url")).toBeUndefined();
    expect(() => enter("service:a.access", "not a url")).toThrow();
    expect(() => enter("service:a.access", room.replace("https:", "http:"))).toThrow();
    expect(
        recordingProbeAccess(room, true, "user:operator", "op@example.com", {
            ...env,
            RECORDING_PROBE_OPERATOR_EMAIL: "op@example.com",
        }),
    ).toBeUndefined();
    expect(() => recordingProbeAccess(room, true, "user:operator", "op@example.com", env)).toThrow();
});
