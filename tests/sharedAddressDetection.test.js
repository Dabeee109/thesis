const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const testDbPath = path.join(__dirname, 'test_shared_address.sqlite');
if (fs.existsSync(testDbPath)) {
  try { fs.unlinkSync(testDbPath); } catch (_) {}
}
process.env.DB_FORCE_SQLITE = '1';
process.env.SQLITE_PATH = testDbPath;

const db = require('../database/db');
const orderService = require('../src/services/orderService');
const deliveryController = require('../src/controllers/deliveryController');
const {
  normalizeHomeAddress,
  haversineMeters,
  detectSharedHomeAddresses
} = require('../src/services/sharedAddressDetector');

test('Shared Home Address Detection (Multiple Orders of Multiple Users -> Single Address)', async (t) => {
  await t.test('1. normalizeHomeAddress unifies Philippine abbreviations and punctuation', () => {
    const a = normalizeHomeAddress('123 Espana Blvd., Brgy. 460, Sampaloc, Metro Manila');
    const b = normalizeHomeAddress('123 Espana Boulevard, Barangay 460 Sampaloc Manila');
    assert.strictEqual(a, b);
    assert.strictEqual(normalizeHomeAddress('N/A'), '');
    assert.strictEqual(normalizeHomeAddress('Pick-up'), '');
  });

  await t.test('2. detectSharedHomeAddresses flags 2+ distinct users (text or GPS <= 35m), ignores same single user and terminal/pickup orders', () => {
    const orders = [
      // Distinct users A & B, same address with different abbreviations -> MUST MATCH
      { id: 1, order_number: 'DNR-A1', customer_id: 10, customer_name: 'Juan', order_type: 'delivery', status: 'pending', payment_method: 'cash', delivery_address: '456 Dapitan St., Brgy. 480, Sampaloc, Manila' },
      { id: 2, order_number: 'DNR-B1', customer_id: 20, customer_name: 'Maria', order_type: 'delivery', status: 'preparing', payment_method: 'cash', delivery_address: '456 Dapitan Street Barangay 480 Sampaloc Manila' },
      // Same single user C placing 2 orders to same address -> MUST NOT FLAG (only 1 distinct user)
      { id: 3, order_number: 'DNR-C1', customer_id: 30, customer_name: 'Pedro', order_type: 'delivery', status: 'pending', payment_method: 'gcash', delivery_address: '789 Taft Ave., Malate, Manila' },
      { id: 4, order_number: 'DNR-C2', customer_id: 30, customer_name: 'Pedro', order_type: 'delivery', status: 'preparing', payment_method: 'gcash', delivery_address: '789 Taft Avenue, Malate, Manila' },
      // Distinct users D & E, different text but GPS within ~11 meters -> MUST MATCH via gps_proximity
      { id: 5, order_number: 'DNR-D1', customer_id: 40, customer_name: 'Ana', order_type: 'delivery', status: 'pending', payment_method: 'gcash', delivery_address: 'Tower 1 Lobby, UST Area', customer_lat: 14.60910, customer_lng: 120.98940 },
      { id: 6, order_number: 'DNR-E1', customer_id: 50, customer_name: 'Luis', order_type: 'delivery', status: 'dispatched', payment_method: 'xendit', delivery_address: 'Unit 502 Condo Near UST', customer_lat: 14.60915, customer_lng: 120.98945 },
      // Already delivered order at Dapitan -> MUST NOT be included
      { id: 7, order_number: 'DNR-OLD', customer_id: 60, customer_name: 'Old User', order_type: 'delivery', status: 'delivered', payment_method: 'cash', delivery_address: '456 Dapitan St., Brgy. 480, Sampaloc, Manila' },
      // Pickup order -> MUST NOT be included
      { id: 8, order_number: 'DNR-PU', customer_id: 70, customer_name: 'Walkin', order_type: 'pickup', status: 'pending', payment_method: 'cash', delivery_address: '456 Dapitan St., Brgy. 480, Sampaloc, Manila' }
    ];

    assert.ok(haversineMeters(14.60910, 120.98940, 14.60915, 120.98945) <= 35);

    const { groups } = detectSharedHomeAddresses(orders);
    assert.strictEqual(groups.length, 3, 'Should detect all 3 shared home address groups (multi-user + same-user multiple orders + GPS proximity)');

    // Juan & Maria group (distinct users)
    assert.ok(orders[0].shared_address_alert, 'Juan order must be flagged');
    assert.strictEqual(orders[0].shared_address_alert.userCount, 2);
    assert.strictEqual(orders[0].shared_address_alert.isSameUserMultipleOrders, false);
    assert.strictEqual(orders[0].shared_address_alert.allCod, true);
    assert.strictEqual(orders[0].shared_address_alert.peers[0].order_number, 'DNR-B1');

    assert.ok(orders[1].shared_address_alert, 'Maria order must be flagged');
    assert.strictEqual(orders[1].shared_address_alert.peers[0].order_number, 'DNR-A1');

    // Pedro (same single user placing 2 active orders to same address) -> ALSO flagged with isSameUserMultipleOrders: true
    assert.ok(orders[2].shared_address_alert, 'Same-customer multiple orders to same address must also alert staff');
    assert.strictEqual(orders[2].shared_address_alert.userCount, 1);
    assert.strictEqual(orders[2].shared_address_alert.orderCount, 2);
    assert.strictEqual(orders[2].shared_address_alert.isSameUserMultipleOrders, true);
    assert.ok(orders[3].shared_address_alert);

    // Ana & Luis (GPS proximity) -> flagged
    assert.ok(orders[4].shared_address_alert);
    assert.strictEqual(orders[4].shared_address_alert.matchReason, 'gps_proximity');
    assert.strictEqual(orders[4].shared_address_alert.allCod, false);
    assert.ok(orders[5].shared_address_alert);

    // Delivered & Pickup -> NOT flagged
    assert.strictEqual(orders[6].shared_address_alert, null);
    assert.strictEqual(orders[7].shared_address_alert, null);
  });

  await t.test('3. End-to-end DB flow: non-blocking createOrder, flagged getOrdersList/getOrderDetails/rider active queue, clears on delivery', async () => {
    await db.initDatabase();
    const [menuRows] = await db.query(`SELECT id, name, price FROM menu_items WHERE is_available = 1 LIMIT 1`);
    const item = menuRows[0];

    const ord1 = await orderService.createOrder({
      psid: 'SHARED_USER_1',
      customerName: 'Carlo Mendoza',
      orderType: 'delivery',
      dining_mode: 'Delivery',
      paymentMethod: 'cash',
      deliveryAddress: '99 P. Noval St., Brgy. 465, Sampaloc, Manila',
      distanceKm: 1.2,
      deliveryFee: 49,
      suppressDirectPush: true,
      items: [{ menuItemId: item.id, name: item.name, price: item.price, quantity: 1 }]
    });

    const ord2 = await orderService.createOrder({
      psid: 'SHARED_USER_2',
      customerName: 'Bea Santos',
      orderType: 'delivery',
      dining_mode: 'Delivery',
      paymentMethod: 'cash',
      deliveryAddress: '99 P Noval Street, Barangay 465 Sampaloc Manila',
      distanceKm: 1.2,
      deliveryFee: 49,
      suppressDirectPush: true,
      items: [{ menuItemId: item.id, name: item.name, price: item.price, quantity: 1 }]
    });

    assert.ok(ord1.orderId && ord2.orderId, 'Both orders must succeed (non-blocking)');

    // Check getOrdersList flags both
    const list = await orderService.getOrdersList();
    const found1 = list.find(o => o.id === ord1.orderId);
    const found2 = list.find(o => o.id === ord2.orderId);
    assert.ok(found1 && found1.shared_address_alert, 'Order 1 must carry shared_address_alert');
    assert.ok(found2 && found2.shared_address_alert, 'Order 2 must carry shared_address_alert');
    assert.strictEqual(found1.shared_address_alert.peers[0].order_id, ord2.orderId);
    assert.strictEqual(found2.shared_address_alert.peers[0].order_id, ord1.orderId);

    // Check getOrderDetails carries shared_address_alert
    const details1 = await orderService.getOrderDetails(ord1.orderId);
    assert.ok(details1.shared_address_alert);
    assert.strictEqual(details1.shared_address_alert.userCount, 2);

    // Move both to preparing so they appear in Rider Active Orders queue
    await db.query(`UPDATE orders SET status = 'preparing' WHERE id IN (?, ?)`, [ord1.orderId, ord2.orderId]);
    const mockRes = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(p) { this.body = p; return this; } };
    await deliveryController.getActiveRiderOrders({ query: {} }, mockRes);
    assert.strictEqual(mockRes.statusCode, 200);
    const riderOrd1 = mockRes.body.orders.find(o => o.order_id === ord1.orderId);
    const riderOrd2 = mockRes.body.orders.find(o => o.order_id === ord2.orderId);
    assert.ok(riderOrd1 && riderOrd1.shared_address_alert, 'Rider portal order 1 must show shared drop-off alert');
    assert.ok(riderOrd2 && riderOrd2.shared_address_alert, 'Rider portal order 2 must show shared drop-off alert');

    // Mark ord1 as delivered -> alert automatically clears for remaining active order ord2
    await db.query(`UPDATE orders SET status = 'delivered' WHERE id = ?`, [ord1.orderId]);
    const listAfter = await orderService.getOrdersList();
    const found2After = listAfter.find(o => o.id === ord2.orderId);
    assert.strictEqual(found2After.shared_address_alert, null, 'Alert must clear once only 1 active user remains at address');
  });

  await t.test('4. Frontend dashboard and rider-portal contain shared home address alert UI', () => {
    const html = fs.readFileSync(path.join(__dirname, '../public/dashboard.html'), 'utf8');
    const js = fs.readFileSync(path.join(__dirname, '../public/js/dashboard.js'), 'utf8');
    const riderHtml = fs.readFileSync(path.join(__dirname, '../public/rider-portal.html'), 'utf8');

    assert.ok(html.includes('id="shared-address-alert-container"'));
    assert.ok(js.includes('function renderSharedAddressAlertBanner'));
    assert.ok(js.includes("eventType === 'SHARED_ADDRESS_ALERT'"));
    assert.ok(js.includes('Shared Home Address Alert'));
    assert.ok(riderHtml.includes('Same Home Drop-off'));
  });

  t.after(() => {
    if (fs.existsSync(testDbPath)) {
      try { fs.unlinkSync(testDbPath); } catch (_) {}
    }
  });
});
