import {
  db, col, ref, doc, onSnapshot, setDoc, updateDoc, writeBatch, serverTimestamp, query, where, increment,
} from '../firebase.js';
import { icon } from '../icons.js';
import { esc, yen, todayStr, monthLabel, toast, h } from '../util.js';
import { processImage, openImageViewer, dateLabel } from '../image.js';
import { openKeypad, settleResultHtml, isEvenSplit } from './money.js';
import {
  SPLITS, splitOf, expenseOwed, isPendingExpense, netOf,
} from '../settlement.js';

// 家計簿（立て替え）：スーパーなどで立て替えた買い物を、写真と一緒に記録して精算する。
// 写真は固定費の領収書と同じく receipts（サムネイル）/ receiptData（拡大用）に、bill: 'expense/{id}' で保存する。

const receiptKey = (id) => `expense/${id}`;

export const sortExpenses = (list) => list.sort((a, b) => (b.date || '').localeCompare(a.date || '')
  || (b.createdMs || 0) - (a.createdMs || 0));

async function uploadPhotos(files, expenseId, store) {
  for (const file of files) {
    const { full, thumb } = await processImage(file);
    const { id } = doc(col('receipts'));
    const batch = writeBatch(db);
    batch.set(ref('receiptData', id), { data: full.data });
    batch.set(ref('receipts', id), {
      bill: receiptKey(expenseId), expenseId, thumb: thumb.data,
      createdBy: store.user.uid, createdMs: Date.now(), createdAt: serverTimestamp(),
    });
    batch.update(ref('expenses', expenseId), { receiptCount: increment(1) });
    await batch.commit();
  }
}

async function deletePhoto(r) {
  const batch = writeBatch(db);
  batch.delete(ref('receipts', r.id));
  batch.delete(ref('receiptData', r.id));
  batch.update(ref('expenses', r.expenseId), { receiptCount: increment(-1) });
  await batch.commit();
}

