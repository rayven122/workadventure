<script lang="ts">
    import type { SpaceInterface } from "../../../Space/SpaceInterface";

    // Prototype only: not mounted until consent challenges and media admission
    // are implemented and the complete flow has been verified.
    let { space }: { space: SpaceInterface } = $props();
    let state: "idle" | "sending" | "accepted" | "error" = $state("idle");

    async function approve(): Promise<void> {
        state = "sending";
        try {
            // This legacy unmounted prototype is intentionally disabled.
            throw new Error("A server challenge is required");
            state = "accepted";
        } catch {
            state = "error";
        }
    }
</script>

<section aria-label="会話の記録への同意">
    <p>この会話の映像・音声を録画し、文字起こしと議事録を作成します。音声は外部サービスへ送信される場合があります。</p>
    <p>参加者全員の同意が必要です。同意しない場合は録画を開始できません。</p>
    {#if state === "accepted"}
        <p role="status">同意を送信しました。録画はまだ開始していません。</p>
    {:else}
        <button type="button" disabled={state === "sending"} onclick={approve}>同意する</button>
        {#if state === "error"}<p role="alert">同意を送信できませんでした。</p>{/if}
    {/if}
</section>
