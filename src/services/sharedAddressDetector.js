/**
 * Shared Home Address Detector
 * Detects when multiple distinct users/customers place active delivery orders
 * to the same home/delivery address (via normalized address matching or GPS proximity <= 35m).
 * Strictly non-blocking: flags and links orders for Admin/Kitchen alerting and Rider batch delivery.
 */

const TERMINAL_STATUSES = new Set(['delivered', 'cancelled', 'voided']);
const IGNORED_ADDRESS_PATTERNS = /^(?:n\/?a|none|null|pickup|pick[\s-]*up|dine[\s-]*in|dinein|store\s*vicinity|walk[\s-]*in|tbd|unknown|-+)$/i;
const GPS_MATCH_RADIUS_METERS = 35;

/**
 * Normalize Philippine / Metro Manila delivery addresses so minor spelling/abbreviation
 * differences (e.g. "123 Espana Blvd., Brgy. 460" vs "123 Espana Boulevard Barangay 460") match accurately.
 */
function normalizeHomeAddress(rawAddress) {
  if (!rawAddress || typeof rawAddress !== 'string') return '';
  let s = rawAddress.trim().toLowerCase();
  if (!s || IGNORED_ADDRESS_PATTERNS.test(s)) return '';

  // Remove punctuation and replace with spaces
  s = s.replace(/[.,#\-_/\\()]+/g, ' ');

  // Normalize common Philippine street/location abbreviations
  const replacements = [
    [/\b(?:brgy|bgy)\b/g, 'barangay'],
    [/\b(?:blvd|blv)\b/g, 'boulevard'],
    [/\b(?:ave|av)\b/g, 'avenue'],
    [/\b(?:st|str)\b/g, 'street'],
    [/\brd\b/g, 'road'],
    [/\bblk\b/g, 'block'],
    [/\b(?:subd|subdv)\b/g, 'subdivision'],
    [/\b(?:vill|vil)\b/g, 'village'],
    [/\bbldg\b/g, 'building'],
    [/\bflr\b/g, 'floor'],
    [/\bapt\b/g, 'apartment'],
    [/\bcor\b/g, 'corner'],
    [/\bext\b/g, 'extension'],
    [/\bhwy\b/g, 'highway'],
    [/\bprk\b/g, 'purok'],
    [/\bph(?=\s*\d)/g, 'phase'],
    [/\bmetro\s+manila\b/g, 'manila'],
    [/\bphilippines\b/g, '']
  ];

  for (const [regex, replacement] of replacements) {
    s = s.replace(regex, replacement);
  }

  s = s.replace(/\s+/g, ' ').trim();
  if (s.length < 5 || IGNORED_ADDRESS_PATTERNS.test(s)) return '';
  return s;
}

/**
 * Calculate Haversine distance in meters between two GPS coordinates.
 */
function haversineMeters(lat1, lng1, lat2, lng2) {
  const aLat = Number(lat1);
  const aLng = Number(lng1);
  const bLat = Number(lat2);
  const bLng = Number(lng2);
  if (!Number.isFinite(aLat) || !Number.isFinite(aLng) || !Number.isFinite(bLat) || !Number.isFinite(bLng)) {
    return Infinity;
  }
  if ((aLat === 0 && aLng === 0) || (bLat === 0 && bLng === 0)) {
    return Infinity;
  }

  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * sinDLng * sinDLng;
  return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/**
 * Check if an order is an active (non-terminal) delivery order eligible for shared-address detection.
 */
function isActiveDeliveryOrder(order) {
  if (!order) return false;
  const orderType = String(order.order_type || order.dining_mode || '').trim().toLowerCase();
  const isDelivery = orderType === 'delivery' || orderType.includes('deliver');
  if (!isDelivery) return false;

  const status = String(order.raw_status || order.status || order.order_status || 'pending').trim().toLowerCase();
  if (TERMINAL_STATUSES.has(status)) return false;

  return true;
}

/**
 * Build a stable user identity key to distinguish multiple distinct users/customers.
 */
function getUserIdentityKey(order) {
  if (order.customer_id !== undefined && order.customer_id !== null && String(order.customer_id).trim() !== '') {
    return `cid:${order.customer_id}`;
  }
  if (order.psid && String(order.psid).trim()) {
    return `psid:${String(order.psid).trim()}`;
  }
  const name = String(order.customer_name || '').trim().toLowerCase();
  const phone = String(order.customer_phone || '').replace(/\D/g, '');
  if (phone) return `phone:${phone}`;
  if (name) return `name:${name}`;
  return `order:${order.id || order.order_id || order.order_number || Math.random()}`;
}

/**
 * Annotate an array of orders with `shared_address_alert` whenever 2+ DISTINCT users
 * have active delivery orders going to the same home address.
 *
 * @param {Array<Object>} orders
 * @returns {{ groups: Array<Object>, orders: Array<Object> }}
 */
function detectSharedHomeAddresses(orders) {
  const list = Array.isArray(orders) ? orders : [];
  for (const ord of list) {
    ord.shared_address_alert = null;
  }

  const candidates = [];
  for (let i = 0; i < list.length; i++) {
    const ord = list[i];
    if (!isActiveDeliveryOrder(ord)) continue;
    const normAddr = normalizeHomeAddress(ord.delivery_address || '');
    const lat = Number(ord.customer_lat);
    const lng = Number(ord.customer_lng);
    const hasCoords = Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0);
    if (!normAddr && !hasCoords) continue;

    candidates.push({
      index: i,
      order: ord,
      normAddr,
      lat: hasCoords ? lat : null,
      lng: hasCoords ? lng : null,
      userKey: getUserIdentityKey(ord)
    });
  }

  if (candidates.length < 2) {
    return { groups: [], orders: list };
  }

  // Union-Find to cluster matching addresses / GPS proximity
  const parent = candidates.map((_, idx) => idx);
  const matchReasonByRoot = new Map();

  function find(x) {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  }

  function union(a, b, reason) {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent[rb] = ra;
      if (!matchReasonByRoot.has(ra) || reason === 'address') {
        matchReasonByRoot.set(ra, reason);
      }
    }
  }

  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i];
      const b = candidates[j];

      if (a.normAddr && b.normAddr && a.normAddr === b.normAddr) {
        union(i, j, 'address');
        continue;
      }

      if (a.lat !== null && b.lat !== null) {
        const distMeters = haversineMeters(a.lat, a.lng, b.lat, b.lng);
        if (distMeters <= GPS_MATCH_RADIUS_METERS) {
          union(i, j, 'gps_proximity');
        }
      }
    }
  }

  // Collect clusters
  const clusterMap = new Map();
  for (let i = 0; i < candidates.length; i++) {
    const root = find(i);
    if (!clusterMap.has(root)) clusterMap.set(root, []);
    clusterMap.get(root).push(candidates[i]);
  }

  const groups = [];
  let groupSeq = 1;

  for (const [root, members] of clusterMap.entries()) {
    if (members.length < 2) continue;

    const distinctUsers = new Set(members.map(m => m.userKey));
    if (distinctUsers.size < 2) {
      // Same single user placing multiple orders -> NOT multiple users
      continue;
    }

    const groupId = `SA-${groupSeq++}`;
    const matchReason = matchReasonByRoot.get(root) || 'address';
    const displayAddress = members.find(m => m.order.delivery_address)?.order.delivery_address || 'Shared Location';
    const allCod = members.every(m => String(m.order.payment_method || '').trim().toLowerCase() === 'cash');

    const groupSummary = {
      groupId,
      matchReason,
      address: displayAddress,
      userCount: distinctUsers.size,
      orderCount: members.length,
      allCod,
      orders: members.map(m => ({
        order_id: m.order.id || m.order.order_id,
        order_number: m.order.order_number,
        customer_name: (m.order.customer_name || `${m.order.first_name || ''} ${m.order.last_name || ''}`.trim() || 'Customer').trim(),
        status: m.order.raw_status || m.order.status || m.order.order_status || 'pending',
        payment_method: m.order.payment_method || ''
      }))
    };
    groups.push(groupSummary);

    for (const member of members) {
      const myOrderId = member.order.id || member.order.order_id;
      const peers = groupSummary.orders.filter(o => o.order_id !== myOrderId);
      member.order.shared_address_alert = {
        groupId,
        matchReason,
        address: displayAddress,
        userCount: distinctUsers.size,
        orderCount: members.length,
        allCod,
        peers
      };
    }
  }

  return { groups, orders: list };
}

module.exports = {
  GPS_MATCH_RADIUS_METERS,
  normalizeHomeAddress,
  haversineMeters,
  isActiveDeliveryOrder,
  getUserIdentityKey,
  detectSharedHomeAddresses
};
