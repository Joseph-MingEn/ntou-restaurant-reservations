import { TABLES, findSeating, today } from './reservations.js?v=23';
import { TimeHeap, WaitQueue } from './course-structures.js';
import { VENUE_DETAILS } from './venue.js?v=21';
import { readParty } from './line-language.js?v=17';

const MINUTE = 60_000;
const DINING = 90 * MINUTE;
const HOLD = 10 * MINUTE;
export const COURSE_TIMES = ['11:30', '12:00', '12:30', '13:00', '17:00', '17:30', '18:00', '18:30'];
const HOURS = '營業時間 11:30–14:30、17:00–20:00，每組用餐 90 分鐘。';
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const timePattern = /^\d{2}:\d{2}$/;
const reply = text => ({ type: 'text', text });
const slot = (date, time) => Date.parse(date + 'T' + time + ':00+08:00');
const overlap = (a, b) => Math.abs(slot(a.date, a.time) - slot(b.date, b.time)) < DINING;
const tableType = party => party <= 2 ? 2 : party <= 4 ? 4 : undefined;
const queueKey = entry => [entry.date, entry.time, entry.tableType].join('|');
const taipei = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei', dateStyle: 'short', timeStyle: 'short' });

function resolveDate(value, now) {
  const short = /^(\d{1,2})\/(\d{1,2})$/.exec(value ?? '');
  if (!short) return value;
  return today(new Date(now)).slice(0, 4) + '-' +
    short.slice(1).map(part => part.padStart(2, '0')).join('-');
}

function validDate(date) {
  const stamp = Date.parse(date + 'T00:00:00Z');
  return datePattern.test(date ?? '') && Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === date;
}

function normalizePhone(input) {
  if (!/^[+\d() -]+$/.test(input ?? '')) return '';
  const digits = input.replace(/\D/g, '').replace(/^886(?=9\d{8}$)/, '0');
  return /^\d{8,15}$/.test(digits) ? digits : '';
}

function details(booking) {
  return `訂位編號 ${booking.id}\n姓名 ${booking.name}\n${booking.date} ${booking.time}\n${booking.party} 人\n桌號 ${booking.tables.join('＋')}`;
}

function addIndex(index, key, id) {
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(id);
}

export class CourseBooking {
  #bookings = new Map();
  #waiting = new Map();
  #phone = new Map();
  #waitPhone = new Map();
  #queues = new Map();
  #jobs = new TimeHeap();
  #outbox = new Map();
  #clock;

  constructor(data = {}, clock = () => new Date()) {
    this.#clock = clock;
    this.data = {
      bookings: [], waiting: [], notifications: [], pending: {}, selections: {}, events: {},
      bookingSequence: 0, waitSequence: 0, simulatedAt: null, ...data,
    };
    for (const booking of this.data.bookings) this.#indexBooking(booking);
    for (const entry of this.data.waiting) {
      this.#waiting.set(entry.id, entry);
      if (entry.status === 'waiting') this.#queue(entry).push(entry.id);
      if (['waiting', 'held'].includes(entry.status)) addIndex(this.#waitPhone, entry.phone, entry.id);
      if (entry.status === 'held') this.#jobs.push({ type: 'hold', id: entry.id, at: entry.hold.until });
    }
    for (const notification of this.data.notifications) {
      if (notification.delivery === 'pending') this.#outbox.set(notification.id, notification);
    }
  }

  get now() { return this.data.simulatedAt ?? +this.#clock(); }

  #queue(entry) {
    const key = queueKey(entry);
    if (!this.#queues.has(key)) this.#queues.set(key, new WaitQueue());
    return this.#queues.get(key);
  }

  #indexBooking(booking) {
    this.#bookings.set(booking.id, booking);
    if (booking.cancelled || booking.status === 'no-show') return;
    addIndex(this.#phone, booking.phone, booking.id);
    if (!booking.reminded && !booking.status) this.#scheduleReminder(booking);
  }

  #scheduleReminder(booking) {
    this.#jobs.push({ type: 'reminder', id: booking.id, at: slot(booking.date, booking.time) - 60 * MINUTE });
  }

  #occupied(request, ignoreId) {
    const occupied = new Set();
    for (const booking of this.data.bookings) {
      if (booking.id !== ignoreId && !booking.cancelled && booking.status !== 'no-show' &&
          booking.date === request.date && overlap(request, booking)) {
        for (const table of booking.tables) occupied.add(table);
      }
    }
    for (const entry of this.data.waiting) {
      if (entry.id !== ignoreId && entry.status === 'held' &&
          entry.hold.until > this.now && entry.date === request.date && overlap(request, entry)) {
        occupied.add(entry.hold.table);
      }
    }
    return occupied;
  }

