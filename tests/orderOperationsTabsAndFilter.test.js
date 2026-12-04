const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

test('Order Operations Sub-Tabs (Active / Completed / Cancelled) & Role Status Filter', async (t) => {
  const html = fs.readFileSync(path.join(__dirname, '../public/dashboard.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../public/css/dashboard.css'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '../public/js/dashboard.js'), 'utf8');

  await t.test('1. dashboard.html separates Active, Completed, and Cancelled sub-tabs and includes status filter', () => {
    assert.ok(html.includes('id="orders-tab-btn-active"'), 'Active Orders sub-tab button should exist');
    assert.ok(html.includes('id="orders-tab-btn-completed"'), 'Completed Orders sub-tab button should exist');
    assert.ok(html.includes('id="orders-tab-btn-cancelled"'), 'Cancelled / Voided sub-tab button should exist');

    assert.ok(html.includes('id="orders-subtab-count-active"'), 'Active count badge should exist');
    assert.ok(html.includes('id="orders-subtab-count-completed"'), 'Completed count badge should exist');
    assert.ok(html.includes('id="orders-subtab-count-cancelled"'), 'Cancelled count badge should exist');

    assert.ok(html.includes('id="order-filter-status"'), 'Status filter dropdown should exist');
    assert.ok(html.includes('value="pending"'), 'Cashier pending filter option should exist');
    assert.ok(html.includes('value="preparing"'), 'Chef preparing filter option should exist');
    assert.ok(html.includes('value="dispatched"'), 'Dispatched filter option should exist');

    assert.ok(html.includes('id="kanban-col-pending"'));
    assert.ok(html.includes('id="kanban-col-preparing"'));
    assert.ok(html.includes('id="kanban-col-dispatched"'));
    assert.ok(html.includes('id="kanban-col-delivered" style="display: none;"'));
    assert.ok(html.includes('id="kanban-col-cancelled" style="display: none;"'));
  });

  await t.test('2. dashboard.css defines order sub-tab and dynamic column layouts without touching order-card', () => {
    assert.ok(css.includes('.orders-subnav-bar'));
    assert.ok(css.includes('.orders-subtab-btn.active'));
    assert.ok(css.includes('.kanban-board.kanban-cols-3'));
    assert.ok(css.includes('.kanban-board.kanban-cols-1'));
  });

  await t.test('3. dashboard.js filtering and tab-switching functions work accurately for Cashier, Chef, Dispatcher, Completed, and Cancelled', () => {
    // Extract the helper functions into a sandboxed test harness
    const normalizeMatch = js.match(/function normalizeOrderKanbanStatus\(order\) \{[\s\S]*?\n\}/);
    const parseMatch = js.match(/function parseOrderScheduledMs\(order\) \{[\s\S]*?\n\}/);
    const sortMatch = js.match(/function sortOrdersForQueue\(orders\) \{[\s\S]*?\n\}/);
    const filterMatch = js.match(/function getFilteredOrdersForCurrentView\(orders\) \{[\s\S]*?\n\}/);
    assert.ok(normalizeMatch, 'normalizeOrderKanbanStatus must exist');
    assert.ok(parseMatch, 'parseOrderScheduledMs must exist');
    assert.ok(sortMatch, 'sortOrdersForQueue must exist');
    assert.ok(filterMatch, 'getFilteredOrdersForCurrentView must exist');

    const harnessFn = new Function('getTab', 'getStatusFilter', `
      let currentOrderSubTab = getTab();
      const document = {
        getElementById(id) {
          if (id === 'order-filter-status') return { value: getStatusFilter() };
          return null;
        }
      };
      ${normalizeMatch[0]}
      ${parseMatch[0]}
      ${sortMatch[0]}
      ${filterMatch[0]}
      return { normalizeOrderKanbanStatus, getFilteredOrdersForCurrentView };
    `);

    const sampleOrders = [
      { id: 1, status: 'pending' },
      { id: 2, status: 'pending_approval' },
      { id: 3, status: 'preparing' },
      { id: 4, status: 'cancellation_requested' },
      { id: 5, status: 'dispatched' },
      { id: 6, status: 'delivered' },
      { id: 7, status: 'cancelled' }
    ];

    // Active tab - All Active Stages (excludes delivered and cancelled)
    let h = harnessFn(() => 'active', () => '');
    let res = h.getFilteredOrdersForCurrentView(sampleOrders);
    assert.deepStrictEqual(res.map(o => o.id), [1, 2, 3, 4, 5]);

    // Active tab - Cashier filter (pending)
    h = harnessFn(() => 'active', () => 'pending');
    res = h.getFilteredOrdersForCurrentView(sampleOrders);
    assert.deepStrictEqual(res.map(o => o.id), [1, 2]);

    // Active tab - Chef filter (preparing)
    h = harnessFn(() => 'active', () => 'preparing');
    res = h.getFilteredOrdersForCurrentView(sampleOrders);
    assert.deepStrictEqual(res.map(o => o.id), [3, 4]);

    // Active tab - Dispatcher filter (dispatched)
    h = harnessFn(() => 'active', () => 'dispatched');
    res = h.getFilteredOrdersForCurrentView(sampleOrders);
    assert.deepStrictEqual(res.map(o => o.id), [5]);

    // Completed tab (only delivered)
    h = harnessFn(() => 'completed', () => 'preparing');
    res = h.getFilteredOrdersForCurrentView(sampleOrders);
    assert.deepStrictEqual(res.map(o => o.id), [6]);

    // Cancelled tab (only cancelled)
    h = harnessFn(() => 'cancelled', () => 'pending');
    res = h.getFilteredOrdersForCurrentView(sampleOrders);
    assert.deepStrictEqual(res.map(o => o.id), [7]);
  });
});
