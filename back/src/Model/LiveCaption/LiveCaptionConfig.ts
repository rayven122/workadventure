import type { RecordingTarget } from "../RecordingSkipLog";

/**
 * OPS-479: live captions only talk to the in-cluster meeting speech gateway (Whisper + PLaMo).
 * Any other host would send conversation audio somewhere else, so it disables the feature.
 */
export const LIVE_CAPTION_GATEWAY_HOST = "meeting-speech-gateway.attendee.svc.cluster.local";

export interface LiveCaptionLimits {
    /** Sessions running at once in this back process. */
    maxSessions: number;
    /** Requests to the gateway at once in this back process (shared with meeting bots). */
    maxInflight: number;
    /** Utterances waiting per session; the oldest is dropped first. */
    maxQueuePerSession: number;
    maxChunkBytes: number;
    maxChunkMs: number;
    minChunkMs: number;
    /** Token bucket per speaker: refill one chunk every `chunkIntervalMs`, burst `chunkBurst`. */
    chunkIntervalMs: number;
    chunkBurst: number;
    maxSessionMs: number;
    idleMs: number;
    transcriptionTimeoutMs: number;
    translationTimeoutMs: number;
    /**
     * Wait after a 429/503 without Retry-After. The gateway always sends Retry-After (1-2 s,
     * agreed with the gateway owner on 2026-12-19); this is only a fallback of the same size.
     */
    defaultRetryAfterMs: number;
    /** A translation that is busy is retried once after at most this long. */
    translationRetryMaxWaitMs: number;
    /** An utterance older than this when its text arrives is no longer live: it is dropped. */
    maxDelayMs: number;
    /** Minimum gap between two "utterances were dropped" notices. */
    shedNoticeIntervalMs: number;
    /** Consecutive gateway failures that end a session as FAILED. */
    maxConsecutiveFailures: number;
}

export interface LiveCaptionConfig {
    transcriptionUrl: URL;
    translationUrl: URL;
    token: string;
    targets: ReadonlySet<RecordingTarget>;
    limits: LiveCaptionLimits;
}

export const DEFAULT_LIVE_CAPTION_LIMITS: LiveCaptionLimits = {
    maxSessions: 3,
    maxInflight: 2,
    maxQueuePerSession: 4,
    maxChunkBytes: 256 * 1024,
    maxChunkMs: 15_000,
    minChunkMs: 300,
    chunkIntervalMs: 1_000,
    chunkBurst: 3,
    maxSessionMs: 2 * 60 * 60 * 1000,
    idleMs: 10 * 60 * 1000,
    transcriptionTimeoutMs: 20_000,
    translationTimeoutMs: 10_000,
    defaultRetryAfterMs: 2_000,
    translationRetryMaxWaitMs: 2_000,
    maxDelayMs: 30_000,
    shedNoticeIntervalMs: 5_000,
    maxConsecutiveFailures: 5,
};

/** Setting codes only (never values) that keep the feature closed. */
export type LiveCaptionConfigResult =
    | { enabled: true; config: LiveCaptionConfig }
    | { enabled: false; missing: string[] };

/** WA-only paths on the gateway; they accept only the WA token (RAYVEN_LIVE_CAPTION_GATEWAY_TOKEN). */
export const LIVE_CAPTION_TRANSCRIPTION_PATH = "/workadventure/v1/audio/transcriptions";
export const LIVE_CAPTION_TRANSLATION_PATH = "/workadventure/v1/translations";

function gatewayBase(value: string | undefined): URL | undefined {
    if (!value) return undefined;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return undefined;
    }
    if (
        url.protocol !== "http:" ||
        url.hostname !== LIVE_CAPTION_GATEWAY_HOST ||
        url.port !== "3000" ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        (url.pathname !== "/" && url.pathname !== "")
    )
        return undefined;
    return url;
}

function positiveInt(value: string | undefined, fallback: number, max: number): number | undefined {
    if (value === undefined || value === "") return fallback;
    if (!/^[1-9][0-9]*$/.test(value)) return undefined;
    const parsed = Number(value);
    return parsed <= max ? parsed : undefined;
}

export function readLiveCaptionConfig(env: Record<string, string | undefined>): LiveCaptionConfigResult {
    if (env.RAYVEN_LIVE_CAPTION_ENABLED !== "true") return { enabled: false, missing: ["RAYVEN_LIVE_CAPTION_ENABLED"] };
    const missing: string[] = [];
    const base = gatewayBase(env.RAYVEN_LIVE_CAPTION_GATEWAY_URL);
    if (!base) missing.push("RAYVEN_LIVE_CAPTION_GATEWAY_URL");
    const token = env.RAYVEN_LIVE_CAPTION_GATEWAY_TOKEN ?? "";
    if (token.length < 16) missing.push("RAYVEN_LIVE_CAPTION_GATEWAY_TOKEN");
    const targets = new Set<RecordingTarget>();
    for (const target of (env.RAYVEN_LIVE_CAPTION_TARGETS ?? "meeting_room").split(",")) {
        const trimmed = target.trim();
        if (trimmed === "meeting_room" || trimmed === "bubble") targets.add(trimmed);
        else {
            missing.push("RAYVEN_LIVE_CAPTION_TARGETS");
            break;
        }
    }
    const maxSessions = positiveInt(env.RAYVEN_LIVE_CAPTION_MAX_SESSIONS, DEFAULT_LIVE_CAPTION_LIMITS.maxSessions, 20);
    if (maxSessions === undefined) missing.push("RAYVEN_LIVE_CAPTION_MAX_SESSIONS");
    const maxInflight = positiveInt(env.RAYVEN_LIVE_CAPTION_MAX_INFLIGHT, DEFAULT_LIVE_CAPTION_LIMITS.maxInflight, 3);
    if (maxInflight === undefined) missing.push("RAYVEN_LIVE_CAPTION_MAX_INFLIGHT");
    if (missing.length > 0 || !base || !maxSessions || !maxInflight) return { enabled: false, missing };
    return {
        enabled: true,
        config: {
            transcriptionUrl: new URL(LIVE_CAPTION_TRANSCRIPTION_PATH, base),
            translationUrl: new URL(LIVE_CAPTION_TRANSLATION_PATH, base),
            token,
            targets,
            limits: { ...DEFAULT_LIVE_CAPTION_LIMITS, maxSessions, maxInflight },
        },
    };
}
