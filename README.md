# FUTARI

同棲カップル2人専用の共有アプリ。固定費・立て替え・買い物リスト・写真・予定を2人で共有します。

- Googleアカウントでログイン（許可した2人だけが使える）
- 片方が編集すると、もう片方の画面にも即座に反映（Firestore のリアルタイム同期）
- **固定費**: 毎月 家賃・電気代・ガス代・水道代 を自動で用意。金額（テンキーで入力）、どっちが払ったか、支払済み・精算済み、領収書の写真を記録し、2人で割った金額と精算額を表示
- **立て替え**: スーパーなどで立て替えた金額を、レシートや買ったものの写真と一緒に記録。分け方（半分ずつ・全額相手の分・負担の割合）を選んで精算
- **精算**: 固定費と立て替えの未精算を合わせて、最後に誰が誰にいくら渡せばよいかを表示。まとめて精算済みにできる（ホームにも表示）
- **TODO**: 2人のやることを担当・期限つきで管理
- **AIに質問**: Gemini に固定費・立て替え・買い物・TODO・予定・写真の情報について質問できる（APIキーは各自のスマホにだけ保存）
- **買い物リスト**: 買いたいものをメモして、買ったらチェック
- **写真**: アプリで撮った写真がそのまま2人で見られる（縮小して Firestore に保存。Firebase Storage は不要）
- **予定**: カレンダーに2人の予定を入れる
- ビルドなしの静的サイト。GitHub Pages でそのまま公開できる

## セットアップ

### 1. Firebase プロジェクトを用意する

新しく作っても、**すでにある別のプロジェクトを使い回しても** 大丈夫です（プロジェクト数の上限に達している場合は使い回してください）。
このアプリのデータはすべて `apps/randk/` の下（`js/firebase-config.js` の `dataRoot` で変更可）。

```
apps/randk/members/{uid}                 名前・メール（ログイン時に自動登録）
apps/randk/settings/main                 shares: { uid: 負担割合% }
apps/randk/months/{YYYY-MM}              initialized: その月の項目を作成済みか
apps/randk/months/{YYYY-MM}/bills/{id}   category, name, amount, dueDate, payer, paid, settled, note, receiptCount
apps/randk/expenses/{id}                 title, date, amount, payer, split（half/other/share）, note, settled, receiptCount
apps/randk/receipts/{id}                 bill（YYYY-MM/billId か expense/{id}）, thumb, createdBy, createdMs
apps/randk/receiptData/{id}              data（拡大表示用の領収書画像）
apps/randk/todos/{id}                    text, done, assignee, due, note, createdBy
apps/randk/shopping/{id}                 text, done, createdBy
apps/randk/photos/{id}                   thumb（一覧用の小さい画像）, caption, createdBy, createdMs
apps/randk/photoData/{id}                data（拡大表示用の画像、1600px 程度の JPEG）
apps/randk/events/{id}                   title, date, time, endTime, place, note, createdBy
```

## ファイル構成

```
index.html
css/style.css
js/app.js               ログイン・画面切り替え・共有状態
js/firebase.js          Firebase SDK の読み込み
js/firebase-config.js   Firebase の設定値
js/icons.js             SVG アイコン
js/util.js
js/image.js             画像の縮小・全画面表示（写真と領収書で共通）
js/views/home.js        トップ画面（今月の状況・これからの支払い・メニュー）
js/views/money.js       固定費（支払い一覧・精算）
js/views/expenses.js    立て替え（立て替えの記録）
js/views/settle.js      精算（固定費と立て替えを合わせた精算）
js/settlement.js        精算額の計算と、精算に使うデータの購読
js/views/todo.js        TODO
js/views/ask.js         AIに質問（トップ画面右上から開く）
js/gemini.js            Gemini API の呼び出しと、アプリのデータを文章にまとめる処理
js/views/shopping.js    買い物リスト
js/views/photos.js      写真
js/views/calendar.js    予定（カレンダー）
js/views/settings.js    設定（トップ画面右上から開く）
scripts/stamp.py        公開前に実行するキャッシュ対策
firestore.rules         セキュリティルール
```

## 機能を追加するには

`js/views/` に `mount(el, { store, db, navigate })` を持つファイルを作り、`js/app.js` の `VIEWS` に1行追加すると、下のタブとトップ画面のメニューに並びます。
データは `col('memos')` のように `js/firebase.js` の `col` / `ref` で保存すれば `apps/randk/` の下に入り、`firestore.rules` はそのまま2人だけに制限されます。
