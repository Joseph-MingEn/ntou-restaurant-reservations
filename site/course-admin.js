const byId = id => document.getElementById(id);
const login = byId('login');
const view = byId('view-form');
const clock = byId('clock-form');
const feedback = byId('feedback');
let key;
let revision = 0;

view.elements.date.value = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format(new Date());

async function api(path, body) {
  const headers = { Authorization: 'Bearer ' + key };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/admin/' + path, {
    method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function list(id, rows, emptyText) {
  byId(id).replaceChildren(...(rows.length ? rows : [element('li', emptyText)]));
}

const bookingStatus = { arrived: '已報到', 'no-show': '未到' };
const noticeStatus = { sent: 'LINE 已接受', pending: '待推播', failed: '推播失敗', skipped: '已略過', local: '只記錄於看板' };

function bookingRow(booking, now) {
  const status = booking.cancelled ? '已取消' : bookingStatus[booking.status] ?? '已成立';
  const row = element('li', '');
  row.append(element('strong', booking.id + ' ' + booking.name),
    element('p', `${booking.time}｜${booking.party} 人｜${booking.tables.join('＋')}｜${status}`),
    element('p', booking.phone));
  if (booking.cancelled || booking.status) return row;
  const start = Date.parse(booking.date + 'T' + booking.time + ':00+08:00');
  const actions = [['cancelled', '取消']];
  if (now >= start - 30 * 60_000 && now < start + 90 * 60_000) actions.push(['arrived', '報到']);
  if (now >= start) actions.push(['no-show', '未到']);
  for (const [value, label] of actions) {
    const button = element('button', label);
    button.type = 'button';
    button.setAttribute('aria-label', label + ' ' + booking.id);
    button.addEventListener('click', async () => {
      if (value === 'cancelled' && !confirm('取消訂位 ' + booking.id + '？')) return;
      try {
        await api('status', { id: booking.id, status: value });
        await refresh();
        feedback.textContent = '訂位狀態已更新。';
      } catch (error) {
        feedback.textContent = error.message;
      }
    });
    row.append(button);
  }
  return row;
}

async function refresh() {
  const current = ++revision;
  const response = await api('service?' + new URLSearchParams({
    date: view.elements.date.value, time: view.elements.slot.value,
  }));
  if (current !== revision) return;
  byId('current-clock').textContent = (response.simulated ? '目前模擬時間 ' : '台灣時間 ') + response.clock;
  byId('capacity').textContent =
    `${response.time}  兩人桌已用 ${6 - response.availability.two}/6，四人桌已用 ${6 - response.availability.four}/6`;
  byId('table-list').replaceChildren(...response.tables.map(table => {
    const held = response.holds.find(entry => entry.hold.table === table.id &&
      Math.abs(Date.parse(response.date + 'T' + response.time) - Date.parse(entry.date + 'T' + entry.time)) < 90 * 60_000);
    const tag = element('span', table.id + (held ? ' 保留給 ' + held.name : table.occupied ? ' 已訂' : ' 空桌'));
    tag.className = 'course-chip';
    tag.dataset.state = held ? 'held' : table.occupied ? 'occupied' : 'free';
    return tag;
  }));
  list('booking-list', response.bookings.map(b => bookingRow(b, response.now)), '這一天沒有訂位。');
  list('waiting-list', [
    ...response.holds.map(entry => element('li', `${entry.id} ${entry.name}｜${entry.time}｜保留 ${entry.hold.table}`)),
    ...response.waiting.map(entry => element('li', `${entry.id} ${entry.name}｜${entry.time}｜${entry.tableType} 人桌第 ${entry.position} 位`)),
  ], '這一天沒有候補或保留。');
  list('notice-list', response.notifications.slice(-30).reverse().map(item => {
    const formatted = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Taipei', dateStyle: 'short', timeStyle: 'short',
    }).format(item.at);
    return element('li', `${formatted}｜${noticeStatus[item.delivery] ?? item.delivery}\n${item.text}`);
  }), '沒有通知紀錄。');
}

async function report(task) {
  try {
    await task();
    feedback.textContent = '';
  } catch (error) {
    feedback.textContent = error.message;
  }
}

login.addEventListener('submit', event => {
  event.preventDefault();
  key = login.elements.key.value;
  void report(async () => {
    await refresh();
    login.reset();
    login.hidden = true;
    byId('board').hidden = false;
  });
});

view.addEventListener('submit', event => {
  event.preventDefault();
  void report(refresh);
});
view.addEventListener('change', () => void report(refresh));
clock.addEventListener('submit', event => {
  event.preventDefault();
  void report(async () => {
    await api('clock', { time: clock.elements.time.value });
    await refresh();
  });
});
setInterval(() => {
  if (!byId('board').hidden) void report(refresh);
}, 4000);
