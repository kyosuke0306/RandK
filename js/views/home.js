import {
  col, onSnapshot, query, where, orderBy, limit,
} from '../firebase.js';
import { icon } from '../icons.js';
import { esc, yen, monthKey, todayStr, monthLabel, toast } from '../util.js';
import { cat, summarize, settleResultHtml, dueDateFor, dueOffset } from './money.js';
import { subscribeSettlement, computeSettlement } from '../settlement.js';
import { dayLabel, timeLabel, sortEvents } from './calendar.js';
import { sortTodos } from './todo.js';

const WEEK = ['日', '月', '火', '水', '木', '金', '土'];

function greeting() {
  const hour = new Date().getHours();
  if (hour < 4 || hour >= 18) return 'こんばんは';
  if (hour < 11) return 'おはよう';
  return 'こんにちは';
}

export function mount(el, { store, views, navigate }) {
  const month = monthKey();
  const today = todayStr();
  const data = {
    bills: null, events: null, shopping: null, photos: null, todos: null, settle: null,
  };

  el.addEventListener('click', (e) => {
    const t = e.target.closest('[data-go]');
    if (!t) return;
    if (t.dataset.go === 'money') sessionStorage.setItem('month', month);
    navigate(t.dataset.go);
  });

  function render() {
    const me = store.member(store.user.uid);
    const now = new Date();
    el.innerHTML = `
      <header class="home-head">
        <div>
          <p class="label">${now.getMonth() + 1}月${now.getDate()}日（${WEEK[now.getDay()]}）</p>
          <h1>${greeting()}、${esc(me?.name || '')}</h1>
        </div>
        <div class="head-actions">
          <button class="icon-btn ask-btn" data-go="ask" aria-label="FUTARIに質問">${icon('sparkle', 22)}</button>
          <button class="icon-btn" data-go="settings" aria-label="設定">${icon('settings', 22)}</button>
        </div>
      </header>
      ${settleCard()}
      ${data.bills ? monthCard() + upcomingBills() : '<div class="spinner small"></div>'}
      ${nextEvents()}
      ${todoList()}
      ${shopping()}
      ${recentPhotos()}
      <h2 class="section-title">メニュー</h2>
      <div class="menu-grid">
        ${views.filter((v) => v.id !== 'home').map((v) => `
          <button class="menu-tile" data-go="${v.id}">
            <span class="menu-icon">${icon(v.icon, 24)}</span>
            <span class="menu-label">${v.label}</span>
            <span class="menu-desc">${v.desc || ''}</span>
          </button>`).join('')}
      </div>`;
  }

  function monthCard() {
    const { bills } = data;
    const s = summarize(bills, store);
    let settle = '';
    if (!bills.length) {
      settle = '<p class="settle-note">タップして今月の固定費を開きましょう。</p>';
    } else if (s.allSettled) {
      settle = `<p class="home-status ok">${icon('checkCircle', 18)}すべて精算済み</p>`;
    } else if (s.unpaid > 0) {
      settle = `<p class="home-status">${icon('circle', 18)}未払いが${s.unpaid}件あります</p>`;
    } else if (s.pending.length) {
      settle = `<p class="home-status">${icon('circle', 18)}未精算が${s.pending.length}件あります</p>`;
    }
    return `
      <button class="card total home-month" data-go="money">
        <div class="total-row">
          <div>
            <p class="label">${monthLabel(month)}の固定費</p>
            <p class="big">${yen(s.total)}</p>
          </div>
          <span class="muted">${icon('chevronRight', 22)}</span>
        </div>
        <div class="progress"><span style="width:${s.pct}%"></span></div>
        <p class="label">${s.paidBills.length} / ${bills.length} 件 支払済み</p>
        ${settle}
      </button>`;
  }

  // 固定費と家計簿（立て替え）をまとめた精算額
  function settleCard() {
    if (!data.settle?.ready || store.memberList().length < 2) return '';
    const s = computeSettlement(data.settle, store);
    if (!s.count) return '';
    const parts = [s.bills.length && `固定費${s.bills.length}件`, s.expenses.length && `立て替え${s.expenses.length}件`].filter(Boolean).join('・');
    return `
      <button class="card settle home-month" data-go="settle">
        <div class="total-row">
          <div>
            <p class="label">精算まとめ（${parts}）</p>
          </div>
          <span class="muted">${icon('chevronRight', 22)}</span>
        </div>
        ${s.net.amount > 0 ? settleResultHtml(s.net.debtor, s.net.creditor, s.net.amount) : '<p class="settle-result">貸し借りはありません</p>'}
      </button>`;
  }

  function upcomingBills() {
    const list = data.bills.filter((b) => !b.paid)
      // 支払日が決まっていれば、今の決まり（家賃以外は翌月）で期限を出す
      .map((b) => (b.payDay ? { ...b, dueDate: dueDateFor(month, b.payDay, dueOffset(b)) } : b))
      .sort((a, b) => (a.dueDate || '9999').localeCompare(b.dueDate || '9999'))
      .slice(0, 4);
    if (!list.length) return '';
    return `
      <h2 class="section-title">これからの支払い</h2>
      <div class="card upcoming">
        ${list.map((b) => {
          const c = cat(b.category);
          const payer = b.payer ? store.member(b.payer) : null;
          const overdue = b.dueDate && b.dueDate < today;
          const due = b.dueDate
            ? `${Number(b.dueDate.slice(5, 7))}/${Number(b.dueDate.slice(8, 10))}${overdue ? ' 期限切れ' : ''}`
            : '期限なし';
          return `
            <button class="upcoming-row" data-go="money">
              <span class="cat-icon cat-${c.id}">${icon(c.icon, 18)}</span>
              <span class="bill-main">
                <span class="bill-name">${esc(b.name || c.label)}</span>
                <span class="bill-meta">
                  <span class="${overdue ? 'overdue' : ''}">${icon('calendar', 13)}${due}</span>
                  ${b.method ? `<span>${esc(b.method)}</span>` : ''}
                  ${payer ? `<span class="who tone-${payer.tone}">${esc(payer.name)}</span>` : ''}
                </span>
              </span>
              <span class="bill-amount">${b.amount ? yen(b.amount) : '<span class="muted">未入力</span>'}</span>
            </button>`;
        }).join('')}
      </div>`;
  }

  function nextEvents() {
    if (!data.events?.length) return '';
    return `
      <h2 class="section-title">これからの予定</h2>
      <div class="card upcoming">
        ${data.events.map((ev) => `
          <button class="upcoming-row" data-go="calendar">
            <span class="date-badge ${ev.date === today ? 'today' : ''}">
              <small>${Number(ev.date.slice(5, 7))}月</small>${Number(ev.date.slice(8, 10))}
            </span>
            <span class="bill-main">
              <span class="bill-name">${esc(ev.title)}</span>
              <span class="bill-meta"><span>${ev.date === today ? '今日 ' : dayLabel(ev.date).replace(/^\d+月\d+日/, '')}${timeLabel(ev)}</span>
              ${ev.place ? `<span>${icon('mapPin', 13)}${esc(ev.place)}</span>` : ''}</span>
            </span>
          </button>`).join('')}
      </div>`;
  }

  function todoList() {
    if (!data.todos) return '';
    const open = sortTodos(data.todos.filter((t) => !t.done)).slice(0, 4);
    if (!open.length) return '';
    return `
      <h2 class="section-title">やること</h2>
      <div class="card upcoming">
        ${open.map((t) => {
          const who = t.assignee ? store.member(t.assignee) : null;
          const overdue = t.due && t.due < today;
          return `
            <button class="upcoming-row" data-go="todo">
              <span class="muted">${icon('circle', 20)}</span>
              <span class="bill-main">
                <span class="bill-name">${esc(t.text)}</span>
                <span class="bill-meta">
                  ${who ? `<span class="who tone-${who.tone}">${esc(who.name)}</span>` : '<span class="who both">2人</span>'}
                  ${t.due ? `<span class="${overdue ? 'overdue' : ''}">${icon('calendar', 13)}${Number(t.due.slice(5, 7))}/${Number(t.due.slice(8, 10))}</span>` : ''}
                </span>
              </span>
            </button>`;
        }).join('')}
      </div>`;
  }

  function shopping() {
    if (!data.shopping) return '';
    const todo = data.shopping.filter((i) => !i.done);
    if (!todo.length) return '';
    return `
      <h2 class="section-title">買い物リスト</h2>
      <button class="card shop-summary" data-go="shopping">
        <span class="menu-icon">${icon('cart', 22)}</span>
        <span class="bill-main">
          <span class="bill-name">${todo.length}件</span>
          <span class="bill-note">${todo.slice(0, 5).map((i) => esc(i.text)).join('、')}</span>
        </span>
        <span class="muted">${icon('chevronRight', 20)}</span>
      </button>`;
  }

  function recentPhotos() {
    if (!data.photos?.length) return '';
    return `
      <h2 class="section-title">最近の写真</h2>
      <button class="photo-strip" data-go="photos">
        ${data.photos.map((p) => `<img src="${p.thumb}" alt="">`).join('')}
      </button>`;
  }

  const set = (key) => (snap) => {
    data[key] = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    if (key === 'events') sortEvents(data.events);
    render();
  };
  const onErr = (err) => toast(`読み込みに失敗しました (${err.code})`);
  const unsubs = [
    onSnapshot(col('months', month, 'bills'), set('bills'), onErr),
    onSnapshot(query(col('events'), where('date', '>=', today), orderBy('date'), limit(3)), set('events'), onErr),
    onSnapshot(col('shopping'), set('shopping'), onErr),
    onSnapshot(col('todos'), set('todos'), onErr),
    onSnapshot(query(col('photos'), orderBy('createdMs', 'desc'), limit(4)), set('photos'), onErr),
    subscribeSettlement(store, (d) => { data.settle = d; if (d.ready) render(); }),
    store.subscribe(render),
  ];
  render();
  return () => unsubs.forEach((u) => u());
}
