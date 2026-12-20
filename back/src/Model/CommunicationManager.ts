import * as Sentry from "@sentry/node";
import {
    type HandleLivekitWebhookRequest,
    RecordingWebhookPhase,
    type HandleRecordingWebhookRequest,
    type MeetingConnectionRestartMessage,
    type SpaceUser,
} from "@workadventure/messages";
import { MAX_USERS_FOR_WEBRTC } from "../Enum/EnvironmentVariable";
import type { ICommunicationSpace } from "./Interfaces/ICommunicationSpace";
import type { ICommunicationManager } from "./Interfaces/ICommunicationManager";
import type { ICommunicationState, IRecordableState } from "./Interfaces/ICommunicationState";
import { CommunicationType } from "./Types/CommunicationTypes";
import { WebRTCState } from "./States/WebRTCState";
import { VoidState } from "./States/VoidState";
import type { IRecordingManager, ManagedRecordingState } from "./RecordingManager";
import { RecordingManager } from "./RecordingManager";
import { UserRegistry } from "./Services/UserRegistry";
import { TransitionPolicy } from "./Policies/TransitionPolicy";
import { TransitionOrchestrator } from "./Services/TransitionOrchestrator";
import { StateLifecycleManager } from "./Services/StateLifecycleManager";
import { LivekitAvailabilityService } from "./Services/LivekitAvailabilityService";
import type { IUserRegistry } from "./Interfaces/IUserRegistry";
import type { ITransitionPolicy } from "./Interfaces/ITransitionPolicy";
import type { ITransitionOrchestrator, TransitionContext } from "./Interfaces/ITransitionOrchestrator";
import type { IStateLifecycleManager } from "./Interfaces/IStateLifecycleManager";
import type { ICommunicationStrategy, IRecordableStrategy } from "./Interfaces/ICommunicationStrategy";
import type { AutomaticAudioLifecycle } from "./AutomaticAudioLifecycle";
import type { RecordingSkipReason } from "./RecordingSkipLog";
import { isDeferredAudioStart, recordingFailureCode } from "./RecordingFailure";

/**
 * Factory interface for creating the initial communication state.
 * Used for dependency injection in tests.
 */
export interface InitialStateFactory {
    createInitialState(
        space: ICommunicationSpace,
        users: ReadonlyMap<string, SpaceUser>,
        usersToNotify: ReadonlyMap<string, SpaceUser>,
    ): ICommunicationState<ICommunicationStrategy>;
}

/**
 * Default implementation of InitialStateFactory.
 * Creates WebRTCState or VoidState based on media properties.
 */
export class DefaultInitialStateFactory implements InitialStateFactory {
    createInitialState(
        space: ICommunicationSpace,
        users: ReadonlyMap<string, SpaceUser>,
        usersToNotify: ReadonlyMap<string, SpaceUser>,
    ): ICommunicationState<ICommunicationStrategy> {
        const propertiesToSync = space.getPropertiesToSync();
        const hasMediaProperties = propertiesToSync.some((prop) =>
            ["cameraState", "microphoneState", "screenSharingState"].includes(prop),
        );

        return hasMediaProperties ? new WebRTCState(space, users, usersToNotify) : new VoidState();
    }
}

/**
 * Dependencies for CommunicationManager.
 * All fields are optional - defaults will be used if not provided.
 */
export interface CommunicationManagerDependencies {
    userRegistry?: IUserRegistry;
    policy?: ITransitionPolicy;
    orchestrator?: ITransitionOrchestrator;
    lifecycleManager?: IStateLifecycleManager;
    initialStateFactory?: InitialStateFactory;
    livekitToWebRTCDelayMs?: number;
    recordingManager?: IRecordingManager;
    /** Explicitly supplied only once authenticated identity and quarantined storage are available. */
    automaticAudio?: {
        lifecycle: AutomaticAudioLifecycle;
        authenticatedSubject(spaceUserId: string): string | undefined;
        authenticatedEmail?(spaceUserId: string): string | undefined;
        /** Privacy-safe aggregate diagnostic; receives opaque in-memory ids only. */
        observeMembershipState?(spaceUserIds: readonly string[]): void;
        observeMembers?(members: readonly { spaceUserId: string; subject: string; email?: string }[]): void;
        /**
         * OPS-518: true only for a configured bot whose server-issued subject is exactly known.
         * Such a participant is not a person: it is left out of identity checks and consent.
         */
        isKnownBot?(spaceUserId: string): boolean;
        /** Logs, once per reason, why this space is not being recorded (codes only). */
        reportSkip?(reason: RecordingSkipReason): void;
    };
    automaticAudioFactory?: (
        recordings: IRecordingManager,
    ) => CommunicationManagerDependencies["automaticAudio"] | undefined;
}

