# Changelog

## 0.16.33

### 修正

- `apply` を実行する利用者の、データベースの CLI の設定ファイルにより、適用されていない migration を applied と記録する不具合を修正しました（#141）。**影響する版: 0.1.1 〜 0.16.32（MySQL・SQLite は 0.8.0 から）**。該当するのは次の設定です。`verify` の結果も影響を受けていました。
  - PostgreSQL: `.psqlrc`・全体の `psqlrc` の `\set AUTOCOMMIT off`。`COMMIT` の無い migration の変更が残りません
  - MySQL: `.my.cnf`・`/etc/my.cnf` などの `[client]`・`[mysql]` の `init-command` で自動コミットを切る、またはトランザクションを開始する設定（`COMMIT` の無い行の変更が残りません）と、`force`（失敗した SQL があっても成功とします）
  - SQLite: `.sqliterc` のトランザクションを開始する記述

### 確認が必要な利用者

- **影響を受けていたかの確かめ方**: `apply` を実行する環境で確認してください。該当する場合は、applied の記録と DB の内容を照合してください。
  - PostgreSQL: `psql -At -c '\echo :AUTOCOMMIT'` が `on` なら影響はありません（`.psqlrc` が無ければ `on` です）
  - MySQL: `mysql --print-defaults` の出力に `--init-command`（`--init_command` と表示される場合もあります）・`--force` が無ければ影響はありません
  - SQLite: `~/.sqliterc` が無ければ影響はありません
- **設定ファイルの内容を migration で使っている場合**: 次の設定は、migration の実行に使われなくなります。必要な設定は、migration のファイルか、データベースの側（PostgreSQL の `ALTER ROLE ... SET` など）に書いてください。
  - PostgreSQL の `psqlrc` の全て（`search_path` など）
  - MySQL の `force` と、`init-command` のうち自動コミットとトランザクションの開始。時間帯・文字コードなど、`init-command` の他の設定と、TLS などの接続の設定は、従来どおり使います
  - SQLite の `.sqliterc` の全て

## 0.16.32

### 先に確認が必要な利用者

- **MySQL で `apply --from-baseline` を使う場合**: 0.6.0 〜 0.16.31 は、データのある DB に対して実行すると、`schema.sql` にある表を削除して作り直します（終了コードは 0 でした）。更新するまで、データのある DB に対して実行しないでください。0.16.32 は何も削除せず、既存の表があれば失敗します。
- **SQLite を使い、設定ファイルと別のフォルダで実行している場合**: `connection.database` の相対パスは、設定ファイルのフォルダを基準に解決します。従来はカレントのフォルダが基準でした。従来の DB を使い続けるには、設定のパスを書き直してください。環境変数 `SQLITE_DATABASE` の基準は変わりません。

### 成功していた CI が、失敗に変わる場合

いずれも、従来は適用・検査がされないまま成功と表示していた状態です。

| 失敗に変わる条件 | 確かめ方 | 直し方 |
|---|---|---|
| `migrationsDirs` のフォルダに、命名規則に合わない `.sql` がある（seed や補助の SQL、`20260510__x.sql` のような時刻の無い名前、ハイフンを含む名前）。「.」で始まるファイルは対象外。Migration Group の中の phase 以外の `.sql`、phase のファイルを持つ命名規則に合わないフォルダも同じ | `migraguard check`（該当するファイルを全て表示します） | migration でない SQL は別のフォルダに移す。migration なら名前を直す。従来は適用されていないため、適用してよい内容かを先に確認する |
| `migrationsDirs` のフォルダが 1 つも存在しない | `migraguard check` | 設定のパスを直すか、フォルダを作る |
| 別々の `migrationsDirs` に同じ名前のファイルがある | `migraguard check` | 片方の名前を変える。従来は片方が適用されず、もう片方が 2 回適用されていたため、DB の状態を確認する |
| DAG で、`depends-on`・`dependencies` が存在しないファイルを指す | `migraguard deps` | 名前を直す。`baseline` で `schema.sql` に移したファイルを指す場合は `baseline` と書く |
| DAG で、依存が循環している | `migraguard deps` | 不要な依存を除く |
| 未記録か、まだ変更できるファイルが、`BEGIN`・`START TRANSACTION` を閉じずに終わる | `migraguard lint` | `COMMIT;` を加える。PostgreSQL・MySQL では、従来の適用で変更が取り消されているため、DB の状態を確認する |
| 未記録か、まだ変更できるファイルの、`DO` ブロック・`WITH` の中の文が規則に反する。`RESET` の後に DDL がある、`DROP COLUMN ... CASCADE`、view の `UNION` の `SELECT *`、別のスキーマの表への `CONCURRENTLY` の無い索引も同じ | `migraguard lint` | 表示される案内に従う。意図した操作なら `-- migraguard:allow <規則>` を書く |
| `lint.customRulesDir` のフォルダ・ファイルを読み込めない | `migraguard lint` | パスか、規則のファイルの誤りを直す |
| `gate --contract-file` のファイルに `requiredSchemaState`・`forbiddenSchemaState` のどちらも無い | `migraguard gate --contract-file <path>` | キーの名前を直す。片方だけの誤りは検出できない |
| linear で、記録済みの最後のファイルより前の日時のファイルを `squash` する | `migraguard check` | 後の日時の名前に変える。公開済みのファイルを後から記録する場合は `squash --record-only` を使う |
| 適用した後に変更したファイルを `verify` する | `migraguard verify` | 再実行できる内容に直す |
| MySQL の `verify` で、シャドー DB を作成・復元できない | `migraguard verify` | 表示される MySQL のエラーに従い、権限などを直す |

