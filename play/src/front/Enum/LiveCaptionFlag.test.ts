import { afterEach, describe, expect, it, vi } from "vitest";

// OPS-478: compatibility of the caption flag with a pusher that does not know it yet.
describe("RAYVEN_LIVE_CAPTION_UI_ENABLED", () => {
    const originalEnv = window.env;

    afterEach(() => {
        window.env = originalEnv;
        vi.resetModules();
    });

    it("is off when an older pusher does not send it", async () => {
        const olderEnv: Partial<typeof originalEnv> = { ...originalEnv };
        delete olderEnv.RAYVEN_LIVE_CAPTION_UI_ENABLED;
        window.env = olderEnv as typeof window.env;
        vi.resetModules();

        const { RAYVEN_LIVE_CAPTION_UI_ENABLED } = await import("./EnvironmentVariable");
        expect(RAYVEN_LIVE_CAPTION_UI_ENABLED).toBe(false);
    });

    it("follows the pusher when it is sent", async () => {
        window.env = { ...originalEnv, RAYVEN_LIVE_CAPTION_UI_ENABLED: true };
        vi.resetModules();

        const { RAYVEN_LIVE_CAPTION_UI_ENABLED } = await import("./EnvironmentVariable");
        expect(RAYVEN_LIVE_CAPTION_UI_ENABLED).toBe(true);
    });
});
