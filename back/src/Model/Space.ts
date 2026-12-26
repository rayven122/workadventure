import { applyFieldMask } from "protobuf-fieldmask";
import { deepmergeInto } from "deepmerge-ts";
import * as Sentry from "@sentry/node";
import type {
    BackEventMessage,
    BackToPusherSpaceMessage,
    HandleLivekitWebhookRequest,
    PrivateEvent,
    PublicEvent,
    SpaceAnswerMessage,
    SpaceQueryMessage,
    SpaceUser,
} from "@workadventure/messages";
import {
    AddSpaceUserMessage,
    FilterType,
    RemoveSpaceUserMessage,
    UpdateSpaceMetadataMessage,
} from "@workadventure/messages";
import Debug from "debug";
import { asError } from "catch-unknown";
import { LIVEKIT_API_KEY, LIVEKIT_API_SECRET, LIVEKIT_HOST, PLAY_URL } from "../Enum/EnvironmentVariable";
import { clientEventsEmitter } from "../Services/ClientEventsEmitter";
import type { CustomJsonReplacerInterface } from "./CustomJsonReplacerInterface";
import type { SpacesWatcher } from "./SpacesWatcher";
import type { EventProcessor } from "./EventProcessor";
import { CommunicationManager } from "./CommunicationManager";
import type { ICommunicationManager } from "./Interfaces/ICommunicationManager";
import type { ICommunicationSpace } from "./Interfaces/ICommunicationSpace";
import type { ManagedRecordingState } from "./RecordingManager";
import { metadataProcessor } from "./MetadataProcessorInit";
import { DedicatedAudioRoomDriver } from "./DedicatedAudioRoomDriver";
import { automaticAudioFrontendUrl } from "./AutomaticAudioFrontendUrl";
import { createAutomaticAudioTransfer } from "./AutomaticAudioStorage";
import { createCloudflareTurn, type AutomaticTurnIssuer } from "./CloudflareTurn";
import { AutomaticAudioLifecycle, type AudioParticipant } from "./AutomaticAudioLifecycle";
import { AutomaticAudioJournal, type QuarantinedAudioProof, type RecordingSchedule } from "./AutomaticAudioJournal";
import type { FinalAudioArtifact } from "./AutomaticAudioArtifact";
import { RecordingMembershipHistory } from "./RecordingMembershipHistory";
import type { RecordingShadowCursor } from "./RecordingMembershipShadow";
import { RecordingShadowInterval } from "./RecordingShadowInterval";
import { JournaledAudioDriver } from "./JournaledAudioDriver";
import { automaticMediaTemplate, automaticVideoEnabled, LiveKitService } from "./Services/LivekitService";
import type { ProbeSubjects } from "./RecordingProbe";
import { ledgerFetch } from "./LedgerSenderToken";
import { RecordingSkipLog, type RecordingSkipReason, type RecordingTarget } from "./RecordingSkipLog";
import { LiveCaptionController } from "./LiveCaption/LiveCaptionController";
import { liveCaptionDependencies } from "./LiveCaption/LiveCaptionRuntime";

/** Setting codes (environment variable names or a short group name) that block automatic recording. */
/**
 * OPS-518: subjects the wa-oidc bridge issues to configured bots (`service:<clientId>`).
 * Only these exact subjects mark a non-person; any other `service:` subject stays unverified.
 */
export function knownBotSubjects(clientIds: string | undefined): ReadonlySet<string> {
    return new Set(
        (clientIds ?? "")
            .split(",")
            .map((id) => id.trim())
            .filter((id) => id.length > 0)
            .map((id) => `service:${id}`),
    );
}

export function automaticAudioMissingSettings(state: {
    scheduled: boolean;
    turnValid: boolean;
    journal: boolean;
    livekit: boolean;
    playUrl: boolean;
    frontendUrl: boolean;
    transfer: boolean;
    videoTemplate: boolean;
}): string[] {
    const missing: string[] = [];
    if (process.env.RAYVEN_AUTO_AUDIO_ONLY !== "true") missing.push("RAYVEN_AUTO_AUDIO_ONLY");
    if (process.env.RAYVEN_AUTO_AUDIO_DEDICATED_ROOM !== "true") missing.push("RAYVEN_AUTO_AUDIO_DEDICATED_ROOM");
    if (!state.scheduled && process.env.RAYVEN_AUTO_AUDIO_UNSCHEDULED_ENABLED !== "true")
        missing.push("RAYVEN_AUTO_AUDIO_UNSCHEDULED_ENABLED");
    if (!state.turnValid) missing.push("RAYVEN_AUTO_AUDIO_TURN");
    if (!state.journal) missing.push("journal");
    if (!state.livekit) missing.push("livekit");
    if (!state.playUrl) missing.push("PLAY_URL");
    if (!state.frontendUrl) missing.push("RAYVEN_AUTO_AUDIO_LIVEKIT_FRONTEND_URL");
    if (!state.transfer) missing.push("storage");
    if (!state.videoTemplate) missing.push("RAYVEN_AUTO_MEDIA_TEMPLATE_URL");
    return missing;
}

const debug = Debug("space");

type Filter = Exclude<FilterType, FilterType.UNRECOGNIZED>;

export class Space implements CustomJsonReplacerInterface, ICommunicationSpace {
    readonly name: string;
    private users: Map<SpacesWatcher, Map<string, SpaceUser>>;
    private metadata: Map<string, unknown>;
    private communicationManager: ICommunicationManager;
    private usersToNotify: Map<SpacesWatcher, Map<string, SpaceUser>>;
    // Server-only identity; never included in participant broadcasts.
    private readonly authenticatedSubjects = new Map<string, string>();
    private readonly authenticatedEmails = new Map<string, string>();
    // OPS-518: present participants whose server-issued subject is a configured bot's.
    private readonly knownBotParticipants = new Set<string>();
    private readonly knownBotSubjects = knownBotSubjects(process.env.RAYVEN_RECORDING_KNOWN_BOT_SERVICE_CLIENT_IDS);
    // Boolean provenance only, for anonymous aggregate diagnostics. Never log claim values.
    private readonly recordingIdentitySignals = new Map<
        string,
        { subjectPresent: boolean; subjectUserPrefixed: boolean; emailPresent: boolean }
    >();
    // This is only a local race detector, not a durable membership proof.
    private audioMembershipRevision = 0;
    private audioWatcherRevision = 0;
    /** OPS-547: watchers (pusher connections) added so far; any addition during a recording is unproven. */
    private audioWatcherAdditions = 0;
    /** OPS-547: producers of the current recording's start boundary and how each of them ended. */
    private shadowInterval: RecordingShadowInterval<SpacesWatcher> | undefined;
    /** Candidate participant history of the current recording (diagnostic, never an ACL). */
    private shadowHistory: RecordingMembershipHistory | undefined;
    // Number of users publishing at least one stream (camera, screen or microphone)
    private _nbPublishers = 0;
    // Number of users (number of users in this space)
    private _nbUsers = 0;
    // If there is at least one publishers, nbWatchers = nbUsers. Otherwise nbWatchers = 0
    private _nbWatchers = 0;
    /** OPS-479: live captions for this conversation; independent of recording, nothing stored. */
    private readonly liveCaptions: LiveCaptionController;
    /**
     * OPS-479: caption version each connection declared when it joined. Kept apart from the
     * user record so a later client update cannot change it; recording never reads it.
     */
    private readonly liveCaptionVersions = new Map<string, number>();

