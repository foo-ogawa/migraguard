# Changelog

## 0.16.31

### 修正

- `apply` が、Migration Group（expand/contract）の backfill の完了が記録される前に switch・contract を適用する不具合を修正しました。旧い列を削除する contract では、データが失われる場合がありました。**影響する版: 0.6.0 〜 0.16.30**。単独の `.sql` だけを使うプロジェクトは影響を受けません。
- backfill の完了の後の 1 回の `apply` が、switch に続けて contract も適用する不具合を修正しました。contract は、同じグループの前の phase を適用した回には適用せず、次の `apply` で適用します。
- `apply-phase`・`advance` も同じ判定を使います。前の phase のファイルがグループにあり、完了が記録されていない場合は失敗します。
- DAG で、完了していないグループに依存するファイル（別のグループの phase を含む）を適用しません。グループの expand を適用した回と、expand を適用できなかった回も同じです。未適用のまま保留したファイルに依存するファイルも、適用しません。
- 同じ時刻の記録が複数ある場合（SQLite の時刻は秒の単位）、後の記録を最新とします。従来は、同じ 1 秒の中の `backfill running` と `completed` の、`completed` が無視されていました。

### 確認が必要な利用者

Migration Group を使っている場合は、次を確認してください。

- **過去に適用したグループ**: `migraguard group-status` で、`contract` が `applied`、`backfill` が `not_applied` のグループに `2_backfill.sql` があれば、backfill の前に旧い構造が削除されています。新しい列の値を確認してください。旧い列の値が必要な場合は、バックアップからの復元が必要です。該当するグループがあっても、0.16.31 の `apply` は新たに失敗しません。
- **進行中のグループ**: `apply` は、保留した phase と理由、次に実行するコマンドを表示します（終了コードは 0 のまま）。backfill の完了の後に `migraguard advance <group> backfill completed` を記録してください。
- **`apply` を 1 回だけ実行する手順**: backfill の無いグループも、contract の適用には 2 回目の `apply` が必要です。
- **空の DB に migration を最初から適用する環境（CI・開発用など）**: backfill を持つグループは expand で止まります。`apply` → `migraguard advance <group> backfill running` → `migraguard advance <group> backfill completed` → `apply`（switch）→ `apply`（contract）の順に実行してください。linear で、グループより後のファイルが contract の結果を前提とする場合は、グループを追加した commit で上の手順を終えてから、最新の commit で `apply` を実行してください（docs/expand-contract.md の Building a new database）。DAG で、`4_contract.sql` の無いグループは完了しないため、依存するファイルは保留のままです。contract を追加しない場合は、`migraguard advance <group> contract completed` を記録してください。
- **旧い列を一定の期間残す場合**: switch を適用した次の `apply` は、別の migration のための実行でも contract を適用します。`4_contract.sql` を後の PR で追加してください（docs/expand-contract.md の Complete Lifecycle Example）。

## 0.16.30

### 依存

- 開発時の依存 `minimatch` を 11.0.10 に更新しました（GHSA-3924-r96c-gp9w）。公開する package の動作に変更はありません。

## 0.16.29

### 公開

- npm への公開を Trusted Publishing（GitHub Actions の OIDC）に切り替えました。機能の変更はありません。

## 0.16.28

### 挙動の変更

- `lint` は、構文を解析できない migration のファイルを、全ての方言（PostgreSQL・MySQL・SQLite）でファイル名とともに失敗とします（exit 1。契約 `cli-contract.yaml` の lint の exit 1 の定めのとおり）。従来は、解析できない文に規則を適用せず、合格（exit 0）としていました。backfill の placeholder（`:batch_start`・`:batch_end` などの `:name` の形）は値として読むため、解析の妨げになりません。node-sql-parser が解析できない MySQL・SQLite の構文を含むファイルも、失敗となります。
- checksum の正規化は、設定の方言の字句規則に従います。PostgreSQL の checksum は変わりません。MySQL・SQLite で次の字句を含むファイルは checksum が変わり、記録済みのファイルは `check` で不一致となります: MySQL の実行される comment（`/*! … */`・`/*M! … */`）、入れ子に見える block comment、MySQL の文字列の backslash の escape、空白の続かない `--`（MySQL）、`#` の comment の中の引用符・comment の記号（MySQL）、backtick・`[…]` の識別子の中の comment の記号。
- `implement`・`propose-expand-contract` は、新しいファイルだけを作成します。出力先に同じ名前のファイル・symlink がある場合は、書き込まずに失敗します。
- LLM のコマンドの agent には、ファイルの読み取りの道具を付与しません（文脈はプロンプトに含まれます）。
- Node の要件を `>=22.13.0` とします（出力の色の付け方を `node:util` の `styleText` で判定するため）。

### 修正

- `baseline` が schema.sql の先頭に履歴のコメントの代わりに `[object Promise]` を書き込む不具合を修正しました。
- `verify` が shadow DB への復元に使うダンプの一時ファイルを、所有者だけが読める mode で作成します。
- `deps` は、ファイル全体を構文解析できない場合も、解析の失敗として表示します。

### 依存

- `chalk` を dependencies から削除しました。
- CLI の bundle に同梱する `agent-contracts-runtime` を 0.36.18（`agent-contracts` 0.35.14）に更新しました。
