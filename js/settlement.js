import { col, onSnapshot, getDocs } from './firebase.js';
import { monthKey, shiftMonth } from './util.js';
import { shareFor } from './views/money.js';

// 固定費（months/{YYYY-MM}/bills）と家計簿の立て替え（expenses）の未精算を、まとめて1つの精算額にする。

// 立て替えの分け方
export const SPLITS = [
  { id: 'half', label: '半分ずつ' },
  { id: 'other', label: '全額相手の分' },
  { id: 'share', label: '負担の割合' },
];
export const splitOf = (e) => SPLITS.find((s) => s.id === e.split) || SPLITS[0];

const other = (store, uid) => store.memberList().find((m) => m.uid !== uid);

// 相手が立て替えた人に払う額（相手の負担分）
export function expenseOwed(e, store) {
  const o = other(store, e.payer);
  if (!o) return 0;
  const amount = Number(e.amount) || 0;
  const split = splitOf(e).id;
  const pct = split === 'other' ? 100 : split === 'share' ? shareFor(store, o.uid) : 50;
  return amount * pct / 100;
}

export function billOwed(b, store) {
  const o = other(store, b.payer);
  return o ? (Number(b.amount) || 0) * shareFor(store, o.uid) / 100 : 0;
}

// 精算の対象：固定費は支払済み・未精算のもの、立て替えは未精算のもの
export const isPendingBill = (b) => b.paid && !b.settled && b.payer && Number(b.amount);
export const isPendingExpense = (e) => !e.settled && e.payer && Number(e.amount);

// [{ payer, owed }] から「誰が誰にいくら渡すか」を出す
export function netOf(items, store) {
  const members = store.memberList();
  if (members.length !== 2) return null;
  const credit = Object.fromEntries(members.map((m) => [m.uid, 0]));
  items.forEach((i) => { if (credit[i.payer] != null) credit[i.payer] += i.owed; });
  const [x, y] = members;
  const diff = Math.round(credit[x.uid] - credit[y.uid]);
  const creditor = diff >= 0 ? x : y;
  const debtor = creditor === x ? y : x;
  // 立て替えた額（相手の負担分の合計）
  const lent = Object.fromEntries(members.map((m) => [m.uid, Math.round(credit[m.uid])]));
  return { creditor, debtor, amount: Math.abs(diff), lent };
}

// 読み込んだデータから、精算のまとめを作る
export function computeSettlement(data, store) {
  const bills = data.months.flatMap(({ month, bills: list }) => list
    .filter(isPendingBill)
    .map((b) => ({ ...b, month, owed: billOwed(b, store) })));
  const expenses = data.expenses.filter(isPendingExpense)
    .map((e) => ({ ...e, owed: expenseOwed(e, store) }))
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const byMonth = [...new Set(bills.map((b) => b.month))].sort().map((month) => {
    const list = bills.filter((b) => b.month === month);
    return { month, bills: list, net: netOf(list, store) };
  });
  return {
    bills,
    expenses,
    byMonth,
    count: bills.length + expenses.length,
    fixedNet: netOf(bills, store),
    expenseNet: netOf(expenses, store),
    net: netOf([...bills, ...expenses], store),
  };
}

// 固定費の月（過去12か月〜2か月先と、作成済みの月）と立て替えをリアルタイムに購読する
export function subscribeSettlement(store, onChange) {
  const data = { months: [], expenses: [], ready: false };
  const monthData = new Map();
  const loaded = { expenses: false, months: new Set() };
  let stopped = false;
  const unsubs = [];
  let monthList = [];

  const emit = () => {
    data.months = [...monthData.entries()].map(([month, bills]) => ({ month, bills }));
    data.ready = loaded.expenses && monthList.length > 0 && monthList.every((m) => loaded.months.has(m));
    onChange(data);
  };

  const watchMonth = (m) => {
    unsubs.push(onSnapshot(col('months', m, 'bills'), (snap) => {
      monthData.set(m, snap.docs.map((d) => ({ id: d.id, ...d.data() })));
      loaded.months.add(m);
      emit();
    }, () => { loaded.months.add(m); emit(); }));
  };

  const now = monthKey();
  monthList = Array.from({ length: 15 }, (_, i) => shiftMonth(now, i - 12));
  monthList.forEach(watchMonth);
  // それより前の月にも未精算が残っていれば拾う
  getDocs(col('months')).then((snap) => {
    if (stopped) return;
    snap.docs.map((d) => d.id).filter((m) => /^\d{4}-\d{2}$/.test(m) && !monthList.includes(m)).forEach((m) => {
      monthList.push(m);
      watchMonth(m);
    });
  }).catch(() => {});

  unsubs.push(onSnapshot(col('expenses'), (snap) => {
    data.expenses = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    loaded.expenses = true;
    emit();
  }, () => { loaded.expenses = true; emit(); }));

  return () => {
    stopped = true;
    unsubs.forEach((u) => u());
  };
}