    constructor(
        name: string,
        private _filterType: Filter,
        private eventProcessor: EventProcessor,
        private _propertiesToSync: string[],
        public readonly world: string,
        private _spaceUpdatedSubject = clientEventsEmitter.spaceUpdatedSubject,
        /** True only for a member the back itself proves to be in this bubble or meeting-room area. */
        private readonly isVerifiedMember: (uuid: string) => boolean = () => false,
        /** Re-evaluated from server-held room/group state before constructing automatic audio. */
        recordingTarget: () => RecordingTarget | undefined = () => undefined,
        isScheduledRecording = false,
        resolveRecordingSchedule?: () => Promise<RecordingSchedule | undefined>,
        mapUnavailable = false,
        probe: () => ProbeSubjects | false | undefined = () => undefined,
        /** OPS-485: false for a user the back must keep out of this space (restricted-area boundary). */
        private readonly admitUser: (spaceUser: SpaceUser) => boolean = () => true,
    ) {
        this.name = name;
        this.users = new Map<SpacesWatcher, Map<SpaceUser["spaceUserId"], SpaceUser>>();
        //equivalent of watchers in the pusher
        this.usersToNotify = new Map<SpacesWatcher, Map<SpaceUser["spaceUserId"], SpaceUser>>();
        this.metadata = new Map<string, unknown>();
        const journalUrl = process.env.RAYVEN_AUTO_AUDIO_JOURNAL_URL;
        const journalKey = process.env.RAYVEN_AUTO_AUDIO_JOURNAL_KEY;
        const journalClientId = process.env.MEETINGS_CF_ACCESS_CLIENT_ID;
        const journalClientSecret = process.env.MEETINGS_CF_ACCESS_CLIENT_SECRET;
        const frontendUrl = automaticAudioFrontendUrl(process.env.RAYVEN_AUTO_AUDIO_LIVEKIT_FRONTEND_URL);
        const transfer = createAutomaticAudioTransfer(process.env);
        // OPS-294: optional relay for participants outside the office network. A half-set key disables recording.
        let turn: AutomaticTurnIssuer | undefined;
        let turnValid = true;
        try {
            turn = createCloudflareTurn(process.env);
        } catch {
            turnValid = false;
            console.error("automatic_turn_misconfigured");
        }
        const automaticEnabled = process.env.RAYVEN_AUTO_AUDIO_ENABLED === "true";
        // OPS-275: unscheduled recording is opt-in and always stays admin-only in the ledger.
        const missingSettings = automaticAudioMissingSettings({
            scheduled: isScheduledRecording,
            turnValid,
            journal: Boolean(journalUrl && journalKey && journalClientId && journalClientSecret),
            livekit: Boolean(LIVEKIT_HOST && LIVEKIT_API_KEY && LIVEKIT_API_SECRET),
            playUrl: Boolean(PLAY_URL),
            frontendUrl: Boolean(frontendUrl),
            transfer: Boolean(transfer),
            // OPS-275: a video recording needs the Egress pages for the camera and screen composites.
            videoTemplate: !automaticVideoEnabled() || Boolean(automaticMediaTemplate("camera")),
        });
        const initialRecordingTarget = recordingTarget();
        const enabled = automaticEnabled && missingSettings.length === 0;
        const skipLog = new RecordingSkipLog(name, initialRecordingTarget ?? "none");
        if (automaticEnabled) {
            // Codes only: never a name, address, meeting title or room URL.
            if (initialRecordingTarget === undefined) skipLog.report(mapUnavailable ? "map_unavailable" : "not_target");
            else if (missingSettings.length > 0) skipLog.report("config_missing", missingSettings);
        }
        // OPS-316: a bubble that will not be recorded leaves one reason code (no names or addresses).
        if (initialRecordingTarget === "bubble" && !enabled && automaticEnabled) {
            console.error("automatic_audio_bubble_disabled");
        }
        this.communicationManager = new CommunicationManager(
            this,
            enabled
                ? {
                      automaticAudioFactory: () => {
                          if (recordingTarget() === undefined) return undefined;
                          const host = LIVEKIT_HOST ?? "";
                          const livekit = new LiveKitService(
                              host,
                              LIVEKIT_API_KEY ?? "",
                              LIVEKIT_API_SECRET ?? "",
                              frontendUrl ?? "",
                              PLAY_URL,
                          );
                          const authenticatedSubject = (spaceUserId: string) => {
                              const user = this.getUser(spaceUserId);
                              if (!user || !this.isVerifiedMember(user.uuid)) return undefined;
                              const subject = this.getAuthenticatedSubject(spaceUserId);
                              const allowed = probe();
                              if (allowed === false || (allowed && (!subject || !allowed.includes(subject))))
                                  return undefined;
                              if (!allowed && subject?.startsWith("user:probe:")) return undefined;
                              return subject;
                          };
                          const driver = new DedicatedAudioRoomDriver(
                              this,
                              livekit,
                              (id, subject) => (authenticatedSubject(id) === subject ? this.getUser(id) : undefined),
                              undefined,
                              transfer,
                              turn,
                          );
                          let journaledDriver: JournaledAudioDriver | undefined;
                          return {
                              authenticatedSubject,
                              reportSkip: (reason: RecordingSkipReason) => skipLog.report(reason),
                              isKnownBot: (spaceUserId: string) => this.isKnownBotParticipant(spaceUserId),
                              observeMembershipState: (spaceUserIds: readonly string[]) => {
                                  const state = spaceUserIds.reduce(
                                      (counts, spaceUserId) => {
                                          const user = this.getUser(spaceUserId);
                                          const signal = this.recordingIdentitySignals.get(spaceUserId);
                                          if (user?.isLogged) counts.logged++;
                                          if (user && this.isVerifiedMember(user.uuid)) counts.verified++;
                                          if (signal?.subjectPresent) counts.subjectPresent++;
                                          if (signal?.subjectUserPrefixed) counts.subjectUserPrefixed++;
                                          if (signal?.emailPresent) counts.emailPresent++;
                                          return counts;
                                      },
                                      {
                                          members: spaceUserIds.length,
                                          logged: 0,
                                          verified: 0,
                                          subjectPresent: 0,
                                          subjectUserPrefixed: 0,
                                          emailPresent: 0,
                                      },
                                  );
                                  skipLog.reportMembershipState(state);
                              },
                              observeMembers:
                                  process.env.RAYVEN_RECORDING_EVIDENCE_SHADOW === "true"
                                      ? (members) => {
                                            const observedAt = Math.floor(Date.now() / 1000);
                                            try {
                                                this.observeShadowMembers(members, observedAt);
                                            } catch (error) {
                                                journaledDriver?.invalidateEvidence();
                                                throw error;
                                            } finally {
                                                journaledDriver?.observeMembers(members, observedAt);
                                            }
                                        }
                                      : undefined,
                              authenticatedEmail: (id: string) =>
                                  this.getUser(id) ? this.authenticatedEmails.get(id) : undefined,
                              lifecycle: new AutomaticAudioLifecycle(
                                  (journaledDriver = new JournaledAudioDriver(
                                      driver,
                                      () =>
                                          new AutomaticAudioJournal(
                                              journalUrl ?? "",
                                              journalKey ?? "",
                                              this.name,
                                              ledgerFetch,
                                              undefined,
                                              {
                                                  clientId: journalClientId ?? "",
                                                  clientSecret: journalClientSecret ?? "",
                                              },
                                              probe(),
                                          ),
                                      () => driver.getEgressId(),
                                      () => this.audioMembershipRevision,
                                      () => driver.getTransferred(),
                                      process.env.RAYVEN_RECORDING_EVIDENCE_SHADOW === "true"
                                          ? () => this.proveShadowEnd(driver.getFinalArtifact())
                                          : undefined,
                                      process.env.RAYVEN_RECORDING_EVIDENCE_SHADOW === "true"
                                          ? (participants) => this.beginShadowEvidence(participants)
                                          : undefined,
                                      process.env.RAYVEN_RECORDING_EVIDENCE_SHADOW === "true" &&
                                          process.env.RAYVEN_AUTO_AUDIO_HISTORY_DURING_STOP === "true",
                                      process.env.RAYVEN_RECORDING_EVIDENCE_SHADOW === "true" &&
                                          process.env.RAYVEN_AUTO_AUDIO_HISTORY_DURING_STOP === "true" &&
                                          process.env.RAYVEN_AUTO_AUDIO_RECEIPT_ENABLED === "true",
                                      process.env.RAYVEN_AUTO_AUDIO_RELEASE_ENABLED === "true",
                                      {
                                          getTransferredVideo: () => driver.getTransferredVideo(),
                                          getTransferredScreen: () => driver.getTransferredScreen(),
                                          getMissingSubjects: () => driver.getMissingSubjects(),
                                          // OPS-434: a probe recording is never bound to a meeting reservation.
                                          resolveSchedule: async () =>
                                              probe() === undefined ? resolveRecordingSchedule?.() : undefined,
                                          allowStage: process.env.RAYVEN_AUTO_AUDIO_RECEIPT_ENABLED === "true",
                                          onEgressStopped: () => this.markShadowEgressStopped(),
                                      },
                                  )),
                              ),
                          };
                      },
                  }
                : {},
        );
        this.liveCaptions = new LiveCaptionController(
            {
                target: () => recordingTarget(),
                // OPS-485: only members the area boundary admits right now send, receive or count for captions.
                verifiedMembers: () =>
                    this.getAllUsers()
                        .filter((user) => this.isVerifiedMember(user.uuid) && this.admitUser(user))
                        .map((user) => user.spaceUserId),
                participants: () =>
                    this.getAllUsers()
                        .filter((user) => this.admitUser(user))
                        .map((user) => ({
                            spaceUserId: user.spaceUserId,
                            liveCaptionVersion: this.liveCaptionVersions.get(user.spaceUserId) ?? 0,
                        })),
                send: (receiverUserId, event) =>
                    this.dispatchPrivateEvent({
                        spaceName: this.name,
                        receiverUserId,
                        // Server-issued: the receiver is also the sender, like recording invitations.
                        senderUserId: receiverUserId,
                        spaceEvent: { event },
                    }),
            },
            liveCaptionDependencies(),
        );
        debug(`${name} => created`);
    }

