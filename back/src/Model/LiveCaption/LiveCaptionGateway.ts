import { z } from "zod";
import type { LiveCaptionConfig } from "./LiveCaptionConfig";

export type CaptionLanguage = "ja" | "en" | "";

export type GatewayResult<T> =
    | { ok: true; value: T }
    /** `busy`: the gateway asked us to back off (429/503/504). `failed`: anything else. */
    | { ok: false; reason: "busy"; retryAfterMs: number }
    | { ok: false; reason: "failed" };

export interface LiveCaptionGateway {
    transcribe(
        audio: Uint8Array,
        mimeType: string,
    ): Promise<GatewayResult<{ text: string; language: CaptionLanguage }>>;
    translate(
        text: string,
        context: readonly string[],
    ): Promise<GatewayResult<{ translation: string; target: CaptionLanguage } | null>>;
}

const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TEXT_LENGTH = 2_000;

const transcriptionSchema = z.object({ text: z.string().max(MAX_TEXT_LENGTH), language: z.string().optional() });
const translationSchema = z.object({
    items: z
        .array(
            z.object({
                text: z.string(),
                target: z.enum(["ja", "en"]),
                translation: z.string().max(MAX_TEXT_LENGTH).nullable(),
                skipped: z.literal(true).optional(),
            }),
        )
        .length(1),
});

export function normalizeCaptionLanguage(language: string | undefined): CaptionLanguage {
    const value = (language ?? "").trim().toLowerCase();
    if (value === "ja" || value === "japanese") return "ja";
    if (value === "en" || value === "english") return "en";
    return "";
}

function retryAfterMs(header: string | null, fallback: number): number {
    if (!header || !/^[0-9]{1,4}$/.test(header)) return fallback;
    return Math.min(Number(header) * 1000, 5 * 60 * 1000);
}

async function readLimitedJson(response: Response): Promise<unknown> {
    if (!response.body) return null;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
        for (;;) {
            // Stream chunks are read one after another to stop at the size limit.
            // eslint-disable-next-line no-await-in-loop
            const chunk = await reader.read();
            if (chunk.done) break;
            length += chunk.value.length;
            if (length > MAX_RESPONSE_BYTES) {
                // eslint-disable-next-line no-await-in-loop
                await reader.cancel();
                return null;
            }
            chunks.push(chunk.value);
        }
    } finally {
        reader.releaseLock();
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        return null;
    }
}

/**
 * Calls only the configured in-cluster gateway. Audio and text never reach a log or an
 * exception message: every failure collapses to a code.
 */
export class HttpLiveCaptionGateway implements LiveCaptionGateway {
    constructor(
        private readonly config: LiveCaptionConfig,
        private readonly fetcher: typeof fetch = fetch,
    ) {}

    private async post(url: URL, body: FormData | string, timeoutMs: number): Promise<GatewayResult<unknown>> {
        try {
            const response = await this.fetcher(url, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${this.config.token}`,
                    ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}),
                },
                body,
                redirect: "manual",
                signal: AbortSignal.timeout(timeoutMs),
            });
            // 504: the gateway cut a WA request at its own deadline (15 s) and frees the slot.
            if (response.status === 429 || response.status === 503 || response.status === 504) {
                await response.body?.cancel();
                return {
                    ok: false,
                    reason: "busy",
                    retryAfterMs: retryAfterMs(
                        response.headers.get("retry-after"),
                        this.config.limits.defaultRetryAfterMs,
                    ),
                };
            }
            if (!response.ok) {
                await response.body?.cancel();
                return { ok: false, reason: "failed" };
            }
            const value = await readLimitedJson(response);
            return value === null ? { ok: false, reason: "failed" } : { ok: true, value };
        } catch {
            return { ok: false, reason: "failed" };
        }
    }

    async transcribe(
        audio: Uint8Array,
        mimeType: string,
    ): Promise<GatewayResult<{ text: string; language: CaptionLanguage }>> {
        const form = new FormData();
        const extension = mimeType.startsWith("audio/wav") ? "wav" : mimeType.startsWith("audio/ogg") ? "ogg" : "webm";
        form.append("file", new Blob([Uint8Array.from(audio)], { type: mimeType }), `chunk.${extension}`);
        form.append("response_format", "verbose_json");
        const result = await this.post(this.config.transcriptionUrl, form, this.config.limits.transcriptionTimeoutMs);
        if (!result.ok) return result;
        const parsed = transcriptionSchema.safeParse(result.value);
        if (!parsed.success) return { ok: false, reason: "failed" };
        return {
            ok: true,
            value: { text: parsed.data.text.trim(), language: normalizeCaptionLanguage(parsed.data.language) },
        };
    }

    async translate(
        text: string,
        context: readonly string[],
    ): Promise<GatewayResult<{ translation: string; target: CaptionLanguage } | null>> {
        const result = await this.post(
            this.config.translationUrl,
            JSON.stringify({ items: [{ text, context: [...context] }] }),
            this.config.limits.translationTimeoutMs,
        );
        if (!result.ok) return result;
        const parsed = translationSchema.safeParse(result.value);
        const item = parsed.success ? parsed.data.items[0] : undefined;
        // The gateway must answer for the text we sent; anything else could be another caller's text.
        if (!item || item.text !== text) return { ok: false, reason: "failed" };
        if (item.skipped || item.translation === null) return { ok: true, value: null };
        return { ok: true, value: { translation: item.translation, target: item.target } };
    }
}
