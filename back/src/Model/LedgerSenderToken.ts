import { readFile } from "node:fs/promises";

/**
 * OPS-403: the ServiceAccount token that proves this Back is the WorkAdventure sender to the
 * meetings ledger. The ledger only compares it (shadow) for now; the existing CF Access and
 * signed-event authentication stay authoritative and unchanged.
 *
 * - Disabled unless RAYVEN_LEDGER_SENDER_TOKEN_ENABLED is "true".
 * - Attached only to https requests for the configured ledger origin, on the WA ledger paths,
 *   with redirect "error" (so it can never follow a redirect to another host or to R2).
 * - The projected file is re-read on every request so kubelet rotation is picked up.
 * - Any read failure or malformed content sends the request exactly as before, without the
 *   header. The token value is never logged or put into an error.
 */

export const SENDER_TOKEN_HEADER = "x-rayven-sender-token";
const TOKEN_PATH = "/var/run/secrets/rayven-meetings/token";
const MAX_TOKEN_BYTES = 8192;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const LEDGER_PATHS = new Set([
    "/v2/workadventure/sessions/events",
    "/v2/workadventure/recovery",
    "/v2/workadventure/receipts",
    "/v2/workadventure/stage",
    "/v2/workadventure/upload-credentials",
    "/v2/workadventure/release",
    "/v2/workadventure/schedules",
]);

export type LedgerSenderTokenConfig = {
    enabled: boolean;
    /** RAYVEN_AUTO_AUDIO_JOURNAL_URL */
    ledgerUrl: string | undefined;
    readToken: () => Promise<string>;
};

function ledgerOrigin(value: string | undefined): string | undefined {
    if (!value) return undefined;
    try {
        const url = new URL(value);
        return url.protocol === "https:" ? url.origin : undefined;
    } catch {
        return undefined;
    }
}

async function currentToken(read: () => Promise<string>): Promise<string | undefined> {
    try {
        const token = (await read()).trim();
        return token.length <= MAX_TOKEN_BYTES && JWT.test(token) ? token : undefined;
    } catch {
        return undefined;
    }
}

/** Wraps fetch for the ledger clients. Requests other than the ledger's own paths pass through untouched. */
export function withLedgerSenderToken(request: typeof fetch, config: () => LedgerSenderTokenConfig): typeof fetch {
    return async (input, init) => {
        const settings = config();
        const origin = settings.enabled ? ledgerOrigin(settings.ledgerUrl) : undefined;
        if (!origin || !(input instanceof URL) || init?.redirect !== "error") return request(input, init);
        if (input.origin !== origin || !LEDGER_PATHS.has(input.pathname) || input.hash) return request(input, init);
        const token = await currentToken(settings.readToken);
        if (!token) return request(input, init);
        const headers = new Headers(init.headers);
        headers.set(SENDER_TOKEN_HEADER, token);
        return request(input, { ...init, headers });
    };
}

/** The production wrapper: settings are read per request from the environment. */
export const ledgerFetch: typeof fetch = withLedgerSenderToken(
    (input, init) => fetch(input, init),
    () => ({
        enabled: process.env.RAYVEN_LEDGER_SENDER_TOKEN_ENABLED === "true",
        ledgerUrl: process.env.RAYVEN_AUTO_AUDIO_JOURNAL_URL,
        readToken: () => readFile(TOKEN_PATH, "utf8"),
    }),
);