    public addUser(sourceWatcher: SpacesWatcher, spaceUser: SpaceUser): void {
        if (!this.admitUser(spaceUser)) {
            console.info("area_boundary_space_denied");
            throw new Error("Space admission denied by the area boundary");
        }
        this.audioMembershipRevision++;
        this.assertAdmissionAllowed();
        // OPS-485: whoever got in while the boundary could not judge them (room not loaded yet) is re-checked.
        this.revokeUnadmittedUsers();
        try {
            const usersList = this.usersList(sourceWatcher);
            usersList.set(spaceUser.spaceUserId, spaceUser);
            this.liveCaptionVersions.set(spaceUser.spaceUserId, spaceUser.liveCaptionVersion ?? 0);
            this._nbUsers++;
            if (this.isPublishing(spaceUser)) {
                this._nbPublishers++;
            }
            if (this._nbPublishers > 0) {
                this._nbWatchers = this._nbUsers;
            }
            this._spaceUpdatedSubject.next(this);
            // OPS-479: every participant counts for captions, filtered or not (an older tab stops them).
            this.liveCaptions.onMemberAdded(spaceUser.spaceUserId);

            if (!this.filterOneUser(spaceUser)) {
                return;
            }

            this.notifyWatchers({
                message: {
                    $case: "addSpaceUserMessage",
                    addSpaceUserMessage: AddSpaceUserMessage.fromPartial({
                        spaceName: this.name,
                        user: spaceUser,
                    }),
                },
            });

            this.communicationManager.handleUserAdded(spaceUser).catch((e) => {
                Sentry.captureException(e);
                console.error(e);
            });
            debug(`${this.name} : user => added ${spaceUser.spaceUserId}`);
        } catch (e) {
            console.error("Error while adding user", e);
            Sentry.captureException(e);
            debug("Error while adding user", e);
            // If we have an error, it means that the user list is not initialized
            // So we need to remove user from the source watcher
            this.removeUser(sourceWatcher, spaceUser.spaceUserId);
            throw e;
        }
    }

