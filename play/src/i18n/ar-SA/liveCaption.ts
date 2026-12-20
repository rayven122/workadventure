import type { Translation } from "../i18n-types";
import type { DeepPartial } from "../DeepPartial";

// RAYVEN (OPS-478): English for now. Only en-US and ja-JP are used by RAYVEN.
const liveCaption: DeepPartial<Translation["liveCaption"]> = {
    title: "Live captions",
    region: "Live captions of this conversation",
    start: "Start captions",
    stop: "Stop captions for everyone",
    join: "Caption my speech too",
    leave: "Stop captioning my speech",
    hide: "Hide on my screen",
    show: "Show captions",
    hiddenHint: "Captions are hidden on your screen only. Captioning continues for the conversation.",
    status: {
        starting: "Starting",
        active: "On",
        paused: "Paused",
        stopped: "Stopped",
        failed: "Unavailable",
    },
    reason: {
        stopped: "A participant stopped the captions.",
        expired: "The captions ended after the time limit.",
        idle: "The captions ended because nobody spoke for a while.",
        empty: "The captions ended because everyone left.",
        disabled: "Live captions are turned off.",
        busy: "The caption service is busy. Try again later.",
        unavailable: "The caption service is not available right now.",
        unsupportedClient:
            "Captions cannot be used because someone in this conversation has a screen that does not support them (an older tab). Ask them to reload the page.",
        other: "The captions ended.",
    },
    notice: 'This conversation is transcribed and translated by RAYVEN\'s in-house model. Nothing is saved. Your own voice is sent only after you choose "Caption my speech too".',
    recordingNote:
        "Captions are separate from recording. This conversation may be recorded even when no meeting is scheduled. Stopping or hiding captions, or not captioning your speech, does not stop recording.",
    joinedNotice: "Your speech is being captioned.",
    shed: "{count} utterance{{s}} could not be captioned because the service was busy.",
    mode: {
        label: "Display",
        both: "Original and translation",
        translation: "Translation only",
        source: "Original only",
    },
    translationPending: "Translating…",
    translationLate: "The translation is late. The original has arrived.",
    pausedNotice: "Captions are paused because the service is busy. Some speech may not be captioned meanwhile.",
    translationBusyNotice: "Translation is busy. For a while, some captions may show the original only.",
    resumedNotice: "Captions resumed.",
    translationFailed: "Translation failed. Showing the original only.",
    machineTranslation: "Machine translation. Check numbers, dates, names and negations against the original.",
    unknownSpeaker: "A participant",
    you: "You",
};

export default liveCaption;
