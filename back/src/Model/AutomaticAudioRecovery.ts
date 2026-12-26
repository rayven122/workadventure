import { createHash, randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import { EgressStatus, type EgressClient, type EgressInfo, type RoomServiceClient } from "livekit-server-sdk";
import { z } from "zod";
import { deleteRoomAndConfirm } from "./Services/DeleteRoomAndConfirm";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const session = z.object({
    recordingHash: hash,
    roomHash: hash.nullable(),
    egressHash: hash.nullable(),
    sequence: z.number().int().nonnegative(),
    occurredAt: z.number().int().nonnegative(),
    state: z.enum(["recording", "dirty"]),
});
const listed = z.object({ status: z.literal("ok"), sessions: z.array(session).max(100) });
const claimed = z.object({
    status: z.literal("claimed"),
    claimId: z.string().uuid(),
    session: session.omit({ state: true }),
});
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const active = new Set([EgressStatus.EGRESS_STARTING, EgressStatus.EGRESS_ACTIVE, EgressStatus.EGRESS_ENDING]);
const terminal = new Set([
    EgressStatus.EGRESS_COMPLETE,
    EgressStatus.EGRESS_FAILED,
    EgressStatus.EGRESS_ABORTED,
    EgressStatus.EGRESS_LIMIT_REACHED,
]);

type RecoveryFinding = "no_room" | "ambiguous" | `${"egress" | "unrecorded_egress"}_${"absent" | "active" | "ended"}`;
type RecoveryClass = `${z.infer<typeof session>["state"]}:${RecoveryFinding}`;

/** Separate, opt-in recovery runner. It never releases a recording, creates a
 * receipt, or infers that missing LiveKit results mean a recording stopped. */
export class AutomaticAudioRecovery {
    private readonly endpoint: URL;
    constructor(
        origin: string,
        private readonly key: string,
        private readonly egress: Pick<EgressClient, "listEgress" | "stopEgress">,
        private readonly rooms: Pick<RoomServiceClient, "deleteRoom" | "listRooms">,
        private readonly request: typeof fetch = fetch,
        private readonly now: () => number = () => Math.floor(Date.now() / 1000),
        private readonly wait: () => Promise<void> = () =>
            new Promise((resolve) => {
                setTimeout(resolve, 1_000);
            }),
        private readonly access?: { clientId: string; clientSecret: string },
    ) {
        const base = new URL(origin);
        if (
            base.protocol !== "https:" ||
            base.username ||
            base.password ||
            base.pathname !== "/" ||
            base.search ||
            base.hash ||
            Buffer.byteLength(key) < 32
        ) {
            throw new Error("audio_recovery_config_invalid");
        }
        this.endpoint = new URL("/v2/workadventure/recovery", base);
    }

    async run(): Promise<{ claimed: number; stopped: number; unresolved: number }> {
        const rows = listed.parse(await this.post({ kind: "list" })).sessions;
        const result = { claimed: 0, stopped: 0, unresolved: 0 };
        if (rows.length === 0) return result;
        // List errors abort the whole run. Absence or ambiguity is never used as
        // evidence of termination and does not trigger a claim.
        const candidates = await this.egress.listEgress();
        await rows.reduce(async (previous, row) => {
            await previous;
            await this.recover(row, candidates, result);
        }, Promise.resolve());
        return result;
    }

    /**
     * OPS-791: read-only counts by ledger state and by what LiveKit still knows. It never claims,
     * stops, deletes or settles, and the result carries no identifiers.
     */
    async classify(): Promise<Partial<Record<RecoveryClass, number>>> {
        const rows = listed.parse(await this.post({ kind: "list" })).sessions;
        const counts: Partial<Record<RecoveryClass, number>> = {};
        if (rows.length === 0) return counts;
        const candidates = await this.egress.listEgress();
        for (const row of rows) {
            const key: RecoveryClass = `${row.state}:${this.findingOf(row, candidates)}`;
            counts[key] = (counts[key] ?? 0) + 1;
        }
        return counts;
    }

    private findingOf(row: z.infer<typeof session>, candidates: EgressInfo[]): RecoveryFinding {
        // The room is journaled before any Egress request, so without one nothing was requested.
        if (!row.roomHash) return "no_room";
        const matches = candidates.filter((candidate) => this.matches(row, candidate));
        if (matches.length > 1) return "ambiguous";
        const recorded = row.egressHash ? "egress" : "unrecorded_egress";
        if (!matches[0]) return `${recorded}_absent`;
        return active.has(matches[0].status) ? `${recorded}_active` : `${recorded}_ended`;
    }

    private async recover(
        row: z.infer<typeof session>,
        candidates: EgressInfo[],
        result: { claimed: number; stopped: number; unresolved: number },
    ): Promise<void> {
        const matches = candidates.filter((candidate) => this.matches(row, candidate));
        if (matches.length !== 1 || !matches[0]) {
            result.unresolved++;
            return;
        }
        const candidate = matches[0];
        let claim: z.infer<typeof claimed>;
        try {
            claim = claimed.parse(
                await this.post({
                    kind: "claim",
                    recordingHash: row.recordingHash,
                    sequence: row.sequence,
                    occurredAt: row.occurredAt,
                }),
            );
        } catch {
            result.unresolved++;
            return;
        }
        if (
            claim.session.recordingHash !== row.recordingHash ||
            claim.session.roomHash !== row.roomHash ||
            claim.session.egressHash !== row.egressHash ||
            claim.session.sequence !== row.sequence ||
            claim.session.occurredAt < row.occurredAt
        ) {
            result.unresolved++;
            return;
        }
        result.claimed++;
        try {
            if (active.has(candidate.status)) {
                try {
                    await this.egress.stopEgress(candidate.egressId);
                } catch {
                    /* it may be ending already; only the confirmed state below counts */
                }
            }
            if (!(await this.confirmStopped(candidate, 15))) {
                result.unresolved++;
                return;
            }
            // A lost started ACK leaves no Egress hash in D1. Stop it but
            // do not settle: this case still requires manual reconciliation.
            if (!row.roomHash || !row.egressHash) {
                result.unresolved++;
                return;
            }
            if (!(await deleteRoomAndConfirm(this.rooms, candidate.roomName))) {
                result.unresolved++;
                return;
            }
            const settled = await this.post({
                kind: "settle",
                recordingHash: row.recordingHash,
                roomHash: row.roomHash,
                egressHash: row.egressHash,
                sequence: claim.session.sequence,
                occurredAt: claim.session.occurredAt,
                claimId: claim.claimId,
            });
            if (!settled || typeof settled !== "object" || !("status" in settled) || settled.status !== "settled") {
                result.unresolved++;
                return;
            }
            result.stopped++;
        } catch {
            result.unresolved++;
        }
    }

    private async confirmStopped(candidate: EgressInfo, remaining: number): Promise<boolean> {
        let checked: EgressInfo[] = [];
        try {
            checked = await this.egress.listEgress({ egressId: candidate.egressId });
        } catch {
            /* a failed lookup proves nothing; ask again while tries remain */
        }
        if (
            checked.length === 1 &&
            checked[0]?.egressId === candidate.egressId &&
            checked[0]?.roomName === candidate.roomName &&
            terminal.has(checked[0].status)
        )
            return true;
        if (remaining <= 1) return false;
        await this.wait();
        return this.confirmStopped(candidate, remaining - 1);
    }

    private matches(row: z.infer<typeof session>, candidate: EgressInfo): boolean {
        return Boolean(
            row.roomHash &&
            /^rayven-recording-[0-9a-f-]{36}$/.test(candidate.roomName) &&
            digest(candidate.roomName) === row.roomHash &&
            (!row.egressHash || digest(`workadventure-egress\0${candidate.egressId}`) === row.egressHash) &&
            candidate.request.case === "roomComposite" &&
            // OPS-275: a video recording uses the same dedicated room, without audioOnly.
            (candidate.request.value.audioOnly || process.env.RAYVEN_AUTO_MEDIA_VIDEO === "true") &&
            // The optional screen-share composite is never journaled; deleting the room ends it.
            !candidate.request.value.videoOnly &&
            (active.has(candidate.status) || terminal.has(candidate.status)),
        );
    }

    private async post(
        payload:
            | { kind: "list" }
            | { kind: "claim"; recordingHash: string; sequence: number; occurredAt: number }
            | {
                  kind: "settle";
                  recordingHash: string;
                  roomHash: string;
                  egressHash: string;
                  sequence: number;
                  occurredAt: number;
                  claimId: string;
              },
    ): Promise<unknown> {
        const now = this.now();
        const token = await new SignJWT({ version: 1, ...payload })
            .setProtectedHeader({ alg: "HS256" })
            .setIssuer("rayven-workadventure-recovery")
            .setAudience("rayven-meetings-workadventure-recovery")
            .setJti(randomUUID())
            .setIssuedAt(now)
            .setExpirationTime(now + 60)
            .sign(new TextEncoder().encode(this.key));
        const response = await this.request(this.endpoint, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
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
        });
        if (!response.ok) throw new Error("audio_recovery_request_failed");
        return response.json();
    }
}
