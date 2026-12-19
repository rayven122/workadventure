import type { Translation } from "../i18n-types";
import type { DeepPartial } from "../DeepPartial";

const liveCaption: DeepPartial<Translation["liveCaption"]> = {
    title: "字幕",
    region: "この会話の字幕",
    start: "字幕を始める",
    stop: "全員の字幕を止める",
    join: "自分の発話も字幕にする",
    leave: "自分の発話をやめる",
    hide: "自分の画面だけ隠す",
    show: "字幕を表示",
    hiddenHint: "字幕はあなたの画面だけで隠れています。会話の字幕は続いています。",
    status: {
        starting: "準備中",
        active: "表示中",
        paused: "一時停止",
        stopped: "停止",
        failed: "使えません",
    },
    reason: {
        stopped: "参加者が字幕を止めました。",
        expired: "時間の上限で字幕が終わりました。",
        idle: "しばらく発話が無かったので字幕が終わりました。",
        empty: "全員が会話を出たので字幕が終わりました。",
        disabled: "字幕の機能は無効です。",
        busy: "字幕の処理が混んでいます。あとで試してください。",
        unavailable: "字幕の処理がいま使えません。",
        unsupportedClient:
            "字幕に対応していない画面 (古いタブ) の参加者がいるため、字幕を使えません。その人に画面の再読み込みを頼んでください。",
        other: "字幕が終わりました。",
    },
    notice: "この会話は RAYVEN の社内モデルで文字起こし・翻訳されます。保存はしません。あなたの声は「自分の発話も字幕にする」を選ぶまで送られません。",
    recordingNote:
        "字幕は録音とは別です。この会話は予定が無くても録音されることがあります。字幕を止めても、隠しても、自分の発話を字幕にしなくても、録音は止まりません。",
    joinedNotice: "あなたの発話を字幕にしています。",
    shed: "混んでいたため {count} 件の発話を字幕にできませんでした。",
    mode: {
        label: "表示",
        both: "原文と訳",
        translation: "訳だけ",
        source: "原文だけ",
    },
    translationPending: "翻訳中…",
    translationLate: "翻訳が遅れています。原文は届いています。",
    pausedNotice: "混雑のため字幕を一時停止しています。この間の発話は字幕にならないことがあります。",
    translationBusyNotice: "翻訳が混んでいます。しばらくの間、原文だけになることがあります。",
    resumedNotice: "字幕が再開しました。",
    translationFailed: "翻訳できませんでした。原文だけを表示しています。",
    machineTranslation: "機械翻訳です。数字・日付・名前・否定は原文で確かめてください。",
    unknownSpeaker: "参加者",
    you: "あなた",
};

export default liveCaption;