  #placement(request, ignoreId) {
    return findSeating(request.party, this.#occupied(request, ignoreId), tableType(request.party));
  }

  #validateSlot(date, time) {
    if (!validDate(date)) throw new Error('請輸入有效日期，格式 YYYY-MM-DD。');
    if (!COURSE_TIMES.includes(time)) throw new Error('此入座時間不在可訂時段。' + HOURS);
  }

  #validateRequest(request, allowLate = false) {
    this.#validateSlot(request.date, request.time);
    if (!Number.isInteger(request.party) || request.party < 1 || request.party > 12) {
      throw new Error('每組限 1 至 12 人。');
    }
    if (!request.name || request.name.length > 40 || !request.phone) {
      throw new Error('請填寫姓名和有效電話。');
    }
    const deadline = slot(request.date, request.time) - (allowLate ? 0 : 30 * MINUTE);
    if (this.now >= deadline) throw new Error('已過訂位截止時間。');
  }

  #pending(owner, action) {
    this.data.pending[owner] = { ...action, until: this.now + HOLD };
  }

  #conflict(request, ignoreId) {
    for (const id of this.#phone.get(request.phone) ?? []) {
      const booking = this.#bookings.get(id);
      if (booking.id !== ignoreId && booking.date === request.date && overlap(request, booking)) return booking;
    }
    for (const id of this.#waitPhone.get(request.phone) ?? []) {
      const entry = this.#waiting.get(id);
      if (entry.date === request.date && entry.time === request.time) return entry;
    }
  }

  #accept(request, owner, approved = false, previous) {
    this.#validateRequest(request);
    const conflict = approved ? null : this.#conflict(request, previous?.id);
    if (conflict) {
      this.#pending(owner, { kind: 'duplicate', request, previousId: previous?.id });
      const hint = conflict.id.startsWith('W') ? '已有候補' : '已有時間重疊的訂位';
      const reference = conflict.owner === owner
        ? ` ${conflict.id}（${conflict.date} ${conflict.time}，${conflict.party} 人）` : '';
      return reply(`這支電話${hint}${reference}。請確認是否重複訂位。\n要再訂請回覆「確認」，不需要請回覆「取消」。`);
    }
    const option = this.#placement(request, previous?.id);
    if (!option) {
      if (previous || !tableType(request.party)) return reply('此時段沒有足夠桌位，請改選時段。');
      this.#pending(owner, { kind: 'offer', request, approved });
      return reply('這類桌位已客滿。要登記候補請回覆「候補」。');
    }
    if (previous) {
      const released = { ...previous };
      Object.assign(previous, request, { tables: option.ids, reminded: false, status: undefined });
      delete previous.location;
      this.#scheduleReminder(previous);
      this.#promote(released);
      return reply('改期成功！\n' + details(previous));
    }
    return reply('訂位成功！\n' + details(this.#create(request, owner, option.ids)));
  }

  #create(request, owner, tables) {
    const { date, time, party, name, phone } = request;
    const id = 'R' + String(++this.data.bookingSequence).padStart(4, '0');
    const booking = { id, date, time, party, name, phone, owner, tables, reminded: false };
    this.data.bookings.push(booking);
    this.#indexBooking(booking);
    return booking;
  }

  #enqueue(request, owner, approved) {
    this.#validateRequest(request);
    const conflict = approved ? null : this.#conflict(request);
    if (conflict) return this.#accept(request, owner);
    const option = this.#placement(request);
    if (option) return reply('目前已有空位，可以重新送出「訂位」。');
    const id = 'W' + String(++this.data.waitSequence).padStart(4, '0');
    const entry = { ...request, id, owner, status: 'waiting', tableType: tableType(request.party) };
    this.data.waiting.push(entry);
    this.#waiting.set(id, entry);
    addIndex(this.#waitPhone, entry.phone, id);
    const queue = this.#queue(entry);
    queue.push(id);
    return reply(`候補編號 ${id}，目前第 ${queue.position(id)} 位。`);
  }

  #notify(kind, owner, text, reference = {}) {
    const notification = {
      id: crypto.randomUUID(), kind, owner, text, ...reference, at: this.now,
      createdAt: +this.#clock(),
      delivery: owner?.startsWith('line:') ? 'pending' : 'local',
    };
    this.data.notifications.push(notification);
    if (notification.delivery === 'pending') this.#outbox.set(notification.id, notification);
  }

  pendingNotifications() { return this.#outbox.values(); }

  recordDelivery(id, delivery) {
    const notification = this.#outbox.get(id);
    if (!notification) return;
    notification.delivery = delivery;
    this.#outbox.delete(id);
  }

  #finishWait(entry, status) {
    this.#queue(entry).remove(entry.id);
    this.#waitPhone.get(entry.phone)?.delete(entry.id);
    delete entry.hold;
    entry.status = status;
  }

  #promote(released) {
    const date = released.date;
    for (const table of released.tables) {
      const type = TABLES.find(item => item.id === table)?.capacity;
      const slots = COURSE_TIMES.filter(time => overlap(released, { date, time }));
      const candidates = [];
      for (const time of slots) {
        const queue = this.#queues.get(queueKey({ date, time, tableType: type }));
        if (!queue) continue;
        let entry = this.#waiting.get(queue.peek());
        while (entry && slot(date, time) <= this.now) {
          this.#finishWait(entry, 'expired');
          this.#notify('expired', entry.owner, `候補 ${entry.id} 已超過入座時間。`);
          entry = this.#waiting.get(queue.peek());
        }
        if (entry && !this.#occupied(entry).has(table)) candidates.push(entry);
      }
      const first = candidates.reduce((earliest, entry) => {
        if (!earliest || Number(entry.id.slice(1)) < Number(earliest.id.slice(1))) return entry;
        return earliest;
      }, null);
      if (!first) continue;
      this.#queue(first).remove(first.id);
      first.status = 'held';
      first.hold = { table, until: Math.min(slot(first.date, first.time), this.now + HOLD) };
      this.#jobs.push({ type: 'hold', id: first.id, at: first.hold.until });
      const deadline = taipei.format(new Date(first.hold.until));
      this.#notify('hold', first.owner, `${first.date} ${first.time} 有空位。候補 ${first.id} 保留 ${table}，請在 ${deadline} 前回覆「確認 ${first.id}」，或回覆「放棄 ${first.id}」。`, { waitId: first.id });
    }
  }

  #releaseHold(entry, status) {
    const released = { ...entry, tables: [entry.hold.table] };
    this.#finishWait(entry, status);
    this.#notify(status, entry.owner, `候補 ${entry.id} 的桌位保留已${status === 'expired' ? '逾時' : '取消'}。`);
    this.#promote(released);
  }

  #heldFor(owner, id) {
    const entry = id ? this.#waiting.get(id) :
      this.data.waiting.find(item => item.owner === owner && item.status === 'held');
    return entry?.owner === owner && entry.status === 'held' ? entry : undefined;
  }

  #confirmHold(entry) {
    this.#validateRequest(entry, true);
    const table = entry.hold.table;
    if (this.#occupied(entry, entry.id).has(table)) throw new Error('保留桌位無法使用，請聯絡店家。');
    this.#finishWait(entry, 'booked');
    return reply('候補訂位成功！\n' + details(this.#create(entry, entry.owner, [table])));
  }

  #cancelBooking(booking) {
    booking.cancelled = true;
    delete booking.location;
    this.#phone.get(booking.phone)?.delete(booking.id);
    this.#promote(booking);
    return reply(`已取消訂位。\n訂位編號 ${booking.id}`);
  }

  tick() {
    const now = this.now;
    let changed = false;
    while (this.#jobs.peek()?.at <= now) {
      const job = this.#jobs.pop();
      if (job.type === 'hold') {
        const entry = this.#waiting.get(job.id);
        if (entry?.status === 'held' && entry.hold.until === job.at) {
          this.#releaseHold(entry, 'expired');
          changed = true;
        }
      } else {
        const booking = this.#bookings.get(job.id);
        if (!booking || booking.cancelled || booking.reminded || booking.status) continue;
        const start = slot(booking.date, booking.time);
        if (job.at !== start - 60 * MINUTE || now >= start) continue;
        booking.reminded = true;
        this.#notify('reminder', booking.owner, '用餐提醒（入座前 60 分鐘）\n' + details(booking),
          { bookingId: booking.id, start });
        changed = true;
      }
    }
    return changed;
  }

  canDeliver(notification) {
    if (notification.kind === 'reminder') {
      const booking = this.#bookings.get(notification.bookingId);
      return booking && !booking.cancelled && !booking.status &&
        slot(booking.date, booking.time) === notification.start && this.now < notification.start;
    }
    if (notification.kind === 'hold') {
      const entry = this.#waiting.get(notification.waitId);
      return entry?.status === 'held' && entry.hold.until > this.now;
    }
    return true;
  }

  setClock(value) {
    const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(value ?? '');
    if (!match || !validDate(match[1]) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(match[2])) {
      throw new Error('請輸入有效的台灣時間。');
    }
    const next = slot(match[1], match[2]);
    if (this.data.simulatedAt !== null && next < this.now) throw new Error('模擬時間只能往前推進。');
    this.data.simulatedAt = next;
    this.tick();
  }

  updateStatus(id, status) {
    this.tick();
    const booking = this.#bookings.get(id);
    if (!booking || booking.cancelled || booking.status) throw new Error('查無可更新的訂位。');
    const start = slot(booking.date, booking.time);
    if (status === 'cancelled') return this.#cancelBooking(booking);
    if (status === 'arrived' && (this.now < start - 30 * MINUTE || this.now >= start + DINING)) {
      throw new Error('入座前 30 分鐘到用餐結束前可報到。');
    }
    if (status === 'no-show' && this.now < start) throw new Error('到入座時間後才可標記未到。');
    if (!['arrived', 'no-show'].includes(status)) throw new Error('無效的訂位狀態。');
    booking.status = status;
    if (status === 'no-show') {
      this.#phone.get(booking.phone)?.delete(id);
      this.#promote(booking);
    }
    return { ok: true };
  }

  service(date, time) {
    this.#validateSlot(date, time);
    const occupied = this.#occupied({ date, time });
    const free = TABLES.filter(table => !occupied.has(table.id));
    const visible = entry => entry.date === date;
    const safe = ({ owner, ...entry }) => entry;
    return {
      clock: taipei.format(new Date(this.now)), simulated: this.data.simulatedAt !== null,
      now: this.now,

      date, time, tables: TABLES.map(table => ({ ...table, occupied: occupied.has(table.id) })),
      availability: { two: free.filter(t => t.capacity === 2).length, four: free.filter(t => t.capacity === 4).length },
      bookings: this.data.bookings.filter(visible).map(safe),
      waiting: this.data.waiting.filter(entry => entry.status === 'waiting' && visible(entry))
        .map(entry => ({ ...safe(entry), position: this.#queue(entry).position(entry.id) })),
      holds: this.data.waiting.filter(entry => entry.status === 'held' && visible(entry)).map(safe),
      notifications: this.data.notifications.map(safe),
    };
  }

  #slots(date) {
    if (!validDate(date)) throw new Error('請輸入有效日期，格式 YYYY-MM-DD。');
    const times = COURSE_TIMES.filter(time => this.now < slot(date, time) - 30 * MINUTE);
    if (!times.length) return reply('這一天沒有還可訂位的入座時段。');
    return {
      ...reply(`${date} 請選擇入座時間\n${times.join('、')}`),
      quickReply: { items: times.map(time => ({
        type: 'action', action: { type: 'message', label: time, text: `訂位 ${date} ${time}` },
      })) },
    };
  }

  handle(message, owner) {
    try {
      this.tick();
      if (message.type === 'postback' && message.data === 'course-date') return this.#slots(message.params?.date);
      if (message.type !== 'text') return reply('請輸入 /help 查看操作方式。');
      return this.#command(message.text.normalize('NFKC').trim(), owner);
    } catch (error) {
      return reply(error.message);
    }
  }

  #command(text, owner) {
    const [verb, first, second, ...fields] = text.split(/\s+/);
    const pending = this.data.pending[owner];
    const proposal = pending?.until > this.now ? pending : undefined;
    if (verb === '/help') return reply([
      HOURS, '訂位 YYYY-MM-DD HH:mm 人數 姓名 電話', '訂位（選日期和時段）',
      '查詢 YYYY-MM-DD［HH:mm］／查詢 訂位編號／查詢 電話',
      '我的訂位／取消 訂位編號', '客滿後回覆「候補」，以「查詢 候補編號」查順位。',
      '重複訂位請回覆「確認」或「取消」。收到保留通知後可回覆「確認 候補編號」或「放棄 候補編號」。',
      '餐廳地址',
    ].join('\n'));
    if (verb === '餐廳地址') return reply(VENUE_DETAILS);
    if (verb === '訂位') return this.#bookCommand(resolveDate(first, this.now), second, fields, owner);
    if (verb === '查詢') return this.#lookup(resolveDate(first, this.now), second, fields, owner);
    if (verb === '我的訂位') {
      const mine = this.data.bookings.filter(b => b.owner === owner && !b.cancelled && b.status !== 'no-show');
      return reply(mine.map(details).join('\n\n') || '目前沒有有效訂位。');
    }
    if (verb === '改期' && second && fields.length === 2) {
      const booking = this.#bookings.get(first.toUpperCase());
      if (!booking || booking.owner !== owner || booking.cancelled || booking.status) return reply('查無可改期的訂位。');
      if (this.now >= slot(booking.date, booking.time) - 30 * MINUTE) return reply('原訂位已過可改期時間。');
      return this.#accept({ date: resolveDate(second, this.now), time: fields[0], party: readParty(fields[1]),
        name: booking.name, phone: booking.phone }, owner, false, booking);
    }
    if (verb === '候補') {
      if (proposal?.kind !== 'offer') return reply('請先在客滿時段嘗試訂位。');
      delete this.data.pending[owner];
      return this.#enqueue(proposal.request, owner, proposal.approved);
    }
    if (verb === '確認') {
      if (!first && proposal?.kind === 'duplicate') {
        delete this.data.pending[owner];
        const previous = proposal.previousId ? this.#bookings.get(proposal.previousId) : undefined;
        if (proposal.previousId && (!previous || previous.cancelled || previous.status ||
            this.now >= slot(previous.date, previous.time) - 30 * MINUTE)) {
          return reply('原訂位已無法改期。');
        }
        return this.#accept(proposal.request, owner, true, previous);
      }
      const held = this.#heldFor(owner, first?.toUpperCase());
      if (held && !second) return this.#confirmHold(held);
      const selection = this.data.selections[owner];
      if (first && second && selection?.until > this.now) {
        const countWasGiven = selection.party !== undefined && !Number.isInteger(readParty(first));
        const party = countWasGiven ? selection.party : readParty(first);
        const name = countWasGiven ? first : second;
        const phone = normalizePhone((countWasGiven ? [second, ...fields] : fields).join(' '));
        if (!phone) return reply('請填寫姓名和有效電話。');
        delete this.data.selections[owner];
        return this.#accept({ date: selection.date, time: selection.time, party, name, phone }, owner);
      }
      return reply('目前沒有等待確認的訂位或保留。');
    }
    if (verb === '取消' || verb === '放棄') return this.#cancelCommand(verb, first?.toUpperCase(), owner, proposal);
    return reply('請輸入 /help 查看操作方式。');
  }

  #bookCommand(date, time, fields, owner) {
    if (!date) {
      const day = today(new Date(this.now));
      return {
        ...reply('請選擇用餐日期，也可傳送「訂位 YYYY-MM-DD」。'),
        quickReply: { items: [{ type: 'action', action: {
          type: 'datetimepicker', label: '選擇用餐日期', data: 'course-date', mode: 'date', min: day,
        } }] },
      };
    }
    if (!time) return this.#slots(date);
    this.#validateSlot(date, time);
    if (fields.length <= 1) {
      if (this.now >= slot(date, time) - 30 * MINUTE) return reply('已過訂位截止時間。');
      const party = fields.length ? readParty(fields[0]) : undefined;
      if (fields.length && (!Number.isInteger(party) || party < 1 || party > 12)) return reply('每組限 1 至 12 人。');
      this.data.selections[owner] = { date, time, party, until: this.now + HOLD };
      return reply(`已選擇 ${date} ${time}。請回覆「確認 ${party ? '' : '人數 '}姓名 電話」。`);
    }
    return this.#accept({ date, time, party: readParty(fields[0]),
      name: fields[1], phone: normalizePhone(fields.slice(2).join(' ')) }, owner);
  }

  #lookup(value, time, fields, owner) {
    if (datePattern.test(value ?? '')) {
      const times = time && timePattern.test(time) ? [time] : COURSE_TIMES;
      return reply(times.map(start => {
        const { availability } = this.service(value, start);
        return `${start}｜2 人桌剩 ${availability.two} 張、4 人桌剩 ${availability.four} 張`;
      }).join('\n'));
    }
    const id = value?.toUpperCase();
    const entry = this.#waiting.get(id);
    if (entry?.owner === owner) {
      if (entry.status === 'waiting') return reply(`候補 ${id}，第 ${this.#queue(entry).position(id)} 位。`);
      if (entry.status === 'held') return reply(`候補 ${id} 已保留桌位 ${entry.hold.table}。`);
      return reply(`候補 ${id} 已結束。`);
    }
    if (/^R\d+$/.test(id ?? '')) {
      const booking = this.#bookings.get(id);
      return booking?.owner === owner && !booking.cancelled && booking.status !== 'no-show' ? reply(details(booking)) : reply('查無此訂位。');
    }
    const phone = normalizePhone([value, time, ...fields].filter(Boolean).join(' '));
    const matches = [...(this.#phone.get(phone) ?? [])].map(key => this.#bookings.get(key)).filter(b => b.owner === owner);
    return reply(matches.map(details).join('\n\n') || '查無此訂位。');
  }

  #cancelCommand(verb, id, owner, proposal) {
    if (!id && verb === '取消' && proposal) {
      delete this.data.pending[owner];
      return reply('已取消這次請求，訂位未成立。');
    }
    const held = this.#heldFor(owner, id);
    if (held) {
      this.#releaseHold(held, 'cancelled');
      return reply(`已取消候補 ${held.id}。`);
    }
    const entry = this.#waiting.get(id);
    if (entry?.owner === owner && entry.status === 'waiting') {
      this.#finishWait(entry, 'cancelled');
      return reply(`已取消候補 ${id}。`);
    }
    const booking = this.#bookings.get(id);
    if (verb === '取消' && booking?.owner === owner && !booking.cancelled && !booking.status) return this.#cancelBooking(booking);
    return reply('查無可取消的訂位或候補。');
  }
}
