# PineTS チャート GitHub Pages 試作（Actions 事前計算方式）

NQ=F（CME ナスダック100先物）の Time Cycle Analyzer 13 を、ブラウザではなく
GitHub Actions 上で PineTS により事前実行し、結果を GitHub Pages に
静的チャートとして公開する試作です。

> **時間窓（ボックス）は未検証の表示です。** 予測の正確さが検証されたものではありません。

## 構成

```
.github/workflows/pages.yml   Actions ワークフロー（定期実行＋デプロイ）
src/TimeCycleAnalyzer13.pine  ローカル開発用 Pine ソース（gitignore 済み、公開しない）
scripts/build.mjs             Yahoo 取得 → 4H リサンプル → PineTS 実行 → dist/ 生成
public/index.html             チャート画面（外部リクエストなし、data.json のみ読む）
package.json / package-lock.json  pinets 0.13.1 固定
dist/                         生成物（gitignore 済み。index.html + data.json）
```

流れ:

1. Actions が平日（UTC 月〜金）毎時0分、`workflow_dispatch` 手動実行、
   `main` への push で起動します。
2. `scripts/build.mjs` が Yahoo Finance から NQ=F の 60分足（730日）と
   日足（2000年〜、2年チャンク）を取得し、4時間足を NY 17:00 起点で
   リサンプルして、PineTS で 1H（ピボット長16）/ 4H（8）/ 1D（10）を実行します。
   PineTS の制約回避パッチは実行時の文字列にのみ適用し、Pine ファイル自体は
   書き換えません。
3. 結果（直近600バー、ボックス、端ラベル、統計テーブル、直近ピボット、
   生成時刻）を `dist/data.json` に書き、`public/index.html` をコピーします。
4. `dist/` が GitHub Pages にデプロイされます。画面は 1H/4H/1D タブ切替、
   ドラッグ移動、ホイール／ピンチ拡大縮小、スマホ幅対応です。

取得・実行に失敗した場合、ビルドはエラー終了しデプロイ自体が行われません。
**前回公開済みサイトがそのまま残ります**（古いデータで上書きされません）。
画面には生成時刻（JST）が表示されるので、鮮度はそこで確認できます。

## デプロイ手順

Pine ソースは公開リポジトリに置かず、Actions Secret から注入します
（2026-12-13 tanaka 判断）。

1. GitHub に public リポジトリを作成し、このフォルダの中身
   （`src/*.pine` と `dist/`、`node_modules/` を除く）を `main` に push する。
2. **Settings → Secrets and variables → Actions → New repository secret** で
   名前 `PINE_SOURCE`、値に TimeCycleAnalyzer13.pine の全文を登録する。
3. **Settings → Pages → Build and deployment → Source** を
   **GitHub Actions** に設定する。
4. Actions タブでワークフローが成功すれば、`https://<ユーザー名>.github.io/<リポジトリ名>/`
   で公開されます。手動更新は Actions タブの **Run workflow** から。
   Pine ソースを更新したら Secret の値を差し替えて再実行する。

## ⚠ 重要な警告

### Pages サイトは公開されます。Pine ソースの公開範囲に注意

- **GitHub Pages のサイト自体は、private リポジトリからでも原則公開**です
  （アクセス制限付き Pages は Enterprise プランの機能）。
- private リポジトリからの Pages 公開は有料プラン（Pro 以上）が必要です。
  **Free プランでは public リポジトリが必須**で、その場合
  `src/TimeCycleAnalyzer13.pine` を含むリポジトリ全体が誰でも読める状態になります。
- この構成では Pine ソースは Secret `PINE_SOURCE` から注入され、
  リポジトリにもサイトにも含まれません。公開されるのは計算結果
  （チャート・ボックス・統計表）だけです。
- Secret の値は Actions 実行ログではマスクされますが、ワークフローを
  書き換えられる権限を持つ人は取り出せます。リポジトリへの書き込み
  権限は自分だけに保ってください。

### Yahoo Finance は非公式 API

- 使っている `query1.finance.yahoo.com/v8/finance/chart` は非公式エンドポイントで、
  仕様変更・遮断があり得ます。特に **Actions の IP からは HTTP 429
  （レート制限）になる可能性**があります。
- 429 等で取得に失敗した回はビルドが落ち、前回サイトが残ります。
  連続して失敗する場合はデータ源の見直しが必要です。
- Yahoo の利用規約上、再配布に当たる公開利用はグレーです。個人利用の範囲で
  判断してください。

### スケジュール実行の遅延

- GitHub の `schedule` は混雑時に数分〜数十分遅れたり、スキップされたりします。
  「毎時ちょうどに更新」は保証されません。
- cron は UTC 基準です。現在の設定 `0 * * * 1-5` は JST で
  月曜09:00〜土曜08:00 の毎時実行に相当します（週末の米国市場休場中も
  土曜朝まで動きます。不要なら調整してください）。

### ライセンス

- PineTS（pinets）は AGPL-3.0 です。この試作はビルド時に実行するだけで
  ブラウザには同梱していませんが、公開形態によっては条件確認が必要です。

## ローカル実行

```bash
npm ci
npm run build            # Yahoo から実データ取得して dist/ 生成
```

オフライン確認（キャッシュ済み `nq_60m.json` / `nq_1d.json` があるディレクトリを指定）:

```bash
OFFLINE_DATA_DIR=../pinets-test npm run build
# または
npm run build:offline    # ../pinets-test を参照するショートカット
```

生成後は `dist/` を任意の静的サーバーで配信して確認できます
（`file://` 直開きでは `data.json` の fetch が CORS で失敗します）。
