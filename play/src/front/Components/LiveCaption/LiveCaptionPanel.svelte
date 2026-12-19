<script lang="ts">
    import { LL } from "../../../i18n/i18n-svelte";
    import { liveCaptionStore, liveCaptionViewStore } from "../../Stores/LiveCaptionStore";
    import type { LiveCaptionDisplayMode } from "../../Stores/LiveCaptionStore";
    import { liveCaptionControls } from "../../Space/LiveCaption/LiveCaptionBinding";
    import {
        isRunning,
        isTranslationLate,
        liveCaptionRows,
        showResumedNotice,
        showTranslationBusyNotice,
        visibleSegments,
    } from "./LiveCaptionPanelModel";

    // OPS-478: captions of the conversations the user is in. Text is never persisted or logged.
    const rows = $derived(liveCaptionRows($liveCaptionStore, liveCaptionControls));
    const modes: LiveCaptionDisplayMode[] = ["both", "translation", "source"];
    const anyRunning = $derived(rows.some((row) => isRunning(row.session)));

    // A clock for "translation is late" and "captions resumed". It ticks only while captions run.
    let nowMs = $state(Date.now());
    $effect(() => {
        if (!anyRunning) {
            return;
        }
        nowMs = Date.now();
        const interval = setInterval(() => {
            nowMs = Date.now();
        }, 1_000);
        return () => clearInterval(interval);
    });

    function setMode(mode: LiveCaptionDisplayMode) {
        liveCaptionViewStore.update((view) => ({ ...view, mode }));
    }

    function setHidden(hidden: boolean) {
        // Display only: nothing is sent to the back and captioning goes on for the conversation.
        liveCaptionViewStore.update((view) => ({ ...view, hidden }));
    }

    function reasonText(reasonCode: string): string {
        switch (reasonCode) {
            case "stopped":
                return $LL.liveCaption.reason.stopped();
            case "expired":
                return $LL.liveCaption.reason.expired();
            case "idle":
                return $LL.liveCaption.reason.idle();
            case "empty":
                return $LL.liveCaption.reason.empty();
            case "disabled":
                return $LL.liveCaption.reason.disabled();
            case "busy":
                return $LL.liveCaption.reason.busy();
            case "unavailable":
                return $LL.liveCaption.reason.unavailable();
            case "unsupported_client":
                return $LL.liveCaption.reason.unsupportedClient();
            default:
                return $LL.liveCaption.reason.other();
        }
    }
</script>

