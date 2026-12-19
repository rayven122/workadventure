# WorkAdventure の会話のリアルタイム字幕と日英の訳（設計と契約）

会議室のエリアと近接の輪（バブル）の会話で、その会話の参加者だけに、日英の字幕と訳を届ける。録音（`RAYVEN_AUTO_AUDIO_*`）とは独立して動き、音声も字幕も保存しない。12/21 から WA が主、Meet の台帳ポータルは補助（2026-12-19 の社内の決定）。

## 調べた事実（2026-12-19、コードと dev k3s のマニフェスト）

| 項目 | 事実 | 字幕への影響 |
| --- | --- | --- |
| 会話の音の経路 | 本番は `MAX_USERS_FOR_WEBRTC=1000`。会議室のエリアも近接の輪も、普段は P2P の WebRTC。サーバーは会話の音を通さない | サーバー側で会話の音を拾えない |
| 録音の経路 | 録音のときだけ、各参加者が使い捨ての LiveKit の部屋（Dedicated Audio Room）へ音を出し、Egress が保存する（認証済み 2 人以上） | 字幕に使うと「録音しないと字幕も出ない」になり、独立の条件に反する。使わない |
| 社内の音声認識と翻訳 | `attendee/meeting-speech-gateway`（Whisper large-v3 を PVE-PC3 の GPU、予備は CPU の faster-whisper small、翻訳は PLaMo 3 translate）。同時 3・待ち 12 | 再利用する。外部の AI には送らない |
| 中継への到達 | 中継の NetworkPolicy は Attendee の worker の Pod と 2 つの IP だけを通す。WA の back（名前空間 `workadventure`）からは届かない | rayven-infra の変更が要る（下の「別リポの変更」） |
| 中継の鍵 | 音声認識は `ATTENDEE_TRANSCRIPTION_PROXY_TOKEN`（Attendee の鍵）、翻訳は `TRANSLATION_PROXY_TOKEN`（台帳と共用） | WA 専用の口と鍵を中継に足す（別 PR）。鍵の発行は代表の承認 |
| クライアント→back の口 | `BackEventFrontToPusherMessage` が既にある。pusher は送り手がその space の参加者かを確かめ、`senderUserId` を付けて back へ渡す | 音声の断片と開始・停止はこの口に載せる。pusher の改修は不要 |
| 参加者の照合 | `Space` の `isVerifiedMember(uuid)` は、back 自身が近接の輪・会議室のエリアにいると確かめたログイン済みの人だけ true | 字幕の送り手と受け手の判定にそのまま使う |

## 方式

**各参加者のクライアントが、自分のマイクの発話だけを短い断片にして back に送る。** back は社内の中継で文字にし、日英に訳し、その時点で同じ会話にいる参加者だけに配る。

```
話す人のブラウザ ─(BackEvent: liveCaptionAudio、自分の発話 1 つ分)→ pusher（space の参加者か確かめる）
  → back: LiveCaptionController（space ごと）
      ├ 開始・参加・世代・参加者・量の上限を確かめる
      ├ meeting-speech-gateway: 音声認識（Whisper）→ 日英の翻訳（PLaMo）
      └ 返ってきた時点で、受けたときと今の両方で同じ会話にいる人だけへ PrivateEvent: liveCaption
```

選ばなかった案:

- LiveKit の Track Egress を WebSocket で受ける: 会話が P2P なので、字幕のためだけに LiveKit の部屋へ全員の音を出し直すことになり、Egress の Chrome/GStreamer の負荷が会話の数だけ増える。録音の Egress と資源を取り合う。
- 録音の部屋の音を流用: 録音が始まらない会話（1 人が未ログイン、予定なし、録音を止めた）で字幕が出ない。

## 守ること（不変条件）

