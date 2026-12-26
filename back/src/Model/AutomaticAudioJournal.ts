import { createHash, randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import type { AudioParticipant, UploadCredentials, UploadMedia } from "./AutomaticAudioLifecycle";
import type { ProbeSubjects } from "./RecordingProbe";
import { audioTargetKey, mediaTargetKey } from "./AutomaticAudioArtifact";

type JournalKind = "intent" | "members" | "room" | "started" | "heartbeat" | "dirty" | "closed";
type JournalState = "new" | "recording" | "dirty" | "closed" | "failed";
/** OPS-275: the ledger reservation a recording was matched to, from server-held map data only. */
export type RecordingSchedule = { scheduleId: string; scheduleKey: string };
type MediaOutput = { sha256: string; key: string; bytes: number };

function validMedia(media: MediaOutput, key: string): boolean {
    return (
        media.key === key && /^[a-f0-9]{64}$/.test(media.sha256) && Number.isSafeInteger(media.bytes) && media.bytes > 0
    );
}
/** OPS-289: strict shape check of the ledger's upload-credentials response. */
function parseUploadCredentials(body: unknown, now: number): UploadCredentials {
    const text = (value: unknown, max: number): value is string =>
        typeof value === "string" && value.length > 0 && value.length <= max;
    if (!body || typeof body !== "object") throw new Error("audio_upload_credentials_invalid");
    const value = body as Record<string, unknown>;
    const expiresAt = typeof value.expiresAt === "string" ? Date.parse(value.expiresAt) / 1000 : NaN;
    const keys = value.keys;
    if (
        !text(value.accessKeyId, 200) ||
        !text(value.secretAccessKey, 200) ||
        !text(value.sessionToken, 8192) ||
        !text(value.bucket, 63) ||
        !text(value.endpoint, 200) ||
        !text(value.region, 32) ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= now + 60 ||
        expiresAt > now + 7 * 24 * 3600 ||
        !keys ||
        typeof keys !== "object" ||
        Object.entries(keys).some(([kind, key]) => !["audio", "video", "screen"].includes(kind) || !text(key, 200))
    )
        throw new Error("audio_upload_credentials_invalid");
    return {
        accessKeyId: value.accessKeyId,
        secretAccessKey: value.secretAccessKey,
        sessionToken: value.sessionToken,
        expiresAt: Math.floor(expiresAt),
        bucket: value.bucket,
        endpoint: value.endpoint,
        region: value.region,
        keys,
    };
}
export type QuarantinedAudioProof = {
    startedAt: number;
    endedAt: number;
    participants: { subject: string; joinedAt: number; leftAt: number; authenticated: true }[];
};

/**
 * Durable remote audit for a single quarantined recording. An acknowledgement
 * does not prove that membership is complete and never authorizes publishing.
 * Any uncertain request permanently fails this instance; reconciliation must
 * use the durable recording ID, never assume a timed-out request was rejected.
 * OPS-791: the one exception is a participant snapshot refused before anything is sent.
 * It only taints the recording, so the later dirty/closed events can still be reported.
 */
export class AutomaticAudioJournal {
    readonly recordingId = randomUUID();
    private readonly spaceId: string;
    private readonly endpoint: URL;
    private state: JournalState = "new";
    private tainted = false;
    private sequence = 0;
    private membersCount = 0;
    private roomHash: string | undefined;
    private egressId: string | undefined;
    private schedule: RecordingSchedule | undefined;
    /** OPS-290: subjects who never reached the recording room; undefined until bound. */
    private missing: string[] | undefined;
    private pending: Promise<void> = Promise.resolve();

    constructor(
        serviceOrigin: string,
        private readonly signingKey: string,
        spaceName: string,
        private readonly request: typeof fetch = fetch,
        private readonly now: () => number = () => Math.floor(Date.now() / 1000),
        private readonly access?: { clientId: string; clientSecret: string },
        private readonly probe?: ProbeSubjects | false,
    ) {
        const origin = new URL(serviceOrigin);
        if (
            origin.protocol !== "https:" ||
            origin.username ||
            origin.password ||
            origin.pathname !== "/" ||
            origin.search ||
            origin.hash
        ) {
            throw new Error("audio_journal_origin_invalid");
        }
        if (Buffer.byteLength(signingKey, "utf8") < 32 || !spaceName) throw new Error("audio_journal_config_invalid");
        this.endpoint = new URL("/v2/workadventure/sessions/events", origin);
        this.spaceId = createHash("sha256").update(spaceName).digest("hex");
    }

    /**
     * Bind the reservation before the durable intent. Without one the receipt v3
     * omits both schedule fields, and the ledger keeps the recording admin-only.
     */
    /**
     * OPS-290: bind who could not be recorded before the receipt is created. The receipt
     * then carries coverage, and the ledger never shows a partial recording as complete.
     */
    bindCoverage(missing: readonly string[]): void {
        if (
            this.state !== "closed" ||
            this.missing ||
            new Set(missing).size !== missing.length ||
            missing.some((subject) => !/^user:[A-Za-z0-9_.:@+-]{1,195}$/.test(subject))
        )
            throw new Error("audio_journal_coverage_invalid");
        this.missing = [...missing];
    }

    bindSchedule(schedule: RecordingSchedule): void {
        if (
            this.state !== "new" ||
            this.sequence !== 0 ||
            this.probe !== undefined ||
            this.schedule ||
            !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(schedule.scheduleId) ||
            !/^[a-f0-9]{64}$/.test(schedule.scheduleKey)
        )
            throw new Error("audio_journal_schedule_invalid");
        this.schedule = { scheduleId: schedule.scheduleId, scheduleKey: schedule.scheduleKey };
    }

    get scheduled(): boolean {
        return Boolean(this.schedule);
    }

    intent(participants: readonly AudioParticipant[]): Promise<void> {
        return this.enqueue(async () => {
            if (this.state !== "new") throw new Error("audio_journal_state_invalid");
            const subjects = participants.map((participant) => participant.subject);
            if (
                this.probe === false ||
                (!this.probe && subjects.some((id) => id.startsWith("user:probe:"))) ||
                (this.probe && (subjects.length !== 2 || !this.probe.every((id) => subjects.includes(id))))
            )
                throw new Error("audio_probe_members_invalid");
            const emails = participants.map((participant) => participant.email?.toLowerCase() ?? "");
            // These classifications deliberately reveal only which invariant failed.
            // Subjects, e-mails, participant counts and membership details stay out
            // of logs and error payloads.
            if (subjects.length < 1 || subjects.length > 50)
                throw new Error("audio_journal_participants_count_invalid");
            if (new Set(subjects).size !== subjects.length)
                throw new Error("audio_journal_participants_subject_duplicate");
            if (subjects.some((subject) => !/^user:[A-Za-z0-9_.:@+-]{1,195}$/.test(subject)))
                throw new Error("audio_journal_participants_subject_invalid");
            if (new Set(emails).size !== emails.length) throw new Error("audio_journal_participants_email_duplicate");
            if (emails.some((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))
                throw new Error("audio_journal_participants_email_invalid");
            await this.post("intent", {
                participants: subjects.map((subject, index) => ({ subject, email: emails[index] })),
            });
            this.state = "recording";
        });
    }

    /** Persist a bounded verified snapshot. This is not a publication receipt. */
    members(participants: readonly AudioParticipant[], observedAt: number): Promise<void> {
        const snapshot = participants.map((participant) => ({
            subject: participant.subject,
            email: participant.email?.toLowerCase() ?? "",
        }));
        // OPS-791: an unverified participant is an expected case (a dissolved bubble, a rejoin).
        // The history now has a gap, so taint at once: this recording can only end as dirty.
        if (
            snapshot.length > 50 ||
            new Set(snapshot.map((item) => item.subject)).size !== snapshot.length ||
            new Set(snapshot.map((item) => item.email)).size !== snapshot.length ||
            snapshot.some(
                (item) =>
                    !/^user:[A-Za-z0-9_.:@+-]{1,195}$/.test(item.subject) ||
                    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item.email),
            )
        ) {
            this.tainted = true;
            return Promise.reject(new Error("audio_journal_members_invalid"));
        }
        return this.enqueue(async () => {
            if (
                this.state !== "recording" ||
                this.membersCount >= 500 ||
                !Number.isSafeInteger(observedAt) ||
                observedAt < 0 ||
                observedAt > this.now()
            ) {
                throw new Error("audio_journal_members_invalid");
            }
            await this.post("members", { participants: snapshot, observedAt });
            this.membersCount++;
        });
    }

    dirty(): Promise<void> {
        return this.enqueue(async () => {
            if (this.state !== "recording") throw new Error("audio_journal_state_invalid");
            await this.post("dirty", {});
            this.tainted = true;
            this.state = "dirty";
        });
    }

    room(roomName: string): Promise<void> {
        // A tainted recording gets no room, so no Egress is requested. Refused outside the queue:
        // nothing was sent, and dirty must still go through.
        if (this.tainted && this.state === "recording") return Promise.reject(new Error("audio_journal_room_invalid"));
        return this.enqueue(async () => {
            if (this.state !== "recording" || this.roomHash || !/^rayven-recording-[0-9a-f-]{36}$/.test(roomName))
                throw new Error("audio_journal_room_invalid");
            const roomHash = createHash("sha256").update(roomName).digest("hex");
            await this.post("room", { roomHash });
            this.roomHash = roomHash;
        });
    }

    started(roomName: string, egressId: string): Promise<void> {
        return this.enqueue(async () => {
            const roomHash = createHash("sha256").update(roomName).digest("hex");
            if (
                this.state !== "recording" ||
                !this.roomHash ||
                this.roomHash !== roomHash ||
                this.egressId ||
                !/^[A-Za-z0-9_.:@+-]{1,200}$/.test(egressId)
            )
                throw new Error("audio_journal_egress_invalid");
            await this.post("started", { roomHash, egressId });
            this.egressId = egressId;
        });
    }

    heartbeat(): Promise<void> {
        // A tainted recording must stop: never extend its lease, but let dirty go through.
        if (this.tainted && this.state === "recording") return Promise.reject(new Error("audio_journal_state_invalid"));
        return this.enqueue(async () => {
            if (this.state !== "recording" || !this.roomHash || !this.egressId)
                throw new Error("audio_journal_state_invalid");
            await this.post("heartbeat", { roomHash: this.roomHash, egressId: this.egressId });
        });
    }

    closed(egressId: string, output: { sha256: string; key: string; bytes: number }): Promise<void> {
        return this.enqueue(async () => {
            if (this.state !== "recording" && this.state !== "dirty") throw new Error("audio_journal_state_invalid");
            // A gap in the evidence must reach the ledger as dirty before the recording is closed.
            if (this.tainted && this.state !== "dirty") throw new Error("audio_journal_state_invalid");
            if (!/^[A-Za-z0-9_.:@+-]{1,200}$/.test(egressId)) throw new Error("audio_journal_egress_invalid");
            if (!this.egressId || this.egressId !== egressId) throw new Error("audio_journal_egress_invalid");
            if (
                !/^[a-f0-9]{64}$/.test(output.sha256) ||
                output.key !== audioTargetKey(this.recordingId) ||
                !Number.isSafeInteger(output.bytes) ||
                output.bytes <= 0
            )
                throw new Error("audio_journal_output_invalid");
            await this.post("closed", { egressId, sha256: output.sha256, audioKey: output.key, bytes: output.bytes });
            this.state = "closed";
        });
    }

    /**
     * OPS-289: ask the ledger for short-lived R2 credentials that cover only this
     * recording's own objects (PutObject and HeadObject). The office never holds an
     * R2 key. The response is a secret: it is validated here and never logged.
     */
    async uploadCredentials(media: readonly UploadMedia[]): Promise<UploadCredentials> {
        if (this.state !== "recording" && this.state !== "dirty") throw new Error("audio_upload_credentials_state");
        const wanted = [...new Set(media)];
        if (
            wanted.length !== media.length ||
            !wanted.includes("audio") ||
            wanted.some((kind) => !["audio", "video", "screen"].includes(kind)) ||
            (wanted.includes("screen") && !wanted.includes("video"))
        )
            throw new Error("audio_upload_credentials_media");
        const at = this.now();
        const token = await new SignJWT({ kind: "upload-credentials", recordingId: this.recordingId, media: wanted })
            .setProtectedHeader({ alg: "HS256" })
            .setIssuer("rayven-workadventure-recording")
            .setAudience("rayven-meetings-workadventure")
            .setJti(randomUUID())
            .setIssuedAt(at)
            .setExpirationTime(at + 60)
            .sign(new TextEncoder().encode(this.signingKey));
        const response = await this.submit("/v2/workadventure/upload-credentials", token);
        if (response.status !== 200) throw new Error("audio_upload_credentials_unavailable");
        const body: unknown = await response.json();
        const credentials = parseUploadCredentials(body, at);
        const expected: Partial<Record<UploadMedia, string>> = {
            audio: audioTargetKey(this.recordingId),
            ...(wanted.includes("video") ? { video: mediaTargetKey(this.recordingId, "video") } : {}),
            ...(wanted.includes("screen") ? { screen: mediaTargetKey(this.recordingId, "screen") } : {}),
        };
        const keys = Object.entries(credentials.keys);
        if (keys.length !== wanted.length || keys.some(([kind, key]) => expected[kind as UploadMedia] !== key))
            throw new Error("audio_upload_credentials_invalid");
        return credentials;
    }

    /** Send a completed proof only to the quarantine endpoint. It never grants ACLs. */
    async sendQuarantinedReceipt(
        proof: QuarantinedAudioProof,
        output: MediaOutput,
        video?: MediaOutput,
        screen?: MediaOutput,
    ): Promise<void> {
        const response = await this.submit(
            "/v2/workadventure/receipts",
            await this.createReceipt(proof, output, video, screen),
        );
        if (response.status !== 202) throw new Error("audio_receipt_unconfirmed");
        const ack: unknown = await response.json();
        if (!ack || typeof ack !== "object" || !("status" in ack) || ack.status !== "quarantined")
            throw new Error("audio_receipt_unconfirmed");
    }

    /**
     * OPS-275: create the admin-only ledger meeting from the quarantined receipt.
     * Used for unscheduled recordings, which are never released automatically.
     */
    async stageQuarantinedReceipt(
        proof: QuarantinedAudioProof,
        output: MediaOutput,
        video?: MediaOutput,
        screen?: MediaOutput,
    ): Promise<void> {
        const response = await this.submit(
            "/v2/workadventure/stage",
            await this.createReceipt(proof, output, video, screen),
        );
        if (response.status !== 202) throw new Error("audio_stage_unconfirmed");
        const ack: unknown = await response.json();
        if (!ack || typeof ack !== "object" || !("status" in ack) || ack.status !== "staged")
            throw new Error("audio_stage_unconfirmed");
    }

    /**
     * Requests ACL publication only after the same signed receipt has been
     * quarantined. The ledger independently verifies Access identity, the
     * active ATS directory and the reservation; a failure leaves it private.
     */
    async releaseQuarantinedReceipt(
        proof: QuarantinedAudioProof,
        output: MediaOutput,
        video?: MediaOutput,
        screen?: MediaOutput,
    ): Promise<"released" | "partial"> {
        if (!this.schedule) throw new Error("audio_release_unscheduled");
        const response = await this.submit(
            "/v2/workadventure/release",
            await this.createReceipt(proof, output, video, screen),
        );
        // OPS-290: a partial recording is staged for administrators and never published.
        // The ledger answers 409 coverage_partial; that is final, not a failure to retry.
        if (response.status === 409 && this.missing && this.missing.length > 0) {
            const body: unknown = await response.json().catch(() => undefined);
            if (body && typeof body === "object" && "error" in body && body.error === "coverage_partial")
                return "partial";
            throw new Error("audio_release_unconfirmed");
        }
        if (!response.ok) throw new Error("audio_release_unconfirmed");
        const ack: unknown = await response.json();
        if (!ack || typeof ack !== "object" || !("status" in ack) || ack.status !== "released")
            throw new Error("audio_release_unconfirmed");
        return "released";
    }

    private submit(path: string, token: string): Promise<Response> {
        return this.request(new URL(path, this.endpoint), {
            method: "POST",
            headers: {
                "content-type": "text/plain",
                ...(this.access
                    ? {
                          "CF-Access-Client-Id": this.access.clientId,
                          "CF-Access-Client-Secret": this.access.clientSecret,
                      }
                    : {}),
            },
            body: token,
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
        });
    }

    /** Receipt v3: v2 fields plus the optional reservation and the private media summaries. */
    private async createReceipt(
        proof: QuarantinedAudioProof,
        output: MediaOutput,
        video?: MediaOutput,
        screen?: MediaOutput,
    ): Promise<string> {
        const at = this.now();
        if (
            this.state !== "closed" ||
            this.tainted ||
            !this.roomHash ||
            !this.egressId ||
            output.key !== audioTargetKey(this.recordingId) ||
            !/^[a-f0-9]{64}$/.test(output.sha256) ||
            !Number.isSafeInteger(output.bytes) ||
            output.bytes <= 0 ||
            (video && !validMedia(video, mediaTargetKey(this.recordingId, "video"))) ||
            // OPS-275: the screen share is a separate object and only accompanies a video recording.
            (screen && (!video || !validMedia(screen, mediaTargetKey(this.recordingId, "screen")))) ||
            !Number.isSafeInteger(proof.startedAt) ||
            !Number.isSafeInteger(proof.endedAt) ||
            proof.startedAt <= 0 ||
            proof.endedAt <= proof.startedAt ||
            proof.endedAt > at ||
            proof.participants.length < 1 ||
            proof.participants.length > 50 ||
            proof.participants.some(
                (p) =>
                    !/^user:[A-Za-z0-9_.:@+-]{1,195}$/.test(p.subject) ||
                    p.authenticated !== true ||
                    !Number.isSafeInteger(p.joinedAt) ||
                    !Number.isSafeInteger(p.leftAt) ||
                    p.joinedAt < proof.startedAt ||
                    p.leftAt > proof.endedAt ||
                    p.joinedAt >= p.leftAt,
            )
        )
            throw new Error("audio_receipt_invalid");
        // OPS-290: everyone missing must be a participant of this receipt.
        const subjects = new Set(proof.participants.map((participant) => participant.subject));
        if (this.probe && (subjects.size !== 2 || !this.probe.every((id) => subjects.has(id))))
            throw new Error("audio_probe_members_invalid");
        if (this.missing?.some((subject) => !subjects.has(subject))) throw new Error("audio_receipt_invalid");
        const coverage = this.missing
            ? {
                  participants: subjects.size,
                  recorded: subjects.size - this.missing.length,
                  missing: [...this.missing],
              }
            : undefined;
        return new SignJWT({
            ...(this.probe ? { version: 4, probe: { deleteAfter: proof.endedAt + 3600 } } : { version: 3 }),
            recordingId: this.recordingId,
            spaceId: this.spaceId,
            egressId: this.egressId,
            roomHash: this.roomHash,
            contentSha256: output.sha256,
            startsAt: proof.startedAt,
            endsAt: proof.endedAt,
            participants: proof.participants,
            membershipComplete: true,
            stoppedCleanly: true,
            ...(this.schedule ? { scheduleId: this.schedule.scheduleId, scheduleKey: this.schedule.scheduleKey } : {}),
            ...(coverage ? { coverage } : {}),
            media: {
                audio: { sha256: output.sha256, bytes: output.bytes },
                ...(video ? { video: { sha256: video.sha256, bytes: video.bytes, format: "mp4" } } : {}),
                ...(screen ? { screen: { sha256: screen.sha256, bytes: screen.bytes, format: "mp4" } } : {}),
            },
        })
            .setProtectedHeader({ alg: "HS256" })
            .setIssuer("rayven-workadventure-recording")
            .setAudience("rayven-meetings-workadventure")
            .setJti(randomUUID())
            .setIssuedAt(at)
            .setExpirationTime(at + 60)
            .sign(new TextEncoder().encode(this.signingKey));
    }

    private enqueue(action: () => Promise<void>): Promise<void> {
        const operation = this.pending.then(async () => {
            if (this.state === "failed") throw new Error("audio_journal_unresolved");
            try {
                await action();
            } catch (error) {
                this.state = "failed";
                throw error;
            }
        });
        this.pending = operation.catch(() => undefined);
        return operation;
    }

    private async post(kind: JournalKind, extra: Record<string, unknown>): Promise<void> {
        const at = this.now();
        const sequence = this.sequence;
        const token = await new SignJWT({
            version: 2,
            kind,
            recordingId: this.recordingId,
            sequence,
            spaceId: this.spaceId,
            occurredAt: at,
            ...extra,
        })
            .setProtectedHeader({ alg: "HS256" })
            .setIssuer("rayven-workadventure-recording")
            .setAudience("rayven-meetings-workadventure")
            .setJti(randomUUID())
            .setIssuedAt(at)
            .setExpirationTime(at + 60)
            .sign(new TextEncoder().encode(this.signingKey));
        const response = await this.request(this.endpoint, {
            method: "POST",
            headers: {
                "content-type": "text/plain",
                ...(this.access
                    ? {
                          "CF-Access-Client-Id": this.access.clientId,
                          "CF-Access-Client-Secret": this.access.clientSecret,
                      }
                    : {}),
            },
            body: token,
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error("audio_journal_request_failed");
        const ack: unknown = await response.json();
        const expected =
            kind === "intent" || kind === "members" || kind === "room" || kind === "started" || kind === "heartbeat"
                ? "recording"
                : kind === "closed" && this.state === "dirty"
                  ? "dirty"
                  : kind;
        if (
            !ack ||
            typeof ack !== "object" ||
            !("recordingId" in ack) ||
            !("sequence" in ack) ||
            !("status" in ack) ||
            ack.recordingId !== this.recordingId ||
            ack.sequence !== sequence ||
            ack.status !== expected
        ) {
            throw new Error("audio_journal_ack_invalid");
        }
        this.sequence++;
    }
}