{#if rows.length > 0}
    <div
        class="pointer-events-auto fixed bottom-24 start-0 end-0 z-[900] mx-auto flex w-[min(720px,96vw)] flex-col gap-2"
        data-testid="live-caption-panel"
    >
        {#if $liveCaptionViewStore.hidden}
            <!-- Hidden on this screen only: the running indicator stays so everyone knows captions are on. -->
            {#each rows.filter((row) => isRunning(row.session)) as row (row.spaceName)}
                <div
                    class="flex items-center gap-2 self-center rounded-full bg-contrast/80 px-3 py-1 text-xs text-white"
                    data-testid="live-caption-running-indicator"
                    title={$LL.liveCaption.hiddenHint()}
                >
                    <span class="font-semibold">{$LL.liveCaption.title()}</span>
                    {#if row.session}
                        <span>{$LL.liveCaption.status[row.session.status]()}</span>
                    {/if}
                    <button
                        type="button"
                        class="btn btn-xs btn-ghost"
                        data-testid="live-caption-show"
                        onclick={() => setHidden(false)}
                    >
                        {$LL.liveCaption.show()}
                    </button>
                </div>
            {/each}
        {:else}
            {#each rows as row (row.spaceName)}
                {@const session = row.session}
                <section
                    class="rounded-lg bg-contrast/90 p-3 text-white shadow-lg backdrop-blur"
                    aria-label={$LL.liveCaption.region()}
                    data-testid="live-caption-space"
                >
                    <header class="flex flex-wrap items-center gap-2 text-sm">
                        <span class="font-semibold">{$LL.liveCaption.title()}</span>
                        {#if session}
                            <span
                                class="rounded-full px-2 py-0.5 text-xs"
                                class:bg-success={session.status === "active"}
                                class:bg-warning={session.status === "starting" || session.status === "paused"}
                                class:bg-danger={session.status === "failed"}
                                class:bg-white={session.status === "stopped"}
                                class:text-contrast={session.status === "stopped"}
                                data-testid="live-caption-status"
                            >
                                {$LL.liveCaption.status[session.status]()}
                            </span>
                        {/if}
                        <span class="flex-1"></span>
                        {#if session && isRunning(session)}
                            <button
                                type="button"
                                class="btn btn-xs btn-light btn-ghost"
                                data-testid="live-caption-join"
                                onclick={() => row.controls.setJoined(session.sessionId, !session.joined)}
                            >
                                {session.joined ? $LL.liveCaption.leave() : $LL.liveCaption.join()}
                            </button>
                            <button
                                type="button"
                                class="btn btn-xs btn-danger"
                                data-testid="live-caption-stop"
                                onclick={() => row.controls.stop(session.sessionId)}
                            >
                                {$LL.liveCaption.stop()}
                            </button>
                        {:else if row.inConversation && row.availability === "available"}
                            <!-- OPS-499: only after the back said captions can start here. -->
                            <button
                                type="button"
                                class="btn btn-xs btn-secondary"
                                data-testid="live-caption-start"
                                onclick={() => row.controls.start()}
                            >
                                {$LL.liveCaption.start()}
                            </button>
                        {/if}
                        {#if isRunning(session)}
                            <label class="flex items-center gap-1 text-xs">
                                <span class="sr-only">{$LL.liveCaption.mode.label()}</span>
                                <select
                                    class="rounded bg-contrast px-1 py-0.5 text-xs text-white"
                                    value={$liveCaptionViewStore.mode}
                                    onchange={(event) => setMode(event.currentTarget.value as LiveCaptionDisplayMode)}
                                    data-testid="live-caption-mode"
                                >
                                    {#each modes as mode (mode)}
                                        <option value={mode}>{$LL.liveCaption.mode[mode]()}</option>
                                    {/each}
                                </select>
                            </label>
                            <button
                                type="button"
                                class="btn btn-xs btn-ghost"
                                data-testid="live-caption-hide"
                                onclick={() => setHidden(true)}
                            >
                                {$LL.liveCaption.hide()}
                            </button>
                        {/if}
                    </header>

                    {#if session && isRunning(session)}
                        <p class="m-0 mt-2 text-xs text-white/80" data-testid="live-caption-notice">
                            {session.joined ? $LL.liveCaption.joinedNotice() : $LL.liveCaption.notice()}
                        </p>
                    {/if}
                    {#if session && (session.status === "stopped" || session.status === "failed") && !(session.reasonCode === "unsupported_client" && row.availability === "available")}
                        <!-- OPS-499: once everyone supports captions again, do not keep saying an older tab blocks them. -->
                        <p class="m-0 mt-2 text-xs text-white/80" data-testid="live-caption-reason">
                            {reasonText(session.reasonCode)}
                        </p>
                    {/if}
                    {#if !isRunning(session) && row.availability === "unsupported_client" && session?.reasonCode !== "unsupported_client"}
                        <p class="m-0 mt-2 text-xs text-warning" data-testid="live-caption-unsupported">
                            {$LL.liveCaption.reason.unsupportedClient()}
                        </p>
                    {/if}
                    {#if session && session.status === "paused"}
                        <p class="m-0 mt-1 text-xs text-warning" data-testid="live-caption-paused">
                            {$LL.liveCaption.pausedNotice()}
                        </p>
                    {/if}
                    {#if showTranslationBusyNotice(session, nowMs)}
                        <p class="m-0 mt-1 text-xs text-warning" data-testid="live-caption-translation-busy">
                            {$LL.liveCaption.translationBusyNotice()}
                        </p>
                    {/if}
                    {#if showResumedNotice(session, nowMs)}
                        <p class="m-0 mt-1 text-xs text-success" data-testid="live-caption-resumed">
                            {$LL.liveCaption.resumedNotice()}
                        </p>
                    {/if}
                    {#if session && isRunning(session) && session.shedCount > 0}
                        <p class="m-0 mt-1 text-xs text-white/60" data-testid="live-caption-shed">
                            {$LL.liveCaption.shed({ count: session.shedCount })}
                        </p>
                    {/if}

                    {#if session && session.segments.length > 0}
                        <ol class="m-0 mt-2 flex list-none flex-col gap-2 p-0" aria-live="polite">
                            {#each visibleSegments(session.segments) as segment (segment.segmentId)}
                                <li class="flex flex-col gap-0.5" data-testid="live-caption-segment">
                                    <div class="flex items-center gap-2 text-xs text-white/70">
                                        <span class="font-semibold">
                                            {row.controls.isMe(segment.speakerSpaceUserId)
                                                ? $LL.liveCaption.you()
                                                : (row.controls.speakerName(segment.speakerSpaceUserId) ??
                                                  $LL.liveCaption.unknownSpeaker())}
                                        </span>
                                        {#if segment.sourceLanguage && segment.targetLanguage}
                                            <span data-testid="live-caption-direction"
                                                >{segment.sourceLanguage.toUpperCase()} → {segment.targetLanguage.toUpperCase()}</span
                                            >
                                        {/if}
                                    </div>
                                    {#if $liveCaptionViewStore.mode !== "translation" || segment.translationStatus !== "done"}
                                        <p
                                            class="m-0 text-base leading-snug"
                                            lang={segment.sourceLanguage || undefined}
                                            data-testid="live-caption-source"
                                        >
                                            {segment.sourceText}
                                        </p>
                                    {/if}
                                    {#if $liveCaptionViewStore.mode !== "source"}
                                        {#if segment.translationStatus === "done"}
                                            <p
                                                class="m-0 text-base leading-snug text-secondary-200"
                                                lang={segment.targetLanguage || undefined}
                                                data-testid="live-caption-translation"
                                            >
                                                {segment.translatedText}
                                            </p>
                                        {:else if segment.translationStatus === "pending" && isTranslationLate(segment, nowMs)}
                                            <p
                                                class="m-0 text-xs text-warning"
                                                data-testid="live-caption-translation-late"
                                            >
                                                {$LL.liveCaption.translationLate()}
                                            </p>
                                        {:else if segment.translationStatus === "pending"}
                                            <p class="m-0 text-xs text-white/60">
                                                {$LL.liveCaption.translationPending()}
                                            </p>
                                        {:else if segment.translationStatus === "failed"}
                                            <p class="m-0 text-xs text-white/60">
                                                {$LL.liveCaption.translationFailed()}
                                            </p>
                                        {/if}
                                    {/if}
                                </li>
                            {/each}
                        </ol>
                    {/if}

                    {#if session}
                        <p class="m-0 mt-2 text-[11px] leading-snug text-white/60">
                            {$LL.liveCaption.machineTranslation()}
                        </p>
                    {/if}
                    {#if session || row.inConversation}
                        <p
                            class="m-0 mt-1 text-[11px] leading-snug text-white/60"
                            data-testid="live-caption-recording-note"
                        >
                            {$LL.liveCaption.recordingNote()}
                        </p>
                    {/if}
                </section>
            {/each}
        {/if}
    </div>
{/if}
