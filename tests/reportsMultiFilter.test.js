const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const testDbPath = path.join(__dirname, 'test_reports_multifilter.sqlite');
if (fs.existsSync(testDbPath)) {
  try { fs.unlinkSync(testDbPath); } catch (_) {}
}
process.env.DB_FORCE_SQLITE = '1';
process.env.SQLITE_PATH = testDbPath;

const db = require('../database/db');
const reportController = require('../src/controllers/reportController');

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) { this.statusCode = code; return this; },
    setHeader(k, v) { this.headers[k] = v; return this; },
    json(payload) { this.body = payload; return this; },
    send(payload) { this.body = payload; return this; }
  };
}

test('Reports & Business Analytics Multi-Dimensional Filters Suite', async (t) => {
  await t.test('Setup isolated DB with Cash, GCash (mixed case), Xendit, Delivery, Pickup, and Dine-in orders', async () => {
    await db.initDatabase();

    // Ensure a test customer exists
    const [custRes] = await db.query(
      `INSERT INTO customers (psid, first_name, last_name, phone_number) VALUES (?, ?, ?, ?)`,
      ['TEST_RPT_MULTI_CUST', 'Juan', 'Dela Cruz', '09171234567']
    );
    const custId = custRes.insertId;

    // Clear pre-existing orders in this isolated test DB
    await db.query(`DELETE FROM order_items`);
    await db.query(`DELETE FROM payments`);
    await db.query(`DELETE FROM deliveries`);
    await db.query(`DELETE FROM orders`);

    const seedOrders = [
      // 1. Delivery + GCash + delivery_fee 60 -> 2026-12-01
      { num: 'DNR-RPT-1', type: 'delivery', dining: 'Delivery', sub: 200, fee: 60, tot: 260, method: 'gcash', date: '2026-12-01 10:00:00', ref: 'GC1001' },
      // 2. Delivery + Cash + delivery_fee 49 -> 2026-12-02
      { num: 'DNR-RPT-2', type: 'delivery', dining: 'Delivery', sub: 300, fee: 49, tot: 349, method: 'cash', date: '2026-12-02 12:00:00', ref: '' },
      // 3. Pickup + Xendit + delivery_fee 0 -> 2026-12-03
      { num: 'DNR-RPT-3', type: 'pickup', dining: 'Pick-up', sub: 150, fee: 0, tot: 150, method: 'xendit', date: '2026-12-03 14:00:00', ref: 'XN2002' },
      // 4. Dine-in + GCash + delivery_fee 0 -> 2026-12-04
      { num: 'DNR-RPT-4', type: 'pickup', dining: 'Dine In', sub: 400, fee: 0, tot: 400, method: 'gcash', date: '2026-12-04 16:00:00', ref: 'GC3003' },
      // 5. Delivery + Xendit + delivery_fee 75 -> 2026-12-04
      { num: 'DNR-RPT-5', type: 'delivery', dining: 'Delivery', sub: 250, fee: 75, tot: 325, method: 'xendit', date: '2026-12-04 18:00:00', ref: 'XN4004' }
    ];

    for (const o of seedOrders) {
      const [oRes] = await db.query(
        `INSERT INTO orders (order_number, customer_id, order_type, dining_mode, status, subtotal, delivery_fee, total_amount, payment_status, created_at)
         VALUES (?, ?, ?, ?, 'delivered', ?, ?, ?, 'Paid', ?)`,
        [o.num, custId, o.type, o.dining, o.sub, o.fee, o.tot, o.date]
      );
      await db.query(
        `INSERT INTO payments (order_id, payment_method, amount_expected, amount_paid, reference_no, status, is_mismatch)
         VALUES (?, ?, ?, ?, ?, 'verified', 0)`,
        [oRes.insertId, o.method, o.tot, o.tot, o.ref || null]
      );
    }
  });

  await t.test('1. Payment Mode filter matches case-insensitively and updates KPIs + transactions', async () => {
    const res = createMockRes();
    await reportController.getSalesReport({ query: { payment_mode: ' GCash ' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.success, true);
    assert.strictEqual(Number(res.body.summary.total_orders), 2);
    assert.strictEqual(Number(res.body.summary.gross_sales), 660); // 260 + 400
    assert.strictEqual(Number(res.body.summary.food_revenue), 600); // 200 + 400
    assert.strictEqual(Number(res.body.summary.delivery_sales), 60);
    assert.strictEqual(res.body.transactions.length, 2);
    assert.ok(res.body.transactions.every(tx => tx.payment_method === 'gcash'));
  });

  await t.test('2. Shipping / Rider Fee Only (fee_type=delivery) isolates delivery_fee > 0 and sums rider fees', async () => {
    const res = createMockRes();
    await reportController.getSalesReport({ query: { fee_type: 'delivery' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(Number(res.body.summary.total_orders), 3); // DNR-RPT-1, 2, 5
    assert.strictEqual(Number(res.body.summary.delivery_sales), 184); // 60 + 49 + 75
    assert.strictEqual(Number(res.body.summary.active_sales_total), 184);
    assert.strictEqual(res.body.transactions.length, 3);
    assert.ok(res.body.transactions.every(tx => tx.delivery_fee > 0));
  });

  await t.test('3. Combined multi-dimensional filters (payment_mode + fee_type + dining_mode + date range) apply with AND logic', async () => {
    // Combine: Xendit Only + Shipping/Rider Fee Only + Delivery + Dec 4 only -> only DNR-RPT-5
    const res = createMockRes();
    await reportController.getSalesReport({
      query: {
        payment_mode: 'xendit',
        fee_type: 'delivery',
        dining_mode: 'delivery',
        start_date: '2026-12-04',
        end_date: '2026-12-04'
      }
    }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(Number(res.body.summary.total_orders), 1);
    assert.strictEqual(Number(res.body.summary.delivery_sales), 75);
    assert.strictEqual(res.body.transactions.length, 1);
    assert.strictEqual(res.body.transactions[0].raw_order_number, 'DNR-RPT-5');

    // Dining Mode: Dine-in -> only DNR-RPT-4
    const dineRes = createMockRes();
    await reportController.getSalesReport({ query: { dining_mode: 'dine-in' } }, dineRes);
    assert.strictEqual(Number(dineRes.body.summary.total_orders), 1);
    assert.strictEqual(dineRes.body.transactions[0].raw_order_number, 'DNR-RPT-4');
  });

  await t.test('4. CSV Export respects active multi-dimensional filters and includes Mode of Payment column', async () => {
    const res = createMockRes();
    await reportController.exportOrdersCSV({
      query: {
        payment_mode: 'gcash',
        fee_type: 'delivery'
      }
    }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(typeof res.body === 'string');
    const lines = res.body.trim().split('\n');
    assert.strictEqual(lines.length, 2, 'Header + 1 matching row (DNR-RPT-1)');
    assert.ok(lines[0].includes('Mode of Payment'));
    assert.ok(lines[0].includes('Dining Mode'));
    assert.ok(lines[1].includes('DNR-RPT-1'));
    assert.ok(lines[1].includes('GCASH'));
  });

  await t.test('5. Frontend dashboard.html & dashboard.js contain all multi-dimensional filter controls, KPI cards, and ledger table', () => {
    const html = fs.readFileSync(path.join(__dirname, '../public/dashboard.html'), 'utf8');
    const js = fs.readFileSync(path.join(__dirname, '../public/js/dashboard.js'), 'utf8');

    assert.ok(html.includes('id="report-filter-payment"'));
    assert.ok(html.includes('id="report-filter-fee-type"'));
    assert.ok(html.includes('id="report-filter-dining-mode"'));
    assert.ok(html.includes('id="btn-reset-report-filters"'));
    assert.ok(html.includes('id="report-kpi-food-revenue"'));
    assert.ok(html.includes('id="report-transactions-tbody"'));
    assert.ok(html.includes('id="th-report-delivery-fee"'));
    assert.ok(html.includes('onclick="openShippingFeesModal()"'));
    assert.ok(html.includes('id="modal-shipping-fees-breakdown"'));
    assert.ok(html.includes('id="shipping-fees-tbody"'));

    assert.ok(js.includes('function applyReportFilters'));
    assert.ok(js.includes('function resetReportFilters'));
    assert.ok(js.includes('async function openShippingFeesModal'));
    assert.ok(js.includes('function jumpToShippingFeesLedger'));
    assert.ok(js.includes("queryParams.set('payment_mode'"));
    assert.ok(js.includes("queryParams.set('fee_type'"));
    assert.ok(js.includes("queryParams.set('dining_mode'"));
    assert.ok(js.includes('report-fee-highlight-cell'));
  });

  t.after(() => {
    if (fs.existsSync(testDbPath)) {
      try { fs.unlinkSync(testDbPath); } catch (_) {}
    }
  });
});
