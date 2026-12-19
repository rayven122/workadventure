import { describe, expect, it } from "vitest";
import {
    LOGIN_RETURN_HASH_MAX_AGE_MS,
    rememberLoginReturnHash,
    restoreLoginReturnHash,
    roomKeyOf,
} from "./LoginReturnHash";

// Synthetic URLs only (OPS-496).
const OFFICE = "https://office.example.test/~/maps/office.wam";

function memoryStorage(): Storage {
    const items = new Map<string, string>();
    return {
        get length() {
            return items.size;
        },
        clear: () => items.clear(),
        getItem: (key) => items.get(key) ?? null,
        key: (index) => [...items.keys()][index] ?? null,
        removeItem: (key) => {
            items.delete(key);
        },
        setItem: (key, value) => {
            items.set(key, value);
        },
    };
}

/** The login round trip as it happens today: leave with the room key, come back to playUri?token=… */
function loginRoundTrip(opened: string, storage: Storage | null, now = 1_000, backAt = now + 5_000, backTo?: string) {
    const openedUrl = new URL(opened);
    rememberLoginReturnHash(roomKeyOf(openedUrl), openedUrl.hash, storage, now);
    const back = new URL(backTo ?? roomKeyOf(openedUrl));
    back.searchParams.set("token", "synthetic-token");
    return restoreLoginReturnHash(back, true, storage, backAt);
}

describe("login return hash (OPS-496)", () => {
    it("reproduces the loss: the URL the pusher sends back has no hash", () => {
        const back = new URL(roomKeyOf(new URL(`${OFFICE}#intern-entrance`)));
        back.searchParams.set("token", "synthetic-token");
        expect(back.hash).toBe("");
    });

    it("restores #intern-entrance on the same map after the first login", () => {
        const storage = memoryStorage();
        const restored = loginRoundTrip(`${OFFICE}#intern-entrance`, storage);
        expect(restored?.hash).toBe("#intern-entrance");
        expect(restored && roomKeyOf(restored)).toBe(OFFICE);
        expect(restored?.searchParams.get("token")).toBe("synthetic-token");
        // Consumed: a second load does not reuse it.
        const again = new URL(`${OFFICE}?token=synthetic-token`);
        expect(restoreLoginReturnHash(again, true, storage, 7_000)).toBeUndefined();
    });

    it("never moves to another map or path", () => {
        const storage = memoryStorage();
        expect(
            loginRoundTrip(
                `${OFFICE}#intern-entrance`,
                storage,
                1_000,
                2_000,
                "https://office.example.test/~/maps/other.wam",
            ),
        ).toBeUndefined();
        expect(
            loginRoundTrip(
                `${OFFICE}#intern-entrance`,
                storage,
                1_000,
                2_000,
                "https://evil.example.test/~/maps/office.wam",
            ),
        ).toBeUndefined();
    });

    it("keeps only a bare start-position name", () => {
        for (const hash of ["#moveTo=intern-entrance", "#a&b", "#../x", "#javascript:alert(1)", `#${"x".repeat(65)}`]) {
            expect(loginRoundTrip(`${OFFICE}${hash}`, memoryStorage())).toBeUndefined();
        }
        expect(loginRoundTrip(`${OFFICE}#start_2`, memoryStorage())?.hash).toBe("#start_2");
    });

    it("does nothing when not back from a login, when a hash is already there, or after it expired", () => {
        const notFromLogin = memoryStorage();
        rememberLoginReturnHash(OFFICE, "#intern-entrance", notFromLogin, 1_000);
        expect(restoreLoginReturnHash(new URL(OFFICE), false, notFromLogin, 2_000)).toBeUndefined();
        // Also consumed, so a later return cannot pick up a stale value.
        expect(restoreLoginReturnHash(new URL(`${OFFICE}?token=t`), true, notFromLogin, 3_000)).toBeUndefined();

        const hashPresent = memoryStorage();
        rememberLoginReturnHash(OFFICE, "#intern-entrance", hashPresent, 1_000);
        expect(restoreLoginReturnHash(new URL(`${OFFICE}?token=t#lobby`), true, hashPresent, 2_000)).toBeUndefined();

        const expired = memoryStorage();
        expect(
            loginRoundTrip(`${OFFICE}#intern-entrance`, expired, 1_000, 1_000 + LOGIN_RETURN_HASH_MAX_AGE_MS + 1),
        ).toBeUndefined();
        expect(loginRoundTrip(`${OFFICE}#intern-entrance`, memoryStorage(), 5_000, 4_000)).toBeUndefined();
    });

    it("opening without a hash clears an older remembered one", () => {
        const storage = memoryStorage();
        rememberLoginReturnHash(OFFICE, "#intern-entrance", storage, 1_000);
        rememberLoginReturnHash(OFFICE, "", storage, 2_000);
        expect(restoreLoginReturnHash(new URL(`${OFFICE}?token=t`), true, storage, 3_000)).toBeUndefined();
    });

    it("works as before when storage is missing, broken or tampered with", () => {
        expect(loginRoundTrip(`${OFFICE}#intern-entrance`, null)).toBeUndefined();
        const broken = {
            ...memoryStorage(),
            getItem: () => {
                throw new Error("denied");
            },
            setItem: () => {
                throw new Error("quota");
            },
            removeItem: () => {
                throw new Error("denied");
            },
        } as unknown as Storage;
        expect(() => rememberLoginReturnHash(OFFICE, "#intern-entrance", broken, 1_000)).not.toThrow();
        expect(restoreLoginReturnHash(new URL(`${OFFICE}?token=t`), true, broken, 2_000)).toBeUndefined();

        const tampered = memoryStorage();
        tampered.setItem("workadventure.loginReturnHash", JSON.stringify({ roomKey: OFFICE, hash: "#a=b", at: 1_000 }));
        expect(restoreLoginReturnHash(new URL(`${OFFICE}?token=t`), true, tampered, 2_000)).toBeUndefined();
        tampered.setItem("workadventure.loginReturnHash", "not json");
        expect(restoreLoginReturnHash(new URL(`${OFFICE}?token=t`), true, tampered, 2_000)).toBeUndefined();
    });
});