    public updateUser(sourceWatcher: SpacesWatcher, spaceUser: SpaceUser, updateMask: string[]) {
        // OPS-490: the revision guards who is in the recording and as whom. A state-only update
        // (microphone, camera, availability...) changes neither, so it must not abort a start.
        // Identity changes and filter entries/exits still count; removal paths count on their own.
        const identityChanged = updateMask.includes("uuid") || updateMask.includes("isLogged");
        if (identityChanged) this.audioMembershipRevision++;
        if (identityChanged) {
            this.forgetAuthenticatedIdentity(spaceUser.spaceUserId);
            this.communicationManager.handleAutomaticIdentityChanged?.();
        }
        // A change can turn a previously filtered user into a media publisher.
        this.assertAdmissionAllowed();
        try {
            const usersList = this.usersList(sourceWatcher);
            const user = usersList.get(spaceUser.spaceUserId);
            if (!user) {
                console.error("User not found in this space", spaceUser);
                return;
            }

            if (this.isPublishing(user)) {
                this._nbPublishers--;
            }

            const oldFilter = this.filterOneUser(user);

            const updateValues = applyFieldMask(spaceUser, updateMask);
            deepmergeInto(user, updateValues);

            const newFilter = this.filterOneUser(user);
            if (!identityChanged && oldFilter !== newFilter) this.audioMembershipRevision++;

            usersList.set(spaceUser.spaceUserId, user);

            if (this.isPublishing(user)) {
                this._nbPublishers++;
            }
            if (this._nbPublishers > 0) {
                this._nbWatchers = this._nbUsers;
            } else {
                this._nbWatchers = 0;
            }
            this._spaceUpdatedSubject.next(this);

            if (!oldFilter && newFilter) {
                debug(`${this.name} : user updated => added ${user.spaceUserId} updateMask : ${updateMask.join(", ")}`);
                this.notifyWatchers({
                    message: {
                        $case: "addSpaceUserMessage",
                        addSpaceUserMessage: AddSpaceUserMessage.fromPartial({
                            spaceName: this.name,
                            user,
                        }),
                    },
                });

                this.communicationManager.handleUserAdded(user).catch((e) => {
                    Sentry.captureException(e);
                    console.error(e);
                });
            } else if (oldFilter && !newFilter) {
                debug(
                    `${this.name} : user updated => removed ${user.spaceUserId} updateMask : ${updateMask.join(", ")}`,
                );

                this.communicationManager.handleUserDeleted(user).catch((error) => {
                    console.error("Error while deleting user", error);
                    Sentry.captureException(error);
                });

                this.notifyWatchers({
                    message: {
                        $case: "removeSpaceUserMessage",
                        removeSpaceUserMessage: RemoveSpaceUserMessage.fromPartial({
                            spaceName: this.name,
                            spaceUserId: user.spaceUserId,
                        }),
                    },
                });
            } else if (oldFilter !== false && newFilter !== false) {
                debug(
                    `${this.name} : user updated => updated ${user.spaceUserId} updateMask : ${updateMask.join(
                        ", ",
                    )} in space ${this.name}`,
                );
                this.notifyWatchers({
                    message: {
                        $case: "updateSpaceUserMessage",
                        updateSpaceUserMessage: {
                            spaceName: this.name,
                            user: spaceUser,
                            updateMask,
                        },
                    },
                });

                this.communicationManager.handleUserUpdated(user).catch((e) => {
                    Sentry.captureException(e);
                    console.error(e);
                });
            }
        } catch (e) {
            console.error("Error while updating user", e);
            Sentry.captureException(e);
            debug("Error while updating user", e);
            // If we have an error, it means that the user list is not initialized
            // So we need to remove user from the source watcher
            this.removeUser(sourceWatcher, spaceUser.spaceUserId);
        }
    }

    /** Called when a pusher observes this space again; target proof remains server-side. */
    public refreshAutomaticRecordingTarget(): void {
        this.communicationManager.handleAutomaticTargetChanged?.();
    }

    public removeUser(sourceWatcher: SpacesWatcher, spaceUserId: string): void {
        this.audioMembershipRevision++;
        // Drop on any removal; ambiguous/reconnected membership must re-authenticate.
        this.forgetAuthenticatedIdentity(spaceUserId);
        let user: SpaceUser | undefined;
        try {
            const usersList = this.usersList(sourceWatcher);
            user = usersList.get(spaceUserId);

            if (!user) {
                console.error("User not found in this space", spaceUserId);
                return;
            }

            const usersToNotifyList = this.usersListToNotify(sourceWatcher);
            usersToNotifyList.delete(spaceUserId);

            usersList.delete(spaceUserId);

            if (this.isPublishing(user)) {
                this._nbPublishers--;
            }
            this._nbUsers--;
            if (this._nbPublishers > 0) {
                this._nbWatchers = this._nbUsers;
            } else {
                this._nbWatchers = 0;
            }
            this._spaceUpdatedSubject.next(this);
            debug(`${this.name} : user => removed ${spaceUserId}`);
        } catch (e) {
            console.error("Error while removing user", e);
            Sentry.captureException(e);
            debug("Error while removing user", e);
        } finally {
            if (user && this.filterOneUser(user)) {
                this.communicationManager.handleUserDeleted(user).catch((error) => {
                    console.error("Error while deleting user", error);
                    Sentry.captureException(error);
                });

                this.notifyWatchers({
                    message: {
                        $case: "removeSpaceUserMessage",
                        removeSpaceUserMessage: RemoveSpaceUserMessage.fromPartial({
                            spaceName: this.name,
                            spaceUserId: spaceUserId,
                        }),
                    },
                });
            }

            if (user) {
                if (!this.isUserStillPresentInSpace(user.spaceUserId))
                    this.liveCaptionVersions.delete(user.spaceUserId);
                this.liveCaptions.onMemberRemoved(user.spaceUserId);
                this.liveCaptions.onMemberLeft();
                this.stopRecordingIfUserCompletelyLeftSpace(user.spaceUserId).catch((error) => {
                    console.error("Error while stopping recording after user removal", error);
                    Sentry.captureException(error);
                });
            }
        }
    }

    public async updateMetadata(metadata: { [key: string]: unknown }, senderId: string) {
        const processedMetadata: { [key: string]: unknown } = {};
        const promises: Promise<void>[] = [];

        for (const key in metadata) {
            promises.push(
                metadataProcessor.processMetadata(key, metadata[key], senderId, this).then((processedValue) => {
                    if (processedValue !== undefined) {
                        processedMetadata[key] = processedValue;
                    }
                }),
            );
        }

        await Promise.allSettled(promises);

        this.publishMetadata(processedMetadata);
    }

    private filterOneUser(user: SpaceUser): boolean {
        switch (this._filterType) {
            case FilterType.ALL_USERS: {
                return true;
            }
            case FilterType.LIVE_STREAMING_USERS: {
                return user.megaphoneState;
            }
            case FilterType.LIVE_STREAMING_USERS_WITH_FEEDBACK: {
                return user.megaphoneState || user.attendeesState;
            }
            default: {
                const _exhaustiveCheck: never = this._filterType;
            }
        }
        return false;
    }

