import { randomUUID } from "node:crypto";
import type { BackToPusherSpaceMessage } from "@workadventure/messages";
import * as Sentry from "@sentry/node";
import Debug from "debug";
import type { SpaceSocket } from "../SpaceManager";
import { socketManager } from "../Services/SocketManager";
import { RecordingMembershipShadow } from "./RecordingMembershipShadow";

const debug = Debug("space");

/**
 * SpacesWatcher is a class that represent a watcher (socket: SpaceSocket) of spaces identified by its uuid.
 * It will be notified when a user joins or leaves one of its watched space. When a user, associated to one of its
 * watched space, updates its data.
 */
export class SpacesWatcher {
    public readonly membershipShadow = new RecordingMembershipShadow();
    private _spacesWatched: Set<string>;
    private readonly shadowBarriers = new Map<
        string,
        {
            spaceName: string;
            resolve(value: { generation: string; next: number }): void;
            reject(error: Error): void;
            timer: ReturnType<typeof setTimeout>;
        }
    >();
    private pingInterval: NodeJS.Timeout | undefined;
    private pongTimeout: NodeJS.Timeout | undefined;
    public constructor(
        public readonly id: string,
        private readonly socket: SpaceSocket,
        private timeout = 30,
    ) {
        this._spacesWatched = new Set<string>();
        // Send first ping and then send the second one
        this.sendPing();
        this.pingInterval = setInterval(() => this.sendPing(), 1000 * timeout);
        debug("SpacesWatcher %s => created", this.id);
    }

    private sendPing() {
        this.clearPongTimeout();
        this.socket.write({
            message: {
                $case: "pingMessage",
                pingMessage: {},
            },
        });

        this.pongTimeout = setTimeout(() => {
            debug("SpacesWatcher %s => killed => no ping received from Watcher", this.id);
            clearInterval(this.pingInterval);
            this.pingInterval = undefined;
            try {
                socketManager.handleUnwatchAllSpaces(this);
            } catch (e) {
                console.error("Error while unwatching all spaces when pong not received", e);
                Sentry.captureException(e);
            }
            this.socket.end();
        }, 1000 * this.timeout);
    }

    public clearPongTimeout() {
        if (this.pongTimeout) {
            clearTimeout(this.pongTimeout);
            this.pongTimeout = undefined;
        }
    }

    public watchSpace(spaceName: string) {
        this._spacesWatched.add(spaceName);
        debug(`SpacesWatcher ${this.id} => watch ${spaceName}`);
    }

    public unwatchSpace(spaceName: string) {
        this.closeShadowBarriers(spaceName);
        this._spacesWatched.delete(spaceName);
        debug(`SpacesWatcher ${this.id} => unwatch ${spaceName}`);
    }

    get spacesWatched(): Set<string> {
        return this._spacesWatched;
    }

    /** Diagnostic only: the response does not authorize a recording. */
    public requestShadowBarrier(spaceName: string, timeoutMs = 10_000): Promise<{ generation: string; next: number }> {
        if (process.env.RAYVEN_RECORDING_EVIDENCE_SHADOW !== "true" || !this._spacesWatched.has(spaceName)) {
            return Promise.reject(new Error("membership_shadow_unavailable"));
        }
        const barrierId = randomUUID();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.shadowBarriers.delete(barrierId);
                reject(new Error("membership_shadow_barrier_timeout"));
            }, timeoutMs);
            this.shadowBarriers.set(barrierId, { spaceName, resolve, reject, timer });
            try {
                this.write({
                    message: { $case: "recordingEvidenceBarrier", recordingEvidenceBarrier: { spaceName, barrierId } },
                });
            } catch {
                clearTimeout(timer);
                this.shadowBarriers.delete(barrierId);
                reject(new Error("membership_shadow_barrier_failed"));
            }
        });
    }

    public acceptShadowBarrier(spaceName: string, barrierId: string, cursorValid: boolean): void {
        const pending = this.shadowBarriers.get(barrierId);
        if (!pending || pending.spaceName !== spaceName) return;
        this.shadowBarriers.delete(barrierId);
        clearTimeout(pending.timer);
        const snapshot = cursorValid ? this.membershipShadow.snapshot(spaceName) : undefined;
        if (snapshot) pending.resolve(snapshot);
        else pending.reject(new Error("membership_shadow_barrier_invalid"));
    }

    public closeShadowBarriers(spaceName?: string): void {
        for (const [barrierId, pending] of this.shadowBarriers) {
            if (spaceName !== undefined && pending.spaceName !== spaceName) continue;
            clearTimeout(pending.timer);
            this.shadowBarriers.delete(barrierId);
            pending.reject(new Error("membership_shadow_disconnected"));
        }
    }

    public write(message: BackToPusherSpaceMessage) {
        this.socket.write(message);
    }

    public end() {
        this.membershipShadow.close();
        this.closeShadowBarriers();
        clearInterval(this.pingInterval);
        this.clearPongTimeout();
    }

    /**
     * This function is used to close the connection of the watcher with an error. for testing purpose.
     */
    public error(message: string) {
        debug("SpacesWatcher %s => error: %s", this.id, message);
        this.socket.emit("error", {
            code: 10,
            message: message,
        });
    }
}