/**
 * Facade for managing communication states in a space.
 *
 * This class coordinates multiple specialized services:
 * - UserRegistry: manages user collections
 * - TransitionPolicy: decides when transitions should occur (pure logic)
 * - TransitionOrchestrator: executes transitions with proper timing and cancellation
 * - StateLifecycleManager: manages state initialization and finalization
 *
 * Single Responsibility: Coordinate the services and expose a simple API.
 */
export class CommunicationManager implements ICommunicationManager {
    private readonly userRegistry: IUserRegistry;
    private readonly policy: ITransitionPolicy;
    private readonly orchestrator: ITransitionOrchestrator;
    private readonly lifecycleManager: IStateLifecycleManager;
    private readonly space: ICommunicationSpace;
    private readonly _recordingManager: IRecordingManager;
    private automaticAudio?: CommunicationManagerDependencies["automaticAudio"];
    private readonly automaticAudioFactory?: CommunicationManagerDependencies["automaticAudioFactory"];

    private static readonly DEFAULT_LIVEKIT_TO_WEBRTC_DELAY_MS = 20_000; // 20 seconds
    /** OPS-490: a deferred start is evaluated again once participants were quiet this long… */
    static readonly DEFERRED_START_SETTLE_MS = 3_000;
    /** …but never later than this after the first deferral, so a busy space cannot postpone it forever. */
    static readonly DEFERRED_START_MAX_WAIT_MS = 15_000;
    private deferredStart: { timer: ReturnType<typeof setTimeout>; firstAt: number } | undefined;
    private destroyed = false;

    /**
     * Creates a new CommunicationManager.
     *
     * @param space - The communication space to manage
     * @param dependencies - Optional dependencies for dependency injection (useful for testing)
     */
    constructor(space: ICommunicationSpace, dependencies: CommunicationManagerDependencies = {}) {
        this.space = space;

        const delayMs = dependencies.livekitToWebRTCDelayMs ?? CommunicationManager.DEFAULT_LIVEKIT_TO_WEBRTC_DELAY_MS;

        // Initialize user registry
        this.userRegistry = dependencies.userRegistry ?? new UserRegistry();

        // Initialize transition orchestrator
        this.orchestrator = dependencies.orchestrator ?? new TransitionOrchestrator(delayMs);

        // Create initial state using factory or default
        if (dependencies.lifecycleManager) {
            this.lifecycleManager = dependencies.lifecycleManager;
        } else {
            const stateFactory = dependencies.initialStateFactory ?? new DefaultInitialStateFactory();
            const initialState = stateFactory.createInitialState(
                this.space,
                this.userRegistry.getUsers(),
                this.userRegistry.getUsersToNotify(),
            );
            this.lifecycleManager = new StateLifecycleManager(initialState);
            initialState.init().catch((e) => {
                console.error("Error during initial state initialization:", e);
                Sentry.captureException(e);
            });
        }
        this._recordingManager =
            dependencies.recordingManager ??
            new RecordingManager(this.space, this.orchestrator, this.userRegistry, this.lifecycleManager);
        this.automaticAudio = dependencies.automaticAudio;
        this.automaticAudioFactory = dependencies.automaticAudioFactory;

        // Initialize transition policy with LiveKit availability checker
        this.policy =
            dependencies.policy ??
            new TransitionPolicy(MAX_USERS_FOR_WEBRTC, new LivekitAvailabilityService(), this._recordingManager);
    }

    public getRecordingState(): ManagedRecordingState {
        return this._recordingManager.getRecordingState();
    }

    public getRecordingEgressId(): string | undefined {
        return this._recordingManager.getRecordingEgressId?.();
    }

    public approveRecordingFor(user: SpaceUser): void {
        this._recordingManager.approveRecordingFor(user);
    }

    public async handleUserAdded(user: SpaceUser): Promise<void> {
        this._recordingManager.handleAddUser(user);
        this.userRegistry.addUser(user);
        this.reconcileAutomaticAudio();
        this.cancelPendingTransitionIfNeeded();

        await this.lifecycleManager.getCurrentState().handleUserAdded(user);
        await this.evaluateAndHandleTransition(user);
    }

