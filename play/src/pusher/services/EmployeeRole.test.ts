import { SpaceUser } from "@workadventure/messages";
import { describe, expect, it, vi } from "vitest";
import { Space } from "../models/Space";
import type { PusherWebSocket } from "./PusherWebSocket";
import {
    EMPLOYEE_ROLE_TAG,
    employeeRoleFromEnv,
    parseEmployeeEmails,
    parseEmployeeServiceSubjects,
    withTrustedRoleTags,
} from "./EmployeeRole";

vi.mock("../enums/EnvironmentVariable.ts", () => ({
    API_URL: "http://localhost:3000",
    GRPC_MAX_MESSAGE_SIZE: 20 * 1024 * 1024,
}));

// Synthetic addresses and service ids only (OPS-485).
const employees = parseEmployeeEmails(" Staff.One@example.test, staff-two@example.test;\nnot-an-email ");
const COLLEAGUE = "service:0a1b2c3d4e5f.access";
const OTHER_SERVICE = "service:9f8e7d6c5b4a.access";
const PROBE_ENV = {
    RECORDING_PROBE_CF_ACCESS_CLIENT_ID: "probe0001.access",
    RECORDING_WITNESS_CF_ACCESS_CLIENT_ID: "witness0001.access",
};
const source = (serviceSubjects: string[] = []) => ({ emails: employees, serviceSubjects: new Set(serviceSubjects) });
const byEmail = (authenticatedEmail?: string) => ({ authenticatedEmail, authenticatedSubject: "user:synthetic" });
const bySubject = (authenticatedSubject?: string) => ({ authenticatedSubject });

describe("employee role (OPS-485)", () => {
    it("parses the secret list case-insensitively and ignores malformed entries", () => {
        expect([...employees]).toEqual(["staff.one@example.test", "staff-two@example.test"]);
        expect(parseEmployeeEmails(undefined).size).toBe(0);
        expect(parseEmployeeEmails("").size).toBe(0);
    });

    it("grants the reserved tag only to a verified email on the list", () => {
        expect(withTrustedRoleTags([], byEmail("STAFF.ONE@example.test"), source())).toEqual([EMPLOYEE_ROLE_TAG]);
        expect(withTrustedRoleTags(["admin"], byEmail("staff-two@example.test"), source())).toEqual([
            "admin",
            EMPLOYEE_ROLE_TAG,
        ]);
        expect(withTrustedRoleTags([], byEmail("intern@example.test"), source())).toEqual([]);
    });

    it("treats an unknown role as not an employee and strips the tag from any other source", () => {
        expect(withTrustedRoleTags([EMPLOYEE_ROLE_TAG, "admin"], {}, source())).toEqual(["admin"]);
        expect(withTrustedRoleTags([EMPLOYEE_ROLE_TAG], byEmail("intern@example.test"), source())).toEqual([]);
        expect(
            withTrustedRoleTags([EMPLOYEE_ROLE_TAG], byEmail("staff.one@example.test"), {
                emails: new Set(),
                serviceSubjects: new Set(),
            }),
        ).toEqual([]);
    });

    it("grants the same single tag to a listed service subject, matched exactly", () => {
        const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
        expect(withTrustedRoleTags([], bySubject(COLLEAGUE), source([COLLEAGUE]))).toEqual([EMPLOYEE_ROLE_TAG]);
        // No other tag is added and an injected tag is still not trusted.
        expect(withTrustedRoleTags(["admin", EMPLOYEE_ROLE_TAG], bySubject(COLLEAGUE), source([COLLEAGUE]))).toEqual([
            "admin",
            EMPLOYEE_ROLE_TAG,
        ]);
        expect(info.mock.calls).toEqual([
            ["employee_role_assigned role=service verified_email=no"],
            ["employee_role_assigned role=service verified_email=no"],
        ]);
        info.mockRestore();
    });

    it("refuses other services, look-alike subjects, people and an empty list", () => {
        const listed = source([COLLEAGUE]);
        for (const subject of [
            OTHER_SERVICE,
            COLLEAGUE.toUpperCase(),
            ` ${COLLEAGUE}`,
            `${COLLEAGUE}x`,
            "service:0a1b2c3d4e5f",
            `user:${COLLEAGUE}`,
            "user:probe:speaker",
            undefined,
        ]) {
            expect(withTrustedRoleTags([], bySubject(subject), listed)).toEqual([]);
        }
        // A login with a verified email is a person, never the listed service, even with the same subject.
        expect(
            withTrustedRoleTags([], { authenticatedSubject: COLLEAGUE, authenticatedEmail: "x@example.test" }, listed),
        ).toEqual([]);
        expect(withTrustedRoleTags([], bySubject(COLLEAGUE), source())).toEqual([]);
    });

    it("logs one countable line per connection, without naming anyone", () => {
        const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
        withTrustedRoleTags([], byEmail("staff.one@example.test"), source([COLLEAGUE]));
        withTrustedRoleTags([], byEmail("intern@example.test"), source([COLLEAGUE]));
        withTrustedRoleTags([], bySubject(COLLEAGUE), source([COLLEAGUE]));
        withTrustedRoleTags([], {}, source([COLLEAGUE]));
        expect(info.mock.calls).toEqual([
            ["employee_role_assigned role=employee verified_email=yes"],
            ["employee_role_assigned role=none verified_email=yes"],
            ["employee_role_assigned role=service verified_email=no"],
            ["employee_role_assigned role=none verified_email=no"],
        ]);
        expect(JSON.stringify(info.mock.calls)).not.toMatch(/@|service:/);
        info.mockRestore();
    });

    it("rejects malformed entries and the recording probe's test-only principals from the list", () => {
        const parsed = parseEmployeeServiceSubjects(
            `${COLLEAGUE}, service:probe0001.access; service:witness0001.access user:${COLLEAGUE} service:* ${OTHER_SERVICE}`,
            PROBE_ENV,
        );
        expect([...parsed.subjects]).toEqual([COLLEAGUE, OTHER_SERVICE]);
        expect(parsed.rejected).toBe(4);
        expect(parseEmployeeServiceSubjects(undefined, PROBE_ENV)).toEqual({ subjects: new Set(), rejected: 0 });
        expect(parseEmployeeServiceSubjects("", {}).subjects.size).toBe(0);
    });

    it("reads both lists from the environment without logging any address or subject", () => {
        const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
        const role = employeeRoleFromEnv({
            RAYVEN_EMPLOYEE_EMAILS: "staff.one@example.test",
            RAYVEN_EMPLOYEE_SERVICE_SUBJECTS: `${COLLEAGUE} service:probe0001.access`,
            ...PROBE_ENV,
        });
        expect(role.emails.size).toBe(1);
        expect([...role.serviceSubjects]).toEqual([COLLEAGUE]);
        const empty = employeeRoleFromEnv({});
        expect(empty.emails.size + empty.serviceSubjects.size).toBe(0);
        expect(info.mock.calls).toEqual([
            ["employee_role_service_subjects configured=1 rejected=1"],
            ["employee_role_source_empty"],
            ["employee_role_service_subjects configured=0 rejected=0"],
        ]);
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
