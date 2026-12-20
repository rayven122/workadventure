# 社員区画の入室制御（サーバー側の防御、OPS-485）

12/21 からインターン生が WorkAdventure を主に使う（2026-12-19 英寿の決定）。インターン棟は既存のマップの南側に増設し（OPS-480、地図のリポジトリ）、インターン生は集合・Tumiki・WorkLens AI の間を自由に動けて、社員の棟（社員区画）には入れない。この文書は、その「入れない」をクライアントの画面だけでなくサーバーで守るための設計と運用の決まり。

## 調べた事実（2026-12-19、コードと k3s のマニフェスト）

| 項目 | 事実 | 影響 |
| --- | --- | --- |
| 地図の `readTags` | `restrictedRightsPropertyData` の `readTags`/`writeTags` は、クライアントの当たり判定（Phaser）だけで効く | 改造したクライアントなら区画に入れる |
| サーバーの位置 | back は受け取った座標をそのまま使い、近接の輪もその座標で組む | 区画の中の人と、壁越しにも輪を組める |
| 会議室の space | 会議室のエリアの space 名は地図から分かる。back は参加する人のタグを確かめていなかった | 区画の中の会議室の音声に、外から参加できる |
| 役割のタグの供給 | 本番のログインは Cloudflare Access → OIDC ブリッジ。ブリッジが出すクレームは `sub`・`email`・`name` だけで、`tags` は無い | いま全員のタグが空。地図に `readTags` を付けると社員も入れない |
| 認証済みメール | pusher の `authenticatedEmail` は、OIDC の `email_verified` が真で `sub` が `user:` のときだけ入る（OPS-387） | 役割の照合に使える |
| back の数 | 本番の back は 1 台 | space と部屋が同じ back にあり、サーバー側で位置と区画を照合できる |

## 役割の正本とタグ

- **正本（12/21 時点）**: pusher の秘密 `RAYVEN_EMPLOYEE_EMAILS`（Infisical。社員の検証済みメールを `,`・`;`・空白で区切った一覧。大文字と小文字は区別しない）。
- pusher は接続のとき、`authenticatedEmail` がこの一覧にある人にだけ予約タグ **`rayven-employee`** を付ける（`play/src/pusher/services/EmployeeRole.ts`）。トークンや管理 API など他の経路から来た同名のタグは捨てる。
- クライアントが space 上の自分のタグを書き換える更新（`updateMask` の `tags`）は pusher が捨てる。
- **不明時は社員でない扱い（閉じる側）**: メールが無い（古いトークン・匿名・下の許可リストに無いボット）、一覧に無い、一覧の設定が無い、のどれでも `rayven-employee` は付かない。社員区画の外はこれまでどおり使える。社員が入れないときは、一覧への追加か再ログインで直る。
- 一覧が空のとき pusher は `employee_role_source_empty` をログに出す（アドレスは出さない）。
- **常駐の AI 同僚（service subject の許可リスト）**: AI 同僚は Cloudflare Access の Service Token で入り、OIDC ブリッジから `sub=service:<client id>` を受け、検証済みメールを持たない。家と休憩の位置が社員の棟の中にあるので、pusher の設定 `RAYVEN_EMPLOYEE_SERVICE_SUBJECTS`（`service:<client id>` を区切って並べる）に**完全一致**する subject にだけ、同じ `rayven-employee` を 1 つ付ける。付けるのはこのタグだけで、録音・字幕・地図の編集・`admin` などの権限は増えない（このタグは社員の棟の `readTags` にしか使わない）。
  - 拒むもの: 形が `service:<英数字とハイフン>.access` でない項目、大文字小文字や空白の違い、録音の試験専用の 2 体（`RECORDING_PROBE_CF_ACCESS_CLIENT_ID`・`RECORDING_WITNESS_CF_ACCESS_CLIENT_ID` と同じ subject）、検証済みメールを持つログイン（人は `user:` の subject になる）、一覧に無い service、空の設定。
  - subject は pusher が署名したトークンの中の値で、ブリッジが発行したもの。クライアントは書き換えられない。
  - 本番の値: AI 同僚の subject は `service:` に、秘密 `workadventure-secret` の `CF_ACCESS_CLIENT_ID` を付けたもの（ブリッジの `BOT_SERVICE_CLIENT_ID` と同じ鍵）。新しい鍵は要らない。rayven-infra の play の `env` で、`CF_ACCESS_CLIENT_ID` を `secretKeyRef` で先に定義し、`RAYVEN_EMPLOYEE_SERVICE_SUBJECTS` を `service:$(CF_ACCESS_CLIENT_ID)` にすれば、値を書き写さずに済む。
  - ログ: 設定を読んだときに `employee_role_service_subjects configured=<件数> rejected=<件数>`。接続ごとに `employee_role_assigned role=<employee|service|none> verified_email=<yes|no>` を 1 行出す（件数で数えるため。人・メール・subject は出さない）。`role=none verified_email=no` は確認済みのメールが無いログイン（12/9 より前のトークンなど）。