export function mount(el, { store, navigate }) {
  let expenses = null;
  let showSettled = false;

  el.innerHTML = `
    <header class="page-head">
      <h1>家計簿</h1>
      <p class="muted page-sub">立て替えた買い物を写真と一緒に記録して、あとで精算</p>
    </header>
    <section id="summary"></section>
    <section id="list" class="bill-list"><div class="spinner small"></div></section>
    <button class="fab" data-act="add" aria-label="立て替えを追加">${icon('plus', 26)}</button>`;
  const $summary = el.querySelector('#summary');
  const $list = el.querySelector('#list');

  el.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    const act = t.dataset.act;
    const item = expenses?.find((x) => x.id === t.dataset.id);
    if (act === 'add') openEditor();
    if (act === 'edit' && item) openEditor(item);
    if (act === 'settle-all') settleAll();
    if (act === 'all-settle') navigate('settle');
    if (act === 'show-settled') {
      showSettled = !showSettled;
      renderList();
    }
  });

  function render() {
    if (!expenses) return;
    renderSummary();
    renderList();
  }

  function renderSummary() {
    const pending = expenses.filter(isPendingExpense).map((x) => ({ ...x, owed: expenseOwed(x, store) }));
    const members = store.memberList();
    if (members.length < 2) {
      $summary.innerHTML = `
        <div class="card hint">
          ${icon('users', 20)}
          <p>パートナーが一度ログインすると、2人で共有・精算できるようになります。</p>
        </div>`;
      return;
    }
    const net = netOf(pending, store);
    const total = pending.reduce((s, x) => s + (Number(x.amount) || 0), 0);
    $summary.innerHTML = `
      <div class="card settle">
        <div class="card-head">
          <h2>未精算の立て替え</h2>
          <span class="per-person">${pending.length}件 <strong>${yen(total)}</strong></span>
        </div>
        ${pending.length ? `
          <table class="settle-table">
            <thead><tr><th></th><th>立て替えた額</th><th>相手の負担分</th></tr></thead>
            <tbody>
              ${members.map((m) => `
                <tr>
                  <td><span class="dot tone-${m.tone}"></span>${esc(m.name)}</td>
                  <td>${yen(pending.filter((x) => x.payer === m.uid).reduce((s, x) => s + Number(x.amount), 0))}</td>
                  <td>${yen(net.lent[m.uid])}</td>
                </tr>`).join('')}
            </tbody>
          </table>
          ${net.amount > 0 ? settleResultHtml(net.debtor, net.creditor, net.amount) : '<p class="settle-result">貸し借りはありません</p>'}
          <div class="settle-actions">
            <button class="link-btn" data-act="all-settle">固定費とまとめて精算 ${icon('chevronRight', 14)}</button>
            <button class="btn btn-small" data-act="settle-all">${icon('check', 16)}<span>精算済みにする</span></button>
          </div>` : `
          <p class="home-status ok">${icon('checkCircle', 18)}未精算の立て替えはありません</p>
          <div class="settle-actions">
            <button class="link-btn" data-act="all-settle">精算まとめを見る ${icon('chevronRight', 14)}</button>
          </div>`}
      </div>`;
  }

  function itemHtml(x) {
    const payer = store.member(x.payer);
    const owed = expenseOwed(x, store);
    const meta = [
      x.settled
        ? `<span class="status settled">${icon('checkCircle', 13)}精算済み</span>`
        : payer ? `<span class="who tone-${payer.tone}">${esc(payer.name)}が立て替え</span>` : '',
      `<span>${esc(splitOf(x).label)}</span>`,
      x.receiptCount > 0 ? `<span>${icon('camera', 13)}${x.receiptCount}</span>` : '',
    ].filter(Boolean).join('');
    return `
      <article class="bill ${x.settled ? 'settled' : ''}">
        <button class="bill-body" data-act="edit" data-id="${x.id}">
          <span class="date-badge"><small>${Number(x.date.slice(5, 7))}月</small>${Number(x.date.slice(8, 10))}</span>
          <span class="bill-main">
            <span class="bill-name">${esc(x.title || '立て替え')}</span>
            <span class="bill-meta">${meta}</span>
            ${x.note ? `<span class="bill-note">${esc(x.note)}</span>` : ''}
          </span>
          <span class="bill-amount">
            ${yen(x.amount)}
            ${store.memberList().length === 2 && owed ? `<small>相手の分 ${yen(owed)}</small>` : ''}
          </span>
        </button>
      </article>`;
  }

  function renderList() {
    if (!expenses.length) {
      $list.innerHTML = `
        <div class="empty">
          ${icon('receipt', 40, 'muted')}
          <p>まだ立て替えの記録はありません</p>
          <div class="empty-actions">
            <button class="btn" data-act="add">${icon('plus', 18)}<span>立て替えを記録する</span></button>
          </div>
        </div>`;
      return;
    }
    const open = expenses.filter((x) => !x.settled);
    const done = expenses.filter((x) => x.settled);
    let html = open.length
      ? `<h2 class="section-title">未精算</h2>${open.map(itemHtml).join('')}`
      : '';
    if (done.length) {
      html += `<button class="btn image-btn" data-act="show-settled">${icon(showSettled ? 'chevronLeft' : 'checkCircle', 18)}<span>${showSettled ? '精算済みを隠す' : `精算済みを表示（${done.length}件）`}</span></button>`;
      if (showSettled) {
        const months = [...new Set(done.map((x) => x.date.slice(0, 7)))];
        html += months.map((m) => {
          const list = done.filter((x) => x.date.startsWith(m));
          const sum = list.reduce((s, x) => s + (Number(x.amount) || 0), 0);
          return `<h2 class="section-title">${monthLabel(m)}（${yen(sum)}）</h2>${list.map(itemHtml).join('')}`;
        }).join('');
      }
    }
    $list.innerHTML = html;
  }

  async function settleAll() {
    const pending = expenses.filter(isPendingExpense).map((x) => ({ ...x, owed: expenseOwed(x, store) }));
    if (!pending.length) return;
    const net = netOf(pending, store);
    const msg = net && net.amount > 0
      ? `${net.debtor.name}から${net.creditor.name}へ ${yen(net.amount)} 渡しましたか？\n立て替え${pending.length}件を精算済みにします。`
      : `立て替え${pending.length}件を精算済みにします。`;
    if (!confirm(msg)) return;
    const batch = writeBatch(db);
    pending.forEach((x) => batch.update(ref('expenses', x.id), {
      settled: true, settledAt: serverTimestamp(), updatedAt: serverTimestamp(), updatedBy: store.user.uid,
    }));
    await batch.commit()
      .then(() => toast('精算済みにしました'))
      .catch((err) => toast(`更新に失敗しました (${err.code})`));
  }

  function openEditor(item) {
    const isNew = !item;
    const x = item || {
      date: todayStr(), payer: store.user.uid, split: 'half', settled: false, title: '', note: '',
    };
    const id = isNew ? doc(col('expenses')).id : x.id;
    const members = store.memberList();
    let amount = x.amount ?? null;
    let photos = [];
    const pending = []; // 保存時にアップロードする写真 { file, url }
    const splits = SPLITS.filter((s) => s.id !== 'share' || !isEvenSplit(store) || x.split === 'share');

    const dlg = h(`
      <dialog class="sheet">
        <form method="dialog">
          <header class="sheet-head">
            <h2>${isNew ? '立て替えを記録' : esc(x.title || '立て替え')}</h2>
            <button type="button" class="icon-btn" data-close aria-label="閉じる">${icon('close')}</button>
          </header>
          <button type="button" class="amount-btn" data-amount>
            <small>金額</small>
            <span class="amount-value"></span>
            <span class="split-preview"></span>
          </button>
          <label class="field">
            <span>内容</span>
            <input name="title" value="${esc(x.title || '')}" maxlength="40" placeholder="スーパー、ドラッグストアなど">
          </label>
          <label class="field">
            <span>日付</span>
            <input type="date" name="date" value="${esc(x.date)}" required>
          </label>
          ${members.length ? `
            <fieldset class="field">
              <span>立て替えた人</span>
              <div class="segmented">
                ${members.map((m) => `
                  <label><input type="radio" name="payer" value="${m.uid}" ${x.payer === m.uid ? 'checked' : ''}><span>${esc(m.name)}</span></label>`).join('')}
              </div>
            </fieldset>` : ''}
          <fieldset class="field">
            <span>分け方</span>
            <div class="segmented">
              ${splits.map((s) => `
                <label><input type="radio" name="split" value="${s.id}" ${splitOf(x).id === s.id ? 'checked' : ''}><span>${s.label}</span></label>`).join('')}
            </div>
          </fieldset>
          <div class="field">
            <span>写真 <small class="muted">レシート・買ったもの</small></span>
            <div class="receipt-row">
              <span class="receipt-thumbs"></span>
              <label class="receipt-add" aria-label="撮影">
                ${icon('camera', 22)}<small>撮影</small>
                <input type="file" accept="image/*" capture="environment" hidden data-pick>
              </label>
              <label class="receipt-add" aria-label="写真から選ぶ">
                ${icon('image', 22)}<small>選ぶ</small>
                <input type="file" accept="image/*" multiple hidden data-pick>
              </label>
            </div>
          </div>
          <label class="field">
            <span>メモ</span>
            <input name="note" value="${esc(x.note || '')}" maxlength="100" placeholder="買ったものなど">
          </label>
          ${isNew ? '' : `
            <label class="switch-row">
              <span>精算済み <small class="muted">2人の間でお金を渡し終えた</small></span>
              <input type="checkbox" name="settled" class="switch" ${x.settled ? 'checked' : ''}>
            </label>`}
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
      const payer = f.payer?.value || store.user.uid;
      const draft = { amount, payer, split: f.split.value };
      const owed = expenseOwed(draft, store);
      const otherM = members.find((m) => m.uid !== payer);
      form.querySelector('.split-preview').textContent = amount && otherM
        ? `${otherM.name}の負担 ${yen(owed)}` : '';
    };
    showAmount();
    form.querySelector('[data-amount]').addEventListener('click', () => {
      openKeypad(amount, (v) => { amount = v; showAmount(); });
    });
    form.addEventListener('change', showAmount);

    const $thumbs = form.querySelector('.receipt-thumbs');
    const renderPhotos = () => {
      $thumbs.innerHTML = [
        ...photos.map((r) => `<button type="button" class="receipt-thumb" data-photo="${r.id}"><img src="${r.thumb}" alt="写真"></button>`),
        ...pending.map((p, i) => `<button type="button" class="receipt-thumb pending" data-pending="${i}"><img src="${p.url}" alt="写真（未保存）"></button>`),
      ].join('');
    };
    const unsubPhotos = isNew ? null : onSnapshot(
      query(col('receipts'), where('bill', '==', receiptKey(id))),
      (snap) => {
        photos = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.createdMs - b.createdMs);
        renderPhotos();
      },
    );
    form.querySelectorAll('[data-pick]').forEach((input) => {
      input.addEventListener('change', (e) => {
        e.stopPropagation();
        [...input.files].forEach((file) => pending.push({ file, url: URL.createObjectURL(file) }));
        input.value = '';
        renderPhotos();
      });
    });
    $thumbs.addEventListener('click', (e) => {
      const t = e.target.closest('button');
      if (!t) return;
      if (t.dataset.photo) {
        const r = photos.find((p) => p.id === t.dataset.photo);
        openImageViewer({
          thumb: r.thumb,
          fullRef: ref('receiptData', r.id),
          title: x.title || '立て替え',
          subtitle: dateLabel(r.createdMs),
          fileName: `expense-${x.date}-${r.id}.jpg`,
          deleteMessage: 'この写真を削除しますか？',
          onDelete: () => deletePhoto(r).catch((err) => toast(`削除に失敗しました (${err.code})`)),
        });
      } else {
        const i = Number(t.dataset.pending);
        openImageViewer({
          thumb: pending[i].url,
          title: '写真（未保存）',
          subtitle: '保存すると2人で見られます',
          deleteMessage: 'この写真を取り消しますか？',
          onDelete: () => {
            URL.revokeObjectURL(pending[i].url);
            pending.splice(i, 1);
            renderPhotos();
          },
        });
      }
    });

    dlg.querySelector('[data-close]').addEventListener('click', () => dlg.close());
    dlg.addEventListener('close', () => {
      unsubPhotos?.();
      dlg.remove();
    });
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });

    dlg.querySelector('[data-delete]')?.addEventListener('click', async () => {
      if (!confirm(`「${x.title || '立て替え'}」を削除しますか？写真も削除されます。`)) return;
      dlg.close();
      const batch = writeBatch(db);
      photos.forEach((r) => {
        batch.delete(ref('receipts', r.id));
        batch.delete(ref('receiptData', r.id));
      });
      batch.delete(ref('expenses', id));
      await batch.commit().catch((err) => toast(`削除に失敗しました (${err.code})`));
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!amount) {
        toast('金額を入力してください');
        openKeypad(amount, (v) => { amount = v; showAmount(); });
        return;
      }
      const settled = !isNew && f.settled.checked;
      const data = {
        title: f.title.value.trim(),
        date: f.date.value || todayStr(),
        amount,
        payer: f.payer?.value || store.user.uid,
        split: f.split.value,
        note: f.note.value.trim(),
        settled,
        updatedAt: serverTimestamp(),
        updatedBy: store.user.uid,
      };
      if (settled && !x.settled) data.settledAt = serverTimestamp();
      if (!settled) data.settledAt = null;
      const files = pending.map((p) => p.file);
      dlg.close();
      try {
        const target = ref('expenses', id);
        if (isNew) {
          await setDoc(target, {
            ...data, receiptCount: 0, createdBy: store.user.uid, createdMs: Date.now(), createdAt: serverTimestamp(),
          });
        } else {
          await updateDoc(target, data);
        }
        if (files.length) {
          toast('写真を保存しています');
          await uploadPhotos(files, id, store);
          toast('写真を保存しました');
        }
      } catch (err) {
        console.error(err);
        toast(`保存に失敗しました${err.code ? ` (${err.code})` : ''}`);
      } finally {
        pending.forEach((p) => URL.revokeObjectURL(p.url));
      }
    });

    dlg.showModal();
    // 新しく記録するときは、すぐテンキーを出す
    if (isNew) openKeypad(null, (v) => { amount = v; showAmount(); });
  }

  const unsubs = [
    onSnapshot(col('expenses'), (snap) => {
      expenses = sortExpenses(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
      render();
    }, (err) => toast(`読み込みに失敗しました (${err.code})`)),
    store.subscribe(render),
  ];

  return () => {
    unsubs.forEach((u) => u());
    document.querySelectorAll('dialog.sheet').forEach((d) => d.remove());
  };
}

