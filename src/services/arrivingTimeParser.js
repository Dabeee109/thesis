/**
 * Arriving Time / Advance Order Parser & Priority Queue Helper
 * Standardizes natural customer time text (e.g., "3:30 PM", "mamayang 5pm", "bukas ng 10am", "ASAP")
 * into consistent Manila (UTC+8) SQL timestamps ("YYYY-MM-DD HH:MM:SS") for priority queuing.
 */

const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Convert a JS Date into Manila (UTC+8) calendar components independent of host OS timezone.
 */
function toManilaDateParts(date = new Date()) {
  const d = new Date(date.getTime() + MANILA_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds()
  };
}

/**
 * Build a JS Date from Manila (UTC+8) calendar components.
 */
function fromManilaDateParts({ year, month, day, hour = 0, minute = 0, second = 0 }) {
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - MANILA_OFFSET_MS;
  return new Date(utcMs);
}

/**
 * Format Manila date parts into SQL DATETIME string: YYYY-MM-DD HH:MM:SS
 */
function formatSqlTimestamp(parts) {
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}`;
}

/**
 * Format Manila date parts into explicit ISO-8601 string with +08:00 offset.
 */
function formatManilaIso(parts) {
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}+08:00`;
}

/**
 * Check whether input string explicitly represents an immediate / ASAP order.
 */
function isAsapText(raw) {
  if (raw === null || raw === undefined) return true;
  const s = String(raw).trim().toLowerCase();
  if (!s) return true;
  return /^(?:asap|a\.s\.a\.p\.?|now|right\s*now|immediately|immediate|ngayon(?:\s*na)?|agad|now\s*na|rush|walk[\s-]*in)$/i.test(s);
}

/**
 * Parse natural language arriving_time (English / Tagalog / Taglish) or ISO timestamp
 * into standardized Manila (UTC+8) SQL DATETIME ("YYYY-MM-DD HH:MM:SS").
 *
 * @param {string|Date|null|undefined} rawInput
 * @param {Date} [referenceNow=new Date()]
 * @returns {{ timestamp: string, iso: string, epochMs: number, isAsap: boolean, isExplicitSchedule: boolean }}
 */
