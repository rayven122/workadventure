/**
 * OPS-294: short-lived Cloudflare Realtime TURN credentials for the recording room.
 *
 * LiveKit stays on the office network; only a browser that cannot reach it directly
 * relays through Cloudflare. Without a key configured nothing changes.
 * Credentials are never logged.
 */

export type AutomaticIceServer = { urls: string[]; username: string; credential: string };

export interface AutomaticTurnIssuer {
    /** One set of credentials for one invited participant of one recording. */
    issue(): Promise<AutomaticIceServer[]>;
    /** Best effort; the credentials also expire on their own. */
    revoke(username: string): Promise<void>;
}

const API = "https://rtc.live.cloudflare.com/v1/turn/keys";
const DEFAULT_TTL_SECONDS = 4 * 60 * 60;
const MAX_TTL_SECONDS = 48 * 60 * 60;
// Only Cloudflare's own STUN/TURN endpoints. Port 53 is dropped: browsers block it and wait for the timeout.
const ALLOWED_URL = /^(stun|turns?):(stun|turn)\.cloudflare\.com(:(?!53(\D|$))\d{2,5})?(\?transport=(udp|tcp))?$/;

type Env = Record<string, string | undefined>;

function ttlSeconds(value: string | undefined): number {
    if (!value) return DEFAULT_TTL_SECONDS;
    const ttl = Number(value);
    if (!Number.isInteger(ttl) || ttl < 600 || ttl > MAX_TTL_SECONDS) throw new Error("turn_ttl_invalid");
    return ttl;
}

/** Keep only Cloudflare's URLs; a relay entry must carry its own credentials. */
export function parseIceServers(body: unknown): AutomaticIceServer[] {
    const list =
        body && typeof body === "object" && "iceServers" in body && Array.isArray(body.iceServers)
            ? (body.iceServers as unknown[])
            : [];
    const servers: AutomaticIceServer[] = [];
    for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const raw = "urls" in entry ? entry.urls : undefined;
        const urls = (Array.isArray(raw) ? raw : [raw]).filter(
            (url): url is string => typeof url === "string" && ALLOWED_URL.test(url),
        );
        if (urls.length === 0) continue;
        const username = "username" in entry && typeof entry.username === "string" ? entry.username : "";
        const credential = "credential" in entry && typeof entry.credential === "string" ? entry.credential : "";
        const relay = urls.filter((url) => !url.startsWith("stun:"));
        if (relay.length > 0 && (!username || !credential)) continue;
        servers.push({ urls, username, credential });
    }
    if (!servers.some((server) => server.username && server.credential)) throw new Error("turn_credentials_invalid");
    return servers;
}

export function createCloudflareTurn(env: Env, fetchFn: typeof fetch = fetch): AutomaticTurnIssuer | undefined {
    const keyId = env.RAYVEN_AUTO_AUDIO_TURN_KEY_ID;
    const token = env.RAYVEN_AUTO_AUDIO_TURN_API_TOKEN;
    if (!keyId && !token) return undefined;
    if (!keyId || !token || !/^[0-9a-f]{32}$/.test(keyId)) throw new Error("turn_configuration_invalid");
    const ttl = ttlSeconds(env.RAYVEN_AUTO_AUDIO_TURN_TTL_SECONDS);
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    return {
        issue: async () => {
            const response = await fetchFn(`${API}/${keyId}/credentials/generate-ice-servers`, {
                method: "POST",
                headers,
                body: JSON.stringify({ ttl }),
                signal: AbortSignal.timeout(5_000),
            });
            if (!response.ok) throw new Error("turn_credentials_unavailable");
            return parseIceServers(await response.json());
        },
        revoke: async (username) => {
            const response = await fetchFn(`${API}/${keyId}/credentials/${encodeURIComponent(username)}/revoke`, {
                method: "POST",
                headers,
                signal: AbortSignal.timeout(5_000),
            });
            if (!response.ok) throw new Error("turn_revoke_failed");
        },
    };
}