    /** Start of a recording: the start boundary, then the history from its participants. */
    private async beginShadowEvidence(participants: readonly AudioParticipant[]): Promise<void> {
        this.shadowHistory = undefined;
        await this.beginShadowInterval();
        this.shadowHistory = new RecordingMembershipHistory(Math.floor(Date.now() / 1000), participants);
    }

    /** Every membership change, also while stopping, until the Egress stop is confirmed. Throws when unproven. */
    private observeShadowMembers(members: readonly AudioParticipant[], observedAt: number): void {
        this.shadowHistory?.observe(observedAt, members);
    }

    /**
     * End of a recording, after the confirmed stop: the producers' continuity, then the history
     * clamped to the exact file (it still rejects a change observed after the file's end).
     */
    private async proveShadowEnd(artifact: FinalAudioArtifact | undefined): Promise<QuarantinedAudioProof> {
        const history = this.shadowHistory;
        if (!history) throw new Error("membership_shadow_interval_unproven");
        await this.proveShadowInterval();
        if (!artifact) throw new Error("membership_shadow_artifact_missing");
        const intervals = history.finish(artifact.startedAt, artifact.endedAt);
        return {
            startedAt: artifact.startedAt,
            endedAt: artifact.endedAt,
            participants: intervals.map(({ subject, joinedAt, leftAt }) => ({
                subject,
                joinedAt,
                leftAt,
                authenticated: true as const,
            })),
        };
    }

    /**
     * Start boundary: every current watcher answers a barrier and nothing changed meanwhile.
     * OPS-547: those watchers are the producers the end boundary must account for.
     */
    private async beginShadowInterval(): Promise<void> {
        this.shadowInterval = undefined;
        const revision = this.audioMembershipRevision;
        const watcherRevision = this.audioWatcherRevision;
        const additions = this.audioWatcherAdditions;
        const watchers = [...this.users.keys()];
        if (watchers.length === 0) throw new Error("membership_shadow_sources_missing");
        const cursors = await Promise.all(watchers.map((watcher) => watcher.requestShadowBarrier(this.name)));
        if (
            revision !== this.audioMembershipRevision ||
            watcherRevision !== this.audioWatcherRevision ||
            watchers.length !== this.users.size ||
            watchers.some((watcher) => !this.users.has(watcher))
        )
            throw new Error("membership_shadow_topology_changed");
        const start = new Map<SpacesWatcher, RecordingShadowCursor>();
        watchers.forEach((watcher, index) => {
            const cursor = cursors[index];
            if (!cursor) throw new Error("membership_shadow_topology_changed");
            start.set(watcher, cursor);
        });
        this.shadowInterval = new RecordingShadowInterval(start, additions);
    }

    /**
     * OPS-547: called once the Egress stop is confirmed. Producers added later do not concern the
     * recording, and later changes are outside the file: the history stops here, like the journal.
     */
    private markShadowEgressStopped(): void {
        this.shadowInterval?.stopped(this.audioWatcherAdditions);
        this.shadowHistory?.seal();
    }

    /**
     * OPS-547 end boundary, taken after the confirmed Egress stop: every start producer still
     * connected answers a barrier now; one that left did so with an in-order leave (its final
     * cursor), which also holds when the space itself was destroyed meanwhile.
     */
    private async proveShadowInterval(): Promise<void> {
        const interval = this.shadowInterval;
        if (!interval) throw new Error("membership_shadow_interval_unproven");
        const live = interval.pending();
        const settled = await Promise.allSettled(
            live.map((watcher) =>
                this.users.has(watcher)
                    ? watcher.requestShadowBarrier(this.name)
                    : Promise.reject(new Error("membership_shadow_source_left")),
            ),
        );
        const answers = new Map<SpacesWatcher, RecordingShadowCursor>();
        settled.forEach((result, index) => {
            const watcher = live[index];
            if (watcher && result.status === "fulfilled") answers.set(watcher, result.value);
        });
        interval.prove(answers);
    }

    public addWatcher(watcher: SpacesWatcher) {
        this.audioMembershipRevision++;
        this.audioWatcherRevision++;
        this.audioWatcherAdditions++;
        this.users.set(watcher, new Map<string, SpaceUser>());
        this.usersToNotify.set(watcher, new Map<string, SpaceUser>());
        debug(`Space ${this.name} => watcher added ${watcher.id}`);

        const allSpaceUsers: SpaceUser[] = [];
        for (const spaceUsers of this.users.values()) {
            const filteredSpaceUsers = Array.from(spaceUsers.values()).filter((user) => this.filterOneUser(user));
            allSpaceUsers.push(...filteredSpaceUsers);
        }

        const metadata: { [key: string]: unknown } = {};

        for (const key of this.metadata.keys()) {
            metadata[key] = this.metadata.get(key);
        }

        watcher.write({
            message: {
                $case: "initSpaceUsersMessage",
                initSpaceUsersMessage: {
                    spaceName: this.name,
                    users: allSpaceUsers,
                    metadata: JSON.stringify(metadata),
                },
            },
        });
    }

    /** finalShadowCursor: OPS-547, present only when the watcher left with an in-order leave. */
    public removeWatcher(watcher: SpacesWatcher, finalShadowCursor?: RecordingShadowCursor) {
        this.audioMembershipRevision++;
        this.audioWatcherRevision++;
        this.shadowInterval?.depart(watcher, finalShadowCursor);
        const spaceUsers = this.users.get(watcher);
        const spaceUsersToNotify = this.usersToNotify.get(watcher);

        for (const userId of spaceUsers?.keys() ?? []) this.forgetAuthenticatedIdentity(userId);

        this.users.delete(watcher);
        this.usersToNotify.delete(watcher);

        const impactedUserIds = new Set<string>([
            ...(spaceUsers ? Array.from(spaceUsers.keys()) : []),
            ...(spaceUsersToNotify ? Array.from(spaceUsersToNotify.keys()) : []),
        ]);

        if (spaceUsers) {
            for (const spaceUser of spaceUsers.values()) {
                this.communicationManager.handleUserDeleted(spaceUser).catch((e) => {
                    Sentry.captureException(e);
                    console.error(e);
                });
            }
        }

        if (spaceUsersToNotify) {
            for (const spaceUser of spaceUsersToNotify.values()) {
                this.communicationManager.handleUserToNotifyDeleted(spaceUser).catch((e) => {
                    Sentry.captureException(e);
                    console.error(e);
                });
            }
        }

        for (const spaceUserId of impactedUserIds) {
            this.stopRecordingIfUserCompletelyLeftSpace(spaceUserId).catch((error) => {
                console.error("Error while stopping recording after watcher removal", error);
                Sentry.captureException(error);
            });
        }

        // In case was not empty when it was removed, we need to notify the other watchers
        for (const spaceUser of spaceUsers?.values() || []) {
            if (this.filterOneUser(spaceUser)) {
                debug(
                    `${this.name} => removing space user ${spaceUser.spaceUserId} from watcher ${watcher.id} before removing watcher`,
                );
                this.notifyWatchers({
                    message: {
                        $case: "removeSpaceUserMessage",
                        removeSpaceUserMessage: RemoveSpaceUserMessage.fromPartial({
                            spaceName: this.name,
                            spaceUserId: spaceUser.spaceUserId,
                        }),
                    },
                });
            }
        }

        debug(`${this.name} => watcher removed ${watcher.id}`);
    }

