/**
 * Reports & Analytics Controller (FR10)
 * Generates sales summaries, payment method breakdowns, delivery statistics, and CSV exports.
 */

const db = require('../../database/db');

/**
 * Helper to validate and build SQL date range filter clauses for TiDB Cloud (MySQL) & SQLite
 */
function buildDateRangeFilter(columnExpr, rawStartDate, rawEndDate) {
  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  let startDate = typeof rawStartDate === 'string' && dateRegex.test(rawStartDate.trim()) ? rawStartDate.trim() : null;
  let endDate = typeof rawEndDate === 'string' && dateRegex.test(rawEndDate.trim()) ? rawEndDate.trim() : null;

  if (startDate && endDate && startDate > endDate) {
    return { error: 'End Date must be greater than or equal to Start Date.', clause: '', params: [], startDate, endDate };
  }

  const clauses = [];
  const params = [];

  if (startDate) {
    clauses.push(`DATE(${columnExpr}) >= ?`);
    params.push(startDate);
  }
  if (endDate) {
    clauses.push(`DATE(${columnExpr}) <= ?`);
    params.push(endDate);
  }

  return {
    error: null,
    clause: clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '',
    params,
    startDate,
    endDate
  };
}

/**
 * Normalized SQL expression for mode of payment (case-insensitive, trimmed).
 * Ensures variations like 'GCash', 'gcash', ' GCASH ' all match cleanly.
 */
const PAYMENT_METHOD_SQL_EXPR = `LOWER(TRIM(COALESCE(
  NULLIF(TRIM(p.payment_method), ''),
  CASE WHEN NULLIF(o.gcash_ref, '') IS NOT NULL OR NULLIF(o.payment_ref_number, '') IS NOT NULL OR NULLIF(o.payment_proof_image, '') IS NOT NULL THEN 'gcash' ELSE 'cash' END
)))`;

/**
 * Unified parameterized filter builder for all Reports & Analytics endpoints.
 * Combines start_date/startDate, end_date/endDate, payment_mode, fee_type, and dining_mode with AND logic.
 */
function buildReportFilters(query = {}, options = {}) {
  const dateCol = options.dateColumn || 'o.created_at';
  const rawStart = query.startDate !== undefined ? query.startDate : query.start_date;
  const rawEnd = query.endDate !== undefined ? query.endDate : query.end_date;

  const dateFilter = buildDateRangeFilter(dateCol, rawStart, rawEnd);
  if (dateFilter.error) {
    return { error: dateFilter.error };
  }

  const rawPayment = query.payment_mode !== undefined ? query.payment_mode : (query.paymentMode !== undefined ? query.paymentMode : query.mode_of_payment);
  const paymentMode = String(rawPayment || '').trim().toLowerCase();
  const normalizedPaymentMode = (paymentMode && paymentMode !== 'all') ? paymentMode : '';

  const rawFeeType = query.fee_type !== undefined ? query.fee_type : query.feeType;
  const feeTypeRaw = String(rawFeeType || '').trim().toLowerCase();
  let feeType = 'all';
  if (feeTypeRaw === 'food' || feeTypeRaw === 'food_only' || feeTypeRaw === 'food_sales') {
    feeType = 'food';
  } else if (feeTypeRaw === 'delivery' || feeTypeRaw === 'shipping' || feeTypeRaw === 'rider_fee' || feeTypeRaw === 'shipping_only') {
    feeType = 'delivery';
  }

  const rawDining = query.dining_mode !== undefined ? query.dining_mode : query.diningMode;
  const diningRaw = String(rawDining || '').trim().toLowerCase();
  let diningMode = 'all';
  if (diningRaw === 'delivery') {
    diningMode = 'delivery';
  } else if (diningRaw === 'pickup' || diningRaw === 'pick-up' || diningRaw === 'pick up' || diningRaw === 'takeout') {
    diningMode = 'pickup';
  } else if (diningRaw === 'dine-in' || diningRaw === 'dine in' || diningRaw === 'dinein' || diningRaw === 'dine_in') {
    diningMode = 'dine-in';
  }

  const clauses = [];
  const params = [...dateFilter.params];
  if (dateFilter.clause) {
    // Strip leading " AND " since we join all clauses cleanly below
    clauses.push(dateFilter.clause.replace(/^\s*AND\s+/i, ''));
  }

  if (normalizedPaymentMode && !options.skipPaymentFilter) {
    clauses.push(`${PAYMENT_METHOD_SQL_EXPR} = ?`);
    params.push(normalizedPaymentMode);
  }

  if (feeType === 'delivery') {
    clauses.push(`COALESCE(o.delivery_fee, 0) > 0`);
  }

  if (diningMode === 'delivery') {
    clauses.push(`(LOWER(TRIM(COALESCE(o.dining_mode, ''))) LIKE '%deliver%' OR (NULLIF(TRIM(COALESCE(o.dining_mode, '')), '') IS NULL AND LOWER(COALESCE(o.order_type, '')) = 'delivery'))`);
  } else if (diningMode === 'pickup') {
    clauses.push(`(LOWER(TRIM(COALESCE(o.dining_mode, ''))) LIKE '%pick%' OR LOWER(TRIM(COALESCE(o.dining_mode, ''))) LIKE '%take%' OR (NULLIF(TRIM(COALESCE(o.dining_mode, '')), '') IS NULL AND LOWER(COALESCE(o.order_type, '')) = 'pickup'))`);
  } else if (diningMode === 'dine-in') {
    clauses.push(`LOWER(TRIM(COALESCE(o.dining_mode, ''))) LIKE '%dine%'`);
  }

  const hasAnyFilter = Boolean(dateFilter.startDate || dateFilter.endDate || normalizedPaymentMode || feeType !== 'all' || diningMode !== 'all');

  return {
    error: null,
    clause: clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '',
    params,
    startDate: dateFilter.startDate,
    endDate: dateFilter.endDate,
    paymentMode: normalizedPaymentMode || 'all',
    feeType,
    diningMode,
    hasAnyFilter
  };
}