- **将来の正本の案**: Google Workspace のグループを OIDC ブリッジが `tags` クレームで出す。rayven-k3s-infra の変更なので、このリポジトリでは実装しない。そうする場合も `rayven-employee` は pusher だけが付ける決まりを保つ（ブリッジのクレームを正本にするときに `EmployeeRole.ts` を変える）。

## サーバー側の防御（back）

既定は無効。`RAYVEN_AREA_BOUNDARY_ENFORCED=true` で有効になる（back の環境変数）。区画は、back が持つ WAM のエリアのうち `restrictedRightsPropertyData` の `readTags`/`writeTags` が空でないもの（`back/src/Model/AreaBoundary.ts`）。入れるのは、どれかのタグを持つ人（クライアントの `hasAreaAccess` と同じ）。形の壊れた `restrictedRightsPropertyData` は誰も入れない区画として扱う。区画の境界線ちょうどは外とみなす（クライアントの当たり判定の手前で止まった人を弾かない）。

| 場面 | 守り方 |
| --- | --- |
| 移動 | 入れない区画の中の座標は受け取らず、最後の正しい位置のまま。他の人にもその位置で見え、近接の輪もその位置で組む。ログは接続ごとに 1 回 `area_boundary_move_rejected` |
| 入室・再接続 | 最初の座標が入れない区画の中なら、地図の外の待機位置 (-100000, -100000) に置く。待機中の人は同じ待機位置にいる人とも、誰とも輪を組まず、次の正しい移動から通常どおり。ログ `area_boundary_join_parked` |
| 近接の輪・境界越しの会話 | 区画の中にいる人と輪を組めるのは、その区画に入れる人だけ。壁の外のインターンと中の社員は半径内でも輪にならない。既にある輪で片方が区画へ入ったら、その人が輪を抜ける。社員どうしは壁をまたいでも組める |
| 会議室 | 入れない区画に重なる会議室のエリアの space には参加できない（back が `Space.addUser` で拒む。ログ `area_boundary_space_denied`）。pusher の再同期でも戻さない。判定は space を作った人の部屋ではなく、読み込まれているすべての部屋の地図から、その space に当たる会議室のエリア（space 名は部屋の URL を混ぜて作るので、その部屋のもの）を全部見て、1 つでも区画に重なれば拒む（同じ名前の会議室が複数あっても見落とさない） |
| 近接の輪の space | 入れない区画の中に立つ人を含む輪の space には参加できない（輪の属する部屋の区画で判定）。参加した後でも、輪の人が動いたとき・誰かが参加したときに読み直し、もう入れない人を space から外す（抜けるよう言われても抜けない改造クライアントの元の参加者を含む。ログ `area_boundary_space_revoked count=<人数>`）。外した人の音声・映像も、space から外す前に切る: P2P（WebRTC）は back が、外す人とつながっているすべての相手（向きを問わない）に、その人を送り手とする `webRtcDisconnectMessage` を送り、相手の社員のクライアントが接続を閉じる（見るだけの参加者でも送れるよう、このサーバー発の取り消しに限り送り手を通知先の一覧からも探す）。通知先の登録（`handleUserToNotifyDeleted`）も消す。LiveKit は back がその参加者を LiveKit の部屋から外す（`removeParticipant`）。どちらも、外される人のクライアントが抜けなくても切れる |
| 字幕 | 字幕（OPS-479・OPS-499）の送り手・受け手（`verifiedMembers`）と、古いタブの判定に使う参加者（`participants`）は、その時点で区画が入れる人だけにする。pusher の再同期では、入れる人だけの字幕の版を記録してから字幕の参加者を読み直す（`onMembershipReset`）。space に入れない人は字幕の参加にも購読にも入らない |
| 録音 | 録音の条件（認証済み 2 人以上・会議室と輪）は変えていない。space に入れない人は録音の対象にもならない |