    /**
     * OPS-485: drop every participant the area boundary no longer admits, for instance when a bubble moved into
     * a restricted zone or the room of a meeting-room area was loaded after someone joined. Returns how many.
     */
    public revokeUnadmittedUsers(): number {
        const revokedIds = new Set<string>();
        // Cut the media first, while the user is still a member: the remaining peers are told who to drop by a
        // private event whose sender must still be found in this space.
        for (const users of [...this.users.values(), ...this.usersToNotify.values()]) {
            for (const user of users.values()) {
                if (revokedIds.has(user.spaceUserId) || this.admitUser(user)) continue;
                revokedIds.add(user.spaceUserId);
                this.communicationManager.handleUserRevoked?.(user);
            }
        }
        // Then clear the notification registry (removeUser alone would not) and the membership.
        for (const [watcher, users] of this.usersToNotify) {
            for (const user of [...users.values()]) {
                if (revokedIds.has(user.spaceUserId)) this.deleteUserToNotify(watcher, user);
            }
        }
        for (const [watcher, users] of this.users) {
            for (const user of [...users.values()]) {
                if (!revokedIds.has(user.spaceUserId)) continue;
                this.removeUser(watcher, user.spaceUserId);
            }
        }
        const revoked = revokedIds.size;
        if (revoked > 0) console.info(`area_boundary_space_revoked count=${revoked}`);
        return revoked;
    }

    public addUserToNotify(sourceWatcher: SpacesWatcher, spaceUser: SpaceUser) {
        if (!this.admitUser(spaceUser)) {
            console.info("area_boundary_space_denied");
            return;
        }
        const usersList = this.usersListToNotify(sourceWatcher);
        usersList.set(spaceUser.spaceUserId, spaceUser);

        this.communicationManager.handleUserToNotifyAdded(spaceUser).catch((e) => {
            Sentry.captureException(e);
            console.error(e);
        });
        debug(`${this.name} : user to notify => added ${spaceUser.spaceUserId}`);
    }

    public deleteUserToNotify(sourceWatcher: SpacesWatcher, spaceUser: SpaceUser) {
        const usersList = this.usersListToNotify(sourceWatcher);
        usersList.delete(spaceUser.spaceUserId);
        this.communicationManager.handleUserToNotifyDeleted(spaceUser).catch((e) => {
            Sentry.captureException(e);
            console.error(e);
        });
        this.stopRecordingIfUserCompletelyLeftSpace(spaceUser.spaceUserId).catch((error) => {
            console.error("Error while stopping recording after userToNotify removal", error);
            Sentry.captureException(error);
        });
        debug(`${this.name} : user to notify => deleted ${spaceUser.spaceUserId}`);
    }

    public removeUserFromNotify(watcher: SpacesWatcher, spaceUser: SpaceUser) {
        this.usersToNotify.delete(watcher);
    }
    /**
     * Notify all watchers expect the one that sent the message
     */
    private notifyWatchers(message: BackToPusherSpaceMessage) {
        for (const watcher_ of this.users.keys()) {
            watcher_.write(message);
        }
    }

    public canBeDeleted(): boolean {
        debug(`${this.name} : canBeDeleted => size ${this.users.size}`);
        return this.users.size === 0;
    }

    private usersList(watcher: SpacesWatcher): Map<string, SpaceUser> {
        const usersList = this.users.get(watcher);
        if (!usersList) {
            throw new Error("No users list associated to the watcher :" + this.name);
        }
        return usersList;
    }

    private usersListToNotify(watcher: SpacesWatcher): Map<string, SpaceUser> {
        const usersList = this.usersToNotify.get(watcher);
        if (!usersList) {
            throw new Error("No users list associated to the watcher :" + this.name);
        }
        return usersList;
    }

    public customJsonReplacer(key: unknown, value: unknown): string | undefined {
        // TODO : Better way to display date in the /dump
        if (key === "name") {
            return this.name;
        } else if (key === "users") {
            return `Users : ${this.users.size}`;
        }
        return undefined;
    }

    public async dispatchPublicEvent(publicEvent: PublicEvent) {
        if (!publicEvent.spaceEvent?.event) {
            // If there is no event, just forward the public event as-is
            this.notifyWatchers({
                message: {
                    $case: "publicEvent",
                    publicEvent,
                },
            });
            return;
        }

        // Process the event
        const processedEvent = await this.eventProcessor.processPublicEvent(
            publicEvent.spaceEvent.event,
            publicEvent.senderUserId,
            this,
        );

        // Create new public event with processed event
        const processedPublicEvent: PublicEvent = {
            ...publicEvent,
            spaceEvent: {
                event: processedEvent,
            },
        };
        this.notifyWatchers({
            message: {
                $case: "publicEvent",
                publicEvent: processedPublicEvent,
            },
        });
    }

    /**
     * @param serverRevocation OPS-485: set only by the server when it cuts a revoked user's media. The revoked user
     * may be watch-only (in usersToNotify), so they are also looked up there; a client can never set this.
     */
    public dispatchPrivateEvent(privateEvent: PrivateEvent, serverRevocation = false) {
        const sender =
            this.getAllUsers().find((user) => user.spaceUserId === privateEvent.senderUserId) ??
            (serverRevocation
                ? this.getUsersToNotify().find((user) => user.spaceUserId === privateEvent.senderUserId)
                : undefined);
        if (!sender) {
            // If the sender is the receiver, it means the message is sent from the server itself.
            // This is a special case, where (if the receiver is gone), we don't want to throw an error.
            if (privateEvent.senderUserId === privateEvent.receiverUserId) {
                return;
            }
            throw new Error(`Sender ${privateEvent.senderUserId} not found in space ${this.name}`);
        }

        // Let's notify the watcher that contains the user
        if (!privateEvent.spaceEvent?.event) {
            // If there is no event, just forward the private event as-is
            for (const [watcher, users] of this.users.entries()) {
                if (users.has(privateEvent.receiverUserId)) {
                    watcher.write({
                        message: {
                            $case: "privateEvent",
                            privateEvent: {
                                spaceName: privateEvent.spaceName,
                                receiverUserId: privateEvent.receiverUserId,
                                spaceEvent: privateEvent.spaceEvent,
                                sender,
                            },
                        },
                    });
                }
            }
            return;
        }

        // Process the event
        const processedEvent = this.eventProcessor.processPrivateEvent(
            privateEvent.spaceEvent.event,
            privateEvent.senderUserId,
            privateEvent.receiverUserId,
        );

        // Create new private event with processed event
        const processedPrivateEvent: PrivateEvent = {
            ...privateEvent,
            spaceEvent: {
                event: processedEvent,
            },
        };

        // Send to target user
        for (const [watcher, users] of this.users.entries()) {
            if (users.has(privateEvent.receiverUserId)) {
                watcher.write({
                    message: {
                        $case: "privateEvent",
                        privateEvent: {
                            ...processedPrivateEvent,
                            sender,
                        },
                    },
                });
            }
        }
    }

