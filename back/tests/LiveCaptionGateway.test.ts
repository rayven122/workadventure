import { describe, expect, it, vi } from "vitest";
import { readLiveCaptionConfig } from "../src/Model/LiveCaption/LiveCaptionConfig";
import { HttpLiveCaptionGateway, normalizeCaptionLanguage } from "../src/Model/LiveCaption/LiveCaptionGateway";
import { hasContainerHeader } from "../src/Model/LiveCaption/LiveCaptionController";

const BASE = "http://meeting-speech-gateway.attendee.svc.cluster.local:3000";
const TOKEN = "synthetic-token-0000";
const valid = {
    RAYVEN_LIVE_CAPTION_ENABLED: "true",
    RAYVEN_LIVE_CAPTION_GATEWAY_URL: BASE,
    RAYVEN_LIVE_CAPTION_GATEWAY_TOKEN: TOKEN,
};

function config() {
    const result = readLiveCaptionConfig(valid);
    if (!result.enabled) throw new Error("expected enabled");
    return result.config;
}

describe("readLiveCaptionConfig", () => {
    it("is disabled unless explicitly enabled", () => {
        expect(readLiveCaptionConfig({})).toEqual({ enabled: false, missing: ["RAYVEN_LIVE_CAPTION_ENABLED"] });
    });

    it("accepts only the in-cluster gateway and fixes the WA-only paths", () => {
        const result = readLiveCaptionConfig(valid);
        expect(result.enabled).toBe(true);
        if (!result.enabled) return;
        expect(result.config.transcriptionUrl.href).toBe(`${BASE}/workadventure/v1/audio/transcriptions`);
        expect(result.config.translationUrl.href).toBe(`${BASE}/workadventure/v1/translations`);
        expect([...result.config.targets]).toEqual(["meeting_room"]);
    });

    it.each([
        "https://api.openai.com",
        "https://mtg.rayven.cloud",
        "http://meeting-speech-gateway.attendee.svc.cluster.local:8080",
        `${BASE}/v1`,
        `${BASE}/?next=elsewhere`,
        "http://user:pass@meeting-speech-gateway.attendee.svc.cluster.local:3000",
        "not a url",
    ])("closes the feature for a gateway URL that is not the in-cluster gateway: %s", (url) => {
        const result = readLiveCaptionConfig({ ...valid, RAYVEN_LIVE_CAPTION_GATEWAY_URL: url });
        expect(result).toEqual({ enabled: false, missing: ["RAYVEN_LIVE_CAPTION_GATEWAY_URL"] });
    });

    it("needs a token and valid targets and limits", () => {
        expect(readLiveCaptionConfig({ ...valid, RAYVEN_LIVE_CAPTION_GATEWAY_TOKEN: "" })).toMatchObject({
            enabled: false,
            missing: ["RAYVEN_LIVE_CAPTION_GATEWAY_TOKEN"],
        });
        expect(readLiveCaptionConfig({ ...valid, RAYVEN_LIVE_CAPTION_TARGETS: "everywhere" })).toMatchObject({
            enabled: false,
            missing: ["RAYVEN_LIVE_CAPTION_TARGETS"],
        });
        expect(readLiveCaptionConfig({ ...valid, RAYVEN_LIVE_CAPTION_MAX_INFLIGHT: "9" })).toMatchObject({
            enabled: false,
            missing: ["RAYVEN_LIVE_CAPTION_MAX_INFLIGHT"],
        });
        const both = readLiveCaptionConfig({ ...valid, RAYVEN_LIVE_CAPTION_TARGETS: "meeting_room, bubble" });
        expect(both.enabled && [...both.config.targets]).toEqual(["meeting_room", "bubble"]);
    });
});

