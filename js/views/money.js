import {
  db, col, ref, doc, onSnapshot, updateDoc, setDoc, getDoc, getDocs,
  writeBatch, runTransaction, serverTimestamp, query, where, increment,
} from '../firebase.js';
import { icon } from '../icons.js';
import { esc, yen, monthKey, todayStr, shiftMonth, monthLabel, toast, h } from '../util.js';
import { processImage, openImageViewer, dateLabel } from '../image.js';
import { renderBillsImage } from '../billImage.js';

export const CATEGORIES = [
  { id: 'rent', label: '家賃', icon: 'home' },
  { id: 'electricity', label: '電気代', icon: 'bolt' },
  { id: 'gas', label: 'ガス代', icon: 'flame' },
  { id: 'water', label: '水道代', icon: 'droplet' },
  { id: 'internet', label: 'ネット', icon: 'wifi' },
  { id: 'phone', label: '通信', icon: 'phone' },
  { id: 'other', label: 'その他', icon: 'receipt' },
];
// 毎月かならず用意する項目
export const FIXED = ['rent', 'electricity', 'gas', 'water'];
// 金額固定の設定がまだない項目で、先月から金額を引き継ぐもの（以前からの動き）
const CARRY_AMOUNT = ['rent', 'internet'];

// 支払い方法（プルダウン）
export const METHODS = ['口座振替', '振込用紙', 'クレジットカード', '銀行振込', 'スマホ決済', '現金', 'その他'];

// 金額を毎月固定にしているか（未設定の古いデータは家賃・ネットを固定とみなす）
export const isFixedAmount = (b) => b.fixedAmount ?? CARRY_AMOUNT.includes(b.category);

// その月の分を何カ月後に払うか（dueOffset: 0 = その月、1 = 翌月、2 = 2カ月後）
export const DUE_OFFSETS = [
  { value: 0, label: 'その月' },
  { value: 1, label: '翌月' },
  { value: 2, label: '翌々月（2カ月後）' },
];
// 設定がない項目の初期値：家賃はその月、電気代は2カ月後、それ以外は翌月
export const defaultDueOffset = (category) => (category === 'rent' ? 0 : category === 'electricity' ? 2 : 1);
export const dueOffset = (b) => b.dueOffset ?? defaultDueOffset(b.category);

// 毎月の支払日（payDay: 1〜31 か 'end' = 月末）から、offset カ月後の期限の日付を作る
export function dueDateFor(month, payDay, offset = 0) {
  if (!payDay) return null;
  const due = shiftMonth(month, offset);
  const [y, m] = due.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  const day = payDay === 'end' ? lastDay : Math.min(Number(payDay), lastDay);
  return `${due}-${String(day).padStart(2, '0')}`;
}

export const payDayLabel = (payDay, offset = 0) => {
  if (!payDay) return '';
  if (!offset) return payDay === 'end' ? '毎月末' : `毎月${payDay}日`;
  const base = offset === 1 ? '翌月' : offset === 2 ? '翌々月' : `${offset}カ月後`;
  return payDay === 'end' ? `${base}末` : `${base}${payDay}日`;
};

export const cat = (id) => CATEGORIES.find((c) => c.id === id) || CATEGORIES.at(-1);
const catIndex = (id) => CATEGORIES.indexOf(cat(id));

// 一覧の並び順
export const sortBills = (list) => list.sort((a, b) => (a.order ?? 99) - (b.order ?? 99)
  || catIndex(a.category) - catIndex(b.category)
  || (a.createdAt?.seconds ?? 0) - (b.createdAt?.seconds ?? 0));

export function shareFor(store, uid) {
  const members = store.memberList();
  const shares = store.settings.shares || {};
  if (members.length < 2) return 100;
  const other = members.find((m) => m.uid !== uid);
  if (shares[uid] != null) return shares[uid];
  if (other && shares[other.uid] != null) return 100 - shares[other.uid];
  return 50;
}

// 1件の金額を2人の負担割合で分ける
export function splitBill(store, amount) {
  return store.memberList().map((m) => ({
    ...m, amount: Math.round((Number(amount) || 0) * shareFor(store, m.uid) / 100),
  }));
}

export const isEvenSplit = (store) => store.memberList().every((m) => shareFor(store, m.uid) === 50);

