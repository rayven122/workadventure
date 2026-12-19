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
            spaceEvent?: {
                event?: {
                    $case: string;
                    liveCaptionState?: { state: number; captionSessionId: string; reasonCode: string };
                };
            };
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
    it("tells every participant whose tab supports captions, never a watch-only user", () => {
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
            space.addUser(
                watcher,
                SpaceUser.fromPartial({ spaceUserId: id, uuid, isLogged: true, liveCaptionVersion: 1 }),
            );
        space.addUserToNotify(watcher, SpaceUser.fromPartial({ spaceUserId: "watcher-only", uuid: "uuid-w" }));
        write.mockClear();

        space.handleBackEvent({
            spaceName: space.name,
            senderUserId: "a",
            backEvent: { event: { $case: "liveCaptionStart", liveCaptionStart: {} } },
        });
        const events = privateCaptionEvents(write);
        // The unverified guest is in the conversation, so it is told too (it never gets captions).
        expect(new Set(events.map((e) => e?.receiverUserId))).toEqual(new Set(["a", "b", "guest"]));
        expect(events.map((e) => e?.spaceEvent?.event?.liveCaptionState?.state)).toEqual([
            ...Array<number>(3).fill(LiveCaptionState.LIVE_CAPTION_STATE_STARTING),
            ...Array<number>(3).fill(LiveCaptionState.LIVE_CAPTION_STATE_ACTIVE),
        ]);

        // An older tab (no declared version) joining mid-session stops captions and gets nothing.
        write.mockClear();
        space.addUser(watcher, SpaceUser.fromPartial({ spaceUserId: "old-tab", uuid: "uuid-a", isLogged: true }));
        const stopped = privateCaptionEvents(write);
        expect(stopped.some((e) => e?.receiverUserId === "old-tab")).toBe(false);
        expect(
            stopped
                .filter(
                    (e) =>
                        e?.spaceEvent?.event?.liveCaptionState?.state === LiveCaptionState.LIVE_CAPTION_STATE_STOPPED,
                )
                .map((e) => e?.receiverUserId)
                .sort(),
        ).toEqual(["a", "b", "guest"]);

        // A client update cannot turn the older tab into a supported one.
        space.updateUser(watcher, SpaceUser.fromPartial({ spaceUserId: "old-tab", liveCaptionVersion: 1 }), [
            "liveCaptionVersion",
        ]);
        write.mockClear();
        space.handleBackEvent({
            spaceName: space.name,
            senderUserId: "a",
            backEvent: { event: { $case: "liveCaptionStart", liveCaptionStart: {} } },
        });
        const refused = privateCaptionEvents(write);
        expect(refused.map((e) => e?.receiverUserId)).toEqual(["a"]);
        expect(refused[0]?.spaceEvent?.event?.liveCaptionState?.state).toBe(LiveCaptionState.LIVE_CAPTION_STATE_FAILED);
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