    public async handleUserDeleted(user: SpaceUser): Promise<void> {
        this.userRegistry.deleteUser(user.spaceUserId);
        this.reconcileAutomaticAudio();
        this.cancelPendingTransitionIfNeeded();

        await this.lifecycleManager.getCurrentState().handleUserDeleted(user);
        await this.evaluateAndHandleTransition(user);
    }

    public handleUserRevoked(user: SpaceUser): void {
        this.lifecycleManager.getCurrentState().revokeUser?.(user);
    }

    public async handleUserUpdated(user: SpaceUser): Promise<void> {
        this.reconcileAutomaticAudio();
        await this.lifecycleManager.getCurrentState().handleUserUpdated(user);
    }

    private reconcileAutomaticAudio(): void {
        const automatic = this.automaticAudio ?? this.automaticAudioFactory?.(this._recordingManager);
        if (automatic) this.automaticAudio = automatic;
        if (!automatic) return;
        const users = [...this.userRegistry.getUsers().values()];
        // OPS-518: a known bot is not a person; only people are verified and recorded.
        const people = users.filter((user) => !automatic.isKnownBot?.(user.spaceUserId));
        if (people.length !== users.length) automatic.reportSkip?.("bot_participant_excluded");
        const members = people.map((user) => ({
            spaceUserId: user.spaceUserId,
            subject: automatic.authenticatedSubject(user.spaceUserId) ?? "",
            email: automatic.authenticatedEmail?.(user.spaceUserId),
        }));
        automatic.observeMembershipState?.(users.map((user) => user.spaceUserId));
        if (automatic.observeMembers) {
            try {
                automatic.observeMembers(members);
            } catch {
                console.error("automatic_audio_shadow_history_unproven");
            }
        }
        if (members.some((member) => !member.subject)) automatic.reportSkip?.("unverified_participant");
        else if (members.length === 1) automatic.reportSkip?.("single_participant");
        // OPS-490: while a deferred start waits for participants to settle, a change only
        // pushes the evaluation back; the timer then rebuilds the snapshot from scratch.
        if (this.deferredStart) {
            this.scheduleDeferredStart();
            return;
        }
        // Recording errors never prevent the conversation itself. The lifecycle
        // retains failed/ambiguous state and will not issue another start.
        automatic.lifecycle.reconcile(members).catch((error: unknown) => {
            if (isDeferredAudioStart(error) && automatic.lifecycle.failedAt === undefined) {
                console.error("automatic_audio_start_deferred");
                this.scheduleDeferredStart();
                return;
            }
            console.error("automatic_audio_reconcile_failed", recordingFailureCode(error));
            const code = error instanceof Error ? error.message : "";
            if (code === "audio_lifecycle_closed" || code === "audio_membership_unverified") return;
            if (code === "audio_lifecycle_unresolved") automatic.reportSkip?.("previous_failure");
            else automatic.reportSkip?.(automatic.lifecycle.failedAt === "stop" ? "stop_failed" : "start_failed");
        });
    }

    private scheduleDeferredStart(): void {
        if (this.destroyed) return;
        const now = Date.now();
        const firstAt = this.deferredStart?.firstAt ?? now;
        if (this.deferredStart) clearTimeout(this.deferredStart.timer);
        const delay = Math.min(
            CommunicationManager.DEFERRED_START_SETTLE_MS,
            Math.max(0, firstAt + CommunicationManager.DEFERRED_START_MAX_WAIT_MS - now),
        );
        const timer = setTimeout(() => {
            this.deferredStart = undefined;
            if (!this.destroyed) this.reconcileAutomaticAudio();
        }, delay);
        this.deferredStart = { timer, firstAt };
    }

    public handleAutomaticIdentityChanged(): void {
        this.reconcileAutomaticAudio();
    }

    /** Re-check a server-held recording target; unresolved targets never create a driver. */
    public handleAutomaticTargetChanged(): void {
        this.reconcileAutomaticAudio();
    }

    public async handleUserToNotifyAdded(user: SpaceUser): Promise<void> {
        this.userRegistry.addUserToNotify(user);
        this.cancelPendingTransitionIfNeeded();

        await this.lifecycleManager.getCurrentState().handleUserToNotifyAdded(user);
        await this.evaluateAndHandleTransition(user);
    }