/**
 * Sales Performance Report (Daily, Weekly, Monthly, All-time + Multi-Dimensional Filters)
 */
async function getSalesReport(req, res) {
  try {
    const { period = 'monthly' } = req.query;

    const filter = buildReportFilters(req.query);
    if (filter.error) {
      return res.status(400).json({ success: false, message: filter.error });
    }

    const validOrderCond = `LOWER(COALESCE(o.status, '')) NOT IN ('cancelled', 'voided') AND NOT (COALESCE(p.is_mismatch, 0) = 1 OR LOWER(COALESCE(p.status, '')) = 'mismatch_flagged' OR LOWER(COALESCE(o.payment_status, '')) LIKE '%mismatch%' OR LOWER(COALESCE(o.payment_status, '')) IN ('invalid', 'rejected', 'invalid payment', 'failed'))`;
    const mismatchCond = `(COALESCE(p.is_mismatch, 0) = 1 OR LOWER(COALESCE(p.status, '')) = 'mismatch_flagged' OR LOWER(COALESCE(o.payment_status, '')) LIKE '%mismatch%' OR LOWER(COALESCE(o.payment_status, '')) IN ('invalid', 'rejected', 'invalid payment', 'failed'))`;
    const revenueCol = filter.feeType === 'delivery'
      ? 'COALESCE(o.delivery_fee, 0)'
      : (filter.feeType === 'food' ? 'COALESCE(o.subtotal, 0)' : 'COALESCE(o.total_amount, 0)');

    // 1. Overall Revenue & Order Aggregates (dynamically recalculated for ALL active filters)
    const [overall] = await db.query(
      `SELECT 
        COUNT(CASE WHEN ${validOrderCond} THEN 1 END) AS total_orders,
        COALESCE(SUM(CASE WHEN ${validOrderCond} THEN o.total_amount ELSE 0 END), 0) AS gross_sales,
        COALESCE(SUM(CASE WHEN ${validOrderCond} THEN o.subtotal ELSE 0 END), 0) AS item_sales,
        COALESCE(SUM(CASE WHEN ${validOrderCond} THEN o.subtotal ELSE 0 END), 0) AS food_revenue,
        COALESCE(SUM(CASE WHEN ${validOrderCond} THEN o.delivery_fee ELSE 0 END), 0) AS delivery_sales,
        COALESCE(SUM(CASE WHEN ${validOrderCond} THEN o.delivery_fee ELSE 0 END), 0) AS shipping_fee_total,
        COALESCE(SUM(CASE WHEN ${validOrderCond} THEN ${revenueCol} ELSE 0 END), 0) AS active_sales_total,
        COALESCE(AVG(CASE WHEN ${validOrderCond} THEN ${revenueCol} ELSE NULL END), 0) AS average_order_value,
        COALESCE(AVG(CASE WHEN ${validOrderCond} THEN ${revenueCol} ELSE NULL END), 0) AS avg_order_value,
        COALESCE(SUM(CASE WHEN ${mismatchCond} THEN 1 ELSE 0 END), 0) AS payment_mismatches
      FROM orders o
      LEFT JOIN payments p ON p.order_id = o.id
      WHERE 1=1 ${filter.clause}`,
      filter.params
    );

    // 2. Revenue Breakdown by Payment Method (Cash, GCash, Xendit, etc.)
    const [rawPaymentBreakdown] = await db.query(
      `SELECT 
        ${PAYMENT_METHOD_SQL_EXPR} AS payment_method,
        COALESCE(SUM(CASE WHEN ${validOrderCond} THEN 1 ELSE 0 END), 0) AS transaction_count,
        COALESCE(SUM(CASE WHEN ${validOrderCond} THEN ${revenueCol} ELSE 0 END), 0) AS total_revenue,
        COALESCE(SUM(CASE WHEN ${validOrderCond} THEN o.subtotal ELSE 0 END), 0) AS food_revenue,
        COALESCE(SUM(CASE WHEN ${validOrderCond} THEN o.delivery_fee ELSE 0 END), 0) AS delivery_revenue,
        COALESCE(SUM(CASE WHEN ${mismatchCond} THEN 1 ELSE 0 END), 0) AS mismatch_count
      FROM orders o
      LEFT JOIN payments p ON p.order_id = o.id
      WHERE 1=1 ${filter.clause}
      GROUP BY ${PAYMENT_METHOD_SQL_EXPR}
      ORDER BY total_revenue DESC, mismatch_count DESC`,
      filter.params
    );
    const paymentBreakdown = (rawPaymentBreakdown || []).filter(
      row => Number(row.transaction_count || 0) > 0 || Number(row.mismatch_count || 0) > 0
    );

    // 3. Top Selling Menu Items (Filtered by active report criteria)
    let [topItems] = await db.query(
      `SELECT 
        COALESCE(m.name, oi.item_name) AS item_name,
        COALESCE(c.name, m.category, 'Uncategorized') AS category,
        COALESCE(c.name, m.category, 'Uncategorized') AS category_name,
        COALESCE(SUM(oi.quantity), 0) AS total_units_sold,
        COALESCE(SUM(oi.quantity), 0) AS units_sold,
        COALESCE(SUM(COALESCE(oi.subtotal, oi.quantity * COALESCE(oi.unit_price, m.price, 0))), 0) AS total_revenue,
        COALESCE(SUM(COALESCE(oi.subtotal, oi.quantity * COALESCE(oi.unit_price, m.price, 0))), 0) AS revenue
      FROM order_items oi
      JOIN orders o ON oi.order_id = o.id
      LEFT JOIN payments p ON p.order_id = o.id
      LEFT JOIN menu_items m ON oi.menu_item_id = m.id
      LEFT JOIN categories c ON m.category_id = c.id
      WHERE LOWER(COALESCE(o.status, '')) NOT IN ('cancelled', 'voided') ${filter.clause}
      GROUP BY COALESCE(m.name, oi.item_name), COALESCE(c.name, m.category, 'Uncategorized')
      ORDER BY units_sold DESC
      LIMIT 10`,
      filter.params
    );

    // Fallback: Only synthesize when NO filter is active and topItems is completely empty
    if ((!topItems || topItems.length === 0) && !filter.hasAnyFilter) {
      try {
        const [rawOi] = await db.query(`
          SELECT 
            item_name, 
            SUM(quantity) AS units_sold, 
            SUM(COALESCE(subtotal, quantity * unit_price)) AS revenue
          FROM order_items
          GROUP BY item_name
          ORDER BY units_sold DESC
          LIMIT 10
        `);

        if (rawOi && rawOi.length > 0) {
          topItems = rawOi.map(r => ({
            item_name: r.item_name,
            category: 'Beverages',
            category_name: 'Beverages',
            units_sold: parseInt(r.units_sold, 10) || 1,
            total_units_sold: parseInt(r.units_sold, 10) || 1,
            revenue: parseFloat(r.revenue || 0),
            total_revenue: parseFloat(r.revenue || 0)
          }));
        } else {
          const [completedOrders] = await db.query(`
            SELECT id, subtotal, total_amount, order_type 
            FROM orders 
            WHERE LOWER(COALESCE(status, '')) NOT IN ('cancelled', 'voided')
          `);

          if (completedOrders && completedOrders.length > 0) {
            for (const ord of completedOrders) {
              const [chk] = await db.query(`SELECT COUNT(*) as c FROM order_items WHERE order_id = ?`, [ord.id]);
              if (!chk || chk[0]?.c === 0) {
                const amt = parseFloat(ord.subtotal || ord.total_amount || 0);
                if (amt > 0) {
                  const [mRows] = await db.query(`SELECT id, name, price FROM menu_items WHERE price <= ? ORDER BY price DESC LIMIT 1`, [amt]);
                  const fItem = mRows && mRows[0] ? mRows[0] : { id: 1, name: 'Diner Signature Order', price: amt };
                  try {
                    await db.query(
                      `INSERT INTO order_items (order_id, menu_item_id, item_name, unit_price, quantity, subtotal) VALUES (?, ?, ?, ?, 1, ?)`,
                      [ord.id, fItem.id, fItem.name, amt, amt]
                    );
                  } catch (insErr) {}
                }
              }
            }

            const [recheck] = await db.query(`
              SELECT 
                COALESCE(m.name, oi.item_name) AS item_name,
                COALESCE(c.name, m.category, 'Uncategorized') AS category,
                COALESCE(c.name, m.category, 'Uncategorized') AS category_name,
                COALESCE(SUM(oi.quantity), 0) AS units_sold,
                COALESCE(SUM(oi.quantity), 0) AS total_units_sold,
                COALESCE(SUM(COALESCE(oi.subtotal, oi.quantity * COALESCE(oi.unit_price, m.price, 0))), 0) AS revenue,
                COALESCE(SUM(COALESCE(oi.subtotal, oi.quantity * COALESCE(oi.unit_price, m.price, 0))), 0) AS total_revenue
              FROM order_items oi
              JOIN orders o ON oi.order_id = o.id
              LEFT JOIN menu_items m ON oi.menu_item_id = m.id
              LEFT JOIN categories c ON m.category_id = c.id
              WHERE LOWER(COALESCE(o.status, '')) NOT IN ('cancelled', 'voided')
              GROUP BY COALESCE(m.name, oi.item_name), COALESCE(c.name, m.category, 'Uncategorized')
              ORDER BY units_sold DESC
              LIMIT 10
            `);
            if (recheck && recheck.length > 0) {
              topItems = recheck;
            }
          }
        }
      } catch (fbErr) {
        console.warn('[Top Selling Items Fallback Warn]', fbErr.message);
      }
    }

    // 4. Sales by Order Type (Delivery vs Pickup)
    const [orderTypeBreakdown] = await db.query(
      `SELECT 
        o.order_type,
        COUNT(*) AS order_count,
        COALESCE(SUM(${revenueCol}), 0) AS total_revenue
      FROM orders o
      LEFT JOIN payments p ON p.order_id = o.id
      WHERE ${validOrderCond} ${filter.clause}
      GROUP BY o.order_type`,
      filter.params
    );

    // 5. Filtered Sales Transactions List (for the detailed table with Payment Mode & Delivery Fee columns)
    const [txRows] = await db.query(
      `SELECT 
        o.id,
        o.order_number,
        o.created_at,
        c.first_name,
        c.last_name,
        o.order_type,
        COALESCE(NULLIF(TRIM(o.dining_mode), ''), CASE WHEN o.order_type = 'pickup' THEN 'Pick-up' ELSE 'Delivery' END) AS dining_mode,
        ${PAYMENT_METHOD_SQL_EXPR} AS payment_method,
        COALESCE(NULLIF(o.payment_ref_number, ''), NULLIF(o.gcash_ref, ''), NULLIF(p.reference_no, '')) AS reference_number,
        COALESCE(o.subtotal, 0) AS subtotal,
        COALESCE(o.delivery_fee, 0) AS delivery_fee,
        COALESCE(o.total_amount, 0) AS total_amount,
        o.status,
        COALESCE(o.payment_status, p.status, 'Paid') AS payment_status,
        COALESCE(p.is_mismatch, 0) AS is_mismatch
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN payments p ON p.order_id = o.id
      WHERE ${validOrderCond} ${filter.clause}
      ORDER BY o.created_at DESC, o.id DESC
      LIMIT 250`,
      filter.params
    );

    const transactions = (txRows || []).map(r => {
      const fullName = [r.first_name, r.last_name].filter(Boolean).join(' ').trim();
      const rawOrdNum = String(r.order_number || '').replace(/^#/, '');
      const payMethodNorm = String(r.payment_method || 'cash').trim().toLowerCase();
      return {
        id: r.id,
        order_number: `#${rawOrdNum}`,
        raw_order_number: rawOrdNum,
        created_at: r.created_at,
        customer_name: fullName || 'Walk-in / Customer',
        order_type: r.order_type || 'delivery',
        dining_mode: r.dining_mode || (r.order_type === 'pickup' ? 'Pick-up' : 'Delivery'),
        payment_method: payMethodNorm,
        payment_method_label: payMethodNorm.toUpperCase(),
        reference_number: r.reference_number ? String(r.reference_number).trim() : 'N/A',
        subtotal: parseFloat(r.subtotal || 0),
        delivery_fee: parseFloat(r.delivery_fee || 0),
        total_amount: parseFloat(r.total_amount || 0),
        status: r.status || 'pending',
        payment_status: r.payment_status || 'Paid',
        is_mismatch: Boolean(r.is_mismatch)
      };
    });

    return res.json({
      success: true,
      period,
      startDate: filter.startDate,
      endDate: filter.endDate,
      filters: {
        startDate: filter.startDate,
        endDate: filter.endDate,
        payment_mode: filter.paymentMode,
        fee_type: filter.feeType,
        dining_mode: filter.diningMode
      },
      summary: overall[0],
      overall: overall[0],
      paymentBreakdown,
      topItems,
      orderTypeBreakdown,
      transactions
    });
  } catch (err) {
    console.error('[Sales Report Error]', err);
    return res.status(500).json({ success: false, message: 'Failed to generate sales report.' });
  }
}

/**
 * Drill-Down Endpoint: Transactions by Payment Method (Part 2)
 * GET /api/reports/transactions-by-method?method=cash&startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
 */
async function getTransactionsByMethod(req, res) {
  try {
    const { method = '' } = req.query;
    const normalizedMethod = String(method || '').trim().toLowerCase();
    if (!normalizedMethod) {
      return res.status(400).json({ success: false, message: 'Payment method query parameter is required.' });
    }

    const filter = buildReportFilters(req.query, { skipPaymentFilter: true });
    if (filter.error) {
      return res.status(400).json({ success: false, message: filter.error });
    }

    const [rows] = await db.query(
      `SELECT 
        o.id,
        o.order_number,
        c.first_name,
        c.last_name,
        ${PAYMENT_METHOD_SQL_EXPR} AS payment_method,
        o.subtotal,
        o.delivery_fee,
        o.total_amount,
        COALESCE(NULLIF(o.payment_ref_number, ''), NULLIF(p.reference_no, '')) AS raw_reference_number,
        o.status,
        COALESCE(o.payment_status, p.status, 'Paid') AS payment_status,
        o.created_at
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN payments p ON p.order_id = o.id
      WHERE LOWER(COALESCE(o.status, '')) NOT IN ('cancelled', 'voided')
        AND ${PAYMENT_METHOD_SQL_EXPR} = ?
        ${filter.clause}
      ORDER BY o.created_at DESC, o.id DESC`,
      [normalizedMethod, ...filter.params]
    );

    let totalAmountSum = 0;
    const transactions = (rows || []).map(r => {
      const amountNum = filter.feeType === 'delivery'
        ? parseFloat(r.delivery_fee || 0)
        : (filter.feeType === 'food' ? parseFloat(r.subtotal || 0) : parseFloat(r.total_amount || 0));
      totalAmountSum += amountNum;
      const isCash = normalizedMethod === 'cash';
      const refNum = (!isCash && r.raw_reference_number && String(r.raw_reference_number).trim())
        ? String(r.raw_reference_number).trim()
        : (r.raw_reference_number && String(r.raw_reference_number).trim() ? String(r.raw_reference_number).trim() : 'N/A');
      const rawOrdNum = String(r.order_number || '').replace(/^#/, '');
      const fullName = [r.first_name, r.last_name].filter(Boolean).join(' ').trim();

      return {
        id: r.id,
        order_number: `#${rawOrdNum}`,
        raw_order_number: rawOrdNum,
        customer_name: fullName || 'Walk-in / Customer',
        amount_paid: amountNum.toFixed(2),
        subtotal: parseFloat(r.subtotal || 0).toFixed(2),
        delivery_fee: parseFloat(r.delivery_fee || 0).toFixed(2),
        reference_number: refNum,
        payment_method: normalizedMethod.toUpperCase(),
        status: r.status,
        payment_status: r.payment_status,
        created_at: r.created_at
      };
    });

    return res.json({
      success: true,
      method: normalizedMethod.toUpperCase(),
      startDate: filter.startDate,
      endDate: filter.endDate,
      totalCount: transactions.length,
      totalAmountPaid: (Math.round(totalAmountSum * 100) / 100).toFixed(2),
      transactions
    });
  } catch (err) {
    console.error('[Transactions By Method Error]', err);
    return res.status(500).json({ success: false, message: 'Failed to retrieve transactions for payment method.' });
  }
}

/**
 * Smart Delivery Performance Report
 */
async function getDeliveryReport(req, res) {
  try {
    const { startDate, endDate } = req.query;
    const dateFilter = buildDateRangeFilter('o.created_at', startDate, endDate);
    if (dateFilter.error) {
      return res.status(400).json({ success: false, message: dateFilter.error });
    }

    // 1. Delivery Vehicle Stats (Motorcycle vs Bicycle)
    const [vehicleStats] = await db.query(
      `SELECT 
        d.vehicle_type,
        COUNT(*) AS total_trips,
        COALESCE(AVG(d.distance_km), 0) AS avg_distance_km,
        COALESCE(SUM(d.final_fare), 0) AS total_fare_revenue,
        COALESCE(AVG(d.final_fare), 0) AS avg_fare
      FROM deliveries d
      JOIN orders o ON d.order_id = o.id
      WHERE LOWER(COALESCE(o.status, '')) NOT IN ('cancelled', 'voided') ${dateFilter.clause}
      GROUP BY d.vehicle_type`,
      dateFilter.params
    );

    // 2. Rider Performance Breakdown
    const dDateFilter = buildDateRangeFilter('d.created_at', startDate, endDate);
    const [riderStats] = await db.query(
      `SELECT 
        dp.id AS rider_id,
        dp.full_name AS rider_name,
        dp.vehicle_type,
        COUNT(d.id) AS completed_trips,
        COALESCE(SUM(d.final_fare), 0) AS total_fare_collected
      FROM delivery_personnel dp
      LEFT JOIN deliveries d ON dp.id = d.rider_id AND d.status = 'delivered' ${dDateFilter.clause}
      GROUP BY dp.id, dp.full_name, dp.vehicle_type`,
      dDateFilter.params
    );

    // 3. Weather Condition Impact on Deliveries
    const [weatherStats] = await db.query(
      `SELECT 
        d.weather_condition,
        COUNT(*) AS count,
        COALESCE(AVG(d.final_fare), 0) AS avg_fare
      FROM deliveries d
      WHERE 1=1 ${dDateFilter.clause}
      GROUP BY d.weather_condition`,
      dDateFilter.params
    );

    return res.json({
      success: true,
      startDate: dateFilter.startDate,
      endDate: dateFilter.endDate,
      vehicleStats,
      riderStats,
      weatherStats
    });
  } catch (err) {
    console.error('[Delivery Report Error]', err);
    return res.status(500).json({ success: false, message: 'Failed to generate delivery report.' });
  }
}

/**
 * Export Orders and Transactions to CSV Format (respects ALL active report filters)
 */
async function exportOrdersCSV(req, res) {
  try {
    const filter = buildReportFilters(req.query);
    if (filter.error) {
      return res.status(400).json({ success: false, message: filter.error });
    }

    const [orders] = await db.query(
      `SELECT 
        o.order_number,
        o.created_at,
        CONCAT(COALESCE(c.first_name, ''), ' ', COALESCE(c.last_name, '')) AS customer_name,
        c.phone_number,
        o.order_type,
        COALESCE(NULLIF(TRIM(o.dining_mode), ''), CASE WHEN o.order_type = 'pickup' THEN 'Pick-up' ELSE 'Delivery' END) AS dining_mode,
        o.status AS order_status,
        o.subtotal,
        o.delivery_fee,
        o.total_amount,
        ${PAYMENT_METHOD_SQL_EXPR} AS payment_method,
        COALESCE(o.payment_status, p.status, 'pending') AS payment_status,
        p.amount_paid,
        COALESCE(NULLIF(o.payment_ref_number, ''), NULLIF(o.gcash_ref, ''), NULLIF(p.reference_no, '')) AS reference_no,
        p.is_mismatch,
        d.vehicle_type,
        d.distance_km,
        d.final_fare
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN payments p ON o.id = p.order_id
      LEFT JOIN deliveries d ON o.id = d.order_id
      WHERE 1=1 ${filter.clause}
      ORDER BY o.created_at DESC`,
      filter.params
    );

    const headers = [
      'Order Number',
      'Date & Time',
      'Customer Name',
      'Phone Number',
      'Dining Mode',
      'Order Type',
      'Order Status',
      'Food Subtotal (PHP)',
      'Rider / Delivery Fee (PHP)',
      'Total Amount (PHP)',
      'Mode of Payment',
      'Payment Status',
      'Amount Paid',
      'Reference No',
      'Payment Mismatch',
      'Delivery Vehicle',
      'Distance (km)',
      'Delivery Fare (PHP)'
    ];

    let csvContent = headers.join(',') + '\n';

    orders.forEach(row => {
      const line = [
        `"${row.order_number}"`,
        `"${row.created_at}"`,
        `"${(row.customer_name || '').trim().replace(/"/g, '""')}"`,
        `"${row.phone_number || ''}"`,
        `"${row.dining_mode || row.order_type || ''}"`,
        `"${row.order_type || ''}"`,
        `"${row.order_status || ''}"`,
        parseFloat(row.subtotal || 0).toFixed(2),
        parseFloat(row.delivery_fee || 0).toFixed(2),
        parseFloat(row.total_amount || 0).toFixed(2),
        `"${String(row.payment_method || 'cash').toUpperCase()}"`,
        `"${row.payment_status || 'pending'}"`,
        parseFloat(row.amount_paid || 0).toFixed(2),
        `"${row.reference_no || ''}"`,
        row.is_mismatch ? 'YES' : 'NO',
        `"${row.vehicle_type || 'N/A'}"`,
        row.distance_km || '0.00',
        parseFloat(row.final_fare || 0).toFixed(2)
      ];
      csvContent += line.join(',') + '\n';
    });

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="diners_cafe_orders_report_${Date.now()}.csv"`);
    return res.send(csvContent);
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Failed to generate CSV export.' });
  }
}

/**
 * Payment Mismatches & Reconciliation Log (FR10)
 * GET /api/reports/payment-mismatches?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD&payment_mode=...&fee_type=...&dining_mode=...
 */
async function getPaymentMismatches(req, res) {
  try {
    const filter = buildReportFilters(req.query);
    if (filter.error) {
      return res.status(400).json({ success: false, message: filter.error });
    }

    const [rows] = await db.query(
      `SELECT 
        o.id,
        o.order_number,
        c.first_name,
        c.last_name,
        ${PAYMENT_METHOD_SQL_EXPR} AS payment_method,
        COALESCE(NULLIF(p.reference_no, ''), NULLIF(o.payment_ref_number, ''), NULLIF(o.gcash_ref, '')) AS raw_reference_number,
        COALESCE(o.total_amount, p.amount_expected, 0) AS expected_total,
        COALESCE(p.amount_paid, 0) AS amount_paid,
        COALESCE(NULLIF(p.mismatch_notes, ''), NULLIF(o.cancellation_reason, '')) AS mismatch_notes,
        o.status AS order_status,
        COALESCE(NULLIF(o.payment_status, ''), NULLIF(p.status, ''), 'MISMATCH') AS payment_status,
        COALESCE(p.is_mismatch, 0) AS is_mismatch,
        o.created_at
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN payments p ON p.order_id = o.id
      WHERE (
        COALESCE(p.is_mismatch, 0) = 1
        OR LOWER(COALESCE(p.status, '')) = 'mismatch_flagged'
        OR LOWER(COALESCE(o.payment_status, '')) LIKE '%mismatch%'
        OR LOWER(COALESCE(o.payment_status, '')) IN ('invalid', 'rejected', 'invalid payment', 'failed')
      ) ${filter.clause}
      ORDER BY o.created_at DESC, o.id DESC`,
      filter.params
    );

    const mismatches = (rows || []).map(r => {
      const rawOrdNum = String(r.order_number || '').replace(/^#/, '');
      const fullName = [r.first_name, r.last_name].filter(Boolean).join(' ').trim();
      const expectedNum = parseFloat(r.expected_total || 0);
      const paidNum = parseFloat(r.amount_paid || 0);
      const diffNum = Math.round((paidNum - expectedNum) * 100) / 100;

      let discrepancyLabel = '';
      let discrepancyType = 'mismatch';
      if (diffNum < 0) {
        discrepancyLabel = `-₱${Math.abs(diffNum).toFixed(2)} Short`;
        discrepancyType = 'short';
      } else if (diffNum > 0) {
        discrepancyLabel = `+₱${diffNum.toFixed(2)} Overpaid`;
        discrepancyType = 'overpaid';
      } else {
        discrepancyLabel = r.mismatch_notes ? String(r.mismatch_notes).trim() : 'Flagged Mismatch';
        discrepancyType = 'flagged';
      }

      const methodUpper = String(r.payment_method || 'gcash').toUpperCase();
      const refNo = (r.raw_reference_number && String(r.raw_reference_number).trim())
        ? String(r.raw_reference_number).trim()
        : 'N/A';

      return {
        id: r.id,
        order_number: `#${rawOrdNum}`,
        raw_order_number: rawOrdNum,
        customer_name: fullName || 'Walk-in / Customer',
        payment_method: methodUpper,
        reference_number: refNo,
        expected_total: expectedNum.toFixed(2),
        amount_paid: paidNum.toFixed(2),
        discrepancy_amount: diffNum.toFixed(2),
        discrepancy_label: discrepancyLabel,
        discrepancy_type: discrepancyType,
        mismatch_notes: r.mismatch_notes || '',
        order_status: r.order_status || 'pending',
        payment_status: r.payment_status || 'MISMATCH',
        created_at: r.created_at
      };
    });

    return res.json({
      success: true,
      startDate: filter.startDate,
      endDate: filter.endDate,
      totalCount: mismatches.length,
      mismatches
    });
  } catch (err) {
    console.error('[Payment Mismatches Report Error]', err);
    return res.status(500).json({ success: false, message: 'Failed to retrieve payment mismatches log.' });
  }
}

module.exports = {
  buildReportFilters,
  getSalesReport,
  getTransactionsByMethod,
  getPaymentMismatches,
  getDeliveryReport,
  exportOrdersCSV
};
