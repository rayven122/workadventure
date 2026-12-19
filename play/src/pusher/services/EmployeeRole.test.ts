import { SpaceUser } from "@workadventure/messages";
import { describe, expect, it, vi } from "vitest";
import { Space } from "../models/Space";
import type { PusherWebSocket } from "./PusherWebSocket";
import { EMPLOYEE_ROLE_TAG, employeeEmailsFromEnv, parseEmployeeEmails, withTrustedRoleTags } from "./EmployeeRole";

vi.mock("../enums/EnvironmentVariable.ts", () => ({
    API_URL: "http://localhost:3000",
    GRPC_MAX_MESSAGE_SIZE: 20 * 1024 * 1024,
}));

// Synthetic addresses only (OPS-485).
const employees = parseEmployeeEmails(" Staff.One@example.test, staff-two@example.test;\nnot-an-email ");

describe("employee role (OPS-485)", () => {
    it("parses the secret list case-insensitively and ignores malformed entries", () => {
        expect([...employees]).toEqual(["staff.one@example.test", "staff-two@example.test"]);
        expect(parseEmployeeEmails(undefined).size).toBe(0);
        expect(parseEmployeeEmails("").size).toBe(0);
    });

    it("grants the reserved tag only to a verified email on the list", () => {
        expect(withTrustedRoleTags([], "STAFF.ONE@example.test", employees)).toEqual([EMPLOYEE_ROLE_TAG]);
        expect(withTrustedRoleTags(["admin"], "staff-two@example.test", employees)).toEqual([
            "admin",
            EMPLOYEE_ROLE_TAG,
        ]);
        expect(withTrustedRoleTags([], "intern@example.test", employees)).toEqual([]);
    });

    it("treats an unknown role as not an employee and strips the tag from any other source", () => {
        expect(withTrustedRoleTags([EMPLOYEE_ROLE_TAG, "admin"], undefined, employees)).toEqual(["admin"]);
        expect(withTrustedRoleTags([EMPLOYEE_ROLE_TAG], "intern@example.test", employees)).toEqual([]);
        expect(withTrustedRoleTags([EMPLOYEE_ROLE_TAG], "staff.one@example.test", new Set())).toEqual([]);
    });

    it("reads the list from the environment without logging any address", () => {
        const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
        expect(employeeEmailsFromEnv({ RAYVEN_EMPLOYEE_EMAILS: "staff.one@example.test" }).size).toBe(1);
        expect(employeeEmailsFromEnv({}).size).toBe(0);
        expect(info.mock.calls).toEqual([["employee_role_source_empty"]]);
        info.mockRestore();
    });
});

describe("space user updates (OPS-485)", () => {
    const own = { ...SpaceUser.fromPartial({ spaceUserId: "s1", uuid: "u1" }), lowercaseName: "" };
    const fakeSpace = { _localConnectedUserWithSpaceUser: new Map([[{}, own]]) };
    const client = { getUserData: () => ({ userUuid: "u1" }) } as unknown as PusherWebSocket;
    const extract = (updateMask: string[]) =>
        Space.prototype.extractUpdatedFieldsFromUpdateSpaceUserMessage.call(fakeSpace as unknown as Space, client, {
            spaceName: "world.room",
            user: SpaceUser.fromPartial({ spaceUserId: "s1", tags: [EMPLOYEE_ROLE_TAG], microphoneState: true }),
            updateMask,
        });

    it("never lets a client change its own tags", () => {
        expect(extract(["tags"])).toBeNull();
        expect(extract(["microphoneState", "tags"])?.changedFields).toEqual(["microphoneState"]);
        expect(extract(["microphoneState"])?.changedFields).toEqual(["microphoneState"]);
    });
});