function parseArrivingTimeToTimestamp(rawInput, referenceNow = new Date()) {
  const refDate = referenceNow instanceof Date && !isNaN(referenceNow.getTime()) ? referenceNow : new Date();
  const nowParts = toManilaDateParts(refDate);

  // 1. Date object directly
  if (rawInput instanceof Date && !isNaN(rawInput.getTime())) {
    const parts = toManilaDateParts(rawInput);
    return {
      timestamp: formatSqlTimestamp(parts),
      iso: formatManilaIso(parts),
      epochMs: rawInput.getTime(),
      isAsap: false,
      isExplicitSchedule: true
    };
  }

  // 2. Empty or explicit ASAP -> fallback to current Manila timestamp
  if (isAsapText(rawInput)) {
    return {
      timestamp: formatSqlTimestamp(nowParts),
      iso: formatManilaIso(nowParts),
      epochMs: refDate.getTime(),
      isAsap: true,
      isExplicitSchedule: false
    };
  }

  const text = String(rawInput).trim();

  // 3. Already standardized SQL DATETIME ("YYYY-MM-DD HH:MM:SS" or "YYYY-MM-DD HH:MM")
  const sqlMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})[\sT](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (sqlMatch) {
    const parts = {
      year: parseInt(sqlMatch[1], 10),
      month: parseInt(sqlMatch[2], 10),
      day: parseInt(sqlMatch[3], 10),
      hour: parseInt(sqlMatch[4], 10),
      minute: parseInt(sqlMatch[5], 10),
      second: sqlMatch[6] ? parseInt(sqlMatch[6], 10) : 0
    };
    const dt = fromManilaDateParts(parts);
    return {
      timestamp: formatSqlTimestamp(parts),
      iso: formatManilaIso(parts),
      epochMs: dt.getTime(),
      isAsap: false,
      isExplicitSchedule: true
    };
  }

  // 4. Explicit ISO-8601 with timezone (Z or +/-HH:MM)
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const parsedIso = new Date(text);
    if (!isNaN(parsedIso.getTime())) {
      const parts = toManilaDateParts(parsedIso);
      return {
        timestamp: formatSqlTimestamp(parts),
        iso: formatManilaIso(parts),
        epochMs: parsedIso.getTime(),
        isAsap: false,
        isExplicitSchedule: true
      };
    }
  }

  const lower = text.toLowerCase();

  // 5. Relative duration ("in 30 mins", "after 1 hour", "after 1 hr 30 mins", "45 minutes", "sa loob ng 30 minuto")
  const relHourMatch = lower.match(/(?:^|\b)(?:in|after|sa\s*loob\s*ng)?\s*(\d{1,2})\s*(?:hours?|hrs?|hr|oras)\b/i);
  const relMinMatch = lower.match(/(?:^|\b)(?:in|after|sa\s*loob\s*ng|and|at)?\s*(\d{1,3})\s*(?:minutes?|mins?|min|minuto)\b/i);
  if ((relHourMatch || relMinMatch) && !/\b(?:am|pm|a\.m\.|p\.m\.)\b/i.test(lower) && !/\d{1,2}:\d{2}/.test(lower)) {
    const addHours = relHourMatch ? parseInt(relHourMatch[1], 10) : 0;
    const addMins = relMinMatch ? parseInt(relMinMatch[1], 10) : 0;
    const totalAddMs = (addHours * 60 + addMins) * 60 * 1000;
    if (totalAddMs > 0) {
      const targetDate = new Date(refDate.getTime() + totalAddMs);
      const parts = toManilaDateParts(targetDate);
      return {
        timestamp: formatSqlTimestamp(parts),
        iso: formatManilaIso(parts),
        epochMs: targetDate.getTime(),
        isAsap: false,
        isExplicitSchedule: true
      };
    }
  }

  // 6. Determine target calendar date (today, tomorrow/bukas, or explicit YYYY-MM-DD prefix)
  let baseDateParts = { year: nowParts.year, month: nowParts.month, day: nowParts.day };
  const explicitDatePrefix = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (explicitDatePrefix) {
    baseDateParts = {
      year: parseInt(explicitDatePrefix[1], 10),
      month: parseInt(explicitDatePrefix[2], 10),
      day: parseInt(explicitDatePrefix[3], 10)
    };
  } else if (/\b(?:bukas|tomorrow|tmrw|tmr)\b/i.test(lower)) {
    const tomorrow = new Date(refDate.getTime() + 24 * 60 * 60 * 1000);
    const tParts = toManilaDateParts(tomorrow);
    baseDateParts = { year: tParts.year, month: tParts.month, day: tParts.day };
  }

  // 7. Special named times ("noon", "tanghali", "midnight")
  if (/\b(?:12\s*(?:nn|noon|tanghali)|tanghali|noon)\b/i.test(lower) && !/\d{1,2}:\d{2}/.test(lower)) {
    const parts = { ...baseDateParts, hour: 12, minute: 0, second: 0 };
    const dt = fromManilaDateParts(parts);
    return {
      timestamp: formatSqlTimestamp(parts),
      iso: formatManilaIso(parts),
      epochMs: dt.getTime(),
      isAsap: false,
      isExplicitSchedule: true
    };
  }

  // 8. Clock time extraction: "3:30 PM", "mamayang 5pm", "14:30", "5 ng hapon", "8 ng umaga", "7 ng gabi"
  const clockMatch = lower.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?|nn|noon)?\b/i);
  if (clockMatch) {
    let hour = parseInt(clockMatch[1], 10);
    const minute = clockMatch[2] ? parseInt(clockMatch[2], 10) : 0;
    const rawMeridiem = (clockMatch[3] || '').replace(/\./g, '').toLowerCase();

    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      const hasExplicit24h = hour >= 13 || (hour === 0 && clockMatch[2] !== undefined);
      const hasTagalogPm = /\b(?:hapon|afternoon|gabi|evening|night)\b/i.test(lower);
      const hasTagalogNoon = /\b(?:tanghali|noon|nn)\b/i.test(lower);
      const hasTagalogAm = /\b(?:umaga|madaling\s*araw|morning)\b/i.test(lower);

      if (rawMeridiem === 'pm' || rawMeridiem === 'nn' || rawMeridiem === 'noon') {
        if (hour >= 1 && hour <= 11) hour += 12;
      } else if (rawMeridiem === 'am') {
        if (hour === 12) hour = 0;
      } else if (!hasExplicit24h) {
        if (hasTagalogPm) {
          if (hour >= 1 && hour <= 11) hour += 12;
        } else if (hasTagalogNoon) {
          if (hour === 12) hour = 12;
        } else if (hasTagalogAm) {
          if (hour === 12) hour = 0;
        } else if (hour >= 1 && hour <= 11) {
          // Ambiguous bare hour like "mamayang 5" -> infer PM if AM already passed today
          const amCandidate = fromManilaDateParts({ ...baseDateParts, hour, minute, second: 0 });
          const pmCandidate = fromManilaDateParts({ ...baseDateParts, hour: hour + 12, minute, second: 0 });
          if (amCandidate.getTime() < refDate.getTime() && pmCandidate.getTime() >= refDate.getTime()) {
            hour += 12;
          }
        }
      }

      const parts = { ...baseDateParts, hour, minute, second: 0 };
      const dt = fromManilaDateParts(parts);
      return {
        timestamp: formatSqlTimestamp(parts),
        iso: formatManilaIso(parts),
        epochMs: dt.getTime(),
        isAsap: false,
        isExplicitSchedule: true
      };
    }
  }

  // 9. Fallback: current Manila timestamp
  return {
    timestamp: formatSqlTimestamp(nowParts),
    iso: formatManilaIso(nowParts),
    epochMs: refDate.getTime(),
    isAsap: true,
    isExplicitSchedule: false
  };
}

