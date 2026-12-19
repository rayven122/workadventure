import { jwtVerify } from "jose";
import { describe, expect, it, vi } from "vitest";
import { AutomaticAudioJournal } from "../src/Model/AutomaticAudioJournal";
import { audioTargetKey, mediaTargetKey } from "../src/Model/AutomaticAudioArtifact";

const key = "test-only-key-which-is-more-than-32-bytes";
const now = 1_800_000_000;
const members = [{ spaceUserId: "one", subject: "user:one", email: "one@example.test" }, { spaceUserId: "two", subject: "user:two", email: "two@example.test" }];

describe("automatic audio journal", () => {
    it("sends signed, sequenced state changes without exposing the space name", async () => {
        const events: Record<string, unknown>[] = [];
        const request = vi.fn<typeof fetch>(async (url, init) => {
            expect(String(url)).toBe("https://mtg.example/v2/workadventure/sessions/events");
            const { payload } = await jwtVerify(String(init?.body), new TextEncoder().encode(key), {
                algorithms: ["HS256"], issuer: "rayven-workadventure-recording",
                audience: "rayven-meetings-workadventure", currentDate: new Date(now * 1000),
            });
            events.push(payload);
            return Response.json({ recordingId: payload.recordingId, sequence: payload.sequence, status: ["intent", "room", "started", "heartbeat"].includes(String(payload.kind)) ? "recording" : payload.kind === "closed" ? "dirty" : payload.kind });
        });
        const journal = new AutomaticAudioJournal("https://mtg.example/", key, "sensitive room", request, () => now);
        await journal.intent(members);
        const room = "rayven-recording-12345678-1234-4123-8123-123456789abc";
        await journal.room(room);
        await journal.started(room, "EG_123");
        await journal.heartbeat();
        await journal.dirty();
        await journal.closed("EG_123", { sha256: "a".repeat(64), key: audioTargetKey(journal.recordingId), bytes: 5 });
        expect(events.map((event) => event.sequence)).toEqual([0, 1, 2, 3, 4, 5]);
        expect(events.map((event) => event.kind)).toEqual(["intent", "room", "started", "heartbeat", "dirty", "closed"]);
        expect(events.map((event) => event.version)).toEqual([2, 2, 2, 2, 2, 2]);
        expect(events[0].participants).toEqual([{ subject: "user:one", email: "one@example.test" }, { subject: "user:two", email: "two@example.test" }]);
        expect(events[0].spaceId).toMatch(/^[a-f0-9]{64}$/);
        expect(JSON.stringify(events)).not.toContain("sensitive room");
        expect(events[2].egressId).toBe("EG_123");
        expect(events[1].roomHash).toMatch(/^[a-f0-9]{64}$/);
        expect(events[5].audioKey).toBe(audioTargetKey(journal.recordingId));
        expect(events[5].sha256).toBe("a".repeat(64));
    });

    it("requests upload credentials for only this recording's keys and validates the answer (OPS-289)", async () => {
        const credentialRequests: Record<string, unknown>[] = [];
        let answer: (recordingId: string) => unknown = (recordingId) => ({
            accessKeyId: "temporary-id", secretAccessKey: "temporary-secret", sessionToken: "session-token",
            expiresAt: new Date((now + 3600) * 1000).toISOString(), bucket: "rayven-meetings-content",
            endpoint: "https://account.r2.cloudflarestorage.com", region: "auto",
            keys: { audio: audioTargetKey(recordingId), video: mediaTargetKey(recordingId, "video") },
        });
        const request = vi.fn<typeof fetch>(async (url, init) => {
            const { payload } = await jwtVerify(String(init?.body), new TextEncoder().encode(key), {
                algorithms: ["HS256"], issuer: "rayven-workadventure-recording", audience: "rayven-meetings-workadventure", currentDate: new Date(now * 1000),
            });
            if (String(url) === "https://mtg.example/v2/workadventure/upload-credentials") {
                credentialRequests.push(payload);
                return Response.json(answer(String(payload.recordingId)));
            }
            return Response.json({ recordingId: payload.recordingId, sequence: payload.sequence, status: "recording" });
        });
        const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now);
        await expect(journal.uploadCredentials(["audio"])).rejects.toThrow("audio_upload_credentials_state");
        await journal.intent(members);
        await journal.room("rayven-recording-12345678-1234-4123-8123-123456789abc");
        await journal.started("rayven-recording-12345678-1234-4123-8123-123456789abc", "EG_123");
        const credentials = await journal.uploadCredentials(["audio", "video"]);
        expect(credentialRequests[0]).toMatchObject({ kind: "upload-credentials", recordingId: journal.recordingId, media: ["audio", "video"] });
        expect(credentials).toMatchObject({ bucket: "rayven-meetings-content", expiresAt: now + 3600, sessionToken: "session-token" });
        for (const media of [["video"], ["audio", "screen"], ["audio", "audio"]] as const)
            await expect(journal.uploadCredentials(media)).rejects.toThrow("audio_upload_credentials_media");
        // A key for another meeting, a missing key, or an expired answer is refused.
        const valid = answer;
        answer = (id) => ({ ...(valid(id) as object), keys: { audio: "audio/other-meeting.m4a", video: mediaTargetKey(id, "video") } });
        await expect(journal.uploadCredentials(["audio", "video"])).rejects.toThrow("audio_upload_credentials_invalid");
        answer = (id) => ({ ...(valid(id) as object), keys: { audio: audioTargetKey(id) } });
        await expect(journal.uploadCredentials(["audio", "video"])).rejects.toThrow("audio_upload_credentials_invalid");
        answer = (id) => ({ ...(valid(id) as object), expiresAt: new Date(now * 1000).toISOString() });
        await expect(journal.uploadCredentials(["audio", "video"])).rejects.toThrow("audio_upload_credentials_invalid");
        request.mockImplementationOnce(async () => new Response("", { status: 409 }));
        await expect(journal.uploadCredentials(["audio", "video"])).rejects.toThrow("audio_upload_credentials_unavailable");
    });

    it("signs a sequenced membership change, including an empty final snapshot", async () => {
        const events: Record<string, unknown>[] = [];
        const request = vi.fn<typeof fetch>(async (_url, init) => {
            const { payload } = await jwtVerify(String(init?.body), new TextEncoder().encode(key), {
                algorithms: ["HS256"], issuer: "rayven-workadventure-recording", audience: "rayven-meetings-workadventure", currentDate: new Date(now * 1000),
            });
            events.push(payload);
            return Response.json({ recordingId: payload.recordingId, sequence: payload.sequence, status: "recording" });
        });
        const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now);
        await journal.intent(members);
        await journal.members([members[1]], now - 1);
        await journal.members([], now);
        expect(events.map((event) => event.sequence)).toEqual([0, 1, 2]);
        expect(events[1]).toMatchObject({ kind: "members", observedAt: now - 1, participants: [{ subject: "user:two", email: "two@example.test" }] });
        expect(events[2]).toMatchObject({ kind: "members", observedAt: now, participants: [] });
    });

    it("sends a completed receipt only to quarantine after a clean close", async () => {
        const requests: { url: string; payload: Record<string, unknown> }[] = [];
        const request = vi.fn<typeof fetch>(async (url, init) => {
            const { payload } = await jwtVerify(String(init?.body), new TextEncoder().encode(key), {
                algorithms: ["HS256"], issuer: "rayven-workadventure-recording", audience: "rayven-meetings-workadventure", currentDate: new Date(now * 1000),
            });
            requests.push({ url: String(url), payload });
            if (String(url).endsWith("/receipts")) return Response.json({ status: "quarantined" }, { status: 202 });
            return Response.json({ recordingId: payload.recordingId, sequence: payload.sequence, status: payload.kind === "closed" ? "closed" : "recording" });
        });
        const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now);
        await journal.intent(members);
        const room = "rayven-recording-12345678-1234-4123-8123-123456789abc";
        await journal.room(room);
        await journal.started(room, "EG_123");
        const output = { sha256: "a".repeat(64), key: audioTargetKey(journal.recordingId), bytes: 5 };
        await journal.closed("EG_123", output);
        await journal.sendQuarantinedReceipt({ startedAt: now - 10, endedAt: now - 1,
            participants: [{ subject: "user:one", joinedAt: now - 10, leftAt: now - 1, authenticated: true }] }, output);
        const last = requests.at(-1);
        expect(last?.url).toBe("https://mtg.example/v2/workadventure/receipts");
        expect(last?.payload).toMatchObject({ membershipComplete: true, stoppedCleanly: true, contentSha256: output.sha256, egressId: "EG_123" });
    });

    it("carries coverage when someone never reached the recording room (OPS-290)", async () => {
        const requests: { url: string; payload: Record<string, unknown> }[] = [];
        const request = vi.fn<typeof fetch>(async (url, init) => {
            const { payload } = await jwtVerify(String(init?.body), new TextEncoder().encode(key), {
                algorithms: ["HS256"], issuer: "rayven-workadventure-recording", audience: "rayven-meetings-workadventure", currentDate: new Date(now * 1000),
            });
            requests.push({ url: String(url), payload });
            if (String(url).endsWith("/receipts")) return Response.json({ status: "quarantined" }, { status: 202 });
            return Response.json({ recordingId: payload.recordingId, sequence: payload.sequence, status: payload.kind === "closed" ? "closed" : "recording" });
        });
        const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now);
        await journal.intent(members);
        const room = "rayven-recording-12345678-1234-4123-8123-123456789abc";
        await journal.room(room);
        await journal.started(room, "EG_123");
        expect(() => journal.bindCoverage(["user:two"])).toThrow("audio_journal_coverage_invalid");
        const output = { sha256: "a".repeat(64), key: audioTargetKey(journal.recordingId), bytes: 5 };
        await journal.closed("EG_123", output);
        expect(() => journal.bindCoverage(["user:two", "user:two"])).toThrow("audio_journal_coverage_invalid");
        expect(() => journal.bindCoverage(["Two"])).toThrow("audio_journal_coverage_invalid");
        journal.bindCoverage(["user:two"]);
        expect(() => journal.bindCoverage([])).toThrow("audio_journal_coverage_invalid");
        // The same person may appear in two membership intervals; coverage counts people.
        const proof = { startedAt: now - 10, endedAt: now - 1, participants: [
            { subject: "user:one", joinedAt: now - 10, leftAt: now - 6, authenticated: true as const },
            { subject: "user:one", joinedAt: now - 5, leftAt: now - 1, authenticated: true as const },
            { subject: "user:two", joinedAt: now - 10, leftAt: now - 1, authenticated: true as const },
        ] };
        await journal.sendQuarantinedReceipt(proof, output);
        expect(requests.at(-1)?.payload.coverage).toEqual({ participants: 2, recorded: 1, missing: ["user:two"] });
        await expect(journal.sendQuarantinedReceipt({ ...proof, participants: proof.participants.slice(0, 2) }, output))
            .rejects.toThrow("audio_receipt_invalid");
    });

    it("treats the ledger's coverage_partial answer to a release as final (OPS-290)", async () => {
        const run = async (missing: string[] | undefined) => {
            const request = vi.fn<typeof fetch>(async (url, init) => {
                const { payload } = await jwtVerify(String(init?.body), new TextEncoder().encode(key), {
                    algorithms: ["HS256"], issuer: "rayven-workadventure-recording", audience: "rayven-meetings-workadventure", currentDate: new Date(now * 1000),
                });
                if (String(url).endsWith("/release")) return Response.json({ error: "coverage_partial" }, { status: 409 });
                return Response.json({ recordingId: payload.recordingId, sequence: payload.sequence, status: payload.kind === "closed" ? "closed" : "recording" });
            });
            const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now);
            journal.bindSchedule({ scheduleId: "12345678-1234-4123-8123-123456789abc", scheduleKey: "c".repeat(64) });
            await journal.intent(members);
            const room = "rayven-recording-12345678-1234-4123-8123-123456789abc";
            await journal.room(room);
            await journal.started(room, "EG_123");
            const output = { sha256: "a".repeat(64), key: audioTargetKey(journal.recordingId), bytes: 5 };
            await journal.closed("EG_123", output);
            if (missing) journal.bindCoverage(missing);
            return journal.releaseQuarantinedReceipt({ startedAt: now - 10, endedAt: now - 1, participants: [
                { subject: "user:one", joinedAt: now - 10, leftAt: now - 1, authenticated: true },
                { subject: "user:two", joinedAt: now - 10, leftAt: now - 1, authenticated: true },
            ] }, output);
        };
        await expect(run(["user:two"])).resolves.toBe("partial");
        // Without a partial coverage of its own, the same answer is not accepted.
        await expect(run([])).rejects.toThrow("audio_release_unconfirmed");
        await expect(run(undefined)).rejects.toThrow("audio_release_unconfirmed");
    });

    it("omits coverage when it was never bound (OPS-290)", async () => {
        const requests: Record<string, unknown>[] = [];
        const request = vi.fn<typeof fetch>(async (url, init) => {
            const { payload } = await jwtVerify(String(init?.body), new TextEncoder().encode(key), {
                algorithms: ["HS256"], issuer: "rayven-workadventure-recording", audience: "rayven-meetings-workadventure", currentDate: new Date(now * 1000),
            });
            requests.push(payload);
            if (String(url).endsWith("/receipts")) return Response.json({ status: "quarantined" }, { status: 202 });
            return Response.json({ recordingId: payload.recordingId, sequence: payload.sequence, status: payload.kind === "closed" ? "closed" : "recording" });
        });
        const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now);
        await journal.intent(members);
        const room = "rayven-recording-12345678-1234-4123-8123-123456789abc";
        await journal.room(room);
        await journal.started(room, "EG_123");
        const output = { sha256: "a".repeat(64), key: audioTargetKey(journal.recordingId), bytes: 5 };
        await journal.closed("EG_123", output);
        await journal.sendQuarantinedReceipt({ startedAt: now - 10, endedAt: now - 1,
            participants: [{ subject: "user:one", joinedAt: now - 10, leftAt: now - 1, authenticated: true }] }, output);
        expect(requests.at(-1)).not.toHaveProperty("coverage");
    });

    it("reuses the signed proof for a release request only after quarantine", async () => {
        const requests: { url: string; payload: Record<string, unknown> }[] = [];
        const request = vi.fn<typeof fetch>(async (url, init) => {
            const { payload } = await jwtVerify(String(init?.body), new TextEncoder().encode(key), {
                algorithms: ["HS256"], issuer: "rayven-workadventure-recording", audience: "rayven-meetings-workadventure", currentDate: new Date(now * 1000),
            });
            requests.push({ url: String(url), payload });
            if (String(url).endsWith("/receipts")) return Response.json({ status: "quarantined" }, { status: 202 });
            if (String(url).endsWith("/release")) return Response.json({ status: "released" });
            return Response.json({ recordingId: payload.recordingId, sequence: payload.sequence, status: payload.kind === "closed" ? "closed" : "recording" });
        });
        const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now);
        journal.bindSchedule({ scheduleId: "12345678-1234-4123-8123-123456789abc", scheduleKey: "c".repeat(64) });
        await journal.intent(members);
        const room = "rayven-recording-12345678-1234-4123-8123-123456789abc";
        await journal.room(room); await journal.started(room, "EG_123");
        const output = { sha256: "a".repeat(64), key: audioTargetKey(journal.recordingId), bytes: 5 };
        const proof = { startedAt: now - 10, endedAt: now - 1, participants: [{ subject: "user:one", joinedAt: now - 10, leftAt: now - 1, authenticated: true as const }] };
        await journal.closed("EG_123", output);
        await journal.sendQuarantinedReceipt(proof, output);
        await journal.releaseQuarantinedReceipt(proof, output);
        expect(requests.at(-1)?.url).toBe("https://mtg.example/v2/workadventure/release");
        expect(requests.at(-1)?.payload).toMatchObject({ membershipComplete: true, stoppedCleanly: true, contentSha256: output.sha256 });
    });

    it("signs receipt v3 with the reservation and media, and stages an unscheduled one (OPS-275)", async () => {
        const requests: { url: string; payload: Record<string, unknown> }[] = [];
        const request = vi.fn<typeof fetch>(async (url, init) => {
            const { payload } = await jwtVerify(String(init?.body), new TextEncoder().encode(key), {
                algorithms: ["HS256"], issuer: "rayven-workadventure-recording", audience: "rayven-meetings-workadventure", currentDate: new Date(now * 1000),
            });
            requests.push({ url: String(url), payload });
            if (String(url).endsWith("/receipts")) return Response.json({ status: "quarantined" }, { status: 202 });
            if (String(url).endsWith("/stage")) return Response.json({ status: "staged", meetingId: "m" }, { status: 202 });
            if (String(url).endsWith("/release")) return Response.json({ status: "released" });
            return Response.json({ recordingId: payload.recordingId, sequence: payload.sequence, status: payload.kind === "closed" ? "closed" : "recording" });
        });
        const run = async (schedule?: { scheduleId: string; scheduleKey: string }, probe?: readonly [string, string]) => {
            const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now, undefined, probe);
            if (schedule) journal.bindSchedule(schedule);
            await journal.intent(members);
            const room = "rayven-recording-12345678-1234-4123-8123-123456789abc";
            await journal.room(room); await journal.started(room, "EG_123");
            const output = { sha256: "a".repeat(64), key: audioTargetKey(journal.recordingId), bytes: 5 };
            const video = { sha256: "b".repeat(64), key: mediaTargetKey(journal.recordingId, "video"), bytes: 50 };
            const proof = { startedAt: now - 10, endedAt: now - 1, participants: [{ subject: "user:one", joinedAt: now - 10, leftAt: now - 1, authenticated: true as const }] };
            if (probe) proof.participants.push({ ...proof.participants[0]!, subject: "user:two" });
            await journal.closed("EG_123", output);
            await journal.sendQuarantinedReceipt(proof, output, video);
            return { journal, output, video, proof };
        };
        const unscheduled = await run();
        expect(unscheduled.journal.scheduled).toBe(false);
        await unscheduled.journal.stageQuarantinedReceipt(unscheduled.proof, unscheduled.output, unscheduled.video);
        await expect(unscheduled.journal.releaseQuarantinedReceipt(unscheduled.proof, unscheduled.output)).rejects.toThrow("audio_release_unscheduled");
        const staged = requests.at(-1);
        expect(staged?.url).toBe("https://mtg.example/v2/workadventure/stage");
        expect(staged?.payload).toMatchObject({ version: 3, contentSha256: "a".repeat(64),
            media: { audio: { sha256: "a".repeat(64), bytes: 5 }, video: { sha256: "b".repeat(64), bytes: 50, format: "mp4" } } });
        expect(staged?.payload).not.toHaveProperty("scheduleId");
        expect(staged?.payload).not.toHaveProperty("scheduleKey");
        expect(staged?.payload.media).not.toHaveProperty("screen");

        const schedule = { scheduleId: "12345678-1234-4123-8123-123456789abc", scheduleKey: "c".repeat(64) };
        const pair = ["user:one", "user:two"] as const;
        await expect(run(schedule, pair)).rejects.toThrow("audio_journal_schedule_invalid");
        await expect(run(undefined, ["user:one", "user:other"])).rejects.toThrow("audio_probe_members_invalid");
        const probe = await run(undefined, pair);
        await probe.journal.stageQuarantinedReceipt(probe.proof, probe.output, probe.video);
        expect(requests.at(-1)?.payload).toMatchObject({ version: 4, probe: { deleteAfter: now - 1 + 3600 } });
        await expect(probe.journal.releaseQuarantinedReceipt(probe.proof, probe.output)).rejects.toThrow("audio_release_unscheduled");
        const scheduled = await run(schedule);
        const screen = { sha256: "d".repeat(64), key: mediaTargetKey(scheduled.journal.recordingId, "screen"), bytes: 30 };
        await scheduled.journal.releaseQuarantinedReceipt(scheduled.proof, scheduled.output, scheduled.video, screen);
        expect(requests.at(-1)?.url).toBe("https://mtg.example/v2/workadventure/release");
        expect(requests.at(-1)?.payload).toMatchObject({ version: 3, ...schedule,
            media: { video: { sha256: "b".repeat(64), bytes: 50, format: "mp4" }, screen: { sha256: "d".repeat(64), bytes: 30, format: "mp4" } } });
        // The screen share must sit at its own key and only accompanies the camera video.
        await expect(scheduled.journal.releaseQuarantinedReceipt(scheduled.proof, scheduled.output, scheduled.video,
            { ...screen, key: mediaTargetKey(scheduled.journal.recordingId, "video") })).rejects.toThrow("audio_receipt_invalid");
        await expect(scheduled.journal.releaseQuarantinedReceipt(scheduled.proof, scheduled.output, undefined, screen))
            .rejects.toThrow("audio_receipt_invalid");
    });

    it("refuses an invalid reservation or a late binding (OPS-275)", async () => {
        const request = vi.fn<typeof fetch>(async (_url, init) => {
            const { payload } = await jwtVerify(String(init?.body), new TextEncoder().encode(key), {
                algorithms: ["HS256"], issuer: "rayven-workadventure-recording", audience: "rayven-meetings-workadventure", currentDate: new Date(now * 1000),
            });
            return Response.json({ recordingId: payload.recordingId, sequence: payload.sequence, status: "recording" });
        });
        const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now);
        expect(() => journal.bindSchedule({ scheduleId: "x", scheduleKey: "c".repeat(64) })).toThrow("audio_journal_schedule_invalid");
        await journal.intent(members);
        expect(() => journal.bindSchedule({ scheduleId: "12345678-1234-4123-8123-123456789abc", scheduleKey: "c".repeat(64) })).toThrow("audio_journal_schedule_invalid");
    });

    it("never signs a completed receipt after a dirty transition", async () => {
        const request = vi.fn<typeof fetch>(async (_url, init) => {
            const { payload } = await jwtVerify(String(init?.body), new TextEncoder().encode(key), {
                algorithms: ["HS256"], issuer: "rayven-workadventure-recording", audience: "rayven-meetings-workadventure", currentDate: new Date(now * 1000),
            });
            return Response.json({ recordingId: payload.recordingId, sequence: payload.sequence,
                status: payload.kind === "dirty" || payload.kind === "closed" ? "dirty" : "recording" });
        });
        const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now);
        await journal.intent(members);
        const room = "rayven-recording-12345678-1234-4123-8123-123456789abc";
        await journal.room(room); await journal.started(room, "EG_123"); await journal.dirty();
        const output = { sha256: "a".repeat(64), key: audioTargetKey(journal.recordingId), bytes: 5 };
        await journal.closed("EG_123", output);
        await expect(journal.sendQuarantinedReceipt({ startedAt: now - 10, endedAt: now - 1,
            participants: [{ subject: "user:one", joinedAt: now - 10, leftAt: now - 1, authenticated: true }] }, output)).rejects.toThrow("audio_receipt_invalid");
        expect(request).toHaveBeenCalledTimes(5);
    });

    it("fails closed on ambiguous acknowledgement and prevents later transitions", async () => {
        const request = vi.fn<typeof fetch>(async () => Response.json({ recordingId: "other", sequence: 0, status: "recording" }));
        const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now);
        await expect(journal.intent(members)).rejects.toThrow("audio_journal_ack_invalid");
        await expect(journal.dirty()).rejects.toThrow("audio_journal_unresolved");
        expect(request).toHaveBeenCalledTimes(1);
    });

    it("does not send duplicate subjects and emits no participant details", async () => {
        const request = vi.fn<typeof fetch>();
        const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now);
        await expect(journal.intent([members[0], members[0]])).rejects.toThrow("audio_journal_participants_subject_duplicate");
        expect(request).not.toHaveBeenCalled();
    });

    it("never sends an intent when a verified email is missing", async () => {
        const request = vi.fn<typeof fetch>();
        const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now);
        await expect(journal.intent([{ spaceUserId: "one", subject: "user:one" }])).rejects.toThrow("audio_journal_participants_email_invalid");
        expect(request).not.toHaveBeenCalled();
    });

    it("keeps safe classifications distinct without sending participant data", async () => {
        const request = vi.fn<typeof fetch>();
        const journal = new AutomaticAudioJournal("https://mtg.example/", key, "room", request, () => now);
        await expect(journal.intent([])).rejects.toThrow("audio_journal_participants_count_invalid");
        expect(request).not.toHaveBeenCalled();
    });
});