1. **明示的な開始と通知**: 字幕は、その会話の誰かが開始を押したときだけ始まる。開始すると、会話の全員（後から入った人も）に「字幕中（開始した人）」が届く。
2. **話す人の参加**: 自分の発話を送るのは、通知を見て自分で「自分の発話も字幕にする」を選んだ人だけ（`liveCaptionJoin`）。back は参加していない人の音声を中継に送らない。字幕を見るだけなら参加は要らない。参加をやめると、待ちの断片と処理中の結果も捨てる。
3. **停止**: 会話の誰でも停止できる。停止・期限（既定 2 時間）・10 分の無音・会話から全員がいなくなる・機能の無効化で終わり、全員に終わりを知らせる。
4. **退出時の失効**: 会話を出た人は、その瞬間から字幕を受けず、出る前に送った自分の発話の結果も配らない。参加も消え、戻っても参加し直しが要る。
5. **混線の防止**: 結果を配る相手は「断片を受けたときの会話の参加者」で、そのあと一度も会話を出ずに「結果が返ったとき」も参加者の人だけ（出て戻った人・途中で入った人・別の輪の人・watch だけの人には配らない）。セッションと世代が変わっていたら（停止→再開を含む）結果を捨てる。space を跨いで配らない。pusher の全体の同期（resync）が起きたら、それまでの参加と処理中の結果を捨てる。
6. **無保存**: 音声と字幕の本文は back のメモリだけを通り、ファイル・DB・ログ・Sentry に出さない。ログは符号と件数だけ。台帳にも送らない。
7. **社内のモデルだけ**: 中継の URL はクラスタ内の `meeting-speech-gateway.attendee.svc.cluster.local:3000` だけを許す。それ以外の URL が設定されていたら機能を閉じる。外部の AI 翻訳は使わない。
8. **同じ条件**: 社員もインターンも、ログイン済みで back がその会話にいると確かめた人なら同じに扱う。新しい閲覧の権限は作らない（台帳・ポータルの権限は使わない、与えない）。
9. **既定は無効**: `RAYVEN_LIVE_CAPTION_ENABLED=true` と中継の設定がそろうまで、開始を拒む。

## 負荷の制御（既定値）

| 上限 | 既定 | 超えたとき |
| --- | --- | --- |
| 同時のセッション（back 全体） | 3（`RAYVEN_LIVE_CAPTION_MAX_SESSIONS`） | 開始を `FAILED`（`busy`）で断る |
| 中継へ同時に送る数（back 全体） | 2（`RAYVEN_LIVE_CAPTION_MAX_INFLIGHT`、中継側も WA は 2） | 待ちに入れる。空いたら会話ごとに順番に回す（直前に取った会話を後ろへ） |
| 待ちの数（セッションごと） | 4 | 古い発話から捨て、件数（`shedCount`）を知らせる |
| 1 断片の大きさ・長さ | 256 KiB・0.3〜15 秒、先頭にコンテナのヘッダー | 捨てる |
| 1 人の送る間隔 | 平均 1 断片 / 秒、連続 3 まで | 捨てて件数を知らせる |
| 発話の古さ | 受けてから 30 秒 | 文字が返った時点で 30 秒を過ぎていたら配らない（件数を知らせる） |
| 中継の待ち時間 | 音声認識 20 秒、翻訳 10 秒 | その発話を捨てる（訳だけなら原文は配り、訳は `FAILED`） |

混雑（中継の 429・503）のときの扱い:

- **音声認識の混雑**: `Retry-After` の間は中継を呼ばず、新しい発話は待ちに残す（上限 4）。状態を `PAUSED`（`busy`）にし、`Retry-After` が過ぎたら自分で `ACTIVE`（`resumed`）に戻して待ちを流す。混雑に当たった発話は 1 回だけ先頭でやり直し、2 回目も混雑なら捨てて件数を知らせる。
- **翻訳の混雑**: 音声認識は止めない。原文（revision 1）はそのまま配る。混雑に当たった訳は `Retry-After`（2 秒まで）の後に 1 回だけやり直し、だめなら revision 2 を `FAILED` で配る。翻訳が混雑している間の新しい発話は訳を呼ばずに `FAILED` にし、状態の `reasonCode` に `translation_busy` を 1 回だけ出す。
- `Retry-After` が無いときの待ちは 2 秒。中継は常に 1〜2 秒の `Retry-After` を返す（2026-12-19 中継の担当と確認）ので、同じ大きさにした。
- 欠けた件数の通知（`reasonCode` `shed`）は 5 秒に 1 回までにまとめ、最後の件数は必ず届ける。`shedCount` はセッションの中で減らない。
- 中継は WA の 1 要求を 15 秒で打ち切り（504・`Retry-After: 2`）、CPU の予備は使わない（rayven122/vexa#294）。back の打ち切りは 20 秒で、中継の 504 が先に届く。

## 共有契約（`messages/protos/messages.proto`、表示担当 OPS-478・中継担当と 2026-12-19 に合意）

クライアント→back（`BackEvent` の `oneof`。pusher は送り手が space の参加者かを確かめ、`senderUserId` を付けて渡すだけ）:

| メッセージ | 項目 | 意味 |
| --- | --- | --- |
| `LiveCaptionStartRequest liveCaptionStart = 3` | なし | この会話で字幕を始める（参加者なら誰でも） |
| `LiveCaptionStopRequest liveCaptionStop = 4` | `captionSessionId` | 会話の字幕を止める（参加者なら誰でも） |
| `LiveCaptionJoinRequest liveCaptionJoin = 5` | `captionSessionId`、`joined` | 自分の発話を字幕にする・やめる（本人の明示の操作） |
| `LiveCaptionAudioChunk liveCaptionAudio = 6` | `captionSessionId`、`sequence`、`audio`（bytes）、`mimeType`、`durationMs` | 自分の発話 1 つ分。先頭にコンテナのヘッダーを持ち単独で再生できる `audio/webm`・`audio/ogg`・`audio/wav`（`;codecs=opus` 可）。0.3〜15 秒、256 KiB まで |

