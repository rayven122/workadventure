import { afterEach, describe, expect, it, vi } from "vitest";
import { FilterType, SpaceUser } from "@workadventure/messages";
import { mock } from "vitest-mock-extended";
import { Space } from "../src/Model/Space";
import type { SpacesWatcher } from "../src/Model/SpacesWatcher";
import type { EventProcessor } from "../src/Model/EventProcessor";

afterEach(() => vi.unstubAllEnvs());

describe("space recording consent", () => {
    it("broadcasts a server challenge, accepts only matching authenticated members, and invalidates it on exit", async () => {
        vi.stubEnv("RAYVEN_RECORDING_CONSENT_REQUIRED", "true");
        const space = new Space("test", FilterType.ALL_USERS, mock<EventProcessor>(), [], "world");
        const write = vi.fn();
        const watcher = mock<SpacesWatcher>({ id: "one", write });
        const secondWrite = vi.fn();
        const secondWatcher = mock<SpacesWatcher>({ id: "two", write: secondWrite });
        const alice = SpaceUser.fromPartial({ spaceUserId: "a", uuid: "alice", isLogged: true });
        const bob = SpaceUser.fromPartial({ spaceUserId: "b", uuid: "bob", isLogged: true });
        (space as unknown as { users: Map<SpacesWatcher, Map<string, SpaceUser>> }).users.set(watcher, new Map([["a", alice]]));
        (space as unknown as { users: Map<SpacesWatcher, Map<string, SpaceUser>> }).users.set(secondWatcher, new Map([["b", bob]]));
        (space as unknown as { usersToNotify: Map<SpacesWatcher, Map<string, SpaceUser>> }).usersToNotify.set(watcher, new Map([["a", alice]]));
        (space as unknown as { usersToNotify: Map<SpacesWatcher, Map<string, SpaceUser>> }).usersToNotify.set(secondWatcher, new Map([["b", bob]]));
        const start = await space.handleQuery(watcher, { id: 1, spaceName: "test", query: { $case: "startSpaceRecordingQuery", startSpaceRecordingQuery: { spaceName: "test", spaceUserId: "a" } } });
        expect(start.answer?.$case).toBe("startSpaceRecordingAnswer");
        const event = write.mock.calls.map((call) => call[0]).find((message) => message.message?.$case === "updateSpaceMetadataMessage");
        expect(event).toBeDefined();
        const challenge = JSON.parse(event.message.updateSpaceMetadataMessage.metadata).recordingConsent;
        expect(challenge.id).toBeTruthy();
        const secondEvent = secondWrite.mock.calls.map((call) => call[0]).find((message) => message.message?.$case === "updateSpaceMetadataMessage");
        expect(JSON.parse(secondEvent.message.updateSpaceMetadataMessage.metadata).recordingConsent).toEqual(challenge);
        const approve = (spaceUserId: string, userUuid: string, challengeId: string) => space.handleQuery(watcher, { id: 2, spaceName: "test", query: { $case: "approveSpaceRecordingConsentQuery", approveSpaceRecordingConsentQuery: { spaceName: "test", spaceUserId, userUuid, challengeId } } });
        expect((await approve("a", "bob", challenge.id)).answer?.$case).toBe("error");
        expect((await approve("a", "alice", "old-challenge")).answer?.$case).toBe("error");
        expect((await approve("a", "alice", challenge.id)).answer?.$case).toBe("approveSpaceRecordingConsentAnswer");
        space.removeUser(secondWatcher, "b");
        expect((await approve("a", "alice", challenge.id)).answer?.$case).toBe("error");
    });
    it("prevents user-authored challenge metadata", async () => {
        const space = new Space("test", FilterType.ALL_USERS, mock<EventProcessor>(), [], "world");
        await space.updateMetadata({ recordingConsent: { id: "forged", expiresAt: 1 } }, "sender");
        const metadata = (space as unknown as { metadata: Map<string, unknown> }).metadata;
        expect(metadata.has("recordingConsent")).toBe(false);
    });
});