    public async handleUserToNotifyDeleted(user: SpaceUser): Promise<void> {
        this.userRegistry.deleteUserToNotify(user.spaceUserId);
        this.cancelPendingTransitionIfNeeded();

        await this.lifecycleManager.getCurrentState().handleUserToNotifyDeleted(user);
        await this.evaluateAndHandleTransition(user);
    }

    /**
     * Evaluates if a transition is needed and handles it accordingly.
     */
    private async evaluateAndHandleTransition(user: SpaceUser): Promise<void> {
        // Wait for any ongoing transition to complete
        await this.orchestrator.waitForTransitionLock();

        const currentType = this.lifecycleManager.getCurrentState().communicationType as CommunicationType;
        const userCount = this.space.getAllUsers().length;

        // Check if transition is needed
        if (!this.policy.shouldTransition(currentType, userCount)) {
            return;
        }

        const nextStateType = this.policy.getNextStateType(currentType, userCount);
        if (!nextStateType) {
            return;
        }

        // Execute transition with lock
        await this.executeTransition(nextStateType, user);
    }

    /**
     * Executes a state transition to the specified type.
     */
    private async executeTransition(nextStateType: CommunicationType, user: SpaceUser): Promise<void> {
        // Cancel any existing pending transition
        this.orchestrator.cancelPendingTransition();

        const context: TransitionContext = {
            space: this.space,
            users: this.userRegistry.getUsers(),
            usersToNotify: this.userRegistry.getUsersToNotify(),
            playUri: user.playUri,
        };

        // Handle different transition types
        if (nextStateType === CommunicationType.LIVEKIT) {
            // Immediate transition to LiveKit
            await this.executeImmediateTransitionWithValidation(nextStateType, context);
        } else if (nextStateType === CommunicationType.WEBRTC) {
            // Delayed transition to WebRTC
            this.scheduleDelayedTransitionWithValidation(nextStateType, context);
        }
    }

    /**
     * Executes an immediate transition with validation.
     */
    private async executeImmediateTransitionWithValidation(
        type: CommunicationType,
        context: TransitionContext,
    ): Promise<void> {
        const nextState = await this.orchestrator.executeImmediateTransition(type, context);

        if (!nextState) {
            return;
        }

        // Final validation before setting state
        const currentType = this.lifecycleManager.getCurrentState().communicationType as CommunicationType;
        const userCount = this.space.getAllUsers().length;

        if (!this.policy.shouldTransition(currentType, userCount)) {
            return;
        }

        const expectedNextType = this.policy.getNextStateType(currentType, userCount);
        if (expectedNextType && nextState.communicationType !== expectedNextType) {
            return;
        }

        await this.lifecycleManager.transitionTo(nextState);
    }

    /**
     * Schedules a delayed transition with validation.
     */
    private scheduleDelayedTransitionWithValidation(type: CommunicationType, context: TransitionContext): void {
        this.orchestrator.scheduleDelayedTransition(
            type,
            context,
            (nextState) => {
                // Final validation before setting state
                const currentType = this.lifecycleManager.getCurrentState().communicationType as CommunicationType;
                const userCount = this.space.getAllUsers().length;

                if (!this.policy.shouldTransition(currentType, userCount)) {
                    return;
                }

                const expectedNextType = this.policy.getNextStateType(currentType, userCount);
                if (!expectedNextType || nextState.communicationType === expectedNextType) {
                    this.lifecycleManager.transitionTo(nextState).catch((error) => {
                        console.error("Error during delayed transition:", error);
                        Sentry.captureException(error);
                    });
                }
            },
            (error) => {
                console.error("Error during scheduled transition:", error);
            },
        );
    }

    /**
     * Cancels pending transition if conditions no longer allow switching.
     */
    private cancelPendingTransitionIfNeeded(): void {
        if (!this.orchestrator.hasPendingTransition()) {
            return;
        }

        const currentType = this.lifecycleManager.getCurrentState().communicationType as CommunicationType;
        const userCount = this.space.getAllUsers().length;

        if (!this.policy.shouldTransition(currentType, userCount)) {
            this.orchestrator.cancelPendingTransition();
        }
    }