`lint` は、記録済みで変更できないファイルを従来どおり検査しません。

### 結果が変わる場合

- MySQL で view・trigger・partition を使う DB の `schema.sql` は、`migraguard dump` で作り直してください。従来はその定義が欠けていたため、更新の後の `diff` は差を報告します。
- PostgreSQL で、関数の本体に `SET `・`--` で始まる行がある場合も、同じく `migraguard dump` で作り直してください。
- 0.16.31 以前の `baseline` の後に `dump` をしていない `schema.sql` は、履歴のコメントのため `diff` が差を報告します（従来と同じ）。`migraguard dump` で直ります。履歴は `metadata.json` にあります。
- DAG で、同じ view・関数を複数のファイルが作成する場合、参照するファイルは、それより前の最も近い作成者に依存します。後の `CREATE OR REPLACE` だけが作成者の場合は、依存を `depends-on` で指定してください。変更できるファイルの判定（末端のファイル）が変わる場合があります。
- `naming.pattern` で `{description}` を `{timestamp}` より前に置いている場合、適用の順が日時の順になります（従来は説明の文字順でした）。適用済みの DB と記録済みの `metadata.json` は、そのまま使えます。従来の順で最後だったファイルを、記録した後に修正していた場合だけ、`check` が不一致で失敗します。`metadata.json` の `migrations` からそのファイルの項目を除き、`migraguard squash --record-only` で今の内容を記録してください。
- 0.16.31 以前に、記録済みの最新のファイルを修正してから次のファイルを記録し、`check` が不一致で失敗している場合も、同じ手順（項目を除いて `squash --record-only`）で直ります。
- `baseline --keep-since` は、指定したファイル・グループより後の日時のファイルを全て残します。引数なしの場合も、Migration Group の一部の phase だけを削除しません。

### 修正

- `apply --from-baseline` が、`dump`・`baseline` の作る `schema.sql` を空の DB に適用できない不具合を修正しました（PostgreSQL・MySQL・SQLite）。`schema.sql` の適用に失敗した時は、理由を表示して終了し、残りの migration を適用しません（#127）。
- `apply --dry-run` が DB を変更しないようにし、一覧を実際の適用と一致させました。適用が停止する箇所も表示します（#128）。
- ロックを持つ接続が切れた時、実行中の SQL を取り消して終了します。従来は SQL が実行を続け、次の `apply` と同時に実行される場合がありました（#129）。
- `psql`・`mysql`・`sqlite3` を起動できない時は、failed と記録せずにエラーで終了します（#129）。
- PostgreSQL で、環境変数 `PGSERVICE`・`PGHOSTADDR` により、migration と記録が別の DB に入る場合がある不具合を修正しました（#129）。
- `resolve` が Migration Group の状態に反映されない不具合と、`advance <group> switch completed` の後の `apply` が「tampered」で失敗する不具合を修正しました。後者で失敗している DB は、同じ `advance` をもう一度実行すると回復します。存在しないグループの `advance` は失敗します（#130）。
- `baseline` が、残すべきファイルを削除する不具合を修正しました。存在しない名前の `--keep-since` は失敗します（#131）。
- `baseline` の直後に `diff` が差を報告する不具合と、`schema.sql` から関数の本体の行・MySQL の view・trigger・partition の定義が欠ける不具合を修正しました。MySQL の `diff` は、連番の現在値（`AUTO_INCREMENT=`）の差を無視します（#132）。
- 記録済みの最新のファイルを修正した後に `check` が失敗し、直せない不具合を修正しました。`squash` が checksum を更新します。`squash` の出力の名前は `naming.pattern` に従います（#133）。
- `verify` が、適用後に変更したファイルと、MySQL のシャドー DB の失敗を見逃す不具合を修正しました（#134）。
- 名前・依存・設定の誤りを無視して成功する不具合を修正しました（#135）。
- DAG で、後の `CREATE OR REPLACE` により適用の順が逆になる不具合を修正しました（#136）。`deps` が、`IF` を含む正しい `DO` ブロックを解析できないと警告する不具合も修正しました。
- `lint` の規則を、`DO` ブロック・`WITH` の中の文と、各規則の説明の全ての形に適用します。`contract-requires-allow-directive` は、案内のとおりの `migraguard:allow` があれば成功します。閉じていないトランザクションを報告する規則 `ban-unterminated-transaction` を加えました（#129・#137）。
- SQLite の `status`・`group-status` の時刻が、時差の分ずれる不具合を修正しました（#138）。
- `audit-workflow` に渡す `metadata.json`・`schema.sql` の状態の誤りを修正しました。LLM に渡す内容を 16 KB で切った時は、警告を表示します。`implement` は、`naming.pattern` に合わない名前のファイルを書き込みません（#139）。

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