    public handleBackEvent(backEvent: BackEventMessage) {
        const event = backEvent.backEvent?.event;
        if (!event) {
            throw new Error("Back event has no event");
        }

        switch (event.$case) {
            case "meetingConnectionRestartMessage": {
                this.communicationManager.handleMeetingConnectionRestartMessage(
                    event.meetingConnectionRestartMessage,
                    backEvent.senderUserId,
                );
                break;
            }
            case "liveCaptionStart": {
                this.liveCaptions.handleStart(backEvent.senderUserId);
                break;
            }
            case "liveCaptionStop": {
                this.liveCaptions.handleStop(backEvent.senderUserId, event.liveCaptionStop.captionSessionId);
                break;
            }
            case "liveCaptionJoin": {
                this.liveCaptions.handleJoin(
                    backEvent.senderUserId,
                    event.liveCaptionJoin.captionSessionId,
                    event.liveCaptionJoin.joined,
                );
                break;
            }
            case "liveCaptionAudio": {
                this.liveCaptions.handleAudio(backEvent.senderUserId, event.liveCaptionAudio);
                break;
            }
            default: {
                const _exhaustiveCheck: never = event;
            }
        }
    }

    public syncUsersFromPusher(watcher: SpacesWatcher, users: SpaceUser[]) {
        this.audioMembershipRevision++;
        this.assertAdmissionAllowed();
        // A resync has no authenticated subjects. Never reuse prior identities.
        for (const userId of this.users.get(watcher)?.keys() ?? []) this.forgetAuthenticatedIdentity(userId);
        for (const user of users) this.forgetAuthenticatedIdentity(user.spaceUserId);
        this.communicationManager.handleAutomaticIdentityChanged?.();
        for (const userId of this.users.get(watcher)?.keys() ?? []) this.liveCaptionVersions.delete(userId);
        // OPS-485: a resync must not readmit a user the boundary keeps out, nor record their caption version.
        const admitted = users.filter((user) => this.admitUser(user));
        this.users.set(watcher, new Map<string, SpaceUser>(admitted.map((user) => [user.spaceUserId, user])));
        for (const user of admitted) this.liveCaptionVersions.set(user.spaceUserId, user.liveCaptionVersion ?? 0);
        this.liveCaptions.onMembershipReset();
    }

    private assertAdmissionAllowed(): void {
        // The entry path is still synchronous; reject before publishing user state.
        // No recording may be started until the full consent gate is connected.
        if (process.env.RAYVEN_RECORDING_CONSENT_REQUIRED === "true" && this.getRecordingState().isRecording) {
            throw new Error("Space admission blocked while recording is active");
        }
    }

    public async handleQuery(
        watcher: SpacesWatcher,
        spaceQueryMessage: SpaceQueryMessage,
    ): Promise<Pick<SpaceAnswerMessage, "answer">> {
        try {
            if (!spaceQueryMessage.query) {
                throw new Error("SpaceQueryMessage has no query");
            }

            const queryCase = spaceQueryMessage.query.$case;

            switch (queryCase) {
                case "addSpaceUserQuery": {
                    if (!spaceQueryMessage.query.addSpaceUserQuery.user) {
                        throw new Error("SpaceQueryMessage has no user");
                    }

                    if (this.filterType !== spaceQueryMessage.query.addSpaceUserQuery.filterType) {
                        throw new Error("Filter type mismatch when adding user to space");
                    }

                    const incoming = spaceQueryMessage.query.addSpaceUserQuery;
                    const subject = incoming.authenticatedSubject;
                    const email = incoming.authenticatedEmail;
                    const user = incoming.user;
                    if (!user) throw new Error("SpaceQueryMessage has no user");
                    // Only server-verified OIDC sessions can supply an identity.
                    // A missing subject is not a person and cannot be recorded.
                    if (user.isLogged && subject?.startsWith("user:") && subject.length > 5) {
                        this.knownBotParticipants.delete(user.spaceUserId);
                        this.authenticatedSubjects.set(user.spaceUserId, subject);
                        if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
                            this.authenticatedEmails.set(user.spaceUserId, email.toLowerCase());
                        else this.authenticatedEmails.delete(user.spaceUserId);
                    } else {
                        this.forgetAuthenticatedIdentity(user.spaceUserId);
                        // OPS-518: an exact, configured bot subject marks a non-person, never a person.
                        if (user.isLogged && subject !== undefined && this.knownBotSubjects.has(subject))
                            this.knownBotParticipants.add(user.spaceUserId);
                    }
                    // Set after the identity above: forgetting it also clears this diagnostic.
                    this.recordingIdentitySignals.set(user.spaceUserId, {
                        subjectPresent: Boolean(subject),
                        subjectUserPrefixed: subject?.startsWith("user:") ?? false,
                        emailPresent: Boolean(email),
                    });
                    try {
                        this.addUser(watcher, user);
                    } catch (error) {
                        this.forgetAuthenticatedIdentity(user.spaceUserId);
                        throw error;
                    }
                    this._spaceUpdatedSubject.next(this);
                    return {
                        answer: {
                            $case: "addSpaceUserAnswer",
                            addSpaceUserAnswer: {
                                spaceName: this.name,
                                spaceUserId: spaceQueryMessage.query.addSpaceUserQuery.user.spaceUserId,
                            },
                        },
                    };
                }
                case "removeSpaceUserQuery": {
                    this.removeUser(watcher, spaceQueryMessage.query.removeSpaceUserQuery.spaceUserId);
                    return {
                        answer: {
                            $case: "removeSpaceUserAnswer",
                            removeSpaceUserAnswer: {
                                spaceName: this.name,
                                spaceUserId: spaceQueryMessage.query.removeSpaceUserQuery.spaceUserId,
                            },
                        },
                    };
                }
                case "approveSpaceRecordingConsentQuery": {
                    const { spaceUserId, userUuid } = spaceQueryMessage.query.approveSpaceRecordingConsentQuery;
                    const user = this.getUser(spaceUserId);
                    if (!user || !userUuid || user.uuid !== userUuid) throw new Error("Participant not in space");
                    this.communicationManager.approveRecordingFor(user);
                    return {
                        answer: { $case: "approveSpaceRecordingConsentAnswer", approveSpaceRecordingConsentAnswer: {} },
                    };
                }
                case "startSpaceRecordingQuery": {
                    const { spaceUserId } = spaceQueryMessage.query.startSpaceRecordingQuery;
                    const user = this.getUser(spaceUserId);

                    if (!user) {
                        throw new Error(`Could not find user ${spaceUserId} in space ${this.name}`);
                    }

                    await this.startRecording(user);
                    return {
                        answer: {
                            $case: "startSpaceRecordingAnswer",
                            startSpaceRecordingAnswer: {},
                        },
                    };
                }
                case "stopSpaceRecordingQuery": {
                    const { spaceUserId } = spaceQueryMessage.query.stopSpaceRecordingQuery;
                    const user = this.getUser(spaceUserId);

                    if (!user) {
                        throw new Error(`Could not find user ${spaceUserId} in space ${this.name}`);
                    }

                    await this.stopRecording(user);
                    return {
                        answer: {
                            $case: "stopSpaceRecordingAnswer",
                            stopSpaceRecordingAnswer: {},
                        },
                    };
                }

                default: {
                    const _exhaustiveCheck: never = queryCase;
                    throw new Error("Unknown query");
                }
            }
        } catch (e) {
            const error = asError(e);
            console.error("Error while handling query", error);
            Sentry.captureException(error);
            return {
                answer: {
                    $case: "error",
                    error: {
                        message: `Error while handling query : ${error.message}}`,
                    },
                },
            };
        }
    }

