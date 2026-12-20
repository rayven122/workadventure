import { derived } from "svelte/store";
import { effectiveMicrophoneStateStore, localStreamStore, localVoiceIndicatorStore } from "../../Stores/MediaStore";
import type { LiveCaptionAudioOptions, LiveCaptionMicrophoneState } from "./LiveCaptionBinding";
import { createMediaRecorderUtterance } from "./LiveCaptionAudioSender";

/**
 * OPS-488: the same microphone as the conversation (after noise suppression), its mute state and voice
 * activity. When the conversation microphone is muted, captions get no audio either.
 */
const liveCaptionMicrophoneStore = derived(
    [localStreamStore, effectiveMicrophoneStateStore, localVoiceIndicatorStore],
    ([$localStream, $microphoneOn, $speaking]): LiveCaptionMicrophoneState => ({
        microphoneOn: $microphoneOn,
        track: $localStream.type === "success" ? $localStream.stream?.getAudioTracks()[0] : undefined,
        speaking: $speaking,
    }),
);

export const liveCaptionAudioOptions: LiveCaptionAudioOptions = {
    microphone: liveCaptionMicrophoneStore,
    createRecorder: createMediaRecorderUtterance,
};
