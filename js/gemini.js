import { col, getDocs, query, orderBy, limit } from './firebase.js';
import { monthKey, shiftMonth, todayStr, yen } from './util.js';
import { cat, summarize, shareFor, isFixedAmount, payDayLabel, dueOffset } from './views/money.js';
import { computeSettlement, splitOf, expenseOwed } from './settlement.js';

// Gemini の APIキーは、この端末のブラウザにだけ保存する（Firestore やリポジトリには置かない）
const KEY_STORAGE = 'futari.geminiKey';
const MODEL_STORAGE = 'futari.geminiModel';
export const DEFAULT_MODEL = 'gemini-flash-latest';
const API = 'https://generativelanguage.googleapis.com/v1beta/models';

const read = (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
const write = (k, v) => { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch { /* 保存できない環境 */ } };

export const getApiKey = () => read(KEY_STORAGE);
export const setApiKey = (v) => write(KEY_STORAGE, v.trim());
export const getModel = () => read(MODEL_STORAGE) || DEFAULT_MODEL;
export const setModel = (v) => write(MODEL_STORAGE, v.trim() === DEFAULT_MODEL ? '' : v.trim());

const WEEK = ['日', '月', '火', '水', '木', '金', '土'];

// アプリ内のデータを、Gemini に渡す文章にまとめる
export async function buildContext(store) {
  const name = (uid) => (uid ? store.name(uid) : '未定');
  const now = new Date();
  const thisMonth = monthKey();
  const months = Array.from({ length: 8 }, (_, i) => shiftMonth(thisMonth, i - 6));
  const [billSnaps, expenseSnap, shopping, todos, events, photos] = await Promise.all([
    Promise.all(months.map((m) => getDocs(col('months', m, 'bills')))),
    getDocs(col('expenses')),
    getDocs(col('shopping')),
    getDocs(col('todos')),
    getDocs(col('events')),
    getDocs(query(col('photos'), orderBy('createdMs', 'desc'), limit(30))),
  ]);
  const docs = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const lines = [];
  const members = store.memberList();

  lines.push(`今日: ${todayStr()}（${WEEK[now.getDay()]}） ${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`);
  lines.push(`質問している人: ${store.name(store.user.uid)}`);
  lines.push(`メンバー: ${members.map((m) => `${m.name}（負担割合 ${shareFor(store, m.uid)}%）`).join('、')}`);

  lines.push('\n## 固定費（家賃・光熱費など、月ごと）');
  months.forEach((m, i) => {
    const bills = docs(billSnaps[i]);
    if (!bills.length) return;
    const s = summarize(bills, store);
    lines.push(`### ${m}（合計 ${yen(s.total)}、支払済み ${yen(s.paidTotal)}）`);
    bills.forEach((b) => {
      const status = b.settled ? '精算済み' : b.paid ? '支払済み・未精算' : '未払い';
      lines.push(`- ${b.name || cat(b.category).label}: ${b.amount != null ? yen(b.amount) : '金額未入力'}、${status}、払う人: ${name(b.payer)}`
        + `${b.dueDate ? `、期限 ${b.dueDate}` : ''}${b.payDay ? `、支払日 ${payDayLabel(b.payDay, dueOffset(b))}` : ''}${b.method ? `、支払い方法 ${b.method}` : ''}${isFixedAmount(b) ? '、金額は毎月固定' : ''}${b.receiptCount ? `、領収書${b.receiptCount}枚` : ''}${b.fixedNote ? `、毎月のメモ: ${b.fixedNote}` : ''}${b.note ? `、この月のメモ: ${b.note}` : ''}`);
    });
    if (s.rows) {
      lines.push(`  負担額（割合で割った額）: ${s.rows.map((r) => `${r.name} ${yen(r.burden)}（支払った額 ${yen(r.paid)}）`).join('、')}`);
      if (s.pending.length && s.amount > 0) lines.push(`  未精算: ${s.debtor.name} → ${s.creditor.name} に ${yen(s.amount)}`);
    }
  });

  const expenses = docs(expenseSnap).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  lines.push('\n## 家計簿（立て替えた買い物、新しい順、最大60件）');
  expenses.slice(0, 60).forEach((e) => {
    lines.push(`- ${e.date} ${e.title || '立て替え'}: ${yen(e.amount)}、立て替えた人: ${name(e.payer)}、分け方: ${splitOf(e).label}`
      + `、相手の負担分 ${yen(expenseOwed(e, store))}、${e.settled ? '精算済み' : '未精算'}${e.receiptCount ? `、写真${e.receiptCount}枚` : ''}${e.note ? `、メモ: ${e.note}` : ''}`);
  });
  if (members.length === 2) {
    const s = computeSettlement({ months: months.map((m, i) => ({ month: m, bills: docs(billSnaps[i]) })), expenses }, store);
    lines.push('\n## 精算まとめ（固定費の支払済み・未精算と、家計簿の未精算を合わせたもの）');
    lines.push(s.count
      ? `固定費${s.bills.length}件・立て替え${s.expenses.length}件。${s.net.amount ? `${s.net.debtor.name} → ${s.net.creditor.name} に ${yen(s.net.amount)} 渡せば精算完了` : '貸し借りなし'}`
      : '精算するものはありません');
  }

  const shop = docs(shopping);
  lines.push('\n## 買い物リスト');
  lines.push(`まだ買っていない: ${shop.filter((x) => !x.done).map((x) => x.text).join('、') || 'なし'}`);
  lines.push(`買ったもの: ${shop.filter((x) => x.done).map((x) => x.text).join('、') || 'なし'}`);

  lines.push('\n## TODO');
  docs(todos).forEach((t) => {
    lines.push(`- [${t.done ? '完了' : '未完了'}] ${t.text}、担当: ${t.assignee ? name(t.assignee) : '2人'}${t.due ? `、期限 ${t.due}` : ''}${t.note ? `、メモ: ${t.note}` : ''}`);
  });

  lines.push('\n## 予定');
  docs(events).sort((a, b) => a.date.localeCompare(b.date) || (a.time || '').localeCompare(b.time || '')).forEach((e) => {
    lines.push(`- ${e.date} ${e.time ? `${e.time}${e.endTime ? `-${e.endTime}` : ''}` : '終日'} ${e.title}${e.place ? `（${e.place}）` : ''}${e.note ? `、メモ: ${e.note}` : ''}、登録: ${name(e.createdBy)}`);
  });

  lines.push('\n## 写真（新しい順、最大30枚）');
  docs(photos).forEach((p) => {
    const d = new Date(p.createdMs);
    lines.push(`- ${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${name(p.createdBy)}が追加${p.caption ? `「${p.caption}」` : ''}`);
  });
  return lines.join('\n');
}

const SYSTEM = `あなたは同棲カップル2人用の共有アプリ「FUTARI」のアシスタントです。
下の「アプリのデータ」をもとに、日本語で簡潔に答えてください。
- 金額は「¥1,234」の形で書く。計算するときは途中の式も短く示す
- データにないことは推測せず「アプリにはその情報がありません」と伝える
- 一般的な相談（節約のコツ、デートの提案など）には普通に答えてよい
- 箇条書きは「- 」を使う。見出しや表は使わない`;

// 指定したモデルが使えないときに順番に試すモデル
const FALLBACK_MODELS = ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-flash-lite-latest', 'gemini-2.5-flash-lite'];

async function apiError(res) {
  let message = '';
  try { message = (await res.json()).error?.message || ''; } catch { /* 本文なし */ }
  const err = new Error(message || `HTTP ${res.status}`);
  err.status = res.status;
  return err;
}

// このAPIキーで使える、文章を生成できるモデルの一覧
export async function listModels() {
  const res = await fetch(`${API}?pageSize=1000`, { headers: { 'x-goog-api-key': getApiKey() } });
  if (!res.ok) throw await apiError(res);
  const { models = [] } = await res.json();
  return models
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((name) => /^gemini/.test(name) && !/embed|image|tts|audio|live|vision|robotics|computer/.test(name));
}

// モデルが存在しない・使えない・そのモデルの無料枠がない、のどれかなら別のモデルを試す
const canTryOther = (err) => err.status === 404
  || (err.status === 400 && /model|not (found|supported)/i.test(err.message))
  || (err.status === 403 && /model/i.test(err.message))
  || (err.status === 429 && /limit: ?0|free_tier|quota/i.test(err.message));

// 会話（[{ role: 'user'|'model', text }]）を送り、返答を少しずつ onText に渡す
export async function ask(history, context, onText, signal) {
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: `${SYSTEM}\n\n# アプリのデータ\n${context}` }] },
    contents: history.map((m) => ({ role: m.role, parts: [{ text: m.text }] })),
  });
  const request = (model) => fetch(`${API}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': getApiKey() },
    body,
    signal,
  });

  const tried = new Set();
  let candidates = [getModel(), ...FALLBACK_MODELS];
  let listed = false;
  let firstError = null;
  let res = null;
  while (!res) {
    const model = candidates.find((m) => !tried.has(m));
    if (!model) {
      // 候補が全部だめなら、キーで使えるモデルの一覧から flash 系を探す
      if (listed) throw firstError;
      listed = true;
      try {
        const available = await listModels();
        candidates = [...available.filter((m) => /flash/.test(m)), ...available];
      } catch {
        throw firstError;
      }
      continue;
    }
    tried.add(model);
    const r = await request(model);
    if (r.ok) {
      res = r;
      if (model !== getModel()) setModel(model);
      break;
    }
    const err = await apiError(r);
    err.model = model;
    firstError ??= err;
    if (!canTryOther(err)) throw err;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split('\n');
    buffer = events.pop();
    for (const line of events) {
      if (!line.startsWith('data:')) continue;
      try {
        const json = JSON.parse(line.slice(5));
        const part = json.candidates?.[0]?.content?.parts?.map((p) => (p.thought ? '' : p.text || '')).join('') || '';
        if (part) {
          text += part;
          onText(text);
        }
      } catch { /* 途中で切れた行は次の読み込みで続きが来る */ }
    }
  }
  return text;
}

export function errorMessage(err) {
  if (err.name === 'AbortError') return '';
  const msg = err.message || '';
  const friendly = friendlyMessage(err, msg);
  return msg && !friendly.includes(msg) ? `${friendly}\n\n詳細: ${msg}` : friendly;
}

function friendlyMessage(err, msg) {
  if (err.status === 400 && /API key/i.test(msg)) return 'APIキーが正しくありません。設定画面で確認してください。';
  if (err.status === 403) return 'このAPIキーでは使えません。キーの権限を確認してください。';
  if (err.status === 404) return `モデル「${err.model || getModel()}」が使えませんでした。設定画面で別のモデルを選んでください。`;
  if (err.status === 429) return '利用回数の上限に達しました。無料枠は1日の回数に上限があります。時間をおいて試すか、設定画面で別のモデルを選んでください。';
  if (err.status >= 500) return 'Gemini 側で問題が起きています。少し時間をおいて試してください。';
  if (err instanceof TypeError) return '通信できませんでした。電波の状態を確認してください。';
  return 'エラーが発生しました。';
}
