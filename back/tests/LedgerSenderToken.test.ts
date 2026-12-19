import { afterEach, describe, expect, it, vi } from "vitest";
import { SENDER_TOKEN_HEADER, withLedgerSenderToken } from "../src/Model/LedgerSenderToken";

// Synthetic values only. No real cluster token is read.
const LEDGER = "https://ledger.example";
const TOKEN_A = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhIn0.c2lnLWE";
const TOKEN_B = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJiIn0.c2lnLWI";

function setup(options: { enabled?: boolean; ledgerUrl?: string; read?: () => Promise<string> } = {}) {
    const sent: { url: string; headers: Headers }[] = [];
    let file = TOKEN_A;
    const request = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        sent.push({ url: String(input), headers: new Headers(init?.headers) });
        return Promise.resolve(new Response("{}"));
    });
    const wrapped = withLedgerSenderToken(request as typeof fetch, () => ({
        enabled: options.enabled ?? true,
        ledgerUrl: options.ledgerUrl ?? LEDGER,
        readToken: options.read ?? (() => Promise.resolve(`${file}\n`)),
    }));
    const call = (url: string | URL, redirect: RequestRedirect = "error") =>
        wrapped(typeof url === "string" ? new URL(url) : url, {
            method: "POST",
            headers: { "CF-Access-Client-Id": "id" },
            redirect,
        });
    return {
        sent,
        call,
        request,
        rotate: (next: string) => {
            file = next;
        },
    };
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("ledger sender token", () => {
    it("is not attached while disabled, and the request is otherwise unchanged", async () => {
        const { sent, call } = setup({ enabled: false });
        await call(`${LEDGER}/v2/workadventure/receipts`);
        expect(sent[0]?.headers.has(SENDER_TOKEN_HEADER)).toBe(false);
        expect(sent[0]?.headers.get("CF-Access-Client-Id")).toBe("id");
    });

    it("is attached to the ledger's WA paths and keeps the existing headers", async () => {
        const { sent, call } = setup();
        await call(`${LEDGER}/v2/workadventure/sessions/events`);
        await call(`${LEDGER}/v2/workadventure/schedules?map=x`);
        expect(sent.map((s) => s.headers.get(SENDER_TOKEN_HEADER))).toEqual([TOKEN_A, TOKEN_A]);
        expect(sent[0]?.headers.get("CF-Access-Client-Id")).toBe("id");
    });

    it("never goes to another host, R2, http, the probe path, unknown paths or a followable redirect", async () => {
        const { sent, call } = setup();
        await call("https://other.example/v2/workadventure/receipts");
        await call("https://account.r2.cloudflarestorage.com/bucket/audio/x.m4a");
        await call("http://ledger.example/v2/workadventure/receipts");
        await call(`${LEDGER}/v2/workadventure/probe/status`);
        await call(`${LEDGER}/v2/ingest/sessions`);
        await call(`${LEDGER}/v2/workadventure/receipts`, "follow");
        await call(`${LEDGER}/v2/workadventure/receipts`, "manual");
        expect(sent.every((s) => !s.headers.has(SENDER_TOKEN_HEADER))).toBe(true);
        const http = setup({ ledgerUrl: "http://ledger.example" });
        await http.call("http://ledger.example/v2/workadventure/receipts");
        expect(http.sent[0]?.headers.has(SENDER_TOKEN_HEADER)).toBe(false);
    });

    it("follows the projected file when kubelet rotates it", async () => {
        const { sent, call, rotate } = setup();
        await call(`${LEDGER}/v2/workadventure/stage`);
        rotate(TOKEN_B);
        await call(`${LEDGER}/v2/workadventure/stage`);
        expect(sent.map((s) => s.headers.get(SENDER_TOKEN_HEADER))).toEqual([TOKEN_A, TOKEN_B]);
    });

    it("sends exactly once without the header when the file is missing or malformed", async () => {
        for (const read of [
            () => Promise.reject(new Error(`ENOENT ${TOKEN_A}`)),
            () => Promise.resolve(""),
            () => Promise.resolve("not a jwt"),
            () => Promise.resolve(`${TOKEN_A}.extra`),
            () => Promise.resolve("a".repeat(9000) + ".b.c"),
        ]) {
            const { sent, call, request } = setup({ read });
            const response = await call(`${LEDGER}/v2/workadventure/receipts`);
            expect(response.ok).toBe(true);
            expect(request).toHaveBeenCalledTimes(1);
            expect(sent[0]?.headers.has(SENDER_TOKEN_HEADER)).toBe(false);
        }
    });

    it("keeps the token out of logs and errors", async () => {
        const logs = [
            vi.spyOn(console, "log"),
            vi.spyOn(console, "info"),
            vi.spyOn(console, "warn"),
            vi.spyOn(console, "error"),
        ];
        const wrapped = withLedgerSenderToken(
            () => Promise.reject(new Error("audio_journal_request_failed")),
            () => ({ enabled: true, ledgerUrl: LEDGER, readToken: () => Promise.resolve(TOKEN_A) }),
        );
        const failure = await wrapped(new URL(`${LEDGER}/v2/workadventure/receipts`), { redirect: "error" }).catch(
            (error: unknown) => error,
        );
        expect(String(failure)).not.toContain(TOKEN_A);
        expect(JSON.stringify(failure)).not.toContain(TOKEN_A);
        for (const spy of logs) expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN_A);
    });
});