// 合計・支払状況・精算額をまとめて計算する（トップ画面でも使う）
export function summarize(bills, store) {
  const sum = (list) => list.reduce((s, b) => s + (Number(b.amount) || 0), 0);
  const total = sum(bills);
  const paidBills = bills.filter((b) => b.paid);
  const paidTotal = sum(paidBills);
  const pct = total ? Math.round((paidTotal / total) * 100) : 0;
  const unpaid = bills.length - paidBills.length;
  // 支払済みでまだ精算していないもの
  const pending = paidBills.filter((b) => !b.settled && b.payer && Number(b.amount));
  const allSettled = bills.length > 0 && bills.every((b) => b.settled);
  const members = store.memberList();
  const result = { total, paidBills, paidTotal, pct, unpaid, pending, allSettled, members };
  if (members.length !== 2) return result;

  const rows = members.map((m) => ({
    ...m,
    share: shareFor(store, m.uid),
    paid: sum(paidBills.filter((b) => b.payer === m.uid)),
    burden: Math.round(total * shareFor(store, m.uid) / 100),
  }));
  // 立て替えた人は、相手の負担分を受け取る
  const credit = Object.fromEntries(members.map((m) => [m.uid, 0]));
  pending.forEach((b) => {
    const other = members.find((m) => m.uid !== b.payer);
    if (other && credit[b.payer] != null) credit[b.payer] += Number(b.amount) * shareFor(store, other.uid) / 100;
  });
  const [x, y] = members;
  const diff = Math.round(credit[x.uid] - credit[y.uid]);
  const creditor = rows.find((r) => r.uid === (diff >= 0 ? x.uid : y.uid));
  const debtor = rows.find((r) => r !== creditor);
  return { ...result, rows, creditor, debtor, amount: Math.abs(diff) };
}

export function settleResultHtml(debtor, creditor, amount) {
  return `
    <div class="settle-result">
      <span class="who tone-${debtor.tone}">${esc(debtor.name)}</span>
      ${icon('arrowRight', 18, 'muted')}
      <span class="who tone-${creditor.tone}">${esc(creditor.name)}</span>
      <strong>${yen(amount)}</strong>
    </div>`;
}

const shortDate = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

// その月の項目を用意する。家賃・電気代・ガス代・水道代は必ず作り、先月の項目も引き継ぐ。
// 2人が同時に開いても二重に作られないよう、トランザクションで1回だけ実行する。
async function setupMonth(month, store) {
  const prevSnap = await getDocs(col('months', shiftMonth(month, -1), 'bills'));
  const items = {};
  prevSnap.docs.forEach((d) => {
    const b = d.data();
    const id = FIXED.includes(b.category) && !items[b.category] ? b.category : d.id;
    // 支払日の設定がない古いデータは、先月の期限の日にちを使う
    const payDay = b.payDay || (b.dueDate ? Number(b.dueDate.slice(8, 10)) : null);
    const fixed = isFixedAmount(b);
    items[id] = {
      category: b.category,
      name: b.name || cat(b.category).label,
      amount: fixed ? b.amount ?? null : null,
      fixedAmount: fixed,
      method: b.method || null,
      payDay: b.payDay || null,
      dueOffset: dueOffset(b),
      fixedNote: b.fixedNote || '',
      payer: b.payer || null,
      dueDate: dueDateFor(month, payDay, dueOffset(b)),
      note: '',
      order: b.order ?? catIndex(b.category),
    };
  });
  FIXED.forEach((c) => {
    items[c] ??= {
      category: c, name: cat(c).label, amount: null, fixedAmount: CARRY_AMOUNT.includes(c), method: null, payDay: null,
      dueOffset: defaultDueOffset(c),
      fixedNote: '', payer: null, dueDate: null, note: '', order: catIndex(c),
    };
  });

  await runTransaction(db, async (tx) => {
    const monthRef = ref('months', month);
    const meta = await tx.get(monthRef);
    if (meta.data()?.initialized) return;
    tx.set(monthRef, { initialized: true }, { merge: true });
    Object.entries(items).forEach(([id, data]) => {
      tx.set(ref('months', month, 'bills', id), {
        ...data, paid: false, settled: false,
        createdAt: serverTimestamp(), updatedAt: serverTimestamp(), updatedBy: store.user.uid,
      });
    });
  });
}

// 金額入力用のテンキー（スマホのキーボードを出さない）
export function openKeypad(value, onDone) {
  let digits = value ? String(value) : '';
  const dlg = h(`
    <dialog class="keypad">
      <div class="keypad-display"><small>金額</small><span data-display></span></div>
      <div class="keypad-keys">
        ${['7', '8', '9', '4', '5', '6', '1', '2', '3', '00', '0'].map((k) => `<button type="button" data-key="${k}">${k}</button>`).join('')}
        <button type="button" data-key="back" aria-label="1文字消す">${icon('backspace', 24)}</button>
      </div>
      <div class="keypad-foot">
        <button type="button" class="btn" data-key="clear">クリア</button>
        <button type="button" class="btn btn-primary" data-key="done">${icon('check', 18)}<span>決定</span></button>
      </div>
    </dialog>`);
  document.body.appendChild(dlg);
  const $display = dlg.querySelector('[data-display]');
  const show = () => { $display.textContent = yen(digits || 0); };
  show();
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) return dlg.close();
    const key = e.target.closest('[data-key]')?.dataset.key;
    if (!key) return;
    if (key === 'done') {
      onDone(digits === '' ? null : Number(digits));
      return dlg.close();
    }
    if (key === 'clear') digits = '';
    else if (key === 'back') digits = digits.slice(0, -1);
    else if ((digits + key).replace(/^0+/, '').length <= 9) digits = (digits + key).replace(/^0+/, '');
    show();
  });
  dlg.addEventListener('close', () => dlg.remove());
  dlg.showModal();
}

