/**
 * OPS-496: keep the start position (`#intern-entrance`) across the OpenID login round trip.
 *
 * The login screen receives `playUri = room.key`, which has no hash, and the pusher sends the browser back to
 * `playUri?token=…`. The start position in the hash is lost, so a first login lands on the map's default start.
 * Before leaving for the login, the hash is kept in this tab's sessionStorage; on the way back it is restored
 * only for the very same map, only as a plain start-position name, only once and only for a short time.
 * Nothing changes the path or the map: the destination stays the room the user opened.
 */
const STORAGE_KEY = "workadventure.loginReturnHash";
export const LOGIN_RETURN_HASH_MAX_AGE_MS = 10 * 60 * 1000;
/** A bare start-position name: no parameters (`&`, `=`), no path, nothing to interpret. */
const START_HASH = /^#[A-Za-z0-9_-]{1,64}$/;

type Stored = { roomKey: string; hash: string; at: number };

function defaultStorage(): Storage | null {
    try {
        return window.sessionStorage;
    } catch {
        return null;
    }
}

/** The room key as Room.key computes it: the URL without query and hash. */
export function roomKeyOf(url: URL): string {
    const key = new URL(url.toString());
    key.search = "";
    key.hash = "";
    return key.toString();
}

export function rememberLoginReturnHash(
    roomKey: string,
    hash: string,
    storage: Storage | null = defaultStorage(),
    now: number = Date.now(),
): void {
    try {
        if (!START_HASH.test(hash)) {
            storage?.removeItem(STORAGE_KEY);
            return;
        }
        storage?.setItem(STORAGE_KEY, JSON.stringify({ roomKey, hash, at: now } satisfies Stored));
    } catch {
        // Storage unavailable (private mode, quota): the login works as before, without the hash.
    }
}

function takeStored(storage: Storage | null): Stored | undefined {
    try {
        const raw = storage?.getItem(STORAGE_KEY);
        storage?.removeItem(STORAGE_KEY);
        if (!raw) return undefined;
        const value: unknown = JSON.parse(raw);
        if (
            typeof value === "object" &&
            value !== null &&
            "roomKey" in value &&
            "hash" in value &&
            "at" in value &&
            typeof value.roomKey === "string" &&
            typeof value.hash === "string" &&
            typeof value.at === "number"
        ) {
            return { roomKey: value.roomKey, hash: value.hash, at: value.at };
        }
    } catch {
        // Unreadable or malformed: ignore.
    }
    return undefined;
}

/**
 * For a page that just came back from the login (`returningFromLogin`) without a hash, the same URL with the
 * remembered start hash, or undefined. The remembered value is consumed whenever this is called.
 */
export function restoreLoginReturnHash(
    currentUrl: URL,
    returningFromLogin: boolean,
    storage: Storage | null = defaultStorage(),
    now: number = Date.now(),
): URL | undefined {
    const stored = takeStored(storage);
    if (!stored || !returningFromLogin || currentUrl.hash !== "") return undefined;
    if (stored.roomKey !== roomKeyOf(currentUrl)) return undefined;
    if (!START_HASH.test(stored.hash)) return undefined;
    if (now < stored.at || now - stored.at > LOGIN_RETURN_HASH_MAX_AGE_MS) return undefined;
    const restored = new URL(currentUrl.toString());
    restored.hash = stored.hash;
    return restored;
}
