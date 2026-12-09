<script lang="ts">
    import { onDestroy } from "svelte";

    // The caller must supply server-authored requests only. This component is
    // intentionally not mounted until the authenticated challenge protocol is wired.
    let { challengeId, expiresAt, approve }: {
        challengeId: string;
        expiresAt: number;
        approve: (challengeId: string) => Promise<void>;
    } = $props();
    let state: "idle" | "sending" | "accepted" | "error" = $state("idle");
    let expired = $state(Date.now() >= expiresAt);
    $effect(() => {
        // A new server challenge requires a new explicit response.
        challengeId;
        expiresAt;
        state = "idle";
        expired = Date.now() >= expiresAt;
    });
    const timer = setInterval(() => { expired = Date.now() >= expiresAt; }, 1000);
    onDestroy(() => clearInterval(timer));

    async function accept(): Promise<void> {
        if (expired || state !== "idle") return;
        const answeredId = challengeId;
        state = "sending";
        try {
            await approve(answeredId);
            // A late response must not acknowledge a replacement request.
            if (answeredId === challengeId && Date.now() < expiresAt) state = "accepted";
            else state = "idle";
        } catch {
            if (answeredId === challengeId) state = "error";
        }
    }
</script>

<section aria-label="会話の記録への同意">
    <p>この会話の映像・音声を録画し、文字起こしと議事録を作成します。音声は外部サービスへ送信される場合があります。</p>
    <p>参加者全員の同意が必要です。同意しない場合、録画は開始されません。</p>
    {#if expired}
        <p role="status">この確認は終了しました。</p>
    {:else if state === "accepted"}
        <p role="status">同意を送信しました。録画はまだ開始していません。</p>
    {:else}
        <button type="button" disabled={state === "sending" || state === "error"} onclick={accept}>同意する</button>
        {#if state === "error"}<p role="alert">同意を送信できませんでした。もう一度確認を依頼してください。</p>{/if}
    {/if}
</section>