判定は毎回、back が持つ部屋・地図・輪の状態から読み直す。地図のエリアを編集した場合も次の判定から反映される。

## 変わらないもの

- 制限付きのエリアが無い地図（専用試験マップ `RAYVEN_RECORDING_PROBE_MAP` を含む）と、`RAYVEN_AREA_BOUNDARY_ENFORCED` が無効のときは、これまでと同じ動き。
- 社員の既存の権限（地図の編集の `MAP_EDITOR_ALLOWED_USERS`、`admin`・`editor` のタグ、録音）は変えない。

## 公開の順番（本番の変更はこの PR に含めない）

1. この PR を含むイメージを出す（`RAYVEN_AREA_BOUNDARY_ENFORCED` は無効のまま、制限付きのエリアも無いので動きは変わらない）。
2. pusher の秘密 `RAYVEN_EMPLOYEE_EMAILS` を Infisical に登録する（**秘密の登録なので英寿の承認が要る**。社員の一覧そのものはこのリポジトリ・PR・ログに載せない）。
3. 社員が再ログインして `rayven-employee` が付くことを確かめる。AI 同僚を入れるなら play に `RAYVEN_EMPLOYEE_SERVICE_SUBJECTS` を入れ、`configured=1 rejected=0` と、同僚の再接続の後の `employee_role_assigned role=service` を確かめる（同僚のトークンが 12/9 より前のものなら subject が無いので、入り直させる）。
4. back に `RAYVEN_AREA_BOUNDARY_ENFORCED=true` を入れる。
5. 地図に、社員の棟の全体を覆うエリア（x0 y0 幅 1664 高さ 896）を足し、`readTags=["rayven-employee"]` を付ける（地図の担当、別のチケット・PR）。2 より先に 5 を出すと社員も社員区画に入れなくなる。

## 残るリスク（この PR の範囲外）

- 社員区画の中のアバターと名前は、インターン生の画面にも見える（位置の配信は絞らない）。
- 社員区画の中のエリアに紐づく Matrix のチャット部屋、メガホン（配信）の space は、この PR では区画で絞っていない。社員区画の中にこれらを置かない運用で避ける。
- back が 2 台以上になると、space と部屋が別の back に載ることがあり、会議室の判定ができない（今は 1 台）。
- 一覧の管理は手作業。社員の増減のたびに秘密を更新する。Google Workspace のグループを正本にする案は上の「将来の正本の案」。
- LiveKit のトークンは取り消せない。外された改造クライアントが手元に残したトークン（既定で 6 時間有効。`RAYVEN_RECORDING_CONSENT_REQUIRED=true` なら 30 秒）で LiveKit の部屋に入り直すことは止められない。本番は `MAX_USERS_FOR_WEBRTC=1000` で近接の輪は P2P のため、影響するのは LiveKit を使う会議室だけ。

## 試験（合成データ）

- `back/tests/AreaBoundary.test.ts`: 区画の読み取り、境界線、移動の拒否、入室・再接続の待機位置、壁越しの輪の拒否、区画へ入った社員の輪からの離脱、会議室と輪の space の参加の拒否、再同期での除外、無効時と制限の無い地図で動きが変わらないこと。
- `play/src/pusher/services/EmployeeRole.test.ts`: 一覧の読み取り、一覧にある検証済みメールだけに付くこと、他の経路のタグを捨てること、不明時は付かないこと、許可リストの service subject に完全一致のときだけ付き、他の service・似た形・試験専用の 2 体・人・空の設定には付かないこと、ログにアドレスと subject を出さないこと、クライアントがタグを書き換えられないこと。