    public get filterType(): Filter {
        return this._filterType;
    }

    /*
     * This function is used to shutdown the pusher connection of the space. for testing purpose.
     */
    public closeAllWatcherConnections() {
        for (const watcher of this.users.keys()) {
            watcher.error("Space closed by back");
            watcher.end();
            this.users.delete(watcher);
        }
    }
    public getAllUsers(): SpaceUser[] {
        return Array.from(this.users.values()).flatMap((users) => Array.from(users.values()));
    }
    public getUsersInFilter(): SpaceUser[] {
        return this.getAllUsers().filter((user) => this.filterOneUser(user));
    }

    public getUsersToNotify(): SpaceUser[] {
        return Array.from(this.usersToNotify.values()).flatMap((users) => Array.from(users.values()));
    }

    public getUser(spaceUserId: string): SpaceUser | undefined {
        return Array.from(this.users.values())
            .flatMap((users: Map<string, SpaceUser>) => Array.from(users.values()))
            .find((user: SpaceUser) => user.spaceUserId === spaceUserId);
    }

    private forgetAuthenticatedIdentity(id: string): void {
        this.authenticatedSubjects.delete(id);
        this.authenticatedEmails.delete(id);
        this.recordingIdentitySignals.delete(id);
        this.knownBotParticipants.delete(id);
    }

    /** OPS-518: a present participant whose server-issued subject is a configured bot's. */
    public isKnownBotParticipant(spaceUserId: string): boolean {
        return this.getUser(spaceUserId) !== undefined && this.knownBotParticipants.has(spaceUserId);
    }

    /** Identity is available only while the authenticated user remains present. */
    public getAuthenticatedSubject(spaceUserId: string): string | undefined {
        return this.getUser(spaceUserId) ? this.authenticatedSubjects.get(spaceUserId) : undefined;
    }

    public getSpaceName(): string {
        return this.name;
    }
    public getPropertiesToSync(): string[] {
        return this._propertiesToSync;
    }

    private isPublishing(spaceUser: SpaceUser): boolean {
        if (this.filterType === FilterType.ALL_USERS) {
            return spaceUser.cameraState || spaceUser.microphoneState || spaceUser.screenSharingState;
        }
        if (this.filterType === FilterType.LIVE_STREAMING_USERS) {
            return (
                spaceUser.megaphoneState &&
                (spaceUser.cameraState || spaceUser.microphoneState || spaceUser.screenSharingState)
            );
        }
        if (this.filterType === FilterType.LIVE_STREAMING_USERS_WITH_FEEDBACK) {
            // Speakers (megaphoneState) are publishing
            return spaceUser.cameraState || spaceUser.microphoneState || spaceUser.megaphoneState;
        }
        return false;
    }

    get nbWatchers(): number {
        return this._nbWatchers;
    }
    get nbUsers(): number {
        return this._nbUsers;
    }
    get nbPublishers(): number {
        return this._nbPublishers;
    }

    public async startRecording(user: SpaceUser) {
        try {
            await this.communicationManager.handleStartRecording(user);
        } catch (error) {
            Sentry.captureException(error);
            throw error; // Re-throw the error to be handled by the caller
        }
    }
    public async stopRecording(user: SpaceUser) {
        await this.communicationManager.handleStopRecording(user);
    }
    public async stopRecordingByServer(): Promise<void> {
        await this.communicationManager.handleServerStopRecording();
    }
    public async handleLivekitWebhook(request: HandleLivekitWebhookRequest): Promise<void> {
        await this.communicationManager.handleLivekitWebhook(request);
    }
    public getRecordingState(): ManagedRecordingState {
        return this.communicationManager.getRecordingState();
    }
    public getRecordingEgressId(): string | undefined {
        return this.communicationManager.getRecordingEgressId?.();
    }
    public destroy() {
        this.liveCaptions.close();
        this.communicationManager.destroy();
        debug(`${this.name} => destroyed`);
    }

    public publishMetadata(metadata: { [key: string]: unknown }): void {
        if (Object.keys(metadata).length === 0) {
            return;
        }

        for (const [key, value] of Object.entries(metadata)) {
            this.metadata.set(key, value);
        }

        this.notifyWatchers({
            message: {
                $case: "updateSpaceMetadataMessage",
                updateSpaceMetadataMessage: UpdateSpaceMetadataMessage.fromPartial({
                    spaceName: this.name,
                    metadata: JSON.stringify(metadata),
                }),
            },
        });

        debug(`${this.name} : metadata => updated`);
    }

    private async stopRecordingIfUserCompletelyLeftSpace(spaceUserId: string): Promise<void> {
        if (this.isUserStillPresentInSpace(spaceUserId)) {
            return;
        }

        const didStop = await this.communicationManager.handleRecorderLeftSpace(spaceUserId);
        if (!didStop) {
            return;
        }
    }

    private isUserStillPresentInSpace(spaceUserId: string): boolean {
        for (const usersList of this.users.values()) {
            if (usersList.has(spaceUserId)) {
                return true;
            }
        }

        for (const usersToNotifyList of this.usersToNotify.values()) {
            if (usersToNotifyList.has(spaceUserId)) {
                return true;
            }
        }

        return false;
    }
}