back→クライアント（`PrivateSpaceEvent` の `oneof`、受け手ひとりずつ。**back だけが出す。pusher はクライアントから来たら `Server-only private event` で拒む**）:

| メッセージ | 項目 | 意味 |
| --- | --- | --- |
| `LiveCaptionStateMessage liveCaptionState = 26` | `captionSessionId`、`state`、`reasonCode`、`startedBySpaceUserId`、`joined`、`expiresAtMs`、`stateRevision`、`shedCount` | 状態。`state` は `STARTING`（処理の前の通知）・`ACTIVE`・`PAUSED`（中継が混雑）・`STOPPED`・`FAILED`。`joined` は受け手本人の発話を字幕にしているか。`stateRevision` は back の中で増え続け、小さいものは古い |
| `LiveCaptionSegmentMessage liveCaptionSegment = 27` | `captionSessionId`、`segmentId`、`revision`、`isFinal`、`speakerSpaceUserId`、`sourceLanguage`、`sourceText`、`targetLanguage`、`translatedText`、`translationStatus`、`spokenAtMs` | 発話 1 つ。`revision` 1 で原文（`PENDING`、日英以外は `SKIPPED`）、2 で訳（`DONE`・`FAILED`・`SKIPPED`）。v1 は `isFinal` が常に true |

`reasonCode` の値: `started`・`already_active`・`stale_session`・`joined`・`left`・`resumed`・`busy`・`resync`・`stopped`・`expired`・`idle`・`empty`・`unavailable`、開始を断るときは `disabled`・`not_target`・`busy`（`captionSessionId` は空、`FAILED`）。

名前・メールは載せない。話者の表示名はクライアントが space の参加者一覧から引く。

クライアントの側（表示 OPS-478、マイクの送信は表示担当の別チケット）:

- `liveCaptionState` の `ACTIVE`・`PAUSED` のあいだ、字幕が動いていることを全員に出し続ける（本人が字幕を隠しても消さない）。
- 「自分だけ隠す」は表示だけの操作で back には送らない。音声の処理を止めるのは `liveCaptionJoin(joined=false)`（自分の発話）と `liveCaptionStop`（会話全体）。
- 参加は通知を見た本人の操作。参加中でもマイクを切っているあいだは送らない。会話を出たら送りかけの断片を捨てる。
- `captionSessionId` が今のセッションと違うもの、`stateRevision` が古い状態、同じ `segmentId` で `revision` が古いもの、`STOPPED`・`FAILED` のあとの発話は捨てる。

## 古いタブ（字幕に対応していない画面）との共存

本番（7377527）の proto で復号すると、`liveCaptionState`・`liveCaptionSegment` は中身の無い `spaceEvent` になり、古い front は `Space.dispatchPrivateMessage` で「Received a message without event」を投げて通知を出せない。全員への通知が守れないので、次のように扱う。

- クライアントは `JoinSpaceQuery.liveCaptionVersion`（`optional`、今は 1）で対応を申告し、pusher が `SpaceUser.liveCaptionVersion` に写して back に渡す（0〜1000 に丸める）。古いタブ・古い pusher では未設定（0）になる。古い back・古いタブはこの項目を黙って捨てるので、例外にはならない。
- back は申告の値を入室時に別の表に持ち、あとのクライアントの更新では変えない。録音の判定・参加者の版（`audioMembershipRevision`）には関わらない。
- 会話の space にいる全員（未ログインの人を含み、watch だけの人は除く）が 1 以上のときだけ開始できる。1 人でも 0 なら `FAILED`（`unsupported_client`）を開始した人だけに返す。
- 字幕中に 0 の人が途中参加・再接続・同期で入ったら、その人には何も送らずに止め、ほかの人に `STOPPED`（`unsupported_client`）を送る。
- 状態は対応している参加者全員に送る（未ログインの人にも送る）。発話は確かめた参加者だけに送る。0 の人には何も送らない。
- 使えるかどうかの知らせ: セッションが無いとき、back は対応している人に `IDLE`（enum 6、`captionSessionId` は空）を送る。`reasonCode` は `available`・`unsupported_client`・`not_member` のどれかで、変わったときだけ送る。機能が無効か対象外なら何も送らない。クライアントは `IDLE`/`available` か `ACTIVE` を受けるまで、開始ボタンを出さず、BackEvent も送らない。これで古い back には新しい BackEvent が届かない。
- pusher も、受け手の `liveCaptionVersion` が 1 未満なら字幕のイベントを捨てる（二重の柵）。
- `stateRevision` は space ごとに 1 つの番号で、その space の中で単調に増える（`IDLE` も同じ番号を使う）。

