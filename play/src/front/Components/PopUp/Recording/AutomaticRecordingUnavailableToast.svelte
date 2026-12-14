<script lang="ts">
    import { LL } from "../../../../i18n/i18n-svelte";
    import ToastContainer from "../../Toasts/ToastContainer.svelte";

    interface Props {
        toastUuid: string;
    }

    let { toastUuid }: Props = $props();
</script>

<!-- OPS-290: the meeting is recorded, but this browser could not reach the recording room. -->
<ToastContainer extraClasses="recording-unavailable" duration={15000} theme="error" {toastUuid}>
    <div class="flex flex-col gap-1 px-2 py-3" data-testid="automatic-recording-unavailable-toast" role="alert">
        <p class="m-0 text-[15px] font-semibold leading-snug text-white">
            {$LL.recording.notification.automaticRecordingUnavailable()}
        </p>
        <p class="m-0 text-[13px] leading-snug text-white/70">
            {$LL.recording.notification.automaticRecordingUnavailableDesc()}
        </p>
    </div>
</ToastContainer>

<style lang="scss">
    .recording-unavailable {
        min-width: 320px;
        max-width: 400px;
    }

    @media (max-width: 768px) {
        .recording-unavailable {
            min-width: 280px;
            max-width: 90vw;
        }
    }
</style>