// 領収書は photos と同じく、サムネイル（receipts）と拡大用（receiptData）に分けて保存する
const billKey = (month, billId) => `${month}/${billId}`;

async function uploadReceipts(files, month, billId, store) {
  for (const file of files) {
    const { full, thumb } = await processImage(file);
    const { id } = doc(col('receipts'));
    const batch = writeBatch(db);
    batch.set(ref('receiptData', id), { data: full.data });
    batch.set(ref('receipts', id), {
      bill: billKey(month, billId), month, billId, thumb: thumb.data,
      createdBy: store.user.uid, createdMs: Date.now(), createdAt: serverTimestamp(),
    });
    batch.update(ref('months', month, 'bills', billId), { receiptCount: increment(1) });
    await batch.commit();
  }
}

async function deleteReceipt(r) {
  const batch = writeBatch(db);
  batch.delete(ref('receipts', r.id));
  batch.delete(ref('receiptData', r.id));
  batch.update(ref('months', r.month, 'bills', r.billId), { receiptCount: increment(-1) });
  await batch.commit();
}

// 支払い方法・支払日・固定金額・毎月のメモを変えたら、すでに作られている先の月（未払いのもの）にも反映する
async function applyToLaterMonths(month, billId, bill, store) {
  const later = (await getDocs(col('months'))).docs.map((d) => d.id).filter((m) => m > month);
  if (!later.length) return;
  const batch = writeBatch(db);
  let count = 0;
  for (const m of later) {
    const snaps = await Promise.all([...new Set([billId, FIXED.includes(bill.category) ? bill.category : billId])]
      .map((id) => getDoc(ref('months', m, 'bills', id))));
    const snap = snaps.find((x) => x.exists() && x.data().category === bill.category);
    if (!snap || snap.data().paid) continue;
    batch.update(snap.ref, {
      method: bill.method,
      payDay: bill.payDay,
      dueOffset: bill.dueOffset,
      fixedAmount: bill.fixedAmount,
      fixedNote: bill.fixedNote,
      ...(bill.payDay ? { dueDate: dueDateFor(m, bill.payDay, bill.dueOffset) } : {}),
      ...(bill.fixedAmount ? { amount: bill.amount } : {}),
      updatedAt: serverTimestamp(), updatedBy: store.user.uid,
    });
    count += 1;
  }
  if (count) await batch.commit();
}

