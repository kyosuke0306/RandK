import { db, ref, writeBatch, serverTimestamp } from '../firebase.js';
import { icon } from '../icons.js';
import { esc, yen, monthLabel, toast } from '../util.js';
import { cat, settleResultHtml } from './money.js';
import { subscribeSettlement, computeSettlement, splitOf } from '../settlement.js';

// 精算まとめ：固定費と家計簿（立て替え）の未精算を合わせて、最後にいくら渡せばよいかを出す
export function mount(el, { store, navigate }) {
  let data = null;

  el.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    if (t.dataset.act === 'back') history.length > 1 ? history.back() : navigate('home');
    if (t.dataset.act === 'money') {
      sessionStorage.setItem('month', t.dataset.month);
      navigate('money');
    }
    if (t.dataset.act === 'expenses') navigate('expenses');
    if (t.dataset.act === 'settle-all') settleAll();
  });

  const netLine = (net) => {
    if (!net) return '';
    if (!net.amount) return '<span class="muted">貸し借りなし</span>';
    return `<span class="who tone-${net.debtor.tone}">${esc(net.debtor.name)}</span>${icon('arrowRight', 14, 'muted')}<span class="who tone-${net.creditor.tone}">${esc(net.creditor.name)}</span> <strong>${yen(net.amount)}</strong>`;
  };

  function render() {
    const head = `
      <header class="page-head row">
        <button class="icon-btn back" data-act="back" aria-label="戻る">${icon('chevronLeft')}</button>
        <h1>精算まとめ</h1>
      </header>`;
    if (store.memberList().length < 2) {
      el.innerHTML = `${head}
        <div class="card hint">${icon('users', 20)}<p>パートナーが一度ログインすると、精算できるようになります。</p></div>`;
      return;
    }
    if (!data?.ready) {
      el.innerHTML = `${head}<div class="spinner small"></div>`;
      return;
    }
    const s = computeSettlement(data, store);
    el.innerHTML = `${head}
      <div class="card settle">
        <div class="card-head">
          <h2>固定費と家計簿を合わせると</h2>
          <span class="per-person">${s.count}件</span>
        </div>
        ${!s.count
          ? `<p class="home-status ok">${icon('checkCircle', 18)}精算するものはありません</p>`
          : `
            ${s.net.amount > 0 ? settleResultHtml(s.net.debtor, s.net.creditor, s.net.amount) : '<p class="settle-result">貸し借りはありません</p>'}
            <table class="settle-table">
              <thead><tr><th></th><th>固定費</th><th>家計簿</th></tr></thead>
              <tbody>
                ${store.memberList().map((m) => `
                  <tr>
                    <td><span class="dot tone-${m.tone}"></span>${esc(m.name)}が受け取る</td>
                    <td>${yen(s.fixedNet.lent[m.uid])}</td>
                    <td>${yen(s.expenseNet.lent[m.uid])}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
            <p class="settle-note">立て替えた人が、相手の負担分を受け取ります。2人の受け取る額の差が、最後に渡す額です。固定費は支払済みのものだけ入ります。</p>
            <div class="settle-actions">
              <span></span>
              <button class="btn btn-small" data-act="settle-all">${icon('check', 16)}<span>まとめて精算済みにする</span></button>
            </div>`}
      </div>

      <h2 class="section-title">固定費</h2>
      <div class="card upcoming">
        ${s.byMonth.length ? s.byMonth.map((m) => `
          <button class="upcoming-row" data-act="money" data-month="${m.month}">
            <span class="cat-icon cat-rent">${icon('wallet', 18)}</span>
            <span class="bill-main">
              <span class="bill-name">${monthLabel(m.month)}</span>
              <span class="bill-meta"><span>${m.bills.map((b) => esc(b.name || cat(b.category).label)).join('、')}</span></span>
            </span>
            <span class="settle-mini">${netLine(m.net)}</span>
          </button>`).join('') : '<p class="muted empty-note">未精算の固定費はありません</p>'}
      </div>

      <h2 class="section-title">家計簿（立て替え）</h2>
      <div class="card upcoming">
        ${s.expenses.length ? s.expenses.map((x) => {
          const payer = store.member(x.payer);
          return `
            <button class="upcoming-row" data-act="expenses">
              <span class="date-badge"><small>${Number(x.date.slice(5, 7))}月</small>${Number(x.date.slice(8, 10))}</span>
              <span class="bill-main">
                <span class="bill-name">${esc(x.title || '立て替え')}</span>
                <span class="bill-meta">
                  ${payer ? `<span class="who tone-${payer.tone}">${esc(payer.name)}が立て替え</span>` : ''}
                  <span>${esc(splitOf(x).label)}</span>
                </span>
              </span>
              <span class="bill-amount">${yen(x.amount)}<small>相手の分 ${yen(x.owed)}</small></span>
            </button>`;
        }).join('') : '<p class="muted empty-note">未精算の立て替えはありません</p>'}
      </div>`;
  }

  async function settleAll() {
    const s = computeSettlement(data, store);
    if (!s.count) return;
    const msg = s.net.amount > 0
      ? `${s.net.debtor.name}から${s.net.creditor.name}へ ${yen(s.net.amount)} 渡しましたか？\n固定費${s.bills.length}件・立て替え${s.expenses.length}件を精算済みにします。`
      : `固定費${s.bills.length}件・立て替え${s.expenses.length}件を精算済みにします。`;
    if (!confirm(msg)) return;
    const stamp = { settled: true, settledAt: serverTimestamp(), updatedAt: serverTimestamp(), updatedBy: store.user.uid };
    const batch = writeBatch(db);
    s.bills.forEach((b) => batch.update(ref('months', b.month, 'bills', b.id), stamp));
    s.expenses.forEach((x) => batch.update(ref('expenses', x.id), stamp));
    await batch.commit()
      .then(() => toast('精算済みにしました'))
      .catch((err) => toast(`更新に失敗しました (${err.code})`));
  }

  const unsubs = [
    subscribeSettlement(store, (d) => { data = d; render(); }),
    store.subscribe(render),
  ];
  render();
  return () => unsubs.forEach((u) => u());
}