describe("HttpLiveCaptionGateway", () => {
    it("posts the chunk with the WA token and reads text and language", async () => {
        const fetcher = vi.fn((_url: URL, _init?: RequestInit) =>
            Promise.resolve(Response.json({ text: " synthetic ", language: "english", duration: 1, segments: [] })),
        );
        const gateway = new HttpLiveCaptionGateway(config(), fetcher as unknown as typeof fetch);
        const result = await gateway.transcribe(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3]), "audio/webm;codecs=opus");
        expect(result).toEqual({ ok: true, value: { text: "synthetic", language: "en" } });
        const [url, init] = fetcher.mock.calls[0] ?? [];
        expect(url.href).toBe(`${BASE}/workadventure/v1/audio/transcriptions`);
        expect(init?.redirect).toBe("manual");
        expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
        const form = init?.body as FormData;
        expect((form.get("file") as File).name).toBe("chunk.webm");
        expect(form.get("response_format")).toBe("verbose_json");
        expect(form.has("model")).toBe(false);
    });

    it("maps 429/503/504 to busy with Retry-After, other errors to failed", async () => {
        const gateway = (response: Response | Error) =>
            new HttpLiveCaptionGateway(config(), () =>
                response instanceof Error ? Promise.reject(response) : Promise.resolve(response),
            );
        const wav = Uint8Array.from([0]);
        expect(
            await gateway(new Response(null, { status: 429, headers: { "Retry-After": "2" } })).transcribe(
                wav,
                "audio/wav",
            ),
        ).toEqual({
            ok: false,
            reason: "busy",
            retryAfterMs: 2_000,
        });
        expect(
            await gateway(new Response(null, { status: 504, headers: { "Retry-After": "2" } })).transcribe(
                wav,
                "audio/wav",
            ),
        ).toEqual({ ok: false, reason: "busy", retryAfterMs: 2_000 });
        expect(await gateway(new Response(null, { status: 503 })).transcribe(wav, "audio/wav")).toEqual({
            ok: false,
            reason: "busy",
            retryAfterMs: 2_000,
        });
        expect(await gateway(new Response("{}", { status: 401 })).transcribe(wav, "audio/wav")).toEqual({
            ok: false,
            reason: "failed",
        });
        expect(await gateway(new Error("network")).transcribe(wav, "audio/wav")).toEqual({
            ok: false,
            reason: "failed",
        });
        expect(await gateway(new Response("not json")).transcribe(wav, "audio/wav")).toEqual({
            ok: false,
            reason: "failed",
        });
        expect(await gateway(new Response("x".repeat(70 * 1024))).transcribe(wav, "audio/wav")).toEqual({
            ok: false,
            reason: "failed",
        });
    });

    it("accepts a translation only for the text it sent", async () => {
        const reply = (items: unknown[]) =>
            new HttpLiveCaptionGateway(config(), () => Promise.resolve(Response.json({ items })));
        expect(
            await reply([{ text: "hello synthetic", target: "ja", translation: "合成" }]).translate(
                "hello synthetic",
                [],
            ),
        ).toEqual({
            ok: true,
            value: { translation: "合成", target: "ja" },
        });
        expect(
            await reply([{ text: "someone else's text", target: "ja", translation: "x" }]).translate(
                "hello synthetic",
                [],
            ),
        ).toEqual({
            ok: false,
            reason: "failed",
        });
        expect(
            await reply([{ text: "hello synthetic", target: "ja", translation: null, skipped: true }]).translate(
                "hello synthetic",
                [],
            ),
        ).toEqual({
            ok: true,
            value: null,
        });
    });

    it("sends one item with its context to the WA translation path", async () => {
        const fetcher = vi.fn((_url: URL, _init?: RequestInit) =>
            Promise.resolve(Response.json({ items: [{ text: "b", target: "en", translation: "B" }] })),
        );
        const gateway = new HttpLiveCaptionGateway(config(), fetcher as unknown as typeof fetch);
        await gateway.translate("b", ["a"]);
        const [url, init] = fetcher.mock.calls[0] ?? [];
        expect(url.href).toBe(`${BASE}/workadventure/v1/translations`);
        expect(JSON.parse(init?.body as string)).toEqual({ items: [{ text: "b", context: ["a"] }] });
    });
});

describe("helpers", () => {
    it("normalizes languages", () => {
        expect(normalizeCaptionLanguage("Japanese")).toBe("ja");
        expect(normalizeCaptionLanguage("en")).toBe("en");
        expect(normalizeCaptionLanguage("fr")).toBe("");
        expect(normalizeCaptionLanguage(undefined)).toBe("");
    });

    it("checks the container header of each chunk", () => {
        const ascii = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
        expect(hasContainerHeader(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3]), "audio/webm")).toBe(true);
        expect(hasContainerHeader(ascii("OggS...."), "audio/ogg;codecs=opus")).toBe(true);
        expect(hasContainerHeader(ascii("RIFF....WAVE"), "audio/wav")).toBe(true);
        expect(hasContainerHeader(ascii("RIFF....AVI "), "audio/wav")).toBe(false);
        expect(hasContainerHeader(ascii("OggS"), "audio/webm")).toBe(false);
    });
});