## 中継（meeting-speech-gateway）との契約

- 呼ぶ先: `RAYVEN_LIVE_CAPTION_GATEWAY_URL`（`http://meeting-speech-gateway.attendee.svc.cluster.local:3000` だけを許す。ほかのホスト・ポート・パス・資格情報・クエリなら機能を閉じる）に、WA 専用の口 `/workadventure/v1/audio/transcriptions`（multipart の `file`＝`chunk.webm` など、`response_format=verbose_json`。`model` と `language` は送らず中継の既定と自動判定）と `/workadventure/v1/translations`（`{items:[{text, context}]}` を 1 件ずつ）。
- 鍵: `RAYVEN_LIVE_CAPTION_GATEWAY_TOKEN`（WA 専用。既存の Attendee・台帳の鍵は共用しない。未発行）。
- 中継側も WA の同時処理を 2 に抑え、超えたら 429（`Retry-After`）。GPU の待ちが溢れたら 503。翻訳は音声認識の処理中なら 429（議事録の文字起こしが先）。中継は WA の 1 要求を 15 秒で打ち切り 504 を返す。back は 429・503・504 を混雑として扱う。WA の要求は CPU の予備を使わない（rayven122/vexa#294）。
- 翻訳の応答は、送った文と同じ `text` の項目だけを使う。

## 環境変数（back。既定はすべて無効）

| 変数 | 既定 | 意味 |
| --- | --- | --- |
| `RAYVEN_LIVE_CAPTION_ENABLED` | なし | `true` で開く |
| `RAYVEN_LIVE_CAPTION_GATEWAY_URL` | なし | 中継の基点（上のとおり 1 つだけ許す） |
| `RAYVEN_LIVE_CAPTION_GATEWAY_TOKEN` | なし | WA 専用の鍵（16 文字以上） |
| `RAYVEN_LIVE_CAPTION_TARGETS` | `meeting_room` | `meeting_room`・`bubble` をカンマで |
| `RAYVEN_LIVE_CAPTION_MAX_SESSIONS` | 3 | 同時のセッション（20 まで） |
| `RAYVEN_LIVE_CAPTION_MAX_INFLIGHT` | 2 | 中継へ同時に送る数（3 まで） |

1 つでも欠けると開始を `FAILED`（`disabled`）で断り、ログには欠けた変数の名前だけを出す。

## 録音との関係

字幕は録音の判定（`RAYVEN_AUTO_AUDIO_*`、会議室・近接の輪で認証済み 2 人以上なら予定外でも録音）に一切影響しない。字幕を止めても録音は止まらず、録音を止めても字幕は止まらない。「自分の発話を字幕にする」「字幕を止める」は録音の操作ではない（2026-12-19 の社内の決定: 録音条件は維持）。

## 別リポの変更（実装より先に報告する。この PR には含めない）

中継の担当が別チケット・別 PR で持つ（2026-12-19 合意、WA 専用の鍵を採用し共用しない）。

1. **vexa（transcription-proxy）**: WA 専用の口 2 つと鍵 `WORKADVENTURE_PROXY_TOKEN`、WA の同時 2 の上限。
2. **rayven-infra**: `attendee` に NetworkPolicy `workadventure-back-to-meeting-speech`（`workadventure` の back の Pod から 3000 番だけ）を足し、中継に任意の鍵を足す。WA の back の Deployment の `RAYVEN_LIVE_CAPTION_*` は back のイメージを上げる PR で足す。
3. **秘密**（代表の承認が要る）: WA 専用の鍵を 1 つ作り、Infisical の `k3s-vexa-integrations` prod `/meeting-speech` と `k3s-workadventure` に入れる。
4. 実際の会話で、中継の優先（議事録の文字起こしが先）と GPU の余裕を確かめる。

## 模擬と実動の区別（2026-12-19 時点）

| 部分 | 状態 |
| --- | --- |
| back の開始・通知・参加・停止・退出時の失効・混線の防止・上限 | 合成データと偽の中継で単体試験（この PR） |
| 中継の呼び方（WA 専用の口の形・鍵・429/503） | 偽の中継で試験。実物への到達は上の 1〜3 が済むまで未確認 |
| pusher のサーバー専用の拒否 | 単体試験（この PR） |
| クライアントの表示・マイクの送信 | 表示担当（OPS-478 と別チケット） |
| 実際の会議室・近接の輪での通し | 未確認（1・2 とクライアントの PR の後） |
