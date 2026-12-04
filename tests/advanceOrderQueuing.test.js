const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// Isolate SQLite test DB so production data is untouched
const testDbPath = path.join(__dirname, 'test_advance_queue.sqlite');
if (fs.existsSync(testDbPath)) {
  try { fs.unlinkSync(testDbPath); } catch (_) {}
}
process.env.DB_FORCE_SQLITE = '1';
process.env.SQLITE_PATH = testDbPath;

const db = require('../database/db');
const orderService = require('../src/services/orderService');
const {
  parseArrivingTimeToTimestamp,
  resolveOrderScheduledTimestamp
} = require('../src/services/arrivingTimeParser');

test('Priority Time-Based Queuing (Advance Order Queuing) Suite', async (t) => {
  await t.test('1. arrivingTimeParser standardizes English/Tagalog/Taglish times and ASAP to Manila YYYY-MM-DD HH:MM:SS', () => {
    // Fixed reference: 2026-12-05 13:00:00 Manila (UTC+8) = 2026-12-05T05:00:00Z
    const refNow = new Date('2026-12-05T13:00:00+08:00');

    const r1 = parseArrivingTimeToTimestamp('3:30 PM', refNow);
    assert.strictEqual(r1.timestamp, '2026-12-05 15:30:00');
    assert.strictEqual(r1.isAsap, false);

    const r2 = parseArrivingTimeToTimestamp('mamayang 5pm', refNow);
    assert.strictEqual(r2.timestamp, '2026-12-05 17:00:00');
    assert.strictEqual(r2.isAsap, false);

    const r3 = parseArrivingTimeToTimestamp('bukas ng 10am', refNow);
    assert.strictEqual(r3.timestamp, '2026-12-06 10:00:00');
    assert.strictEqual(r3.isAsap, false);

    const r4 = parseArrivingTimeToTimestamp('in 45 mins', refNow);
    assert.strictEqual(r4.timestamp, '2026-12-05 13:45:00');
    assert.strictEqual(r4.isAsap, false);

    const r5 = parseArrivingTimeToTimestamp('ASAP', refNow);
    assert.strictEqual(r5.timestamp, '2026-12-05 13:00:00');
    assert.strictEqual(r5.isAsap, true);

    const r6 = parseArrivingTimeToTimestamp(null, refNow);
    assert.strictEqual(r6.timestamp, '2026-12-05 13:00:00');
    assert.strictEqual(r6.isAsap, true);

    const r7 = parseArrivingTimeToTimestamp('5 ng hapon', refNow);
    assert.strictEqual(r7.timestamp, '2026-12-05 17:00:00');

    const r8 = parseArrivingTimeToTimestamp('2026-12-05 18:15:00', refNow);
    assert.strictEqual(r8.timestamp, '2026-12-05 18:15:00');
  });

  await t.test('2. createOrder stores standardized YYYY-MM-DD HH:MM:SS arriving_time and getOrdersList sorts active orders ASC by nearest arriving_time', async () => {
    await db.initDatabase();
    const [menuRows] = await db.query(`SELECT id, name, price FROM menu_items WHERE is_available = 1 LIMIT 1`);
    assert.ok(menuRows.length > 0, 'Menu item must exist in seeded DB');
    const item = menuRows[0];

    const nowMs = Date.now();
    const toSql = (ms) => parseArrivingTimeToTimestamp(new Date(ms)).timestamp;

    // Create Advance Order FIRST (3 hours from now)
    const advanceOrder = await orderService.createOrder({
      psid: 'TEST_QUEUE_ADVANCE',
      customerName: 'Advance Customer',
      orderType: 'pickup',
      dining_mode: 'Pick-up',
      paymentMethod: 'cash',
      arriving_time: toSql(nowMs + 180 * 60 * 1000),
      items: [{ menuItemId: item.id, name: item.name, price: item.price, quantity: 1 }]
    });

    // Create Upcoming Order SECOND (40 mins from now)
    const upcomingOrder = await orderService.createOrder({
      psid: 'TEST_QUEUE_UPCOMING',
      customerName: 'Upcoming Customer',
      orderType: 'pickup',
      dining_mode: 'Pick-up',
      paymentMethod: 'cash',
      arriving_time: toSql(nowMs + 40 * 60 * 1000),
      items: [{ menuItemId: item.id, name: item.name, price: item.price, quantity: 1 }]
    });

    // Create ASAP Order THIRD (now)
    const asapOrder = await orderService.createOrder({
      psid: 'TEST_QUEUE_ASAP',
      customerName: 'ASAP Customer',
      orderType: 'pickup',
      dining_mode: 'Pick-up',
      paymentMethod: 'cash',
      arriving_time: 'ASAP',
      items: [{ menuItemId: item.id, name: item.name, price: item.price, quantity: 1 }]
    });

    // Create Natural Time Order ("in 15 mins") FOURTH
    const soonOrder = await orderService.createOrder({
      psid: 'TEST_QUEUE_SOON',
      customerName: 'Due Soon Customer',
      orderType: 'pickup',
      dining_mode: 'Pick-up',
      paymentMethod: 'cash',
      arriving_time: 'in 15 mins',
      items: [{ menuItemId: item.id, name: item.name, price: item.price, quantity: 1 }]
    });

    // Verify every order stored standardized YYYY-MM-DD HH:MM:SS in DB
    const [dbRows] = await db.query(
      `SELECT id, arriving_time FROM orders WHERE id IN (?, ?, ?, ?)`,
      [advanceOrder.orderId, upcomingOrder.orderId, asapOrder.orderId, soonOrder.orderId]
    );
    assert.strictEqual(dbRows.length, 4);
    for (const r of dbRows) {
      assert.match(r.arriving_time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, `arriving_time should be standardized DATETIME, got "${r.arriving_time}"`);
    }

    // Verify getOrdersList returns active orders sorted ASC by nearest arriving_time:
    // ASAP (0m) -> Due Soon (+15m) -> Upcoming (+40m) -> Advance (+180m)
    const orders = await orderService.getOrdersList();
    const ourIds = [advanceOrder.orderId, upcomingOrder.orderId, asapOrder.orderId, soonOrder.orderId];
    const ourOrders = orders.filter(o => ourIds.includes(o.id));
    assert.deepStrictEqual(
      ourOrders.map(o => o.id),
      [asapOrder.orderId, soonOrder.orderId, upcomingOrder.orderId, advanceOrder.orderId],
      'Active orders MUST be sorted by nearest arriving_time ASC'
    );
    assert.strictEqual(ourOrders[0].is_asap, true);
    assert.ok(ourOrders[3].scheduled_time_iso.endsWith('+08:00'));
  });

  await t.test('3. Frontend urgency badges (Red <=20m/ASAP, Amber 21-60m, Blue >60m) and auto-escalation as time advances', () => {
    const js = fs.readFileSync(path.join(__dirname, '../public/js/dashboard.js'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, '../public/css/dashboard.css'), 'utf8');

    assert.ok(css.includes('.urgency-badge.urgency-urgent'));
    assert.ok(css.includes('.urgency-badge.urgency-upcoming'));
    assert.ok(css.includes('.urgency-badge.urgency-advance'));
    assert.ok(js.includes('30000'), '30-second countdown refresh timer should be registered');

    const normMatch = js.match(/function normalizeOrderKanbanStatus\(order\) \{[\s\S]*?\n\}/);
    const parseMatch = js.match(/function parseOrderScheduledMs\(order\) \{[\s\S]*?\n\}/);
    const fmtMatch = js.match(/function formatScheduledTimeShort\(ms, nowMs = Date\.now\(\)\) \{[\s\S]*?\n\}/);
    const urgencyMatch = js.match(/function getOrderUrgencyMeta\(order, nowMs = Date\.now\(\)\) \{[\s\S]*?\n\}/);
    const sortMatch = js.match(/function sortOrdersForQueue\(orders\) \{[\s\S]*?\n\}/);

    assert.ok(normMatch && parseMatch && fmtMatch && urgencyMatch && sortMatch, 'All queue helpers must exist in dashboard.js');

    const harness = new Function(`
      ${normMatch[0]}
      ${parseMatch[0]}
      ${fmtMatch[0]}
      ${urgencyMatch[0]}
      ${sortMatch[0]}
      return { getOrderUrgencyMeta, sortOrdersForQueue };
    `)();

    const baseNow = new Date('2026-12-05T13:00:00+08:00').getTime();
    const orderAsap = { id: 1, status: 'pending', is_asap: true, scheduled_time_iso: '2026-12-05T13:00:00+08:00', created_at: '2026-12-05 13:00:00' };
    const orderDueSoon = { id: 2, status: 'pending', is_asap: false, scheduled_time_iso: '2026-12-05T13:15:00+08:00', created_at: '2026-12-05 12:00:00' };
    const orderUpcoming = { id: 3, status: 'pending', is_asap: false, scheduled_time_iso: '2026-12-05T13:45:00+08:00', created_at: '2026-12-05 11:00:00' };
    const orderAdvance = { id: 4, status: 'pending', is_asap: false, scheduled_time_iso: '2026-12-05T15:30:00+08:00', created_at: '2026-12-05 10:00:00' };

    // Red <= 20m / ASAP
    const metaAsap = harness.getOrderUrgencyMeta(orderAsap, baseNow);
    assert.strictEqual(metaAsap.tier, 'urgent');
    assert.ok(metaAsap.label.includes('DUE SOON / ASAP'));

    const metaSoon = harness.getOrderUrgencyMeta(orderDueSoon, baseNow);
    assert.strictEqual(metaSoon.tier, 'urgent');
    assert.strictEqual(metaSoon.minutesRemaining, 15);
    assert.ok(metaSoon.label.includes('DUE SOON / ASAP'));

    // Amber 21..60m
    const metaUpcoming = harness.getOrderUrgencyMeta(orderUpcoming, baseNow);
    assert.strictEqual(metaUpcoming.tier, 'upcoming');
    assert.strictEqual(metaUpcoming.minutesRemaining, 45);
    assert.ok(metaUpcoming.label.includes('UPCOMING'));

    // Blue > 60m
    const metaAdvance = harness.getOrderUrgencyMeta(orderAdvance, baseNow);
    assert.strictEqual(metaAdvance.tier, 'advance');
    assert.strictEqual(metaAdvance.minutesRemaining, 150);
    assert.ok(metaAdvance.label.includes('ADVANCE ORDER'));

    // Simulate clock advancing to 3:00 PM (30m before Advance Order): Blue -> Amber
    const later3pm = new Date('2026-12-05T15:00:00+08:00').getTime();
    assert.strictEqual(harness.getOrderUrgencyMeta(orderAdvance, later3pm).tier, 'upcoming');

    // Simulate clock advancing to 3:15 PM (15m before Advance Order): Amber -> Red
    const later315pm = new Date('2026-12-05T15:15:00+08:00').getTime();
    assert.strictEqual(harness.getOrderUrgencyMeta(orderAdvance, later315pm).tier, 'urgent');

    // Sorting check: scrambled input sorts strictly ascending by arriving time
    const sorted = harness.sortOrdersForQueue([orderAdvance, orderUpcoming, orderDueSoon, orderAsap]);
    assert.deepStrictEqual(sorted.map(o => o.id), [1, 2, 3, 4]);
  });

  t.after(() => {
    if (fs.existsSync(testDbPath)) {
      try { fs.unlinkSync(testDbPath); } catch (_) {}
    }
  });
});
