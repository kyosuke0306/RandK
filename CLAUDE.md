# FUTARI（RandK）

カップル2人用の家計共有アプリ。ビルドなしの静的サイト（ES Modules）+ Firebase（Google ログイン・Firestore）。
GitHub Pages（`main` / root）で https://kyosuke0306.github.io/RandK/ に公開している。

## 話し方（ユーザーの指示）

ユーザーへの返事・説明は、いつも日本語で書く。

## 修正を反映するとき（ユーザーの指示）

修正してテストが通ったら、確認を取らずに `main` へ反映して公開する。

1. `python3 scripts/stamp.py` を実行する（JS/CSS の URL にハッシュを付けてキャッシュを回避。忘れると古い版が表示される）
2. `main` にコミットして `git push origin main`
3. 公開URLで新しいファイルが配信されたか確認する

## 決まりごと

- UI は日本語。絵文字は使わず、アイコンは `js/icons.js` の SVG を使う
- Firestore のデータはすべて `apps/randk/` の下（`js/firebase.js` の `col` / `ref` を使う）。Firebase プロジェクト `kakarituke` を他アプリと共用しているため
- 本物のメールアドレスをリポジトリに書かない（`firestore.rules` は見本。実際のルールは Firebase コンソールで管理）
- 画面は ホーム / 固定費 / 立て替え / TODO / 買い物 / 写真 / 予定（下のタブ）と 精算・質問・設定（`tab: false`）
  - 固定費（`money.js`、`months/{YYYY-MM}/bills`）：家賃・光熱費など毎月の支払い
  - 立て替え（`expenses.js`、`expenses`）：スーパーなどの立て替えを写真つきで記録
  - 精算（`settle.js`）：固定費の支払済み・未精算と立て替えの未精算を合わせた精算額。計算は `js/settlement.js`（ホームのカードも同じ）
- AIに質問は Gemini API をブラウザから直接呼ぶ。APIキーは localStorage にだけ保存し、Firestore やリポジトリには置かない。新しいデータを追加したら `js/gemini.js` の `buildContext` にも加える
- 写真は Firebase Storage（Blaze プラン必須）を使わず、縮小して Firestore の `photos`（サムネイル）と `photoData`（拡大用）に保存している。領収書も同じ方式で `receipts` / `receiptData`（処理は `js/image.js`）。立て替えの写真も `receipts` に `bill: "expense/{id}"` で保存
- 金額の入力はテキスト入力を使わず、テンキー（`money.js` の `openKeypad`）で入力する
- 新しい機能は `js/views/` に `mount(el, { store, db, views, navigate })` を作り、`js/app.js` の `VIEWS` に追加する