/**
 * Resolve an existing database order row's effective scheduled timestamp (Manila UTC+8).
 * Handles standardized arriving_time ("YYYY-MM-DD HH:MM:SS"), legacy text ("3:30 PM"),
 * and NULL arriving_time (falling back to created_at).
 */
function resolveOrderScheduledTimestamp(order, referenceNow = new Date(), options = {}) {
  const createdAtIsUtc = Boolean(options && options.createdAtIsUtc);
  const createdAtRaw = order && order.created_at ? order.created_at : null;
  let createdRefDate = referenceNow;
  let altCreatedRefDate = null;

  if (createdAtRaw instanceof Date && !isNaN(createdAtRaw.getTime())) {
    createdRefDate = createdAtRaw;
  } else if (typeof createdAtRaw === 'string' && createdAtRaw.trim()) {
    const trimmed = createdAtRaw.trim();
    if (/^\d{4}-\d{2}-\d{2}[\sT]\d{2}:\d{2}/.test(trimmed)) {
      const normalized = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
      const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized);
      if (hasTz) {
        const parsed = new Date(normalized);
        if (!isNaN(parsed.getTime())) createdRefDate = parsed;
      } else {
        const utcDate = new Date(`${normalized}Z`);
        const manilaDate = new Date(`${normalized}+08:00`);
        createdRefDate = createdAtIsUtc ? utcDate : manilaDate;
        altCreatedRefDate = createdAtIsUtc ? manilaDate : utcDate;
      }
    } else {
      const parsed = new Date(trimmed);
      if (!isNaN(parsed.getTime())) {
        createdRefDate = parsed;
      }
    }
  }

  const rawArriving = order && order.arriving_time ? String(order.arriving_time).trim() : '';
  if (!rawArriving || isAsapText(rawArriving)) {
    const parts = toManilaDateParts(createdRefDate);
    return {
      timestamp: formatSqlTimestamp(parts),
      iso: formatManilaIso(parts),
      epochMs: createdRefDate.getTime(),
      isAsap: true
    };
  }

  const parsedArriving = parseArrivingTimeToTimestamp(rawArriving, createdRefDate);
  // If arriving_time was saved within 2 minutes of created_at, consider it ASAP/immediate
  const diffFromCreatedMs = Math.abs(parsedArriving.epochMs - createdRefDate.getTime());
  const altDiffMs = altCreatedRefDate ? Math.abs(parsedArriving.epochMs - altCreatedRefDate.getTime()) : Infinity;
  const isAsap = parsedArriving.isAsap || diffFromCreatedMs <= 2 * 60 * 1000 || altDiffMs <= 2 * 60 * 1000;

  return {
    timestamp: parsedArriving.timestamp,
    iso: parsedArriving.iso,
    epochMs: parsedArriving.epochMs,
    isAsap
  };
}

module.exports = {
  MANILA_OFFSET_MS,
  toManilaDateParts,
  fromManilaDateParts,
  formatSqlTimestamp,
  formatManilaIso,
  isAsapText,
  parseArrivingTimeToTimestamp,
  resolveOrderScheduledTimestamp
};
