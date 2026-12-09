<script lang="ts">
    import { onMount } from "svelte";
    import { z } from "zod";
    import type { SpaceInterface } from "../../../Space/SpaceInterface";
    import RecordingConsentRequest from "./RecordingConsentRequest.svelte";

    let { space }: { space: SpaceInterface } = $props();
    const challengeSchema = z.object({ id: z.string().uuid(), expiresAt: z.number().int().safe() });
    let challenge: { id: string; expiresAt: number } | undefined = $state();

    function read(metadata: Map<string, unknown>): void {
        const parsed = challengeSchema.safeParse(metadata.get("recordingConsent"));
        challenge = parsed.success ? parsed.data : undefined;
    }

    onMount(() => {
        read(space.getMetadata());
        const subscription = space.observeMetadata.subscribe(read);
        return () => subscription.unsubscribe();
    });
</script>

{#if challenge}
    {#key challenge.id}
        <RecordingConsentRequest challengeId={challenge.id} expiresAt={challenge.expiresAt}
            approve={(id) => space.approveRecordingConsent(id)} />
    {/key}
{/if}
