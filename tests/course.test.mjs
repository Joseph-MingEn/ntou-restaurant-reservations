import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CourseBooking } from '../site/course.js';

const date = '2026-12-24';
const user = 'line:test';
const command = (course, text) => course.handle({ type: 'text', text }, user).text;
const phone = i => '0900-000-00' + i;
const request = (i, time, party) => `訂位 ${date} ${time} ${party} 測試0${i} ${phone(i)}`;
const bookingId = reply => reply.match(/R\d{4,}/)?.[0];

test('老師腳本 T01–T19、B1–B2 依序通過', () => {
  const course = new CourseBooking({}, () => new Date('2026-12-04T12:00:00+08:00'));
  const booking = (i, time, party) => command(course, request(i, time, party));
  const view = (day = date, time = '18:00') => course.service(day, time);
  const p01 = booking(1, '18:00', 2); // T01
  assert.match(p01, /桌號 A01/);
  assert.match(booking(2, '18:00', 3), /桌號 B01/); // T02
  assert.match(booking(2, '15:00', 2), /營業時間/); // T03
  let x, p04;
  for (let i = 3; i <= 7; i++) {
    const id = bookingId(booking(i, '18:00', 2));
    if (i === 3) x = id;
    if (i === 4) p04 = id;
    assert.ok(id);
  }
  assert.equal(view().availability.two, 0); // T04
  assert.match(booking(8, '18:00', 2), /客滿.*候補/); // T05
  assert.match(command(course, '候補'), /第 1 位/);
  assert.match(booking(9, '18:00', 2), /候補/); // T06
  const p09 = command(course, '候補');
  assert.match(p09, /第 2 位/);
  const w09 = p09.match(/W\d{4,}/)[0];
  assert.match(command(course, '查詢 ' + w09), /第 2 位/); // T07
  assert.match(command(course, '查詢 ' + x), /測試03/); // T08
  assert.match(command(course, '查詢 ' + phone(1)), new RegExp(bookingId(p01))); // T09
  assert.match(command(course, '查詢 R9999'), /查無/); // T10
  assert.match(booking(1, '18:30', 4), /重複訂位/); // T11
  assert.equal(view(date, '18:30').availability.four, 5);
  assert.match(command(course, '取消'), /未成立/);
  assert.equal(view(date, '18:30').availability.four, 5);
  assert.match(booking(1, '18:30', 4), /重複訂位/); // T12
  const second = bookingId(command(course, '確認'));
  assert.ok(second);
  const noon = bookingId(booking(1, '12:00', 2)); // T13
  assert.ok(noon);
  assert.match(command(course, '取消 ' + x), /已取消/); // T14 加分版
  assert.equal(view().holds[0].name, '測試08');
  const added = bookingId(command(course, '確認'));
  assert.ok(added);
  assert.match(command(course, '查詢 ' + w09), /第 1 位/); // T15
  assert.equal(view().availability.two, 0);
  course.setClock(date + 'T11:00'); // T16
  const reminders = () => course.data.notifications.filter(n => n.kind === 'reminder').map(n => n.bookingId);
  assert.deepEqual(reminders(), [noon]);
  course.setClock(date + 'T17:00'); // T17
  assert.equal(reminders().length, 8);
  assert.ok(reminders().includes(added));
  assert.ok(!reminders().includes(x));
  assert.ok(!reminders().includes(second));
  course.setClock(date + 'T17:30'); // T18
  assert.equal(reminders().at(-1), second);
  assert.equal(view().waiting[0].name, '測試09'); // T19
  assert.equal(view('2026-12-25').bookings.length, 0);
  assert.match(command(course, '取消 ' + p04), /已取消/); // B1
  assert.equal(view().holds[0].name, '測試09');
  assert.equal(view().availability.two, 0);
  course.setClock(date + 'T17:41'); // B2
  assert.equal(view().holds.length, 0);
  assert.equal(view().availability.two, 1);
  assert.ok(course.data.notifications.some(n => n.kind === 'expired' && n.text.includes(w09)));
});