export function mount(el, { store, navigate }) {
  let month = sessionStorage.getItem('month') || monthKey();
  let bills = [];
  let monthMeta = {};
  let unsubMonth = [];
  let loaded = { bills: false, meta: false };

  el.innerHTML = `
    <header class="month-bar">
      <button class="icon-btn" data-act="prev" aria-label="前の月">${icon('chevronLeft')}</button>
      <button class="month-title" data-act="today"></button>
      <button class="icon-btn" data-act="next" aria-label="次の月">${icon('chevronRight')}</button>
    </header>
    <section id="summary"></section>
    <section id="list" class="bill-list"></section>
    <button class="fab" data-act="add" aria-label="追加">${icon('plus', 26)}</button>`;

  const $summary = el.querySelector('#summary');
  const $list = el.querySelector('#list');

  el.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    const act = t.dataset.act;
    const bill = bills.find((b) => b.id === t.dataset.id);
    if (act === 'prev') setMonth(shiftMonth(month, -1));
    if (act === 'next') setMonth(shiftMonth(month, 1));
    if (act === 'today') setMonth(monthKey());
    if (act === 'add') openEditor();
    if (act === 'edit') openEditor(bill);
    if (act === 'toggle') togglePaid(bill);
    if (act === 'setup') setupMonth(month, store).catch((err) => toast(`作成に失敗しました (${err.code})`));
    if (act === 'settle-all') settleAll();
    if (act === 'image') saveImage();
    if (act === 'all-settle') navigate('settle');
  });

  const billsRef = () => col('months', month, 'bills');
  const billRef = (id) => doc(billsRef(), id);

  function setMonth(key) {
    month = key;
    sessionStorage.setItem('month', key);
    listen();
  }

  // 今月と来月は、開いたときに項目を自動で用意する
  function maybeSetup() {
    if (!loaded.bills || !loaded.meta || bills.length || monthMeta.initialized) return;
    const now = monthKey();
    if (month < now || month > shiftMonth(now, 1)) return;
    setupMonth(month, store).catch((err) => toast(`項目の作成に失敗しました (${err.code})`));
  }

  // 以前の決まり（期限をその月にしていた）で保存された未払いの期限を、今の決まりに直す
  function fixDueDates(snap) {
    const m = month;
    snap.docs.forEach((d) => {
      const b = d.data();
      if (b.paid || !b.payDay) return;
      const due = dueDateFor(m, b.payDay, dueOffset(b));
      if (b.dueDate !== due) updateDoc(d.ref, { dueDate: due }).catch(() => {});
    });
  }

  // 選択中の月のデータをリアルタイム購読（相手の変更も即座に反映される）
  function listen() {
    unsubMonth.forEach((u) => u());
    bills = [];
    monthMeta = {};
    loaded = { bills: false, meta: false };
    el.querySelector('.month-title').textContent = monthLabel(month);
    $list.innerHTML = '<div class="spinner small"></div>';
    $summary.innerHTML = '';
    const opts = { includeMetadataChanges: true };
    unsubMonth = [
      onSnapshot(billsRef(), opts, (snap) => {
        bills = sortBills(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
        // キャッシュだけの結果では「空」と判断しない
        if (!snap.metadata.fromCache) {
          loaded.bills = true;
          fixDueDates(snap);
        }
        render();
        maybeSetup();
      }, (err) => toast(`読み込みに失敗しました (${err.code})`)),
      onSnapshot(ref('months', month), opts, (snap) => {
        monthMeta = snap.data() || {};
        if (!snap.metadata.fromCache) loaded.meta = true;
        maybeSetup();
      }),
    ];
  }

  function render() {
    if (!bills.length && !loaded.bills) return;
    renderSummary();
    renderList();
  }

  function renderSummary() {
    const s = summarize(bills, store);
    const allSettleLink = `<button class="link-btn" data-act="all-settle">家計簿の立て替えとまとめて精算 ${icon('chevronRight', 14)}</button>`;
    let settleHtml = '';
    if (s.rows && bills.length) {
      let result;
      if (s.pending.length) {
        result = `
          ${s.amount > 0 ? settleResultHtml(s.debtor, s.creditor, s.amount) : '<p class="settle-result">貸し借りはありません</p>'}
          <div class="settle-actions">
            <span class="label">未精算 ${s.pending.length}件${s.unpaid ? `（未払い${s.unpaid}件は含みません）` : ''}</span>
            <button class="btn btn-small" data-act="settle-all">${icon('check', 16)}<span>精算済みにする</span></button>
          </div>
          ${allSettleLink}`;
      } else if (s.allSettled) {
        result = `<p class="home-status ok">${icon('checkCircle', 18)}この月はすべて精算済み</p>${allSettleLink}`;
      } else {
        result = `<p class="settle-note">支払済みにすると、ここに精算額が出ます。</p>${allSettleLink}`;
      }
      settleHtml = `
        <div class="card settle">
          <div class="card-head">
            <h2>2人で割ると</h2>
            ${isEvenSplit(store) && s.total ? `<span class="per-person">1人 <strong>${yen(s.total / 2)}</strong></span>` : ''}
          </div>
          <table class="settle-table">
            <thead><tr><th></th><th>支払った額</th><th>負担額</th></tr></thead>
            <tbody>
              ${s.rows.map((r) => `
                <tr>
                  <td><span class="dot tone-${r.tone}"></span>${esc(r.name)} <small class="muted">${r.share}%</small></td>
                  <td>${yen(r.paid)}</td>
                  <td>${yen(r.burden)}</td>
                </tr>`).join('')}
            </tbody>
          </table>
          ${result}
        </div>`;
    } else if (s.members.length < 2) {
      settleHtml = `
        <div class="card hint">
          ${icon('users', 20)}
          <p>パートナーが一度ログインすると、2人で共有・精算できるようになります。</p>
        </div>`;
    }

    $summary.innerHTML = `
      <div class="card total">
        <div class="total-row">
          <div>
            <p class="label">${monthLabel(month)}の合計</p>
            <p class="big">${yen(s.total)}</p>
          </div>
          <div class="right">
            <p class="label">支払済み</p>
            <p>${yen(s.paidTotal)}</p>
          </div>
        </div>
        <div class="progress" role="progressbar" aria-valuenow="${s.pct}" aria-valuemin="0" aria-valuemax="100">
          <span style="width:${s.pct}%"></span>
        </div>
        <p class="label">${s.paidBills.length} / ${bills.length} 件 支払済み</p>
      </div>
      ${settleHtml}`;
  }

  function splitText(amount) {
    if (store.memberList().length < 2 || !amount) return '';
    if (isEvenSplit(store)) return `1人 ${yen(amount / 2)}`;
    return splitBill(store, amount).map((p) => `${esc(p.name)} ${yen(p.amount)}`).join(' / ');
  }

  function statusChip(b) {
    if (b.settled) return `<span class="status settled">${icon('checkCircle', 13)}精算済み</span>`;
    if (b.paid) {
      const payer = store.member(b.payer);
      return payer
        ? `<span class="who tone-${payer.tone}">${esc(payer.name)}が支払い</span>`
        : '<span class="status paid">支払済み</span>';
    }
    const payer = b.payer ? store.member(b.payer) : null;
    return `<span class="status unpaid">未払い</span>${payer ? `<span class="muted">${esc(payer.name)}が払う</span>` : ''}`;
  }

  function renderList() {
    if (!bills.length) {
      $list.innerHTML = `
        <div class="empty">
          ${icon('receipt', 40, 'muted')}
          <p>${monthLabel(month)}の項目はまだありません</p>
          <div class="empty-actions">
            <button class="btn" data-act="setup">${icon('plus', 18)}<span>家賃・電気代・ガス代・水道代を作る</span></button>
          </div>
        </div>`;
      return;
    }
    const today = todayStr();
    $list.innerHTML = bills.map((b) => {
      const c = cat(b.category);
      const overdue = !b.paid && b.dueDate && b.dueDate < today;
      const meta = [
        statusChip(b),
        b.dueDate && `<span class="${overdue ? 'overdue' : ''}">${icon('calendar', 13)}${shortDate(b.dueDate)}${overdue ? ' 期限切れ' : ''}</span>`,
        b.method && `<span>${icon('card', 13)}${esc(b.method)}</span>`,
        b.receiptCount > 0 && `<span>${icon('receipt', 13)}${b.receiptCount}</span>`,
      ].filter(Boolean).join('');
      const split = splitText(b.amount);
      return `
        <article class="bill ${b.paid ? 'paid' : ''} ${b.settled ? 'settled' : ''}">
          <button class="check" data-act="toggle" data-id="${b.id}" aria-label="${b.paid ? '未払いに戻す' : '支払済みにする'}">
            ${icon(b.paid ? 'check' : 'circle', 20)}
          </button>
          <button class="bill-body" data-act="edit" data-id="${b.id}">
            <span class="cat-icon cat-${c.id}">${icon(c.icon, 20)}</span>
            <span class="bill-main">
              <span class="bill-name">${esc(b.name || c.label)}</span>
              <span class="bill-meta">${meta}</span>
              ${b.fixedNote ? `<span class="bill-note"><b>毎月</b>${esc(b.fixedNote)}</span>` : ''}
              ${b.note ? `<span class="bill-note"><b>この月</b>${esc(b.note)}</span>` : ''}
            </span>
            <span class="bill-amount">
              ${b.amount ? yen(b.amount) : '<span class="muted">金額を入力</span>'}
              ${isFixedAmount(b) && b.amount ? '<small class="fixed-tag">毎月固定</small>' : ''}
              ${split ? `<small>${split}</small>` : ''}
            </span>
          </button>
        </article>`;
    }).join('') + `
      <button class="btn image-btn" data-act="image">${icon('download', 18)}<span>一覧を画像で保存・送る</span></button>
      <p class="updated muted">${lastUpdated()}</p>`;
  }

  function lastUpdated() {
    const latest = bills.filter((b) => b.updatedAt)
      .sort((a, b) => b.updatedAt.seconds - a.updatedAt.seconds)[0];
    if (!latest) return '';
    const d = latest.updatedAt.toDate();
    return `最終更新: ${esc(store.name(latest.updatedBy))}（${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}）`;
  }

  const stamp = () => ({ updatedAt: serverTimestamp(), updatedBy: store.user.uid });

  // 支払い一覧を、人に送れる画像にする（1か月〜12か月）
  function saveImage() {
    const now = monthKey();
    const options = Array.from({ length: 27 }, (_, i) => shiftMonth(now, 2 - i));
    if (!options.includes(month)) options.push(month);
    options.sort().reverse();
    const select = (name, value) => `
      <select name="${name}">
        ${options.map((m) => `<option value="${m}" ${m === value ? 'selected' : ''}>${monthLabel(m)}</option>`).join('')}
      </select>`;
    const dlg = h(`
      <dialog class="sheet">
        <form method="dialog">
          <header class="sheet-head">
            <h2>画像で保存・送る</h2>
            <button type="button" class="icon-btn" data-close aria-label="閉じる">${icon('close')}</button>
          </header>
          <fieldset class="field">
            <span>期間</span>
            <div class="segmented">
              ${[[1, 'この月'], [3, '3か月'], [6, '6か月'], [12, '12か月']].map(([n, label]) => `
                <label><input type="radio" name="span" value="${n}" ${n === 1 ? 'checked' : ''}><span>${label}</span></label>`).join('')}
            </div>
          </fieldset>
          <div class="field-row">
            <label class="field"><span>はじめの月</span>${select('from', month)}</label>
            <label class="field"><span>おわりの月</span>${select('to', month)}</label>
          </div>
          <p class="field-hint muted">2か月以上のときは、各項目の支払い方法・支払日をまとめたあとに、月ごとの合計のグラフと、項目ごとに月を並べた比較表を載せます。</p>
          <footer class="sheet-foot">
            <button type="submit" class="btn btn-primary">${icon('image', 18)}<span>画像を作る</span></button>
          </footer>
        </form>
      </dialog>`);
    document.body.appendChild(dlg);
    const form = dlg.querySelector('form');
    const f = form.elements;
    form.addEventListener('change', (e) => {
      if (e.target.name === 'span') {
        f.to.value = month;
        f.from.value = shiftMonth(month, 1 - Number(e.target.value));
      } else {
        form.querySelectorAll('[name=span]').forEach((r) => { r.checked = false; });
      }
    });
    dlg.querySelector('[data-close]').addEventListener('click', () => dlg.close());
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener('close', () => dlg.remove());
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      let [from, to] = [f.from.value, f.to.value];
      if (from > to) [from, to] = [to, from];
      const range = [];
      for (let m = from; m <= to && range.length < 12; m = shiftMonth(m, 1)) range.push(m);
      if (range.at(-1) !== to) toast('12か月までにしました');
      dlg.close();
      try {
        const loaded = await Promise.all(range.map(async (m) => ({
          month: m,
          bills: m === month ? bills
            : sortBills((await getDocs(col('months', m, 'bills'))).docs.map((d) => ({ id: d.id, ...d.data() }))),
        })));
        const months = loaded.filter((x) => x.bills.length);
        // 1か月のときは先月比を載せる
        const prevMonth = months.length === 1 ? shiftMonth(months[0].month, -1) : null;
        const prev = months.length === 1
          ? (await getDocs(col('months', prevMonth, 'bills')).catch(() => null))?.docs.map((d) => ({ id: d.id, ...d.data() }))
          : null;
        if (!months.length) return toast('この期間には項目がありません');
        const first = months[0].month;
        const last = months.at(-1).month;
        const label = first === last ? monthLabel(first) : `${monthLabel(first)}〜${monthLabel(last)}`;
        openImageViewer({
          thumb: await renderBillsImage({ months, prev, store }),
          title: `${label}の支払い`,
          subtitle: '右上のボタンから保存・送信できます',
          fileName: first === last ? `futari-${first}.png` : `futari-${first}_${last}.png`,
          scroll: true,
        });
      } catch (err) {
        console.error(err);
        toast('画像を作れませんでした');
      }
    });
    dlg.showModal();
  }

  async function togglePaid(b) {
    if (!b) return;
    const paid = !b.paid;
    if (!paid && b.settled && !confirm('精算済みの項目です。未払いに戻しますか？')) return;
    await updateDoc(billRef(b.id), {
      paid,
      payer: paid && !b.payer ? store.user.uid : b.payer || null,
      paidAt: paid ? serverTimestamp() : null,
      ...(paid ? {} : { settled: false, settledAt: null }),
      ...stamp(),
    }).catch((err) => toast(`更新に失敗しました (${err.code})`));
  }

  async function settleAll() {
    const s = summarize(bills, store);
    if (!s.pending.length) return;
    const msg = s.amount > 0
      ? `${s.debtor.name}から${s.creditor.name}へ ${yen(s.amount)} 渡しましたか？\n${s.pending.length}件を精算済みにします。`
      : `${s.pending.length}件を精算済みにします。`;
    if (!confirm(msg)) return;
    const batch = writeBatch(db);
    s.pending.forEach((b) => batch.update(billRef(b.id), { settled: true, settledAt: serverTimestamp(), ...stamp() }));
    await batch.commit()
      .then(() => toast('精算済みにしました'))
      .catch((err) => toast(`更新に失敗しました (${err.code})`));
  }

  function openEditor(bill) {
    const isNew = !bill;
    const b = bill || { category: 'other', paid: false, settled: false, payer: null };
    const billId = isNew ? doc(billsRef()).id : b.id;
    const editMonth = month;
    const members = store.memberList();
    let amount = b.amount ?? null;
    const curPayDay = b.payDay || (b.dueDate ? Number(b.dueDate.slice(8, 10)) : '');
    const fixedNow = isNew ? false : isFixedAmount(b);
    let receipts = [];
    const pending = []; // 保存時にアップロードする領収書 { file, url }

    const dlg = h(`
      <dialog class="sheet">
        <form method="dialog">
          <header class="sheet-head">
            <h2>${isNew ? '項目を追加' : esc(b.name || cat(b.category).label)}</h2>
            <button type="button" class="icon-btn" data-close aria-label="閉じる">${icon('close')}</button>
          </header>
          <button type="button" class="amount-btn" data-amount>
            <small>金額</small>
            <span class="amount-value"></span>
            <span class="split-preview"></span>
          </button>
          <label class="switch-row">
            <span>金額は毎月固定 <small class="muted">家賃など</small></span>
            <input type="checkbox" name="fixedAmount" class="switch" ${fixedNow ? 'checked' : ''}>
          </label>
          <div class="field-row">
            <label class="field">
              <span>支払い方法</span>
              <select name="method">
                <option value="">未設定</option>
                ${METHODS.map((m) => `<option ${b.method === m ? 'selected' : ''}>${m}</option>`).join('')}
                ${b.method && !METHODS.includes(b.method) ? `<option selected>${esc(b.method)}</option>` : ''}
              </select>
            </label>
            <label class="field">
              <span>支払日（毎月）</span>
              <select name="payDay">
                <option value="">未設定</option>
                ${Array.from({ length: 31 }, (_, i) => i + 1).map((d) => `<option value="${d}" ${String(curPayDay) === String(d) ? 'selected' : ''}>${d}日</option>`).join('')}
                <option value="end" ${curPayDay === 'end' ? 'selected' : ''}>月末</option>
              </select>
            </label>
          </div>
          <label class="field">
            <span>支払う月 <small class="muted">その月の分をいつ払うか</small></span>
            <select name="dueOffset">
              ${DUE_OFFSETS.map((o) => `<option value="${o.value}" ${o.value === dueOffset(b) ? 'selected' : ''}>${o.label}</option>`).join('')}
            </select>
          </label>
          <label class="field">
            <span>メモ（毎月共通）</span>
            <input name="fixedNote" value="${esc(b.fixedNote || '')}" maxlength="100" placeholder="引き落とし口座、契約番号など">
          </label>
          <p class="field-hint muted">期限は「支払う月」の支払日になります（例：11月分を翌々月に払うなら1月の支払日）。支払い方法・支払日・固定の金額・毎月共通のメモは、来月以降にも引き継がれます。</p>
          <label class="field">
            <span>メモ（この月だけ）</span>
            <input name="note" value="${esc(b.note || '')}" maxlength="100" placeholder="検針期間、今月だけの事情など">
          </label>
          <fieldset class="field">
            <span>支払う人・支払った人</span>
            <div class="segmented">
              <label><input type="radio" name="payer" value="" ${!b.payer ? 'checked' : ''}><span>未定</span></label>
              ${members.map((m) => `
                <label><input type="radio" name="payer" value="${m.uid}" ${b.payer === m.uid ? 'checked' : ''}><span>${esc(m.name)}</span></label>`).join('')}
            </div>
          </fieldset>
          <label class="switch-row">
            <span>支払済み</span>
            <input type="checkbox" name="paid" class="switch" ${b.paid ? 'checked' : ''}>
          </label>
          <label class="switch-row">
            <span>精算済み <small class="muted">2人の間でお金を渡し終えた</small></span>
            <input type="checkbox" name="settled" class="switch" ${b.settled ? 'checked' : ''}>
          </label>
          <div class="field">
            <span>領収書</span>
            <div class="receipt-row">
              <span class="receipt-thumbs"></span>
              <label class="receipt-add" aria-label="領収書を撮影">
                ${icon('camera', 22)}<small>撮影</small>
                <input type="file" accept="image/*" capture="environment" hidden data-pick>
              </label>
              <label class="receipt-add" aria-label="写真から選ぶ">
                ${icon('image', 22)}<small>選ぶ</small>
                <input type="file" accept="image/*" multiple hidden data-pick>
              </label>
            </div>
          </div>
          <details class="more" ${isNew ? 'open' : ''}>
            <summary>種類・名前</summary>
            <div class="cat-picker">
              ${CATEGORIES.map((c) => `
                <label class="cat-option">
                  <input type="radio" name="category" value="${c.id}" ${c.id === cat(b.category).id ? 'checked' : ''}>
                  <span class="cat-icon cat-${c.id}">${icon(c.icon, 20)}</span>
                  <span>${c.label}</span>
                </label>`).join('')}
            </div>
            <label class="field">
              <span>名前</span>
              <input name="name" value="${esc(b.name || '')}" placeholder="${esc(cat(b.category).label)}" maxlength="40">
            </label>
          </details>
          <footer class="sheet-foot">
            ${isNew ? '' : `<button type="button" class="btn btn-danger" data-delete>${icon('trash', 18)}<span>削除</span></button>`}
            <button type="submit" class="btn btn-primary">${icon('check', 18)}<span>保存</span></button>
          </footer>
        </form>
      </dialog>`);
    document.body.appendChild(dlg);
    const form = dlg.querySelector('form');
    const f = form.elements;

    const showAmount = () => {
      form.querySelector('.amount-value').innerHTML = amount != null ? yen(amount) : '<span class="muted">タップして入力</span>';
      const text = splitText(amount);
      form.querySelector('.split-preview').textContent = text ? `2人で割ると ${text}` : '';
    };
    showAmount();
    form.querySelector('[data-amount]').addEventListener('click', () => {
      openKeypad(amount, (v) => { amount = v; showAmount(); });
    });

    const $thumbs = form.querySelector('.receipt-thumbs');
    const renderReceipts = () => {
      $thumbs.innerHTML = [
        ...receipts.map((r) => `<button type="button" class="receipt-thumb" data-receipt="${r.id}"><img src="${r.thumb}" alt="領収書"></button>`),
        ...pending.map((p, i) => `<button type="button" class="receipt-thumb pending" data-pending="${i}"><img src="${p.url}" alt="領収書（未保存）"></button>`),
      ].join('');
    };
    const unsubReceipts = isNew ? null : onSnapshot(
      query(col('receipts'), where('bill', '==', billKey(editMonth, billId))),
      (snap) => {
        receipts = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((x, y) => x.createdMs - y.createdMs);
        renderReceipts();
      },
    );
    form.querySelectorAll('[data-pick]').forEach((input) => {
      input.addEventListener('change', () => {
        [...input.files].forEach((file) => pending.push({ file, url: URL.createObjectURL(file) }));
        input.value = '';
        renderReceipts();
      });
    });
    $thumbs.addEventListener('click', (e) => {
      const t = e.target.closest('button');
      if (!t) return;
      if (t.dataset.receipt) {
        const r = receipts.find((x) => x.id === t.dataset.receipt);
        openImageViewer({
          thumb: r.thumb,
          fullRef: ref('receiptData', r.id),
          title: `領収書 ${b.name || cat(b.category).label}`,
          subtitle: dateLabel(r.createdMs),
          fileName: `receipt-${editMonth}-${r.id}.jpg`,
          deleteMessage: 'この領収書を削除しますか？',
          onDelete: () => deleteReceipt(r).catch((err) => toast(`削除に失敗しました (${err.code})`)),
        });
      } else {
        const i = Number(t.dataset.pending);
        openImageViewer({
          thumb: pending[i].url,
          title: '領収書（未保存）',
          subtitle: '保存すると2人で見られます',
          deleteMessage: 'この写真を取り消しますか？',
          onDelete: () => {
            URL.revokeObjectURL(pending[i].url);
            pending.splice(i, 1);
            renderReceipts();
          },
        });
      }
    });

    form.addEventListener('change', (e) => {
      if (e.target.name === 'category') {
        f.name.placeholder = cat(e.target.value).label;
        if (isNew) {
          f.fixedAmount.checked = CARRY_AMOUNT.includes(e.target.value);
          f.dueOffset.value = defaultDueOffset(e.target.value);
        }
      }
      // 精算済みなら支払済みでもある
      if (e.target.name === 'settled' && f.settled.checked) f.paid.checked = true;
      if (e.target.name === 'paid' && !f.paid.checked) f.settled.checked = false;
    });
    dlg.querySelector('[data-close]').addEventListener('click', () => dlg.close());
    dlg.addEventListener('close', () => {
      unsubReceipts?.();
      dlg.remove();
    });
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });

    dlg.querySelector('[data-delete]')?.addEventListener('click', async () => {
      if (!confirm(`「${b.name || cat(b.category).label}」を削除しますか？領収書も削除されます。`)) return;
      dlg.close();
      const batch = writeBatch(db);
      receipts.forEach((r) => {
        batch.delete(ref('receipts', r.id));
        batch.delete(ref('receiptData', r.id));
      });
      batch.delete(ref('months', editMonth, 'bills', billId));
      await batch.commit().catch((err) => toast(`削除に失敗しました (${err.code})`));
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const category = f.category.value;
      const paid = f.paid.checked;
      const settled = paid && f.settled.checked;
      const payDay = f.payDay.value === 'end' ? 'end' : Number(f.payDay.value) || null;
      const recurring = {
        method: f.method.value || null, payDay, dueOffset: Number(f.dueOffset.value), fixedAmount: f.fixedAmount.checked, fixedNote: f.fixedNote.value.trim(),
      };
      const recurringChanged = !isNew && (recurring.method !== (b.method || null)
        || recurring.payDay !== (b.payDay || null)
        || recurring.dueOffset !== dueOffset(b)
        || recurring.fixedAmount !== isFixedAmount(b)
        || recurring.fixedNote !== (b.fixedNote || '')
        || (recurring.fixedAmount && amount !== (b.amount ?? null)));
      const data = {
        category,
        name: f.name.value.trim() || cat(category).label,
        amount,
        ...recurring,
        dueDate: dueDateFor(editMonth, payDay, recurring.dueOffset),
        payer: f.payer.value || (paid ? store.user.uid : null),
        paid,
        settled,
        note: f.note.value.trim(),
        ...stamp(),
      };
      if (paid && !b.paid) data.paidAt = serverTimestamp();
      if (!paid) data.paidAt = null;
      if (settled && !b.settled) data.settledAt = serverTimestamp();
      if (!settled) data.settledAt = null;
      const files = pending.map((p) => p.file);
      dlg.close();
      try {
        const target = ref('months', editMonth, 'bills', billId);
        if (isNew) await setDoc(target, { ...data, order: catIndex(category), createdAt: serverTimestamp() });
        else await updateDoc(target, data);
        if (recurringChanged) {
          await applyToLaterMonths(editMonth, billId, { ...recurring, category, amount }, store)
            .catch((err) => console.error(err));
        }
        if (files.length) {
          toast('領収書を保存しています');
          await uploadReceipts(files, editMonth, billId, store);
          toast('領収書を保存しました');
        }
      } catch (err) {
        console.error(err);
        toast(`保存に失敗しました${err.code ? ` (${err.code})` : ''}`);
      } finally {
        pending.forEach((p) => URL.revokeObjectURL(p.url));
      }
    });

    dlg.showModal();
    // 金額がまだなら、すぐテンキーを出す
    if (!isNew && b.amount == null) openKeypad(null, (v) => { amount = v; showAmount(); });
  }

  const unsubStore = store.subscribe(render);
  listen();

  return () => {
    unsubMonth.forEach((u) => u());
    unsubStore();
    document.querySelectorAll('dialog.sheet').forEach((d) => d.remove());
  };
}
