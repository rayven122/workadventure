<script lang="ts">
    import type { SpaceRegistryInterface } from "../../../Space/SpaceRegistry/SpaceRegistryInterface";
    import RecordingConsentForSpace from "./RecordingConsentForSpace.svelte";
    let { registry }: { registry: SpaceRegistryInterface } = $props();
    const spaces = registry.allSpaces;
</script>

{#each $spaces as space (space.getName())}
    <RecordingConsentForSpace {space} />
{/each}