    public handleMeetingConnectionRestartMessage(
        meetingConnectionRestartMessage: MeetingConnectionRestartMessage,
        senderUserId: string,
    ) {
        this.lifecycleManager
            .getCurrentState()
            .handleMeetingConnectionRestartMessage(meetingConnectionRestartMessage, senderUserId);
    }
    public async handleStartRecording(user: SpaceUser): Promise<void> {
        this.cancelPendingTransitionIfNeeded();
        await this._recordingManager.startRecording(user);
    }

    public async handleStopRecording(user: SpaceUser): Promise<void> {
        await this._recordingManager.stopRecording(user);
    }

    public async handleRecorderLeftSpace(spaceUserId: string): Promise<boolean> {
        const stoppedRecorder = await this._recordingManager.stopRecordingIfRecorderMatches(spaceUserId);
        return stoppedRecorder !== null;
    }

    public async handleServerStopRecording(): Promise<boolean> {
        const stoppedRecorder = await this._recordingManager.stopRecordingByServer();
        return stoppedRecorder !== null;
    }

    public async handleLivekitWebhook(request: HandleLivekitWebhookRequest): Promise<void> {
        if (!this._recordingManager.hasRecordingSession(request.recordingSessionId)) {
            // Retrying cannot recreate a local recording session that is already gone, so acknowledge as ignored.
            console.warn(
                `Received LiveKit webhook for missing recording session ${request.recordingSessionId}. Ignoring.`,
            );
            return;
        }

        const currentState = this.lifecycleManager.getCurrentState();
        if (!this.isRecordableState(currentState)) {
            throw new Error("Current state is not recordable");
        }

        const normalizedRequest = await currentState.handleLivekitWebhook(
            request.rawBody,
            request.authorizationHeader || undefined,
            request.spaceName,
            request.recordingSessionId,
        );
        if (normalizedRequest === "ignored") {
            return;
        }

        this.handleNormalizedRecordingWebhook(normalizedRequest);
    }

    public handleNormalizedRecordingWebhook(request: HandleRecordingWebhookRequest): void {
        switch (request.phase) {
            case RecordingWebhookPhase.RECORDING_WEBHOOK_PHASE_STARTED: {
                this._recordingManager.confirmRecordingStartedByWebhook(
                    request.recordingSessionId,
                    request.egressId,
                    request.roomName,
                );
                return;
            }
            case RecordingWebhookPhase.RECORDING_WEBHOOK_PHASE_ENDED: {
                const result = this._recordingManager.finishRecordingByWebhook(
                    request.recordingSessionId,
                    request.egressId,
                    request.roomName,
                );
                if (!result.processed || !result.recorder) {
                    return;
                }

                if (result.unexpected) {
                    this.space.dispatchPrivateEvent({
                        spaceName: this.space.getSpaceName(),
                        receiverUserId: result.recorder.spaceUserId,
                        senderUserId: result.recorder.spaceUserId,
                        spaceEvent: {
                            event: {
                                $case: "recordingUnexpectedlyStoppedMessage",
                                recordingUnexpectedlyStoppedMessage: {},
                            },
                        },
                    });
                }

                if (!result.hasActiveSessions) {
                    this.scheduleTransitionAfterRecordingStops(result.recorder);
                }
                return;
            }
            case RecordingWebhookPhase.RECORDING_WEBHOOK_PHASE_UNSPECIFIED:
            case RecordingWebhookPhase.UNRECOGNIZED:
                return;
        }
    }

    private scheduleTransitionAfterRecordingStops(user: SpaceUser): void {
        const context: TransitionContext = {
            space: this.space,
            users: this.userRegistry.getUsers(),
            usersToNotify: this.userRegistry.getUsersToNotify(),
            playUri: user.playUri,
        };
        this.scheduleDelayedTransitionWithValidation(CommunicationType.WEBRTC, context);
    }

    private isRecordableState(
        state: ICommunicationState<ICommunicationStrategy>,
    ): state is IRecordableState<IRecordableStrategy> {
        return "handleStartRecording" in state && "handleStopRecording" in state && "handleLivekitWebhook" in state;
    }

    public destroy(): void {
        this.destroyed = true;
        if (this.deferredStart) clearTimeout(this.deferredStart.timer);
        this.deferredStart = undefined;
        if (this.automaticAudio) {
            this.automaticAudio.lifecycle.close().catch(() => console.error("automatic_audio_shutdown_failed"));
        }
        this._recordingManager.destroy();
    }
}

/**
 * Export configuration for backward compatibility.
 */
export const CommunicationConfig = {
    MAX_USERS_FOR_WEBRTC,
};
