import { describe, expect, it, vi } from "vitest";
import { FilterType, LiveCaptionState, SpaceUser } from "@workadventure/messages";
import { mock } from "vitest-mock-extended";
import type { SpacesWatcher } from "../src/Model/SpacesWatcher";
import { EventProcessor } from "../src/Model/EventProcessor";
import { LiveCaptionCapacity } from "../src/Model/LiveCaption/LiveCaptionCapacity";
import { DEFAULT_LIVE_CAPTION_LIMITS } from "../src/Model/LiveCaption/LiveCaptionConfig";

const transcribe = vi.fn(() =>
    Promise.resolve({ ok: true as const, value: { text: "synthetic", language: "" as const } }),
);

vi.mock("../src/Model/LiveCaption/LiveCaptionRuntime", () => ({
    liveCaptionDependencies: () => ({
        config: {
            enabled: true,
            config: {
                transcriptionUrl: new URL("http://meeting-speech-gateway.attendee.svc.cluster.local:3000/x"),
                translationUrl: new URL("http://meeting-speech-gateway.attendee.svc.cluster.local:3000/y"),
                token: "synthetic-token-0000",
                targets: new Set(["meeting_room"]),
                limits: DEFAULT_LIVE_CAPTION_LIMITS,
            },
        },
        gateway: { transcribe, translate: vi.fn() },
        capacity: new LiveCaptionCapacity(3, 2),
    }),
}));

const { Space } = await import("../src/Model/Space");

type Written = {
    message?: {
        $case: string;
        privateEvent?: {
            receiverUserId: string;
            spaceEvent?: { event?: { $case: string; liveCaptionState?: { state: number; captionSessionId: string } } };
        };
    };
};

function privateCaptionEvents(write: ReturnType<typeof vi.fn>) {
    return (write.mock.calls as [Written][])
        .map(([message]) => message.message)
        .filter((m) => m?.$case === "privateEvent")
        .map((m) => m?.privateEvent)
        .filter((e) => e?.spaceEvent?.event?.$case?.startsWith("liveCaption"));
}

describe("Space live captions (OPS-479)", () => {
    it("reaches only verified members of the conversation, never watch-only or unverified users", () => {
        const verified = new Set(["uuid-a", "uuid-b"]);
        const space = new Space(
            "world.meeting",
            FilterType.ALL_USERS,
            new EventProcessor(),
            [],
            "world",
            undefined,
            (uuid) => verified.has(uuid),
            () => "meeting_room",
        );
        const write = vi.fn();
        const watcher = mock<SpacesWatcher>({ id: "watcher", write });
        space.addWatcher(watcher);
        for (const [id, uuid] of [
            ["a", "uuid-a"],
            ["b", "uuid-b"],
            ["guest", "uuid-guest"],
        ])
            space.addUser(watcher, SpaceUser.fromPartial({ spaceUserId: id, uuid, isLogged: true }));
        space.addUserToNotify(watcher, SpaceUser.fromPartial({ spaceUserId: "watcher-only", uuid: "uuid-w" }));
        write.mockClear();

        space.handleBackEvent({
            spaceName: space.name,
            senderUserId: "a",
            backEvent: { event: { $case: "liveCaptionStart", liveCaptionStart: {} } },
        });
        const events = privateCaptionEvents(write);
        expect(new Set(events.map((e) => e?.receiverUserId))).toEqual(new Set(["a", "b"]));
        expect(events.map((e) => e?.spaceEvent?.event?.liveCaptionState?.state)).toEqual([
            LiveCaptionState.LIVE_CAPTION_STATE_STARTING,
            LiveCaptionState.LIVE_CAPTION_STATE_STARTING,
            LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE,
            LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE,
        ]);

        // Leaving the space ends the session once no verified member remains.
        write.mockClear();
        space.removeUser(watcher, "b");
        verified.delete("uuid-b");
        space.removeUser(watcher, "a");
        verified.delete("uuid-a");
        expect(privateCaptionEvents(write)).toHaveLength(0);
        space.destroy();
    });

    it("ignores a start from an unverified user in the space", () => {
        const space = new Space(
            "world.meeting-2",
            FilterType.ALL_USERS,
            new EventProcessor(),
            [],
            "world",
            undefined,
            () => false,
            () => "meeting_room",
        );
        const write = vi.fn();
        const watcher = mock<SpacesWatcher>({ id: "watcher", write });
        space.addWatcher(watcher);
        space.addUser(watcher, SpaceUser.fromPartial({ spaceUserId: "guest", uuid: "uuid-guest" }));
        write.mockClear();
        space.handleBackEvent({
            spaceName: space.name,
            senderUserId: "guest",
            backEvent: { event: { $case: "liveCaptionStart", liveCaptionStart: {} } },
        });
        expect(privateCaptionEvents(write)).toHaveLength(0);
        space.destroy();
    });
});
