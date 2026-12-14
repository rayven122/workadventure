import { describe, expect, it, vi } from "vitest";
import { createCloudflareTurn, parseIceServers } from "../src/Model/CloudflareTurn";

const keyId = "0123456789abcdef0123456789abcdef";
const cloudflare = {
    iceServers: [
        { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] },
        {
            urls: [
                "turn:turn.cloudflare.com:3478?transport=udp",
                "turn:turn.cloudflare.com:53?transport=udp",
                "turns:turn.cloudflare.com:443?transport=tcp",
                "turn:relay.example.com:3478",
            ],
            username: "user",
            credential: "secret",
        },
    ],
};

describe("Cloudflare TURN for the recording room (OPS-294)", () => {
    it("is off unless both the key and the token are set", () => {
        expect(createCloudflareTurn({})).toBeUndefined();
        expect(() => createCloudflareTurn({ RAYVEN_AUTO_AUDIO_TURN_KEY_ID: keyId })).toThrow("turn_configuration_invalid");
        expect(() => createCloudflareTurn({ RAYVEN_AUTO_AUDIO_TURN_KEY_ID: "x", RAYVEN_AUTO_AUDIO_TURN_API_TOKEN: "t" })).toThrow(
            "turn_configuration_invalid",
        );
        expect(() =>
            createCloudflareTurn({
                RAYVEN_AUTO_AUDIO_TURN_KEY_ID: keyId,
                RAYVEN_AUTO_AUDIO_TURN_API_TOKEN: "t",
                RAYVEN_AUTO_AUDIO_TURN_TTL_SECONDS: String(49 * 3600),
            }),
        ).toThrow("turn_ttl_invalid");
    });

    it("keeps only Cloudflare's URLs and drops port 53", () => {
        expect(parseIceServers(cloudflare)).toEqual([
            { urls: ["stun:stun.cloudflare.com:3478"], username: "", credential: "" },
            {
                urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"],
                username: "user",
                credential: "secret",
            },
        ]);
    });

    it("rejects a response without relay credentials", () => {
        expect(() => parseIceServers({ iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }] })).toThrow(
            "turn_credentials_invalid",
        );
        expect(() =>
            parseIceServers({ iceServers: [{ urls: ["turn:turn.cloudflare.com:3478"], username: "user" }] }),
        ).toThrow("turn_credentials_invalid");
        expect(() => parseIceServers({ iceServers: [{ urls: ["turn:evil.example:3478"], username: "u", credential: "c" }] })).toThrow(
            "turn_credentials_invalid",
        );
    });

    it("issues with the configured lifetime and revokes by username", async () => {
        const fetchFn = vi
            .fn()
            .mockResolvedValueOnce(new Response(JSON.stringify(cloudflare), { status: 201 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response("no", { status: 401 }));
        const turn = createCloudflareTurn(
            {
                RAYVEN_AUTO_AUDIO_TURN_KEY_ID: keyId,
                RAYVEN_AUTO_AUDIO_TURN_API_TOKEN: "token",
                RAYVEN_AUTO_AUDIO_TURN_TTL_SECONDS: "7200",
            },
            fetchFn as unknown as typeof fetch,
        );
        const servers = await turn?.issue();
        expect(servers?.[1]?.username).toBe("user");
        expect(fetchFn.mock.calls[0][0]).toBe(
            `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`,
        );
        expect(JSON.parse(fetchFn.mock.calls[0][1].body)).toEqual({ ttl: 7200 });
        expect(fetchFn.mock.calls[0][1].headers.Authorization).toBe("Bearer token");
        await turn?.revoke("user");
        expect(fetchFn.mock.calls[1][0]).toBe(
            `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/user/revoke`,
        );
        await expect(turn?.issue()).rejects.toThrow("turn_credentials_unavailable");
    });
});
