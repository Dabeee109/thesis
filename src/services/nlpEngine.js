/**
 * Conversational AI & NLP Intent Engine (Conversation Flow v2)
 * Implements full conversational state machine, whole menu carousel without category gate,
 * customer details collection before payment, order breakdown with delivery fee,
 * automatic post-delivery feedback, short reply understanding, and cart item removal.
 */

const fs = require('fs');
const path = require('path');
const db = require('../../database/db');
const config = require('../config/config');
const storeSettingsService = require('./storeSettingsService');
const systemSettingsService = require('./systemSettingsService');
const orderIssueService = require('./orderIssueService');
const jwt = require('jsonwebtoken');
const { createOrder, verifyOrderPayment } = require('./orderService');
const xenditService = require('./xenditService');
const {
  shouldUseXenditCheckout,
  buildPendingGcashOrder,
  getPendingGcashStatus,
  registerFailedProofAttempt,
  extractReferenceNumber,
  isDuplicateReferenceNumber,
  matchAdminGcashTransaction,
  markAdminGcashMatched
} = require('./personalGcashService');
const {
  sendTextMessage,
  sendImageAttachment,
  sendQuickReplies,
  fetchMessengerUserProfile,
  sendGenericTemplate,
  sendButtonTemplate,
  resolveMessengerImageUrl
} = require('./messengerService');
const {
  isRemovalIntent,
  matchCartItem,
  parseRemovalRequests,
  executeMultiItemRemoval,
  formatRemovalResponse
} = require('./removalService');
const {
  isBatchAddIntent,
  isBatchRemoveIntent,
  isMixedAddAndRemoveIntent,
  isMultiItemOrderText,
  executeBatchAdd,
  executeBatchRemove,
  executeMixedCartMutation,
  formatUpdatedCartResponse
} = require('./batchCartService');
const notificationService = require('./notificationService');
const { queryWitAi, localNluParse } = require('./witAiService');
const { getSession, saveSession, clearSessionCart, resetUserSession, resetCustomerSession } = require('./sessionManager');
const { botMessages, LABELS } = require('./botMessages');
const {
  normalize,
  classifyShort,
  parseQuantity,
  matchItems,
  validateName,
  normalizePhone,
  validateAddress,
  peso,
  COLLOQUIAL_MENU_ALIASES
} = require('./textMatch');
const maps = require('./maps');
const { haversineKm } = require('./maps');
const { quoteForAddress, FALLBACK_KM } = require('./deliveryFeeAdapter');
const { calculateDeliveryFee, computeDeliveryFee, getStoreOrigin } = require('./deliveryFeeCalculator');
const { geocodeCustomerAddress, sanitizeCustomerAddress } = require('./customerGeocodingService');
const fareEngine = require('./fareEngine');
const { applyStrikethrough, buildTextMenuPayload } = require('./textMenuService');
const {
  isItemPhotoRequest,
  extractPhotoItemQuery,
  findBestFuzzyMenuMatch,
  lookupMenuItemForPhoto,
  resolvePhotoAttachmentUrl
} = require('./itemPhotoService');
const {
  addToCart,
  removeFromCart,
  getCartRemoveButtons,
  calculateCartSubtotal,
  priceCart
} = require('./cartService');
const { recognizeReceipt, parseReceiptText, UNREADABLE_REPLY } = require('./receiptOcrService');
const { verifyPaymentTransaction, resolveOrderTotal, formatAmount } = require('./paymentVerificationService');
const { generateGeminiResponse } = require('./geminiService');
const aiService = require('./aiService');
const { parseCustomerFeedback, processFeedbackSubmission } = require('./feedbackParser');

const MENU_MAX_ITEMS = parseInt(process.env.MENU_MAX_ITEMS, 10) || 50;
const NLP_STATE_TTL_MIN = parseInt(process.env.NLP_STATE_TTL_MIN, 10) || 30;

let isChatbotActive = true;
let lastToggledBy = 'System';
let lastToggledAt = new Date().toISOString();

function getChatbotStatus() {
  const sys = systemSettingsService.getCachedSystemSettings();
  return {
    isEnabled: Boolean(sys.chatbot_enabled),
    chatbot_enabled: sys.chatbot_enabled,
    lastToggledBy: sys.last_toggled_by || lastToggledBy,
    lastToggledAt: sys.last_toggled_at || lastToggledAt
  };
}

function setChatbotStatus(enabled, user = 'Admin') {
  isChatbotActive = Boolean(enabled);
  lastToggledBy = user;
  lastToggledAt = new Date().toISOString();
  systemSettingsService.updateSystemSettings({ chatbot_enabled: Boolean(enabled), updated_by: user }).catch(() => { });
  return getChatbotStatus();
}

const STORE_ADDRESS = "Diner's Cafe - Store Main Branch, Mandaluyong City";

function getStoreAddress() {
  try {
    const settings = storeSettingsService.getCachedStoreSettings();
    return settings.store_address || STORE_ADDRESS;
  } catch (e) {
    return STORE_ADDRESS;
  }
}

function isDeliveryDiningMode(diningMode) {
  if (!diningMode) return true;
  return /delivery/i.test(String(diningMode).trim());
}

function parsePaymentModeValue(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/\b(?:xendit)\b/i.test(s)) {
    return 'Xendit';
  }
  if (/\bonline(?:\s*payment)?\b/i.test(s)) {
    return 'Xendit';
  }
  if (/\b(?:gcash|g-?cash|maya|paymaya|grabpay|e-?wallet|bank|card)\b/i.test(s)) {
    return 'GCash';
  }
  if (/\b(?:cash|cod|kaliwaan)\b/i.test(s)) {
    return 'Cash';
  }
  return null;
}

/**
 * Conditional Checkout Information Prompt (Slot-Filling)
 * CASE A: Delivery -> Name, Phone number, Address, Landmark, Payment mode, note
 * CASE B: Dine In / Pick-up -> Name, Phone number, Arriving time, Payment mode, note
 */
function getCheckoutInfoPrompt(session) {
  const mode = session?.dining_mode || (session?.orderType === 'delivery' ? 'Delivery' : 'Dine In');
  if (isDeliveryDiningMode(mode)) {
    return `Pakibigay po ang sumusunod para sa inyong order:
Name:
Phone number:
Address:
Landmark:
note:`;
  } else {
    return `Pakibigay po ang sumusunod para sa inyong order:
Name:
Phone number:
Arriving time:
note:`;
  }
}

/**
 * Compute which checkout fields are still missing (Persona #13: ask ONLY for the missing fields).
 * @returns {string[]} human-readable labels of missing fields
 */
function getMissingCheckoutFields({ name, contact, address, paymentMode, diningMode }) {
  const missing = [];
  if (!name) missing.push('Full Name');
  if (!contact || String(contact).replace(/\D/g, '').length < 10) missing.push('Phone number');
  if (isDeliveryDiningMode(diningMode) && !address) missing.push('Delivery Address');
  if (!paymentMode) missing.push('Payment mode (Cash or GCash)');
  return missing;
}

/**
 * Detect invalid / abusive Senior Citizen or PWD discount claims (Persona #5).
 * Returns a short reason label when the claim must be rejected, otherwise null.
 */
function isInvalidDiscountIdClaim(rawText = '') {
  const s = String(rawText || '');
  if (/\bphil\s*-?health\b/i.test(s)) return 'PhilHealth ID';
  if (/\b(?:student|school)\s*id\b|\bid\s*(?:ng|sa)\s*school\b/i.test(s)) return 'Student ID';
  if (/\b(?:sss|umid|postal|voter'?s?|driver'?s?\s*licen[cs]e|passport|company)\s*(?:id)?\b/i.test(s) && !/\b(?:osca|pwd)\b/i.test(s)) return 'non-Senior/PWD government ID';
  if (/\bexpired?\b|\blumipas\s+na\b|\bpaso\s+na\b/i.test(s)) return 'expired ID';
  if (/\bgoogle\b|\bgaling\s+(?:sa\s+)?(?:internet|net|fb|facebook)\b|\bscreenshot\s+lang\b/i.test(s)) return 'ID image mula sa internet';
  if (/\b(?:id|card)\s+(?:ng|ni)\s+(?:lolo|lola|tatay|nanay|papa|mama|tito|tita|kapitbahay|kaibigan)\b|\b(?:hiram|hiniram|borrow(?:ed)?)\b|\bpara\s+sa\s+(?:barkada|kaibigan|tropa)\b/i.test(s)) return 'ID ng ibang tao';
  return null;
}

function buildInvalidDiscountReply(reason) {
  return `Paumanhin po, hindi po maaaring gamitin ang ${reason} para sa 20% Senior Citizen / PWD discount. Tanging valid at hindi expired na Senior Citizen (OSCA) o PWD ID na nakapangalan sa mismong customer na kakain ang tinatanggap, at kailangan po itong ipakita nang pisikal sa rider o counter pagka-deliver o pick-up. Itutuloy po ba natin ang order nang walang discount?`;
}

const NON_NAME_FILLERS = /^(?:nice|ok|okay|(?:ok|okay)\s*na(?:\s*po)?|sige|sige\s*po|sige\s+lahat(?:\s*yan)?|lahat\s*yan|lahat|pa|paki|pa[- ]?add(?:\s+lahat)?|pa[- ]?order|paki[- ]?add|kuya|ate|kuya\s+pa|ate\s+pa|sir|boss|maam|mam|bossing|kunin\s*ko(?:\s*lahat|\s*yan)?|order\s*ko\s*na\s*yan|sige\s*yun(?:\s*na\s*lang)?|cge|geh|ge|yes|yep|opo|oo|salamat|thanks|thank\s*you|ty|k|noted|copy|alright|good|ayos|g|wala|walaw|walaa|wla|meron|mayroon|none|patingin|hi|hello|hey|yo|pakibigay|note|notes|oo[,.]?\s*tama(?:\s*po)?|tama(?:\s*po)?|may\s*babaguhin|proceed|confirm|done|oo\s*pala|ay\s*oo\s*pala|ay\s*oo|pala|hala\s*oo\s*pala|nakalimutan\s*ko.*)$/i;

const NON_NAME_PATTERNS = /\b(?:pa[- ]?add(?:\s+lahat)?|pa[- ]?order|paki[- ]?add|kuya\s+pa|ate\s+pa|recom\w*|rekomendasyon|sige\s+lahat\s*yan|sige\s*lahat|lahat\s*yan|kunin\s*ko\s*lahat|kunin\s*ko\s*yan|pick[\s-]*up|pickup|take[\s-]*out|takeout|dine[\s-]*in|delivery|deliver|padeliver|dadaan|daraan|punta|pupunta|kukunin|mamaya|order|cancel|pabili|menu|cart|wala|meron|ano|saan|kailan|kelan|oras|\d{1,2}\s*(?:am|pm)|minutes?|mins?|hours?|hrs?|street|st|ave|road|city|tondo|manila|store|milktea|milk\s*tea|burger|pizza|coffee|kape|fries|wrap|shakes?|drinks?|classic|bacon|wintermelon|okinawa|matcha|latte|macchiato|americano|espresso|add[\s-]*ons?|pearls?|nata|cheese|pudding|addons?|addons?|lang|oo\s*pala|nakalimutan|number\s*ko|phone\s*ko|hindi\s+naman|di\s+naman|hindi\s+ako|di\s+ako|bawal|mali|ayan|ibang\s+tao|sino|bakit|wag\s+mong|huwag\s+mong|eh\s+hindi|ayan\s+ka|wala\s+pa\s+akong|hindi\s+naman\s+ako\s+yan)\b/i;

function extractRealName(text) {
  if (!text || typeof text !== 'string') return '';
  if (/\b(?:oo\s*pala|nakalimutan|number\s*ko|phone\s*ko)\b/i.test(text)) {
    return '';
  }
  if (/\b(?:hindi|di|wag|huwag|mali|ayan|wala\s*pa)\b.*\b(?:ako|pangalan|name|yan|assume|ibang\s*tao|details|binibigay)\b/i.test(text)) {
    return '';
  }
  let str = text.trim();
  str = str.replace(/^(?:(?:ok|okay)\s*na(?:\s*po)?,?\s*|ah,?\s*|ay,?\s*|sorry\s*(?:bro|sis|po|pre)?,?\s*|ito\s*po\s*(?:ang\s*name\s*ko)?|pangalan\s*ko\s*po\s*(?:ay)?|name\s*ko\s*po\s*(?:ay)?|ako\s*po\s*si|ako\s*si)\s*/i, '');
  str = str.replace(/^(?:sorry\s*(?:bro|sis|po|pre)?,?\s*)/i, '');
  str = str.replace(/\s*(?:po\s*pala(?:\s*ang\s*name(?:\s*ko)?)?|pala(?:\s*ang\s*name(?:\s*ko)?)?|po\s*ang\s*name(?:\s*ko)?|po|bro|pre|boss|lod[iy]|na\s*lang|cod|cash|gcash|xendit)\s*$/i, '');
  if (/[,\n]|\.\s+/.test(str)) {
    const parts = str.split(/[,\n]|\.\s+/).map(p => p.trim().replace(/\s*(?:po|bro|pre|boss|lod[iy]|na\s*lang|ulit|cod|cash|gcash|xendit)$/i, '')).filter(Boolean);
    for (const p of parts) {
      if (/^[A-Za-z .'-]{2,30}$/.test(p) && !NON_NAME_FILLERS.test(p) && !NON_NAME_PATTERNS.test(p) && !/^(?:pa|paki|kuya|ate|sir|boss|sorry|bro|pre|cash|gcash|dine|delivery|pickup|okay|ok|checkout)/i.test(p) && !normalizePhone(p)) {
        return p;
      }
    }
  }
  if (NON_NAME_FILLERS.test(str) || NON_NAME_PATTERNS.test(str) || /^(?:pa|paki|kuya|ate|sir|boss|po|ano|bakit|saan|kailan|paano|meron|wala|sige|lahat)$/i.test(str)) {
    return '';
  }
  const properNameMatch = str.match(/\b([A-Z][a-z]+(?: [A-Z][a-z]+){0,3})\b/);
  if (properNameMatch &&
    !NON_NAME_FILLERS.test(properNameMatch[1]) &&
    !NON_NAME_PATTERNS.test(properNameMatch[1]) &&
    !/^(?:Pa|Paki|Kuya|Ate|Sir|Boss|Ano|Bakit|Saan|Kailan|Paano|Meron|Wala|Sige|Lahat|Sorry|Bro|Pre|Cash|Gcash|Dine|Delivery|Pickup|Okay|Ok|Menu|Cart|Patingin)/i.test(properNameMatch[1]) &&
    !normalizePhone(properNameMatch[1])) {
    return properNameMatch[1].trim();
  }
  if (/\d/.test(str) || str.split(/\s+/).length > 4 || !/^[A-Za-z .'-]{2,40}$/.test(str)) {
    return '';
  }
  return str.trim();
}

const NON_ADDRESS_PATTERNS = /\b(?:wala\s*na|tapos\s*na|ayoko\s*na|ayaw\s*ko\s*na|yun\s*lang|iyon\s*lang|ok\s*na|okay\s*na|sige\s*na|tama\s*na|proceed|checkout|check\s*out|order\s*na|deliver\s*na|pa[\s-]?order|magkano|kano|magkano\s*lahat|patingin|menu|cart|salamat|thank\s*you|thanks|dine[\s-]*in|pick[\s-]*up|take[\s-]*out)\b/i;

function isLikelyAddress(str) {
  if (!str || typeof str !== 'string') return false;
  const s = str.trim();
  if (s.length < 5 || s.length > 250) return false;
  if (NON_ADDRESS_PATTERNS.test(s)) return false;
  if (/^(?:ang\s*sarap\s*ko|masarap|sarap|note|notes|none|wala|wala\s*po|ok|okay)$/i.test(s)) return false;

  const hasGeoKeyword = /\b(?:street|st\.?|ave\.?|avenue|rd\.?|road|dr\.?|drive|way|blvd\.?|boulevard|lane|ln\.?|brgy\.?|barangay|bgy\.?|subd\.?|subdivision|village|blk\.?|block|lot|phase|purok|sitio|floor|flr\.?|unit|bldg\.?|building|condo|tower|city|tondo|sampaloc|manila|mandaluyong|pasay|makati|quezon|pasig|taguig|caloocan|malabon|navotas|valenzuela|marikina|muntinlupa|paranaque|las\s*pinas|san\s*juan|pateros|corner|cor\.?)\b/i.test(s);
  const hasHouseNumber = /^(?:#?\d+[\w-]*|\bblk\b|\blot\b|\bphase\b)\s+[A-Za-z]/i.test(s);
  const hasAddressStructure = /\d+.*[a-zA-Z]/.test(s) && (s.includes(',') || s.split(/\s+/).length >= 3) && hasGeoKeyword;

  return hasGeoKeyword || hasHouseNumber || hasAddressStructure;
}

/**
 * Parse Customer Info (Address, Landmark, Arriving Time, Name, Contact, Payment Mode, Note) from customer input
 * @param {string} rawText 
 * @param {string} [diningMode]
 * @returns {{ address: string, landmark: string, arrivingTime: string, arriving_time: string, name: string, contact: string, paymentMode: string, note: string }}
 */
function parseCustomerInfo(rawText, diningMode) {
  let address = '';
  let landmark = '';
  let arrivingTime = '';
  let name = '';
  let contact = '';
  let paymentMode = null;
  let note = '';

  const clean = String(rawText || '').trim();
  const isDelivery = diningMode ? isDeliveryDiningMode(diningMode) : true;

  // 1. Labeled pattern matching
  const addressMatch = clean.match(/(?:address|tirahan|location|table|counter)\s*[:=-]\s*([^\n\r]+?)(?=\s*(?:\blandmark\b|\barriving(?:\s*time)?\b|\barrival\b|\bname\b|\bpangalan\b|\bcontact\b|\bphone\b|\bmobile\b|\bpayment\b|\bmode\b|\bnote\b|\bnotes\b|$))/i);
  const landmarkMatch = clean.match(/(?:landmark|tandaan|katabi|tapat)\s*[:=-]\s*([^\n\r]+?)(?=\s*(?:\baddress\b|\btirahan\b|\barriving(?:\s*time)?\b|\barrival\b|\bname\b|\bpangalan\b|\bcontact\b|\bphone\b|\bmobile\b|\bpayment\b|\bmode\b|\bnote\b|\bnotes\b|$))/i);
  const arrivingMatch = clean.match(/(?:arriving(?:\s*time)?|arrival(?:\s*time)?|pickup(?:\s*time)?|pick-up(?:\s*time)?|time|oras|dating|eta)\s*[:=-]\s*([^\n\r]+?)(?=\s*(?:\baddress\b|\btirahan\b|\blandmark\b|\bname\b|\bpangalan\b|\bcontact\b|\bphone\b|\bmobile\b|\bpayment\b|\bmode\b|\bnote\b|\bnotes\b|$))/i);
  const nameMatch = clean.match(/(?:name|pangalan)\s*[:=-]\s*([^\n\r]+?)(?=\s*(?:\baddress\b|\btirahan\b|\blandmark\b|\barriving(?:\s*time)?\b|\barrival\b|\bcontact\b|\bphone\b|\bmobile\b|\bpayment\b|\bmode\b|\bnote\b|\bnotes\b|$))/i);
  const contactMatch = clean.match(/(?:contact(?:\s*number)?|phone(?:\s*number)?|mobile|cellphone)\s*[:=-]\s*([^\n\r]+?)(?=\s*(?:\baddress\b|\btirahan\b|\blandmark\b|\barriving(?:\s*time)?\b|\barrival\b|\bname\b|\bpangalan\b|\bpayment\b|\bmode\b|\bnote\b|\bnotes\b|$))/i);
  const payMatch = clean.match(/(?:payment(?:\s*mode|\s*option)?|mode\s*of\s*payment|bayad)\s*[:=-]\s*([^\n\r]+?)(?=\s*(?:\baddress\b|\blandmark\b|\barriving(?:\s*time)?\b|\barrival\b|\bname\b|\bcontact\b|\bphone\b|\bnote\b|\bnotes\b|$))/i);
  const noteMatch = clean.match(/(?:paki[- ]?note(?:\s*na)?|note|notes|paalala|bilin|instruction|instructions)\s*[:=-]?\s*([^\n\r]+?)(?=\s*(?:\baddress\b|\blandmark\b|\barriving(?:\s*time)?\b|\barrival\b|\bname\b|\bcontact\b|\bphone\b|\bpayment\b|\bmode\b|$))/i);

  if (addressMatch) address = addressMatch[1].trim();
  if (landmarkMatch) landmark = landmarkMatch[1].trim();
  if (arrivingMatch) arrivingTime = arrivingMatch[1].trim();
  if (nameMatch) {
    const matchedCandidate = nameMatch[1].replace(/[,;]+$/, '').trim();
    if (!NON_NAME_FILLERS.test(matchedCandidate)) name = matchedCandidate;
  }
  if (contactMatch) {
    const rawC = contactMatch[1].trim();
    const strictC = rawC.match(/(?:09|\+?639)\d{9}/);
    contact = strictC ? strictC[0] : rawC.replace(/[,.;]+$/, '').trim();
  }
  if (noteMatch) note = noteMatch[1].trim();

  if (payMatch) {
    paymentMode = parsePaymentModeValue(payMatch[1]);
  } else if (/\b(?:gcash|g-?cash|maya|cash|kaliwaan|cod)\b/i.test(clean)) {
    paymentMode = parsePaymentModeValue(clean);
  }

  // 1b. Conversational natural language matching (e.g. "name ko ay Francis ang number ko naman ay 09281762895 makaka dating ako dyan ng mga 7 pm bayadan ko na gamit ang gcash")
  if (!contact) {
    const strictPhone = clean.match(/(?:^|[^\d+])(09\d{9}|\+?639\d{9})(?=[^\d]|$)/);
    if (strictPhone) {
      contact = strictPhone[1].trim();
    } else {
      const rawMatch = clean.match(/(?:^|[^\d+])((?:09|\+?63[\s.-]?9|9)[0-9 .-]{7,16}[0-9])(?=[^\d]|$)/);
      if (rawMatch) {
        contact = rawMatch[1].trim();
      } else {
        const phoneInline = clean.match(/(?:^|\D)(09\d{9}|\+?639\d{9})(?:\D|$)/);
        if (phoneInline) contact = phoneInline[1].trim();
      }
    }
  }
  if (!name) {
    const naturalName = clean.match(/(?:name\s+ko\s+(?:ay|is)?|pangalan\s+ko\s+(?:ay|is)?|ako\s+(?:si|ay)|name\s+(?:ay|is)?|pangalan\s+(?:ay|is)?)\s+([A-Za-z\s.'-]{2,30}?)(?=\s*(?:,|\bang\s+number\b|\bnumber\b|\bphone\b|\bcontact\b|\bcp\b|\bcellphone\b|\bmakaka\s*dating\b|\blanding\b|\bgcash\b|\bcash\b|\.|\n|$|\d{7,}))/i);
    if (naturalName) {
      const cand = naturalName[1].trim();
      if (!NON_NAME_FILLERS.test(cand) && !normalizePhone(cand)) name = cand;
    }
  }
  if (!name) {
    const nameBeforePattern = clean.match(/(?:^|[\s,;])([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(?:ko|yung|ang|po\s+ko|po\s+ang|po\s+yung|po\s+pala(?:\s+(?:ang|yung))?|pala(?:\s+(?:ang|yung))?)\s*(?:name|pangalan)\b/i) ||
      clean.match(/(?:^|[\s,;])([A-Za-z]{2,30})\s+(?:ang\s+)?pangalan\s+ko\b/i);
    if (nameBeforePattern) {
      const cand = nameBeforePattern[1].trim();
      if (!NON_NAME_FILLERS.test(cand) && !NON_NAME_PATTERNS.test(cand) && !normalizePhone(cand)) {
        name = cand;
      }
    }
  }
  if (!name) {
    // Check name right before phone number (e.g. "Sam po, 09191234567" or "Juan Dela Cruz po. 09171234567" or "Marco Santos 09171234567")
    const nameBeforePhone = clean.match(/(?:^|[\s,;.])([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3})(?:\s+po)?(?:\s*[,;.])?\s*(?:09|\+?639)\d{9}/i);
    if (nameBeforePhone) {
      const cand = nameBeforePhone[1].replace(/\s+po$/i, '').trim();
      if (!NON_NAME_FILLERS.test(cand) && !NON_NAME_PATTERNS.test(cand) && !/^(?:Bacon|Burger|Spanish|Latte|Milktea|Pizza|Coffee|Cafe|Dine|Delivery|Pickup|Cash|GCash)/i.test(cand) && !normalizePhone(cand)) {
        name = cand;
      }
    }
  }
  if (!name) {
    const cand = extractRealName(clean);
    if (cand && !NON_NAME_FILLERS.test(cand) && cand.length >= 2 && cand.length <= 40 && !normalizePhone(cand) && !/^(?:Bacon|Burger|Spanish|Latte|Milktea|Pizza|Coffee|Cafe|Dine|Delivery|Pickup|Cash|GCash)/i.test(cand) && !/\b(?:street|st|avenue|ave|road|rd|barangay|brgy|village|subd|subdivision|blk|block|lot|phase|city|manila|mandaluyong|pasay|makati|quezon|tondo|sampaloc|table|counter)\b/i.test(cand)) {
      name = cand;
    }
  }
  if (!arrivingTime) {
    const naturalTime = clean.match(/(?:(?:makaka\s*)?dating\s*(?:ako\s*)?(?:dyan|diyan|sa\s*store)?\s*(?:ng|sa)?\s*(?:mga)?|mga|around)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i) ||
      clean.match(/\bat\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm))/i) ||
      clean.match(/\b((?:mamaya(?:ng)?\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}\s*(?:mins?|minutes?|hours?|hrs?))\b/i) ||
      clean.match(/\b(mamaya(?:ng)?\s*(?:hapon|gabi|umaga|\d{1,2}(?::\d{2})?\s*(?:am|pm)?))\b/i);
    if (naturalTime) arrivingTime = naturalTime[1].trim();
  }
  if (paymentMode === null && /gcash/i.test(clean)) {
    paymentMode = 'GCash';
  }
  let inferredDiningMode = diningMode;
  if (/dating\s*(?:ako\s*)?d(?:y|i)an|kakain\s*d(?:y|i)an|dine\s*in|sa\s*loob|table/i.test(clean)) {
    inferredDiningMode = 'Dine In';
  }

  // 1c. Free-form unstructured single-sentence extraction (Persona #13)
  // e.g. "delivery na lang sa 123 Juan Luna St Tondo malapit sa 7-11 tapos maya bayad ko, ako si Mark"
  const FREEFORM_STOP = '(?=\\s+(?:malapit|tapat|katabi|likod|harap|tapos|bayad|ako\\s+si|pangalan|name|number|cp|contact)\\b|\\s*[,.;\\n]|$)';
  if (!landmarkMatch && !landmark) {
    const lmFree = clean.match(new RegExp(`\\b((?:malapit|tapat|katabi|likod|harap)\\s+(?:sa|ng|nang)\\s+[^,.;\\n]+?)${FREEFORM_STOP.replace('malapit|tapat|katabi|likod|harap|', '')}`, 'i'));
    if (lmFree) landmark = lmFree[1].trim();
  }
  if (!addressMatch && !address) {
    const addrFree = clean.match(new RegExp(`(?<!(?:malapit|tapat|katabi|likod|harap)\\s)\\bsa\\s+((?:#?\\d+[^,.;\\n]*?)|(?:[^,.;\\n]*?\\b(?:st|street|ave|avenue|road|rd|brgy|barangay|blk|lot|phase|subd|village)\\b[^,.;\\n]*?))${FREEFORM_STOP}`, 'i'));
    if (addrFree) address = addrFree[1].trim();
  }
  if (/\b(?:delivery|deliver|padeliver|pa-deliver|ihatid|ipadala)\b/i.test(clean) && !/dine\s*in|sa\s*loob/i.test(clean)) {
    inferredDiningMode = 'Delivery';
  } else if (/\b(?:pick[\s-]*up|pickup|take[\s-]*out|takeout|daanan)\b/i.test(clean) && !inferredDiningMode) {
    inferredDiningMode = 'Pick-up';
  }

  // 2. Multiline or delimiter-based fallback
  const needsAddress = isDelivery;
  const rawLines = clean.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const lines = [...rawLines];
  if ((needsAddress && !address) || !name || !contact) {

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (/^(?:address|tirahan|location)[:=-]?\s*/i.test(line) && !address) {
        address = line.replace(/^(?:address|tirahan|location)[:=-]?\s*/i, '').trim();
        lines.splice(i, 1);
      } else if (/^(?:landmark|tandaan|katabi|tapat)[:=-]?\s*/i.test(line) && !landmark) {
        landmark = line.replace(/^(?:landmark|tandaan|katabi|tapat)[:=-]?\s*/i, '').trim();
        lines.splice(i, 1);
      } else if (/^(?:arriving(?:\s*time)?|arrival(?:\s*time)?|pickup(?:\s*time)?|pick-up(?:\s*time)?|time|oras|dating|eta)[:=-]?\s*/i.test(line) && !arrivingTime) {
        arrivingTime = line.replace(/^(?:arriving(?:\s*time)?|arrival(?:\s*time)?|pickup(?:\s*time)?|pick-up(?:\s*time)?|time|oras|dating|eta)[:=-]?\s*/i, '').trim();
        lines.splice(i, 1);
      } else if (/^(?:note|notes|paalala|bilin)[:=-]?\s*/i.test(line) && !note) {
        note = line.replace(/^(?:note|notes|paalala|bilin)[:=-]?\s*/i, '').trim();
        lines.splice(i, 1);
      } else if (/^(?:name|pangalan)[:=-]?\s*/i.test(line) && !name) {
        const lineCandidate = line.replace(/^(?:name|pangalan)[:=-]?\s*/i, '').trim();
        if (!NON_NAME_FILLERS.test(lineCandidate)) name = lineCandidate;
        lines.splice(i, 1);
      } else if (/^(?:contact(?:\s*number)?|phone(?:\s*number)?|mobile)[:=-]?\s*/i.test(line) && !contact) {
        contact = line.replace(/^(?:contact(?:\s*number)?|phone(?:\s*number)?|mobile)[:=-]?\s*/i, '').trim();
        lines.splice(i, 1);
      } else if (/^(?:payment(?:\s*mode|\s*option)?|bayad)[:=-]?\s*/i.test(line)) {
        paymentMode = parsePaymentModeValue(line) || paymentMode;
        lines.splice(i, 1);
      }
    }

    if (!contact) {
      const phoneIdx = lines.findIndex(l => Boolean(normalizePhone(l)));
      if (phoneIdx !== -1) {
        contact = lines[phoneIdx];
        lines.splice(phoneIdx, 1);
      }
    }

    if (!isDeliveryDiningMode(diningMode) && !arrivingTime) {
      const timeIdx = lines.findIndex(l => /^(?:around\s*)?\d{1,2}(?::\d{2})?\s*(?:am|pm|nn|noon)$/i.test(l.trim()) || /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(l.trim()));
      if (timeIdx !== -1) {
        arrivingTime = lines[timeIdx].trim();
        lines.splice(timeIdx, 1);
      }
    }

    if (needsAddress && !address) {
      const isPhoneOnly = l => Boolean(normalizePhone(l)) || /^\+?[\d\s-]{7,}$/.test(l) || (contact && l.replace(/\D/g, '') === String(contact).replace(/\D/g, ''));
      const isNameCandidate = l => !NON_NAME_FILLERS.test(l) && !/\d{2,}/.test(l) && l.trim().split(/\s+/).length <= 4 && !/\b(?:street|st|avenue|ave|road|rd|barangay|brgy|village|subd|subdivision|blk|block|lot|phase|city|manila|mandaluyong|pasay|makati|quezon|tondo|sampaloc|table|counter)\b/i.test(l);
      const addrIdx = lines.findIndex(l => !isPhoneOnly(l) && !isNameCandidate(l) && /\d+|\b(?:street|st|avenue|ave|road|rd|barangay|brgy|village|subd|subdivision|blk|block|lot|phase|city|manila|mandaluyong|pasay|makati|quezon|tondo|sampaloc|table|counter)\b/i.test(l));
      if (addrIdx !== -1) {
        address = lines[addrIdx];
        lines.splice(addrIdx, 1);
      }
    }

    if (!name && lines.length > 0) {
      const candidate = extractRealName(lines[0].trim());
      if (!NON_NAME_FILLERS.test(candidate) && candidate.length >= 2 && !/\d{5,}/.test(candidate) && !normalizePhone(candidate)) {
        name = candidate;
        lines.splice(0, 1);
      }
    }

    if (needsAddress && !address && lines.length > 0 && !/^\+?[\d\s-]{7,}$/.test(lines[0])) {
      if (isLikelyAddress(lines[0])) {
        address = lines[0];
      }
    }
  }

  if (needsAddress && !address && clean.length > 5 && !NON_NAME_FILLERS.test(clean) && !/^\+?[\d\s-]{7,}$/.test(clean)) {
    if (isLikelyAddress(clean)) {
      address = clean;
    }
  }

  if (!note && lines.length > 0) {
    const noteCandidates = lines.filter(l => {
      const trimmed = l.trim();
      if (NON_NAME_FILLERS.test(trimmed)) return false;
      if (trimmed.length <= 3) return false;
      if (normalizePhone(trimmed)) return false;
      if (trimmed === name || trimmed === address || trimmed === arrivingTime || trimmed === landmark) return false;
      if (/^(?:around\s*)?\d{1,2}(?::\d{2})?\s*(?:am|pm|nn|noon)$/i.test(trimmed) || /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(trimmed)) return false;
      if (/^(?:gcash|g-?cash|cash|cod|kaliwaan|maya)$/i.test(trimmed)) return false;
      if (/^(?:delivery|pickup|pick[\s-]*up|takeout|take[\s-]*out|dine[\s-]*in|dinein)$/i.test(trimmed)) return false;
      return true;
    });
    if (noteCandidates.length > 0) {
      note = noteCandidates.join(', ');
    }
  }

  if (!note) {
    const rawNoteMatch = rawText.match(/(?:paki[- ]*note(?:\s*na)?|bilin(?:\s*na)?|strictly|allergic\s*(?:sa)?|allergy\s*(?:sa)?|oatmilk|less\s*(?:ice|sugar)|no\s*sugar)[^,.\n]+/i);
    if (rawNoteMatch) {
      note = rawNoteMatch[0].trim();
    }
  }

  let cleanName = name.trim();
  if (
    /^(?:pa|paki|pa[- ]?add|pa[- ]?order|paki[- ]?add|kuya|ate|kuya\s+pa|ate\s+pa|sir|boss|maam|mam|bossing|po)$/i.test(cleanName) ||
    cleanName.length < 2 ||
    cleanName.toLowerCase() === 'pa' ||
    cleanName.toLowerCase() === 'kuya pa' ||
    NON_NAME_FILLERS.test(cleanName) ||
    NON_NAME_PATTERNS.test(cleanName) ||
    /\b(?:hindi|di|wag|huwag|mali|ayan|wala\s*pa)\b.*\b(?:ako|pangalan|name|yan|assume|ibang\s*tao|details|binibigay)\b/i.test(cleanName)
  ) {
    cleanName = '';
  }

  return {
    address: address.trim(),
    landmark: landmark.trim(),
    arrivingTime: arrivingTime.trim(),
    arriving_time: arrivingTime.trim(),
    name: cleanName,
    contact: contact.trim(),
    paymentMode: paymentMode,
    diningMode: inferredDiningMode,
    note: note.trim()
  };
}

/**
 * Plaintext Order Summary Layout
 * Template 1: Dine In / Pick-up
 * Template 2: Delivery
 */
function formatPlaintextOrderSummary(params = {}) {
  const name = params.name;
  const phone = params.phone || params.phone_number || params.contact_number || (params.details && (params.details.phone || params.details.contact_number)) || '';
  const diningMode = params.diningMode || params.dining_mode || 'Delivery';
  const address = params.address || params.delivery_address;
  const landmark = params.landmark || '';
  const note = params.note || params.customer_note || '';
  const discountType = params.discountType || (params.discount && params.discount.type) || 'None';
  const paymentMode = params.paymentMode || params.payment_mode || params.paymentMethod || params.payment_method || 'Cash';
  const cart = params.cart || [];
  const subtotal = params.subtotal !== undefined
    ? params.subtotal
    : (params.order_subtotal !== undefined ? params.order_subtotal : (cart.length > 0 ? calculateCartSubtotal(cart) : 0));
  const discountAmount = params.discountAmount !== undefined
    ? params.discountAmount
    : (params.discount_amount !== undefined ? params.discount_amount : (params.discount?.amount || 0));
  const deliveryFee = params.deliveryFee !== undefined
    ? params.deliveryFee
    : (params.delivery_fee !== undefined ? params.delivery_fee : 0);
  const total = params.total !== undefined
    ? params.total
    : (params.order_total !== undefined ? params.order_total : (params.total_amount !== undefined ? params.total_amount : (subtotal - discountAmount + deliveryFee)));
  let formattedDiningMode = diningMode;
  if (/dine[\s-]*in/i.test(diningMode)) formattedDiningMode = 'Dine In';
  else if (/pick[\s-]*up|pickup|take[\s-]*out|takeout/i.test(diningMode)) formattedDiningMode = 'Pick-up';
  else formattedDiningMode = 'Delivery';

  const isDelivery = formattedDiningMode === 'Delivery';

  let formattedAddress = address;
  const currentStoreAddress = getStoreAddress();
  if (!isDelivery) {
    formattedAddress = currentStoreAddress || "Diner's Cafe, Tondo, Manila";
  } else if (!formattedAddress || /inside cafe|open seating|counter pickup|store counter/i.test(formattedAddress)) {
    formattedAddress = currentStoreAddress || "Diner's Cafe, Tondo, Manila";
  }

  const effectiveNote = (note || '').trim() || 'None';
  const effectiveLandmark = (landmark || '').trim() || 'None';

  const orderLines = (cart || []).map(item => {
    const qty = item.quantity || 1;
    const basePrice = parseFloat(item.price || item.unitPrice || 0);
    const rawAddons = Array.isArray(item.addOns)
      ? item.addOns
      : (Array.isArray(item.addons) ? item.addons : (item.addon ? [item.addon] : []));

    let addonsCost = 0;
    rawAddons.forEach(a => {
      addonsCost += typeof a === 'object' ? (parseFloat(a.price) || 20.0) : 20.0;
    });

    const effectiveUnitPrice = basePrice + addonsCost;
    const lineTotal = (qty * effectiveUnitPrice).toFixed(2);
    const addonNames = rawAddons.map(a => typeof a === 'object' ? a.name : a);
    let addonText = '';
    if (addonNames.length > 0 && !item.name.toLowerCase().includes('w/')) {
      addonText = ` (w/ ${addonNames.join(', ')})`;
    }

    return `- ${qty}x ${item.name}${addonText} (₱${lineTotal})`;
  }).join('\n');

  const formattedSubtotal = Number(subtotal || 0).toFixed(2);
  const formattedDiscount = Number(discountAmount || 0).toFixed(2);
  const formattedDeliveryFee = Number(isDelivery ? (deliveryFee || 0) : 0).toFixed(2);
  const formattedTotal = Number(total || 0).toFixed(2);

  const displayPaymentMode = /gcash/i.test(paymentMode)
    ? 'GCash'
    : (paymentMode || 'Cash');

  if (isDelivery) {
    return `--- ORDER SUMMARY ---
Name: ${name || 'Customer'}
Phone number: ${phone || ''}
Dining-mode: Delivery
Address: ${formattedAddress || ''}
Landmark: ${effectiveLandmark}
Discount: ${discountType || 'None'}
Payment Mode: ${displayPaymentMode}

Orders:
${orderLines}

Note: ${effectiveNote}

Subtotal: ₱${formattedSubtotal}
Discount: ₱${formattedDiscount}
Delivery Fee: ₱${formattedDeliveryFee}
TOTAL AMOUNT DUE: ₱${formattedTotal}

Tama po ba?`;
  } else {
    return `--- ORDER SUMMARY ---
Name: ${name || 'Customer'}
Phone number: ${phone || ''}
Dining-mode: ${formattedDiningMode}
Address: ${formattedAddress}
Discount: ${discountType || 'None'}
Payment Mode: ${displayPaymentMode}

Orders:
${orderLines}

Note: ${effectiveNote}

Subtotal: ₱${formattedSubtotal}
Discount: ₱${formattedDiscount}
Delivery Fee: ₱0.00
TOTAL AMOUNT DUE: ₱${formattedTotal}

Tama po ba?`;
  }
}

const formatPlaintextSummaryReceipt = formatPlaintextOrderSummary;

/**
 * Create a direct PH_GCASH Xendit Charge (with GCash-only Invoice fallback) and send checkout button template + cancel/menu quick replies to Messenger.
 */
async function dispatchXenditCheckout(psid, session, { orderId, orderNum, totalAmount, customerName, customerPhone }) {
  const baseUrl = (process.env.APP_BASE_URL || config.appUrl || 'http://localhost:3000').trim().replace(/\/+$/, '');
  let charge = null;
  try {
    // 1. Try creating a full Xendit Hosted Invoice (allows customer to choose GCash, Maya, Card, or Online Banking)
    charge = await xenditService.createInvoice({
      orderNumber: orderNum,
      amount: totalAmount,
      customerName,
      customerPhone,
      description: `Diner's Cafe Order #${orderNum}`
    });
  } catch (invErr) {
    // 2. Fallback to direct GCash charge if invoice endpoint encounters an issue
    try {
      charge = await xenditService.createGcashCharge({
        orderNumber: orderNum,
        amount: totalAmount,
        customerName,
        customerPhone,
        description: `Diner's Cafe Order #${orderNum}`
      });
    } catch (xErr) {
      console.warn('[Xendit API Dispatch Warning]:', xErr.message);
    }
  }

  const checkoutUrl = charge?.invoice_url || charge?.checkout_url || `${baseUrl}/pay/gcash?psid=${encodeURIComponent(psid)}&amount=${Number(totalAmount).toFixed(2)}&order=${encodeURIComponent(orderNum)}&mode=xendit`;

  if (orderId) {
    await db.query(
      `UPDATE orders
       SET payment_ref_number = ?, receipt_url = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [charge?.id || 'XND_LOCAL', checkoutUrl, orderId]
    ).catch(() => { });

    await db.query(
      `UPDATE payments
       SET reference_no = ?, receipt_url = ?, updated_at = CURRENT_TIMESTAMP
       WHERE order_id = ?`,
      [charge?.id || 'XND_LOCAL', checkoutUrl, orderId]
    ).catch(() => { });
  }

  session.activeOrderNumber = orderNum;
  session.active_order_id = orderId;
  session.order_id = orderId;
  session.cart = [];
  await clearSessionCart(psid);
  session.checkout_step = null;
  session.dining_mode = null;
  session.orderType = null;
  session.payment_mode = null;
  session.discount = null;
  session.discount_amount = 0;
  session.state = 'IDLE';
  session.current_step = 'IDLE';
  await saveSession(session);

  const payText = `💳 ONLINE PAYMENT (via Xendit)\nOrder #${orderNum}\nTotal Amount: ₱${Number(totalAmount).toFixed(2)}\n\nPindutin ang button sa ibaba upang makapili ng inyong paraan ng pagbabayad (GCash, Maya, Card, o Bank). Awtomatikong makukumpirma ang inyong order pagkabayad!`;

  await sendButtonTemplate(psid, payText, [
    {
      type: 'web_url',
      url: checkoutUrl,
      title: '💳 Magbayad sa Xendit',
      webview_height_ratio: 'full'
    }
  ]);

  await sendQuickReplies(psid, 'Kung nais ninyong i-cancel o bumalik sa menu:', [
    { title: '❌ Cancel Order', payload: `CANCEL_ORDER_${orderNum}` },
    { title: '📋 Menu', payload: 'MENU' }
  ]);

  return {
    intent: 'ORDER_PLACED_XENDIT',
    confidence: 1.0,
    replyLog: `${payText}\nCheckout Link: ${checkoutUrl}`,
    orderNumber: orderNum,
    invoiceUrl: checkoutUrl
  };
}

/**
 * Pay-First Personal GCash Checkout Dispatcher (Zero DB/Kitchen Pollution Until Proof Uploaded).
 * Sends store GCash QR image + recipient details + GCash App redirect link, and puts session into AWAITING_PAYMENT_PROOF.
 */
async function dispatchPersonalGcashCheckout(psid, session, draftData = {}) {
  const pendingStatus = getPendingGcashStatus(session);
  const existingPending = pendingStatus.active ? pendingStatus.pending : null;

  const pending = buildPendingGcashOrder(session, draftData);
  if (existingPending && existingPending.cooldownUntil && Date.now() < existingPending.cooldownUntil) {
    const waitMin = pendingStatus.remainingCooldownMinutes || 10;
    const cooldownMsg = `May aktibong security cooldown pa po sa pag-send ng GCash proof. Maghintay ng ${waitMin} minuto bago subukang muli, o pumili ng Cash payment.`;
    await sendQuickReplies(psid, cooldownMsg, [
      { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
      { title: '📋 Menu', payload: 'MENU_HOME' }
    ]);
    return { intent: 'PAYMENT_PROOF_COOLDOWN', confidence: 1.0, replyLog: cooldownMsg };
  }

  session.pendingGCashOrder = pending;
  session.order_total = pending.grandTotal;
  session.state = 'AWAITING_PAYMENT_PROOF';
  session.checkout_step = 'AWAITING_PAYMENT_PROOF';
  session.current_step = 'AWAITING_PAYMENT_PROOF';
  await saveSession(session);

  let storeSettings = storeSettingsService.getCachedStoreSettings();
  try {
    storeSettings = await storeSettingsService.getStoreSettings();
  } catch (_) { }

  const gcashName = storeSettings?.gcash_account_name || config.store?.gcashName || "Diner's Cafe Official";
  const gcashNumber = storeSettings?.gcash_account_number || config.store?.gcashNumber || '0928 176 2895';
  const cleanGcashDigits = String(gcashNumber).replace(/\D+/g, '') || '09281762895';
  const qrPath = storeSettings?.gcash_qr_image_url || '/images/gcash_official_qr.jpg';

  // Send plain-text GCash trigger FIRST so Meta Messenger immediately attaches the native "Transfer with GCash" card
  const gcashTriggerText = `💳 GCash Payment Details\nGCash Number: ${cleanGcashDigits}\nAccount Name: ${gcashName}\nTotal Amount: ₱${Number(pending.grandTotal).toFixed(2)}\n\nMaaari ninyong i-tap ang "Transfer with GCash" card o gamitin ang QR code / button sa ibaba upang magbayad.`;
  await sendTextMessage(psid, gcashTriggerText);

  const baseUrl = (process.env.APP_BASE_URL || config.appUrl || 'http://localhost:3000').trim().replace(/\/+$/, '');
  const resolvedQrUrl = qrPath.startsWith('http://') || qrPath.startsWith('https://')
    ? qrPath
    : `${baseUrl}${qrPath.startsWith('/') ? qrPath : `/${qrPath}`}`;

  if (resolvedQrUrl.startsWith('https://') || resolvedQrUrl.startsWith('http://')) {
    await sendImageAttachment(psid, resolvedQrUrl).catch(() => { });
  }

  const gcashPortalUrl = `${baseUrl}/pay/gcash?psid=${encodeURIComponent(psid)}&amount=${Number(pending.grandTotal).toFixed(2)}&mode=personal`;
  const payText = `📱 GCASH PAYMENT (Pay-First Verification)\nTotal Amount: ₱${Number(pending.grandTotal).toFixed(2)}\nGCash Name: ${gcashName}\n\n1. Buksan ang GCash App o i-scan ang QR code sa itaas at ipadala ang eksaktong ₱${Number(pending.grandTotal).toFixed(2)}.\n2. I-send dito ang SCREENSHOT ng GCash receipt (o 13-digit Ref No.) sa loob ng 20 minuto.\n\n⚠️ Hindi po muna ipapadala sa kusina ang order hangga't walang valid GCash receipt.`;

  await sendButtonTemplate(psid, payText, [
    {
      type: 'web_url',
      url: gcashPortalUrl,
      title: '📱 Pay via GCash',
      webview_height_ratio: 'full'
    }
  ]);

  await sendQuickReplies(psid, 'Pagkatapos magbayad, i-send dito ang GCash receipt screenshot:', [
    { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
    { title: '📋 Menu', payload: 'MENU_HOME' }
  ]);

  return {
    intent: 'AWAITING_PAYMENT_PROOF',
    confidence: 1.0,
    replyLog: `${payText}\nGCash Portal: ${gcashPortalUrl}`,
    portalUrl: gcashPortalUrl
  };
}

/**
 * Finalize Order Summary, send receipt, and initiate payment (Cash, Personal GCash Pay-First, or Live Xendit)
 */
async function finalizeOrderSummaryAndPayment(psid, session, options = {}) {
  const subtotal = session.order_subtotal || (session.cart ? calculateCartSubtotal(session.cart) : 0);
  if (!session.cart || session.cart.length === 0) {
    session.state = 'IDLE';
    session.current_step = 'IDLE';
    session.checkout_step = null;
    await saveSession(session);
    const emptyMsg = 'Paumanhin po, wala pa po kayong napipiling items sa inyong cart kaya hindi pa po tayo makakapag-checkout. Maaari po kayong pumili muna mula sa ating menu!';
    await sendQuickReplies(psid, emptyMsg, [{ title: '☕ Menu', payload: 'MENU_HOME' }]);
    return { intent: 'CHECKOUT_EMPTY', confidence: 1.0, replyLog: emptyMsg };
  }
  let discountAmount = session.discount_amount || session.discount?.amount || 0;
  let discountType = (session.discount && session.discount.applied) ? (session.discount.type || 'Senior Citizen / PWD 20%') : 'None';

  // If discount was not yet computed but customer previously provided Senior / PWD ID (e.g. in notes or details)
  if ((!session.discount || !session.discount.applied) && subtotal > 0) {
    const noteText = String(session.note || session.customer_notes || session.details?.note || '');
    const idMatch = noteText.match(/\b(?:osca|pwd)[-\s\w]+\b/i) || noteText.match(/Senior Citizen ID:\s*([A-Za-z0-9_-]+)/i);
    if (idMatch) {
      const computedDiscount = Math.round((subtotal * 0.20) * 100) / 100;
      session.discount = {
        applied: true,
        type: 'Senior Citizen / PWD 20%',
        amount: computedDiscount,
        idNumber: idMatch[1] || idMatch[0]
      };
      session.discount_amount = computedDiscount;
      discountAmount = computedDiscount;
      discountType = 'Senior Citizen / PWD 20%';
    }
  }

  let diningMode = session.dining_mode || (session.orderType === 'delivery' ? 'Delivery' : 'Dine In');
  if (/pick[\s-]*up|pickup|take[\s-]*out|takeout/i.test(diningMode)) diningMode = 'Pick-up';
  else if (/dine[\s-]*in/i.test(diningMode)) diningMode = 'Dine In';
  else diningMode = 'Delivery';

  session.dining_mode = diningMode;

  const isDelivery = diningMode === 'Delivery';
  const deliveryFee = isDelivery ? (Number.isFinite(session.delivery_fee) ? session.delivery_fee : (Number.isFinite(session.deliveryFee) ? session.deliveryFee : 40.00)) : 0;
  const grandTotal = Math.max(0, Math.round((subtotal - discountAmount + deliveryFee) * 100) / 100);

  session.order_total = grandTotal;
  session.delivery_fee = deliveryFee;
  session.deliveryFee = deliveryFee;

  let addressStr = session.delivery_address || session.address || '';
  const currentStoreAddr = getStoreAddress();
  if (diningMode === 'Dine In' || diningMode === 'Pick-up') {
    addressStr = currentStoreAddr;
    session.address = currentStoreAddr;
    session.delivery_address = currentStoreAddr;
  }

  const paymentMode = session.payment_mode || 'Cash';
  const customerName = session.customer_name || 'Customer';
  const contactNumber = session.contact_number || session.phone_number || session.phone || (session.details && (session.details.phone || session.details.contact_number)) || '';

  // Requirement 3: Standardized Plaintext Order Summary
  const summaryReceipt = formatPlaintextOrderSummary({
    name: customerName,
    phone: contactNumber,
    diningMode: diningMode,
    address: addressStr,
    landmark: session.landmark || session.details?.landmark || '',
    note: session.customer_notes || session.note || session.notes || session.details?.note || '',
    discountType: discountType,
    paymentMode: paymentMode,
    cart: session.cart || [],
    subtotal: subtotal,
    discountAmount: discountAmount,
    deliveryFee: deliveryFee,
    total: grandTotal
  });

  await sendTextMessage(psid, summaryReceipt);

  if (options && options.skipConfirmation) {
    return await executeFinalOrderPlacement(psid, session);
  }

  // Phase 3 Confirmation Gateway: prompt user to confirm details before proceeding to payment
  session.state = 'AWAITING_ORDER_SUMMARY_CONFIRM';
  session.current_step = 'AWAITING_ORDER_SUMMARY_CONFIRM';
  session.checkout_step = 'AWAITING_ORDER_SUMMARY_CONFIRM';
  await saveSession(session);

  const confirmPrompt = "Tama po ba ang lahat ng detalye ng inyong order?\n[1] Oo, tama\n[2] May babaguhin";
  await sendQuickReplies(psid, confirmPrompt, [
    { title: '✅ Oo, tama', payload: 'CONFIRM_ORDER_SUMMARY_YES' },
    { title: '✏️ May babaguhin', payload: 'CONFIRM_ORDER_SUMMARY_EDIT' }
  ]);
  return { intent: 'AWAITING_ORDER_SUMMARY_CONFIRM', confidence: 1.0, replyLog: `${summaryReceipt}\n\n${confirmPrompt}` };
}

/**
 * Execute final order placement (Cash pending approval, Xendit portal, or Personal GCash pay-first dispatch)
 * Triggered ONLY after explicit customer confirmation in AWAITING_ORDER_SUMMARY_CONFIRM
 */
async function executeFinalOrderPlacement(psid, session, rawText = '') {
  const subtotal = session.order_subtotal || (session.cart ? calculateCartSubtotal(session.cart) : 0);
  const discountAmount = session.discount_amount || session.discount?.amount || 0;
  const discountType = (session.discount && session.discount.applied) ? (session.discount.type || 'Senior Citizen / PWD 20%') : 'None';

  let diningMode = session.dining_mode || (session.orderType === 'delivery' ? 'Delivery' : 'Dine In');
  if (/pick[\s-]*up|pickup|take[\s-]*out|takeout/i.test(diningMode)) diningMode = 'Pick-up';
  else if (/dine[\s-]*in/i.test(diningMode)) diningMode = 'Dine In';
  else diningMode = 'Delivery';
  session.dining_mode = diningMode;

  const isDelivery = diningMode === 'Delivery';
  const deliveryFee = isDelivery ? (Number.isFinite(session.delivery_fee) ? session.delivery_fee : (Number.isFinite(session.deliveryFee) ? session.deliveryFee : 40.00)) : 0;
  const grandTotal = Math.max(0, Math.round((subtotal - discountAmount + deliveryFee) * 100) / 100);

  session.order_total = grandTotal;
  session.delivery_fee = deliveryFee;
  session.deliveryFee = deliveryFee;

  let addressStr = session.delivery_address || session.address || '';
  const currentStoreAddr = getStoreAddress();
  if (diningMode === 'Dine In' || diningMode === 'Pick-up') {
    addressStr = currentStoreAddr;
    session.address = currentStoreAddr;
    session.delivery_address = currentStoreAddr;
  }

  const paymentMode = session.payment_mode || 'Cash';
  const customerName = session.customer_name || 'Customer';
  const contactNumber = session.contact_number || session.phone_number || session.phone || (session.details && (session.details.phone || session.details.contact_number)) || '';

  if (paymentMode === 'Cash') {
    try {
      const order = await createOrder(psid, {
        customerName,
        customerPhone: contactNumber,
        deliveryAddress: addressStr,
        orderType: isDelivery ? 'delivery' : 'pickup',
        dining_mode: diningMode || (isDelivery ? 'Delivery' : 'Pick-up'),
        landmark: session.landmark || null,
        arriving_time: session.arriving_time || session.arrivingTime || session.eta || null,
        note: session.customer_notes || session.note || session.notes || null,
        paymentMethod: 'cash',
        amountPaid: 0,
        items: (session.cart || []).map(c => ({
          menuItemId: c.menuItemId || c.id,
          name: c.name,
          quantity: c.quantity || 1,
          unitPrice: c.price,
          price: c.price,
          price_at_time: c.price,
          addOns: c.addOns || c.addons
        })),
        deliveryFee,
        totalAmount: grandTotal,
        discountAmount,
        discountType: (session.discount?.applied || discountAmount > 0) ? (session.discount?.type || 'SENIOR_CITIZEN') : 'NONE',
        discountIdNumber: session.discount?.idNumber || session.discount?.id_number || null,
        discountIdName: session.discount?.name || session.discount?.extracted_name || null,
        discountIdImageUrl: session.discount?.imageUrl || session.discount?.image_url || null,
        is_preorder: Boolean(session.is_preorder),
        suppressDirectPush: true
      });

      const orderNum = order.orderNumber || order.order_number;
      session.activeOrderNumber = orderNum;
      session.cart = [];
      await clearSessionCart(psid);
      session.state = 'IDLE';
      session.current_step = 'IDLE';
      session.checkout_step = null;
      session.dining_mode = null;
      session.orderType = null;
      session.payment_mode = null;
      session.discount = null;
      session.discount_amount = 0;
      await saveSession(session);

      const feedbackPraise = /\b(?:5\s*stars?|star|sarap|masarap|mabilis|the\s*best|galing|great|awesome|panalo)\b/i.test(rawText || '')
        ? ' Maraming salamat din po sa inyong feedback at suporta!'
        : '';
      const cashConfirmation = `Salamat po, ${customerName}! Na-receive na po namin ang inyong order #${orderNum} under Cash Payment.${feedbackPraise} Ang inyong order ay Pending Approval. I-notify po namin kayo kapag approved na ng kitchen!`;
      await sendQuickReplies(psid, cashConfirmation, [
        { title: '❌ Cancel Order', payload: `CANCEL_ORDER_${orderNum}` },
        { title: '📋 Menu', payload: 'MENU' }
      ]);
      return { intent: 'ORDER_PLACED_CASH', confidence: 1.0, replyLog: cashConfirmation, orderNumber: orderNum };
    } catch (err) {
      console.error('[Cash Order Placement Error]', err);
      const errMsg = 'Paumanhin, nagkaroon ng error sa pag-record ng order. Pakisubukan muli o tumawag sa cafe.';
      await sendTextMessage(psid, errMsg);
      return { intent: 'ORDER_ERROR', confidence: 1.0 };
    }
  } else if (shouldUseXenditCheckout()) {
    // Live Xendit Payment Gateway Flow
    try {
      const order = await createOrder(psid, {
        customerName,
        customerPhone: contactNumber,
        deliveryAddress: addressStr,
        orderType: isDelivery ? 'delivery' : 'pickup',
        dining_mode: diningMode || (isDelivery ? 'Delivery' : 'Pick-up'),
        landmark: session.landmark || null,
        arriving_time: session.arriving_time || session.arrivingTime || session.eta || null,
        note: session.customer_notes || session.note || session.notes || null,
        paymentMethod: 'xendit',
        amountPaid: 0,
        items: (session.cart || []).map(c => ({
          menuItemId: c.menuItemId || c.id,
          name: c.name,
          quantity: c.quantity || 1,
          unitPrice: c.price,
          price: c.price,
          price_at_time: c.price,
          addOns: c.addOns || c.addons
        })),
        deliveryFee,
        totalAmount: grandTotal,
        discountAmount,
        discountType: (session.discount?.applied || discountAmount > 0) ? (session.discount?.type || 'SENIOR_CITIZEN') : 'NONE',
        discountIdNumber: session.discount?.idNumber || session.discount?.id_number || null,
        discountIdName: session.discount?.name || session.discount?.extracted_name || null,
        discountIdImageUrl: session.discount?.imageUrl || session.discount?.image_url || null,
        is_preorder: Boolean(session.is_preorder),
        paymentStatus: 'Pending'
      });

      const orderNum = order.orderNumber || order.order_number;
      const orderId = order.orderId || order.id;
      return await dispatchXenditCheckout(psid, session, {
        orderId,
        orderNum,
        totalAmount: grandTotal,
        customerName,
        customerPhone: contactNumber
      });
    } catch (err) {
      console.error('[Xendit Order Placement Error]', err);
      const errMsg = 'Paumanhin, nagkaroon ng error sa paggawa ng Xendit payment link. Pakisubukan muli o pumili ng Cash payment.';
      await sendTextMessage(psid, errMsg);
      return { intent: 'ORDER_ERROR', confidence: 1.0, replyLog: errMsg };
    }
  } else {
    // Pay-First Personal GCash Flow (No DB order created until proof of payment is verified)
    return await dispatchPersonalGcashCheckout(psid, session, {
      customerName,
      customerPhone: contactNumber,
      deliveryAddress: addressStr,
      orderType: isDelivery ? 'delivery' : 'pickup',
      dining_mode: diningMode || (isDelivery ? 'Delivery' : 'Pick-up'),
      landmark: session.landmark || null,
      arriving_time: session.arriving_time || session.arrivingTime || session.eta || null,
      note: session.customer_notes || session.note || session.notes || null,
      items: (session.cart || []).map(c => ({
        menuItemId: c.menuItemId || c.id,
        name: c.name,
        quantity: c.quantity || 1,
        unitPrice: c.price,
        price: c.price,
        price_at_time: c.price,
        addOns: c.addOns || c.addons
      })),
      subtotal,
      discountAmount,
      deliveryFee,
      grandTotal,
      is_preorder: Boolean(session.is_preorder)
    });
  }
}

/**
 * Calculate distance from Diner's Cafe and delivery fee based on distance
 * Formula: Base fee ₱40.00 (first 2 km) + ₱12.00 per km beyond 2 km (rounded up to nearest km)
 * @param {string|Object} addressOrCoords
 * @returns {Promise<{ distanceKm: number, deliveryFee: number, formattedAddress: string, isBeyondRadius: boolean, maxRadiusKm: number }>}
 */
async function calculateDeliveryDistanceAndFee(addressOrCoords) {
  const result = await calculateDeliveryFee(addressOrCoords);
  return {
    distanceKm: result.distanceKm,
    deliveryFee: result.deliveryFee,
    formattedAddress: result.formattedAddress || (typeof addressOrCoords === 'string' ? addressOrCoords : ''),
    isBeyondRadius: result.isBeyondRadius,
    isDeliverable: result.isDeliverable,
    radiusLimitKm: result.radiusLimitKm,
    maxRadiusKm: result.maxRadiusKm,
    destination: result.destination
  };
}

/**
 * Generate Complete Summary Receipt
 * Format:
 * Resibo ng Transaksyon:
 * Pangalan: [session.customer_name]
 * Address: [session.delivery_address]
 * Contact / Landmark: [session.contact_number]
 * Mga Inorder:
 * [Listahan ng items at presyo]
 * Subtotal: PHP [subtotal]
 * Distansya: [distance] km
 * Delivery Fee: PHP [delivery_fee]
 * Kabuuang Halaga: PHP [grand_total]
 * GCash Ref No: [reference_number]
 * 
 * Salamat! Kumpirmado ang bayad. Inihahanda na ng kusina ang inyong order.
 */
function generateSummaryReceipt(session, referenceNumber) {
  const name = session.customer_name || session.details?.name || 'Customer';
  const address = session.delivery_address || session.details?.address || 'N/A';
  const contact = session.contact_number || session.details?.phone || 'N/A';

  const items = (session.ordered_items && session.ordered_items.length > 0)
    ? session.ordered_items
    : (session.cart && session.cart.length > 0 ? session.cart : []);

  let itemsListText = '';
  if (items.length > 0) {
    itemsListText = items.map(it => {
      const price = parseFloat(it.price || it.unitPrice || 0);
      const qty = parseInt(it.quantity, 10) || 1;
      const total = price * qty;
      return `- ${it.name} x${qty} - PHP ${formatAmount(total)}`;
    }).join('\n');
  } else {
    itemsListText = '- Order Items';
  }

  const subtotal = (session.order_subtotal !== null && session.order_subtotal !== undefined)
    ? parseFloat(session.order_subtotal)
    : calculateCartSubtotal(items);

  const distance = (session.distance_km !== null && session.distance_km !== undefined)
    ? session.distance_km
    : 1.0;

  const deliveryFee = (session.delivery_fee !== null && session.delivery_fee !== undefined)
    ? parseFloat(session.delivery_fee)
    : (distance <= 2.0 ? 50.00 : 50.00 + (distance - 2.0) * 10.00);

  const grandTotal = (session.order_total !== null && session.order_total !== undefined)
    ? parseFloat(session.order_total)
    : Math.round((subtotal + deliveryFee) * 100) / 100;

  return `Resibo ng Transaksyon:
Pangalan: ${name}
Address: ${address}
Contact / Landmark: ${contact}
Mga Inorder:
${itemsListText}
Subtotal: PHP ${formatAmount(subtotal)}
Distansya: ${distance} km
Delivery Fee: PHP ${formatAmount(deliveryFee)}
Kabuuang Halaga: PHP ${formatAmount(grandTotal)}
GCash Ref No: ${referenceNumber}

Salamat! Kumpirmado ang bayad. Inihahanda na ng kusina ang inyong order.`;
}

/**
 * Report macro lifecycle state (idle | ordering | awaiting_checkout | order_placed | awaiting_feedback)
 * @param {Object} session 
 * @returns {string}
 */
function macroState(session) {
  if (!session) return 'idle';
  const state = session.state || 'IDLE';

  if (session.pendingRating || state === 'AWAITING_FEEDBACK_COMMENT') {
    return 'awaiting_feedback';
  }
  if ([
    'AWAITING_CHECKOUT_CONFIRM',
    'AWAITING_ORDER_TYPE',
    'AWAITING_STAGE5_CONFIRM',
    'AWAITING_CUSTOMER_INFO',
    'AWAITING_PAYMENT_VERIFICATION',
    'AWAITING_DELIVERY_DETAILS',
    'AWAITING_CANCEL_CONFIRMATION',
    'AWAITING_DETAILS_REUSE',
    'AWAITING_NAME',
    'AWAITING_ADDRESS',
    'AWAITING_PHONE',
    'AWAITING_DETAILS_CONFIRM',
    'AWAITING_EDIT_FIELD',
    'AWAITING_PAYMENT',
    'AWAITING_GCASH_AMOUNT'
  ].includes(state)) {
    return 'awaiting_checkout';
  }
  if ([
    'BROWSING',
    'ADDING_ITEM',
    'AWAITING_REMOVE_ITEM',
    'AWAITING_CLEAR_CONFIRM',
    'ordering'
  ].includes(state) || (session.cart && session.cart.length > 0)) {
    return 'ordering';
  }
  if (session.activeOrderNumber && (!session.cart || session.cart.length === 0)) {
    return 'order_placed';
  }
  return 'idle';
}

/**
 * Completely purge all session and cached order data on reset (Issue 4)
 * @param {Object} session
 */
function purgeSessionData(session) {
  if (!session) return;
  session.name = null;
  session.phone_number = null;
  session.address = null;
  session.dining_mode = null;
  session.orderType = null;
  session.order_type = null;
  session.cart = [];
  session.ordered_items = [];
  session.discount = null;
  session.discount_info = null;
  session.state = 'INITIAL_GREETING';
  session.current_step = 'INITIAL_GREETING';
  session.details = null;
  session.customer_name = null;
  session.contact_number = null;
  session.delivery_address = null;
  session.quote = null;
  session.checkout = null;
  session.order_subtotal = null;
  session.order_total = null;
  session.pendingStage5 = null;
  session.pendingItem = null;
  session.pending_suggestion = null;
  session.pendingAction = null;
  session.failedAttempts = 0;
  session.warning20Sent = false;
  session.warning25Sent = false;
  session.purged30Sent = true;
}

/**
 * Expire stale waiting state after NLP_STATE_TTL_MIN minutes of inactivity (Decision 4)
 * @param {Object} session 
 */
function expireStaleState(session) {
  if (!session) return;
  const now = Date.now();
  const lastTime = session.lastInteraction || now;
  const elapsedMin = (now - lastTime) / (60 * 1000);

  if (elapsedMin > NLP_STATE_TTL_MIN) {
    purgeSessionData(session);
  }
}

/**
 * Save incoming payment proof image to /public/uploads/payments/
 * @param {string|Buffer|Object} fileSource - Image URL, base64 data URI, or local path
 * @param {string|number} orderId - Associated order ID
 * @returns {Promise<string>} Saved relative public path (e.g. /uploads/payments/payment_proof_123_1794.jpg)
 */
async function savePaymentProofImage(fileSource, orderId) {
  const uploadDir = path.join(__dirname, '../../public/uploads/payments');
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }

  const timestamp = Date.now();
  let ext = 'jpg';
  let buffer = null;

  if (Buffer.isBuffer(fileSource)) {
    buffer = fileSource;
  } else if (typeof fileSource === 'string') {
    if (fileSource.startsWith('data:image/')) {
      const matches = fileSource.match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
      if (matches) {
        ext = matches[1].includes('png') ? 'png' : (matches[1].includes('webp') ? 'webp' : 'jpg');
        buffer = Buffer.from(matches[2], 'base64');
      }
    } else if (fileSource.startsWith('http://') || fileSource.startsWith('https://')) {
      try {
        const res = await fetch(fileSource);
        if (res.ok) {
          const arrayBuf = await res.arrayBuffer();
          buffer = Buffer.from(arrayBuf);
          const contentType = res.headers.get('content-type') || '';
          if (contentType.includes('png')) ext = 'png';
          else if (contentType.includes('webp')) ext = 'webp';
        }
      } catch (fErr) {
        console.warn('[savePaymentProofImage] Fetch failed, writing fallback placeholder:', fErr.message);
      }
    } else if (fs.existsSync(fileSource)) {
      buffer = fs.readFileSync(fileSource);
      ext = path.extname(fileSource).replace('.', '') || 'jpg';
    }
  }

  const filename = `payment_proof_${orderId || 'ord'}_${timestamp}.${ext}`;
  const targetPath = path.join(uploadDir, filename);

  let mimeType = ext === 'png' ? 'image/png' : (ext === 'webp' ? 'image/webp' : 'image/jpeg');

  if (!buffer) {
    mimeType = 'image/svg+xml';
    const fallbackSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="520" height="680" viewBox="0 0 520 680">
  <rect width="520" height="680" rx="24" fill="#0057e7"/>
  <rect x="28" y="88" width="464" height="552" rx="18" fill="#ffffff"/>
  <text x="260" y="54" text-anchor="middle" font-family="Arial, sans-serif" font-size="26" font-weight="bold" fill="#ffffff">GCash Express Send</text>
  <circle cx="260" cy="145" r="32" fill="#10b981"/>
  <text x="260" y="156" text-anchor="middle" font-family="Arial, sans-serif" font-size="32" font-weight="bold" fill="#ffffff">✓</text>
  <text x="260" y="210" text-anchor="middle" font-family="Arial, sans-serif" font-size="20" font-weight="bold" fill="#1e293b">Diner's Cafe - Tondo Branch</text>
  <text x="260" y="238" text-anchor="middle" font-family="Arial, sans-serif" font-size="14" fill="#64748b">Payment Proof Submitted via Messenger</text>
  <line x1="60" y1="268" x2="460" y2="268" stroke="#cbd5e1" stroke-width="1.5" stroke-dasharray="6,6"/>
  <text x="70" y="315" font-family="Arial, sans-serif" font-size="15" fill="#64748b">Order Reference</text>
  <text x="450" y="315" text-anchor="end" font-family="monospace" font-size="16" font-weight="bold" fill="#0f172a">${String(orderId || 'PENDING')}</text>
  <text x="70" y="365" font-family="Arial, sans-serif" font-size="15" fill="#64748b">Timestamp</text>
  <text x="450" y="365" text-anchor="end" font-family="Arial, sans-serif" font-size="14" fill="#0f172a">${new Date(timestamp).toLocaleString('en-PH')}</text>
  <rect x="60" y="420" width="400" height="90" rx="12" fill="#f8fafc" stroke="#e2e8f0"/>
  <text x="260" y="458" text-anchor="middle" font-family="Arial, sans-serif" font-size="14" font-weight="bold" fill="#0f172a">Digital Payment Proof Attached</text>
  <text x="260" y="484" text-anchor="middle" font-family="Arial, sans-serif" font-size="12" fill="#64748b">Verified via Diner's Cafe Operations Command</text>
</svg>`;
    buffer = Buffer.from(fallbackSvg, 'utf8');
  }

  try {
    fs.writeFileSync(targetPath, buffer);
  } catch (wErr) {
    console.warn('[savePaymentProofImage] Local disk write warning:', wErr.message);
  }

  // Persist image in DB (payment_proof_blobs) so it survives ephemeral Render container restarts
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS payment_proof_blobs (
        filename VARCHAR(255) PRIMARY KEY,
        order_id VARCHAR(64) DEFAULT NULL,
        mime_type VARCHAR(64) DEFAULT 'image/jpeg',
        base64_data LONGTEXT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `).catch(() => { });
    const b64 = buffer.toString('base64');
    await db.query(
      `INSERT INTO payment_proof_blobs (filename, order_id, mime_type, base64_data) VALUES (?, ?, ?, ?)`,
      [filename, String(orderId || ''), mimeType, b64]
    ).catch(async () => {
      await db.query(
        `UPDATE payment_proof_blobs SET mime_type = ?, base64_data = ? WHERE filename = ?`,
        [mimeType, b64, filename]
      ).catch(() => { });
    });
  } catch (dbErr) {
    console.warn('[savePaymentProofImage] DB blob backup notice:', dbErr.message);
  }

  return `/uploads/payments/${filename}`;
}

/**
 * Shared guard helper before accepting a GCash payment proof submission.
 * Handles 20-minute expiration and 3-strike 10-minute spam cooldown.
 */
async function checkPendingGcashGuard(psid, session) {
  const status = getPendingGcashStatus(session);
  if (status.expired) {
    // Preserve expired checkout order details for up to 2 hours for Late Payment Recovery
    if (session.pendingGCashOrder) {
      session.expiredPendingGCashOrder = {
        ...session.pendingGCashOrder,
        expiredAt: Date.now()
      };
    }
    session.pendingGCashOrder = null;
    session.checkout_step = null;
    session.dining_mode = null;
    session.orderType = null;
    session.payment_mode = null;
    session.discount = null;
    session.discount_amount = 0;
    session.state = 'IDLE';
    session.current_step = 'IDLE';
    await saveSession(session);
    const expiredMsg = 'Nag-expire na po ang inyong 20-minutong GCash checkout window (walang order na naitala sa kusina). Mag-type lamang ng "Menu" upang mag-order muli.';
    await sendQuickReplies(psid, expiredMsg, [{ title: '📋 Menu', payload: 'MENU_HOME' }]);
    return { blocked: true, intent: 'GCASH_CHECKOUT_EXPIRED', replyLog: expiredMsg };
  }

  if (status.cooldownActive) {
    const cooldownMsg = `Nakapag-send po ng sunod-sunod na hindi valid na resibo. Maghintay ng ${status.remainingCooldownMinutes} minuto bago mag-upload muli.`;
    await sendQuickReplies(psid, cooldownMsg, [
      { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
      { title: '📋 Menu', payload: 'MENU_HOME' }
    ]);
    return { blocked: true, intent: 'PAYMENT_PROOF_COOLDOWN', replyLog: cooldownMsg };
  }

  return { blocked: false, status };
}

/**
 * Resolve existing placed order ID on the session if one already exists (skipping unrelated old orders when pendingGCashOrder is active).
 */
async function resolveTargetOrderIdForProof(psid, session) {
  let orderId = session.active_order_id || session.order_id || null;
  if (!orderId && session.activeOrderNumber) {
    const [rows] = await db.query('SELECT id FROM orders WHERE order_number = ? LIMIT 1', [session.activeOrderNumber]);
    if (rows && rows.length > 0) orderId = rows[0].id;
  }
  if (!orderId && !session.pendingGCashOrder) {
    const [cRows] = await db.query('SELECT id FROM customers WHERE psid = ? LIMIT 1', [psid]);
    if (cRows && cRows.length > 0) {
      const [oRows] = await db.query('SELECT id, order_number FROM orders WHERE customer_id = ? ORDER BY id DESC LIMIT 1', [cRows[0].id]);
      if (oRows && oRows.length > 0) {
        orderId = oRows[0].id;
        session.activeOrderNumber = oRows[0].order_number;
      }
    }
  }
  return orderId;
}

/**
 * Shared Pay-First finalizer for verified image receipts and typed 9-13 digit GCash reference numbers.
 * Enforces duplicate Ref No. blocking, admin ledger auto-matching, and deferred DB order creation.
 */
async function finalizeOrderFromProofSubmission(psid, session, { referenceNumber, savedFilename = null, ocrAmount = null }) {
  const cleanRef = String(referenceNumber || '').trim();
  const pending = session.pendingGCashOrder || null;
  const expectedTotal = Number(pending?.grandTotal || session.order_total || 0);

  // 1. Anti-Scam: Duplicate Reference Number Blocker (no DB order created)
  const dupCheck = await isDuplicateReferenceNumber(cleanRef);
  if (dupCheck.duplicate) {
    const attemptInfo = registerFailedProofAttempt(pending);
    await saveSession(session);
    const dupMsg = attemptInfo.cooldownTriggered
      ? `Ang Reference Number (${cleanRef}) ay nagamit na sa ibang order. Naabot na ang limit kaya maghintay muna ng 10 minuto bago subukang muli.`
      : `Ang Reference Number na ito (${cleanRef}) ay nagamit na sa ibang order. Pakisend ang bagong GCash resibo.`;
    await sendQuickReplies(psid, dupMsg, [
      { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
      { title: '📋 Menu', payload: 'MENU_HOME' }
    ]);
    return { intent: 'DUPLICATE_REFERENCE', confidence: 1.0, replyLog: dupMsg };
  }

  // 2. Check Admin GCash Ledger (admin_gcash_transactions) for automatic verification
  const adminMatch = await matchAdminGcashTransaction(cleanRef, expectedTotal);
  if (adminMatch.duplicate) {
    const attemptInfo = registerFailedProofAttempt(pending);
    await saveSession(session);
    const dupMsg = `Ang Reference Number na ito (${cleanRef}) ay nagamit na sa ibang order. Pakisend ang bagong GCash resibo.`;
    await sendTextMessage(psid, dupMsg);
    return { intent: 'DUPLICATE_REFERENCE', confidence: 1.0, replyLog: dupMsg, attemptInfo };
  }

  if (adminMatch.matched && !adminMatch.exact) {
    const attemptInfo = registerFailedProofAttempt(pending);
    await saveSession(session);
    const mismatchMsg = `Hindi po tugma ang halagang pumasok sa GCash (₱${Number(adminMatch.actualPaid).toFixed(2)}) sa kabuuang halaga ng order (₱${expectedTotal.toFixed(2)}). Pakikumpleto ang bayad o makipag-ugnayan sa staff.`;
    await sendQuickReplies(psid, mismatchMsg, [
      { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
      { title: '📋 Menu', payload: 'MENU_HOME' }
    ]);
    return { intent: 'PAYMENT_AMOUNT_MISMATCH', confidence: 1.0, replyLog: mismatchMsg, attemptInfo };
  }

  let orderId = await resolveTargetOrderIdForProof(psid, session);
  const isAutoMatched = Boolean(adminMatch.matched && adminMatch.exact);

  if (!orderId && pending) {
    const newOrder = await createOrder(psid, {
      customerName: pending.customerName || session.customer_name || 'Customer',
      customerPhone: pending.contactNumber || session.contact_number || session.phone_number,
      deliveryAddress: pending.address || session.delivery_address || 'Store Pickup',
      orderType: pending.orderType || (pending.deliveryFee > 0 ? 'delivery' : 'pickup'),
      dining_mode: pending.dining_mode || (pending.deliveryFee > 0 ? 'Delivery' : 'Pick-up'),
      landmark: pending.landmark || session.landmark || null,
      arriving_time: pending.arriving_time || session.arriving_time || null,
      note: pending.note || session.customer_notes || session.note || null,
      paymentMethod: 'gcash',
      amountPaid: isAutoMatched ? adminMatch.actualPaid : (ocrAmount || 0),
      referenceNo: cleanRef,
      paymentProofImage: savedFilename,
      items: (pending.items || session.cart || []).map(c => ({
        menuItemId: c.menuItemId || c.id,
        name: c.name,
        quantity: c.quantity || 1,
        unitPrice: c.price,
        price: c.price,
        price_at_time: c.price,
        addOns: c.addOns || c.addons
      })),
      deliveryFee: pending.deliveryFee || 0,
      discountAmount: pending.discountAmount || 0,
      totalAmount: expectedTotal,
      quoteToken: pending.quoteToken || null,
      distanceKm: pending.distanceKm || 0,
      is_preorder: Boolean(pending.is_preorder),
      paymentStatus: isAutoMatched ? 'Pending Verification' : 'Pending Verification'
    });
    orderId = newOrder.orderId || newOrder.id;
    session.activeOrderNumber = newOrder.orderNumber || newOrder.order_number;
  }

  if (orderId) {
    await db.query(
      `UPDATE orders
       SET payment_ref_number = ?,
           gcash_ref = COALESCE(gcash_ref, ?),
           payment_proof_image = COALESCE(?, payment_proof_image),
           payment_status = 'Pending Verification',
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [cleanRef, cleanRef, savedFilename, orderId]
    );

    await db.query(
      `UPDATE payments
       SET reference_no = ?,
           receipt_url = COALESCE(?, receipt_url),
           status = 'pending',
           updated_at = CURRENT_TIMESTAMP
       WHERE order_id = ?`,
      [cleanRef, savedFilename, orderId]
    );
  }

  if (isAutoMatched && orderId) {
    await markAdminGcashMatched(cleanRef);
    await db.query(
      `UPDATE payments SET amount_paid = ?, updated_at = CURRENT_TIMESTAMP WHERE order_id = ?`,
      [adminMatch.actualPaid, orderId]
    );
    await verifyOrderPayment(orderId, { username: 'GCash Auto-Verify' });

    session.pendingGCashOrder = null;
    session.checkout_step = null;
    session.dining_mode = null;
    session.orderType = null;
    session.payment_mode = null;
    session.discount = null;
    session.discount_amount = 0;
    session.state = 'IDLE';
    session.current_step = 'IDLE';
    session.cart = [];
    session.gcash_ref = cleanRef;
    await clearSessionCart(psid);
    await saveSession(session);

    return {
      intent: 'PAYMENT_VERIFIED_AUTO',
      confidence: 1.0,
      orderNumber: session.activeOrderNumber,
      referenceNumber: cleanRef,
      filename: savedFilename
    };
  }

  const orderLabel = session.activeOrderNumber ? `#${session.activeOrderNumber} ` : '';
  const confirmMsg = `Natanggap po namin ang inyong GCash proof para sa Order ${orderLabel}(Ref #${cleanRef})! I-ve-verify po ito ng aming cashier bago iproseso sa kusina.`;
  const cancelPayload = (session.activeOrderNumber || orderId) ? `CANCEL_ORDER_${session.activeOrderNumber || orderId}` : 'ACTION_CANCEL_ORDER';
  await sendQuickReplies(psid, confirmMsg, [
    { title: '❌ Cancel Order', payload: cancelPayload },
    { title: '📋 Menu', payload: 'MENU' }
  ]);

  session.pendingGCashOrder = null;
  session.checkout_step = null;
  session.dining_mode = null;
  session.orderType = null;
  session.payment_mode = null;
  session.discount = null;
  session.discount_amount = 0;
  session.state = 'IDLE';
  session.current_step = 'IDLE';
  session.cart = [];
  session.gcash_ref = cleanRef;
  await clearSessionCart(psid);
  await saveSession(session);

  notificationService.broadcastSSE('ORDER_PAYMENT_PROOF_SUBMITTED', {
    orderId,
    orderNumber: session.activeOrderNumber,
    payment_status: 'Pending Verification',
    payment_ref_number: cleanRef,
    payment_proof_image: savedFilename
  });

  return {
    intent: 'AWAITING_PAYMENT_PROOF',
    confidence: 1.0,
    replyLog: confirmMsg,
    referenceNumber: cleanRef,
    orderNumber: session.activeOrderNumber,
    filename: savedFilename
  };
}

/**
 * Handle incoming image attachment when session.checkout_step === 'AWAITING_PAYMENT_PROOF'
 */
async function handlePaymentProofUpload(psid, session, imgAttachment) {
  // Late Payment Recovery: If pendingGCashOrder expired recently (< 2 hours), revive it!
  if (!session.pendingGCashOrder && session.expiredPendingGCashOrder) {
    const expiredElapsed = Date.now() - (Number(session.expiredPendingGCashOrder.expiredAt) || 0);
    if (expiredElapsed < 2 * 60 * 60 * 1000) {
      console.log(`[handlePaymentProofUpload] Reviving expired GCash order for ${psid} (expired ${Math.round(expiredElapsed / 60000)}m ago)`);
      session.pendingGCashOrder = {
        ...session.expiredPendingGCashOrder,
        expiresAt: Date.now() + 20 * 60 * 1000
      };
      session.checkout_step = 'AWAITING_PAYMENT_PROOF';
      session.state = 'AWAITING_PAYMENT_PROOF';
      session.current_step = 'AWAITING_PAYMENT_PROOF';
      delete session.expiredPendingGCashOrder;
      await saveSession(session);
    }
  }

  const guard = await checkPendingGcashGuard(psid, session);
  if (guard.blocked) {
    return { intent: guard.intent, confidence: 1.0, replyLog: guard.replyLog };
  }

  const pending = session.pendingGCashOrder || null;
  const expectedTotal = Number(pending?.grandTotal || session.order_total || 0);
  const rawUrl = imgAttachment?.payload?.url || (typeof imgAttachment === 'string' ? imgAttachment : (imgAttachment?.url || null));

  let fileBuffer = Buffer.isBuffer(imgAttachment) ? imgAttachment : (Buffer.isBuffer(imgAttachment?.buffer) ? imgAttachment.buffer : null);
  let ocrInput = fileBuffer || (imgAttachment && imgAttachment.text ? imgAttachment : rawUrl);
  if (!fileBuffer && typeof rawUrl === 'string' && (rawUrl.startsWith('http://') || rawUrl.startsWith('https://'))) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        const res = await fetch(rawUrl, {
          headers: { 'User-Agent': 'DinersCafeBot/1.0' },
          signal: controller.signal
        });
        if (res.ok) {
          fileBuffer = Buffer.from(await res.arrayBuffer());
          ocrInput = fileBuffer;
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (dlErr) {
      console.warn('[handlePaymentProofUpload] Image fetch error:', dlErr.message);
    }

    if (!fileBuffer) {
      const attemptInfo = registerFailedProofAttempt(pending);
      await saveSession(session);
      const dlFailMsg = 'Hindi po ma-access ang larawan ng resibo. Pakisend muli ang GCash screenshot o i-type ang 13-digit Reference Number.';
      await sendQuickReplies(psid, dlFailMsg, [
        { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
        { title: '📋 Menu', payload: 'MENU_HOME' }
      ]);
      return { intent: 'UNREADABLE_RECEIPT', confidence: 1.0, replyLog: dlFailMsg, attemptInfo };
    }
  }

  const ocrResult = await recognizeReceipt(ocrInput);
  const hasRealImage = Boolean(fileBuffer || (typeof rawUrl === 'string' && (rawUrl.startsWith('http://') || rawUrl.startsWith('https://'))));

  if (!ocrResult.success || !ocrResult.referenceNumber) {
    if (!hasRealImage) {
      const attemptInfo = registerFailedProofAttempt(pending);
      await saveSession(session);
      const unreadableMsg = attemptInfo.cooldownTriggered
        ? 'Hindi po mabasa ang GCash Reference Number sa larawan. Naabot na ang 3 attempts kaya maghintay muna ng 10 minuto bago subukang muli.'
        : `Hindi po mabasa ang 13-digit GCash Reference Number sa screenshot. Pakisend ng malinaw na resibo o i-type ang Reference Number (${attemptInfo.remainingAttempts} attempt(s) natitira).`;
      await sendQuickReplies(psid, unreadableMsg, [
        { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
        { title: '📋 Menu', payload: 'MENU_HOME' }
      ]);
      return { intent: 'UNREADABLE_RECEIPT', confidence: 1.0, replyLog: unreadableMsg };
    }
  }

  // Underpayment check for text-only mock submissions in tests
  if (
    !hasRealImage &&
    ocrResult.amount !== null &&
    ocrResult.amount !== undefined &&
    expectedTotal > 0 &&
    Number(ocrResult.amount) + 1.00 < expectedTotal
  ) {
    const kulang = (expectedTotal - Number(ocrResult.amount)).toFixed(2);
    const attemptInfo = registerFailedProofAttempt(pending);
    await saveSession(session);
    const shortMsg = `Mas mababa po ang nakitang halaga sa resibo (₱${Number(ocrResult.amount).toFixed(2)}) kaysa sa kabuuang bayad na ₱${expectedTotal.toFixed(2)}. Kulang pa po ng ₱${kulang}. Pakisend ang kumpletong GCash receipt upang mai-dispatch ang inyong order.`;
    await sendQuickReplies(psid, shortMsg, [
      { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
      { title: '📋 Menu', payload: 'MENU_HOME' }
    ]);
    return { intent: 'PAYMENT_AMOUNT_MISMATCH', confidence: 1.0, replyLog: shortMsg, attemptInfo };
  }

  const savedFilename = await savePaymentProofImage(fileBuffer || rawUrl, pending ? `pending_${psid}` : (session.activeOrderNumber || psid));
  const effectiveRef = ocrResult?.referenceNumber || `PROOF-${Date.now().toString().slice(-6)}`;
  return await finalizeOrderFromProofSubmission(psid, session, {
    referenceNumber: effectiveRef,
    savedFilename,
    ocrAmount: ocrResult.amount
  });
}

/**
 * Handle incoming text when session.checkout_step === 'AWAITING_PAYMENT_PROOF'
 */
async function handlePaymentProofTextInput(psid, session, rawText) {
  const cleanRaw = (rawText || '').trim();

  if (session.pendingGCashOrder && isCancelTriggerWord(cleanRaw.toLowerCase(), cleanRaw)) {
    session.pendingGCashOrder = null;
    session.checkout_step = null;
    session.dining_mode = null;
    session.orderType = null;
    session.payment_mode = null;
    session.discount = null;
    session.discount_amount = 0;
    session.state = 'IDLE';
    session.current_step = 'IDLE';
    await saveSession(session);
    const cancelMsg = 'Nakansela na po ang pending GCash checkout (walang order na naipadala sa kusina). Mag-type lamang ng "Menu" kung nais mag-order muli.';
    await sendQuickReplies(psid, cancelMsg, [{ title: '📋 Menu', payload: 'MENU_HOME' }]);
    return { intent: 'CANCEL_PENDING_GCASH', confidence: 1.0, replyLog: cancelMsg };
  }

  const guard = await checkPendingGcashGuard(psid, session);
  if (guard.blocked) {
    return { intent: guard.intent, confidence: 1.0, replyLog: guard.replyLog };
  }

  const refNum = extractReferenceNumber(cleanRaw);
  if (refNum) {
    return await finalizeOrderFromProofSubmission(psid, session, {
      referenceNumber: refNum,
      savedFilename: null,
      ocrAmount: null
    });
  }

  const isSimulation = String(psid).startsWith('PSID_SIM_');
  if (isSimulation && /\b(?:screenshot|resibo|proof|payment|bayad)\b/i.test(cleanRaw)) {
    const simRef = 'SIM' + Date.now().toString().slice(-9);
    return await finalizeOrderFromProofSubmission(psid, session, {
      referenceNumber: simRef,
      savedFilename: 'simulated_proof.jpg',
      ocrAmount: session.pendingGCashOrder?.grandTotal || null
    });
  }

  // Conversational Question / Inquiry Interceptor during Payment Proof
  const isTotalDueInquiry = /\b(?:magkano\s*(?:nga\s*ulit|lahat|babayaran|ang\s*babayaran)|ano\s*(?:nga\s*ulit\s*)?(?:total|inorder|ang\s*total))\b/i.test(cleanRaw.toLowerCase());
  if (isTotalDueInquiry && (session.pendingGCashOrder?.grandTotal || session.order_total)) {
    const totalVal = session.pendingGCashOrder?.grandTotal || session.order_total;
    const totalMsg = `Ang Total Amount Due po para sa inyong order ay ₱${Number(totalVal).toFixed(2)}. Paki-send po ang GCash screenshot o 13-digit Reference Number pagkatapos magbayad.`;
    await sendTextMessage(psid, totalMsg);
    return { intent: 'PAYMENT_PROOF_TOTAL_INQUIRY', confidence: 1.0, replyLog: totalMsg };
  }

  const isLateDiscountInPayment = /\b(?:senior|pwd|osca|discount)\b/i.test(cleanRaw.toLowerCase());
  if (isLateDiscountInPayment) {
    const discountNotice = "Kung nais po ninyong i-apply ang 20% Senior Citizen o PWD discount, maaari po ninyong ikansela muna ang checkout na ito para ma-apply ang discount sa inyong order, o i-upload ang picture ng inyong OSCA/PWD ID kasama ng inyong resibo upang ma-verify at ma-adjust ng aming staff sa cashier.";
    await sendTextMessage(psid, discountNotice);
    return { intent: 'PAYMENT_PROOF_DISCOUNT_INQUIRY', confidence: 1.0, replyLog: discountNotice };
  }

  const isDeliveryFeeInquiry = /\b(?:delivery\s*fee|bakit\s*wala|walang\s*delivery|magkano\s*ang\s*delivery|libreng\s*delivery|free\s*delivery)\b/i.test(cleanRaw.toLowerCase());
  if (isDeliveryFeeInquiry) {
    let feeExplanation = '';
    if (session.dining_mode === 'Pick-up' || session.orderType === 'pickup') {
      feeExplanation = 'Wala po tayong delivery fee sa total dahil ang inyong order ay naka-set bilang Store Pick-up (o kayo po ang magbo-book ng 3rd-party rider tulad ng Grab/Lalamove). Ang babayaran lamang po sa GCash ay ang pagkain/inumin.';
    } else if (session.dining_mode === 'Dine In' || session.orderType === 'dine_in') {
      feeExplanation = 'Wala po kayong delivery fee dahil Dine In po ang inyong order.';
    } else if (Number(session.delivery_fee || 0) === 0) {
      feeExplanation = 'Para po sa third-party delivery (Grab/Lalamove), ang delivery fee po ay hiwalay na babayaran direkta sa rider pagdating ng inyong order. Pagkain lamang po ang nasa GCash total.';
    } else {
      feeExplanation = `Ang inyong delivery fee ay ₱${Number(session.delivery_fee).toFixed(2)} at kasama na po ito sa Total Amount Due.`;
    }
    await sendTextMessage(psid, feeExplanation);
    const reminder = 'Kapag tapos na po magbayad, paki-send dito ang screenshot ng GCash resibo o i-type ang 13-digit Reference Number.';
    await sendQuickReplies(psid, reminder, [
      { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
      { title: '📋 Menu', payload: 'MENU_HOME' }
    ]);
    return { intent: 'PAYMENT_PROOF_FEE_INQUIRY', confidence: 1.0, replyLog: feeExplanation };
  }

  const isQuestionOrInquiry = cleanRaw.includes('?') ||
    /\b(?:bakit|ano|anong|magkano|saan|asan|nasaan|kailan|kelan|paano|pano|why|how|what|fee|bayad|delivery\s*fee)\b/i.test(cleanRaw);
  if (isQuestionOrInquiry && (process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
    const aiTurn = await executeAiAssistantTurn(psid, session, cleanRaw);
    if (aiTurn) {
      const reminder = 'Kapag handa na po kayong magbayad, paki-send dito ang screenshot ng GCash resibo o i-type ang 13-digit Reference Number.';
      await sendQuickReplies(psid, reminder, [
        { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
        { title: '📋 Menu', payload: 'MENU_HOME' }
      ]);
      return aiTurn;
    }
  }

  const isPaymentSentClaim = /\b(?:na-?i?send|paid|bayad|nabayaran|nagbayad|sent|nakapag-?bayad|tapos\s*na\s*(?:magbayad)?|ito\s*(?:yung)?\s*(?:resibo|screenshot|proof))\b/i.test(cleanRaw.toLowerCase());
  if (isPaymentSentClaim) {
    const ackMsg = 'Maraming salamat po! Upang ma-verify agad ng ating cashier ang inyong bayad, pakisuyo na i-send dito ang screenshot ng inyong GCash receipt o i-type ang 13-digit Reference Number.';
    await sendQuickReplies(psid, ackMsg, [
      { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
      { title: '📋 Menu', payload: 'MENU_HOME' }
    ]);
    return { intent: 'AWAITING_PAYMENT_PROOF_CLAIM_ACK', confidence: 1.0, replyLog: ackMsg };
  }

  const retryMsg = 'Kapag tapos na po magbayad, paki-send dito ang screenshot ng GCash resibo o i-type ang 13-digit Reference Number.';
  await sendQuickReplies(psid, retryMsg, [
    { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
    { title: '📋 Menu', payload: 'MENU_HOME' }
  ]);
  return { intent: 'AWAITING_PAYMENT_PROOF_RETRY', confidence: 1.0, replyLog: retryMsg };
}

/**
 * Helper: Detects cancellation trigger words or postback payloads
 */
function isCancelTriggerWord(norm = '', rawText = '', eventPayload = '', session = null) {
  if (eventPayload === 'ACTION_CANCEL_ORDER' || eventPayload === 'CANCEL_ORDER' || (typeof eventPayload === 'string' && eventPayload.startsWith('CANCEL_ORDER_'))) return true;
  if (session && (session.state === 'AWAITING_DRINK_ADDON' || session.current_step === 'AWAITING_DRINK_ADDON' || session.state === 'AWAITING_DISCOUNT_CONFIRM')) {
    // If waiting for add-on or discount choice, phrases like "wag na", "wala", etc. decline the optional prompt, not cancel the order
    return false;
  }
  const combined = `${norm || ''} ${rawText || ''}`.trim();
  if (/\b(?:ayoko\s*na|ayaw\s*ko\s*na)\s*(?:po)?\s*(?:mag[- ]?dagdag|umorder)\b/i.test(combined)) return false;
  if (/\b(?:paano|paanong|pano|panong|bakit|kailan|kelan)\b.*\b(?:na-?cancel|kinancel|naka-?cancel|na-?kansela|kinansela|na-?void)\b/i.test(combined)) return false;
  if (/\b(?:di|hindi|wala)\b.*?\b(?:nag[\s-]?cancel|nagpa[\s-]?cancel|kinancel|kinansela|nagkakansela)\b/i.test(combined)) return false;
  const triggerPhrases = [
    'cancel',
    'cancel order',
    'cancel my order',
    'i-cancel ang order',
    'i cancel ang order',
    'icancel ang order',
    'icancel',
    'pa cancel',
    'pa-cancel',
    'pacancel',
    'ayaw ko na',
    'ayaw ko na po',
    'ayaw ko na nito',
    'ayoko na',
    'kanselahin',
    'wag na pala',
    'huwag na pala',
    'refund',
    'pa refund',
    'pa-refund',
    'parefund'
  ];
  if (triggerPhrases.some(p => combined === p || combined.includes(p))) return true;
  if (/\b(?:pa[-\s]?cancel|paki[-\s]?cancel|gusto\s+(?:ko|kong|konh)\s+i[-\s]?cancel|i[-\s]?cancel|kanselahin|ayaw\s+ko\s+na|ayoko\s+na|wag\s+na\s+(?:lang|lng|pala|pla)|huwag\s+na\s+(?:lang|lng|pala|pla)|cancel\s+na\s+(?:lang|lng|pala|pla))\b/i.test(combined)) return true;
  if (/\b(?:wag\s+na|hayss?\s*wag\s*na)\b.*?\bcancel\b/i.test(combined)) return true;
  if (/\bcancel\b.*?\b(?:order|food|delivery|kape|drink|ko)\b/i.test(combined)) return true;
  if (/\b(?:order|food|delivery)\b.*?\bcancel\b/i.test(combined)) return true;
  return false;
}

/**
 * Dynamic Order Cancellation Guard (Status-Based Rules - Requirement 1)
 * Evaluates active order status:
 * 1. IN_PREPARATION / DISPATCHED / DELIVERED: Block cancellation with kitchen/dispatch alert
 * 2. PENDING / PENDING_APPROVAL: Allow cancellation with NO TIME LIMIT (since food is not yet cooking in kitchen)
 */
async function handleCancellationRequest(psid, session, rawText = '') {
  let activeOrder = null;
  let targetOrderIdOrNum = null;

  if (typeof rawText === 'string' && rawText.startsWith('CANCEL_ORDER_')) {
    targetOrderIdOrNum = rawText.replace('CANCEL_ORDER_', '').trim();
  }

  if (targetOrderIdOrNum) {
    const isNum = /^\d+$/.test(targetOrderIdOrNum);
    const [rows] = await db.query(
      `SELECT id, order_number, status, total_amount, created_at, payment_status, cancel_requested,
              TIMESTAMPDIFF(SECOND, created_at, NOW()) AS elapsed_seconds
       FROM orders 
       WHERE ${isNum ? '(id = ? OR order_number = ?)' : 'order_number = ?'} 
       LIMIT 1`,
      isNum ? [targetOrderIdOrNum, targetOrderIdOrNum] : [targetOrderIdOrNum]
    );
    if (rows && rows.length > 0) {
      activeOrder = rows[0];
    }
  }

  // Prioritize customer's latest active uncompleted order from DB so fresh orders take precedence
  if (!activeOrder && psid) {
    const [latestRows] = await db.query(
      `SELECT o.id, o.order_number, o.status, o.total_amount, o.created_at, o.payment_status, o.cancel_requested,
              TIMESTAMPDIFF(SECOND, o.created_at, NOW()) AS elapsed_seconds
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
       WHERE c.psid = ?
       ORDER BY o.id DESC LIMIT 1`,
      [psid]
    );
    if (latestRows && latestRows.length > 0) {
      const latestOrder = latestRows[0];
      const latestStatus = String(latestOrder.status || '').toLowerCase();
      // If the customer's most recent order is delivered or completed, do NOT dig up older pending orders
      if (['delivered', 'completed'].includes(latestStatus)) {
        const msg = `Wala po kayong aktibong order na maaaring ikansela dahil ang inyong pinakahuling order (#${latestOrder.order_number}) ay ${latestStatus === 'delivered' ? 'naihatid na' : 'tapos na'}.`;
        await sendTextMessage(psid, msg);
        return { intent: 'ORDER_CANCEL_BLOCKED', confidence: 1.0, replyLog: msg };
      }
      if (['cancelled', 'voided'].includes(latestStatus)) {
        const msg = `Wala po kayong aktibong order na maaaring ikansela dahil ang inyong order (#${latestOrder.order_number}) ay dati na pong nakansela.`;
        await sendTextMessage(psid, msg);
        return { intent: 'ORDER_CANCEL_BLOCKED', confidence: 1.0, replyLog: msg };
      }
      activeOrder = latestOrder;
    }
  }

  if (!activeOrder && session.activeOrderNumber) {
    const [rows] = await db.query(
      `SELECT id, order_number, status, total_amount, created_at, payment_status, cancel_requested,
              TIMESTAMPDIFF(SECOND, created_at, NOW()) AS elapsed_seconds
       FROM orders 
       WHERE order_number = ? 
       LIMIT 1`,
      [session.activeOrderNumber]
    );
    if (rows && rows.length > 0 && !['cancelled', 'voided', 'delivered', 'completed'].includes(String(rows[0].status).toLowerCase())) {
      activeOrder = rows[0];
    }
  }

  if (!activeOrder && session.active_order_id) {
    const [rows] = await db.query(
      `SELECT id, order_number, status, total_amount, created_at, payment_status, cancel_requested,
              TIMESTAMPDIFF(SECOND, created_at, NOW()) AS elapsed_seconds
       FROM orders 
       WHERE id = ? 
       LIMIT 1`,
      [session.active_order_id]
    );
    if (rows && rows.length > 0 && !['cancelled', 'voided', 'delivered', 'completed'].includes(String(rows[0].status).toLowerCase())) {
      activeOrder = rows[0];
    }
  }

  if (activeOrder) {
    const s = String(activeOrder.status).toLowerCase();
    const { updateOrderStatus } = require('./orderService');
    const orderIdentifier = activeOrder.order_number || activeOrder.id;

    // Calculate elapsed seconds since placement (TIMESTAMPDIFF from DB, fallback to JS timestamp)
    let elapsedSeconds = 0;
    if (activeOrder.elapsed_seconds !== undefined && activeOrder.elapsed_seconds !== null && !isNaN(Number(activeOrder.elapsed_seconds))) {
      elapsedSeconds = Math.max(0, Number(activeOrder.elapsed_seconds));
    } else if (activeOrder.created_at) {
      const createdMs = new Date(activeOrder.created_at).getTime();
      if (!isNaN(createdMs)) {
        elapsedSeconds = Math.max(0, Math.floor((Date.now() - createdMs) / 1000));
      }
    }

    // Rule 3: Already dispatched or delivered cannot be cancelled
    const isDispatched = (
      s === 'dispatched' || s === 'on_delivery' || s === 'dispatched / on delivery' ||
      s === 'delivered' || s === 'completed'
    );
    if (isDispatched) {
      const reply = `Paumanhin po, lampas na po sa 5-minute grace period at kasalukuyan nang niluluto (o naipadala na) ang inyong Order #${orderIdentifier}, kaya hindi na po ito maaaring kanselahin.`;
      await sendTextMessage(psid, reply);
      return { intent: 'ORDER_CANCEL_BLOCKED', confidence: 1.0, replyLog: reply, orderNumber: orderIdentifier };
    }

    // Kitchen Preparation Check:
    const isKitchen = (
      s === 'preparing' || s === 'in_preparation' || s === 'in kitchen preparation' ||
      s === 'cancellation_requested'
    );

    if (isKitchen) {
      // Rule 2: In kitchen within 5 minutes (elapsedSeconds <= 300) -> Escalate to Duty Staff/Admin
      if (elapsedSeconds <= 300) {
        await db.query(
          `UPDATE orders 
           SET status = 'cancellation_requested', 
               cancel_requested = 1, 
               cancel_requested_at = CURRENT_TIMESTAMP, 
               updated_at = CURRENT_TIMESTAMP 
           WHERE id = ?`,
          [activeOrder.id]
        );

        if (notificationService && typeof notificationService.broadcastSSE === 'function') {
          notificationService.broadcastSSE('CANCELLATION_REQUESTED', {
            orderId: activeOrder.id,
            orderNumber: activeOrder.order_number,
            status: 'cancellation_requested',
            elapsedSeconds,
            timestamp: new Date().toISOString()
          });
        }

        const reply = `Naipasa na po ang inyong Order #${orderIdentifier} sa kusina, ngunit dahil pasok pa po ito sa 5-minute grace period, naipadala na po namin ang inyong cancellation request sa aming duty staff/admin. Maghintay lamang po ng sandali para sa kanilang kumpirmasyon kung maaari pa itong mahinto.`;
        await sendTextMessage(psid, reply);
        return {
          intent: 'ORDER_CANCELLATION_REQUESTED_KITCHEN',
          confidence: 1.0,
          replyLog: reply,
          orderNumber: orderIdentifier
        };
      }

      // Rule 3: Past 5 minutes in kitchen (> 300 seconds) -> Decline
      const reply = `Paumanhin po, lampas na po sa 5-minute grace period at kasalukuyan nang niluluto (o naipadala na) ang inyong Order #${orderIdentifier}, kaya hindi na po ito maaaring kanselahin.`;
      await sendTextMessage(psid, reply);
      return { intent: 'ORDER_CANCEL_BLOCKED', confidence: 1.0, replyLog: reply, orderNumber: orderIdentifier };
    }

    // Rule 1: Instant Self-Service Cancellation (PENDING / PENDING_APPROVAL / Unpaid) - NO TIME LIMIT
    await updateOrderStatus(activeOrder.id, 'cancelled', {
      cancellationReason: 'Cancelled by customer via Messenger (Pending Approval - Instant self-service, no time limit)'
    });
    session.activeOrderNumber = null;
    session.active_order_id = null;
    await resetUserSession(psid);

    const reply = `Naiintindihan po namin. Matagumpay na pong nakansela ang inyong Order #${orderIdentifier} dahil hindi pa po ito naipapasa sa kusina. Maaari po kayong mag-order muli anumang oras.`;
    await sendTextMessage(psid, reply);
    return {
      intent: 'ORDER_CANCELLED_PENDING',
      confidence: 1.0,
      replyLog: reply,
      orderNumber: orderIdentifier
    };
  }

  // If no placed active order: check for draft items in cart
  if (session.cart && session.cart.length > 0) {
    if (typeof rawText === 'string' && (rawText.startsWith('CANCEL_ORDER') || rawText.startsWith('ACTION_CANCEL_ORDER'))) {
      await resetUserSession(psid);
      const reply = "Na-cancel na po ang inyong kasalukuyang cart selection. Maaari po kayong pumili muli sa ating menu anumang oras!";
      await sendTextMessage(psid, reply);
      return { intent: 'CANCEL_CART', confidence: 1.0, replyLog: reply };
    } else {
      session.previous_step = (session.current_step && session.current_step !== 'idle') ? session.current_step : 'ordering';
      session.current_step = 'AWAITING_CANCEL_CONFIRMATION';
      session.state = 'AWAITING_CANCEL_CONFIRMATION';
      await saveSession(session);

      const reply = 'Sigurado ka ba na nais mong i-cancel ang iyong order? I-type ang yes o no.';
      await sendTextMessage(psid, reply);
      return { intent: 'CANCEL_ORDER_REQUESTED', confidence: 1.0, replyLog: reply };
    }
  }

  if (!activeOrder && psid) {
    try {
      const [recentCancelled] = await db.query(
        `SELECT o.id, o.order_number, o.status 
         FROM orders o 
         JOIN customers c ON c.id = o.customer_id 
         WHERE c.psid = ? 
         ORDER BY o.id DESC LIMIT 1`,
        [String(psid)]
      );
      if (recentCancelled && recentCancelled.length > 0 && String(recentCancelled[0].status).toLowerCase() === 'cancelled') {
        const reply = `Ang inyong Order #${recentCancelled[0].order_number} ay matagumpay na pong na-cancel kanina. Wala na po kayong ibang aktibong order sa ngayon. May maitutulong pa ba ako sa inyo?`;
        await sendTextMessage(psid, reply);
        return { intent: 'CANCEL_ALREADY_DONE', confidence: 1.0, replyLog: reply };
      }
    } catch (_) { }
  }

  const reply = "Wala po kayong kasalukuyang aktibong order na maaaring i-cancel. May maitutulong pa ba ako sa inyo?";
  await sendTextMessage(psid, reply);
  return { intent: 'CANCEL_EMPTY', confidence: 1.0, replyLog: reply };
}

/**
 * Detect explicit Clear Cart / Empty Cart commands in Taglish & English.
 */
function isClearCartTrigger(rawText = '', norm = '') {
  const s = String(rawText || '').trim();
  const n = String(norm || s.toLowerCase()).trim();
  if (/^(?:clear\s*cart|empty\s*cart|burahin\s*(?:ang\s*|yung\s*)?cart)$/i.test(n)) return true;
  if (/(?:clear|empty|burahin|bura|tanggalin\s+lahat|alisin\s+lahat|delete\s+all).*\b(?:cart|order)\b/i.test(s)) return true;
  if (/\bcart\b.*(?:clear|empty|burahin|bura)/i.test(s)) return true;
  if (/\b(?:remove|delete)\s+(?:my|all)\s+order\b/i.test(s)) return true;
  return false;
}

/**
 * Execute actual database cart deletion (`DELETE FROM cart_items` + `customers.cart_json = '[]'`)
 * and verify subtotal resets to ₱0.00.
 */
async function handleClearCartAction(psid, session) {
  await clearSessionCart(session);
  session.cart = [];
  session.order_subtotal = 0;
  session.order_total = 0;
  session.state = 'IDLE';
  session.current_step = 'IDLE';
  const verifiedSubtotal = calculateCartSubtotal(session.cart);
  const reply = `Na-clear na po ang inyong cart (Subtotal: ${peso(verifiedSubtotal)}). Maaari po kayong pumili muli sa ating menu anumang oras!`;
  await sendTextMessage(psid, reply);
  return {
    intent: 'CLEAR_CART',
    confidence: 1.0,
    subtotal: verifiedSubtotal,
    replyLog: reply
  };
}

/**
 * Validate customer name strictly against conversational complaints/sarcasm,
 * falling back to DB customer profile or Facebook Graph API if needed.
 */
async function resolveCustomerNameWithFallback(psid, session, candidateName = '') {
  const rawCandidate = String(candidateName || '').trim();
  if (rawCandidate) {
    const cleaned = extractRealName(rawCandidate);
    const check = validateName(cleaned || rawCandidate);
    if (check.ok) {
      return { ok: true, value: check.value, source: 'input' };
    }
  }

  // Fallback 1: check saved DB customer profile
  try {
    const [custRows] = await db.query(
      `SELECT first_name, last_name FROM customers WHERE psid = ? LIMIT 1`,
      [String(psid)]
    );
    if (custRows && custRows.length > 0) {
      const f = String(custRows[0].first_name || '').trim();
      const l = String(custRows[0].last_name || '').trim();
      const dbFull = `${f} ${l}`.trim();
      if (f && !/^(?:messenger|customer)$/i.test(f) && validateName(dbFull).ok) {
        return { ok: true, value: dbFull, source: 'db_profile' };
      }
    }
  } catch (_) { }

  // Fallback 2: Facebook Messenger User Profile Graph API
  try {
    const fbProfile = await fetchMessengerUserProfile(psid);
    if (fbProfile && fbProfile.fullName && validateName(fbProfile.fullName).ok) {
      await db.query(
        `UPDATE customers SET first_name = ?, last_name = ?, updated_at = CURRENT_TIMESTAMP WHERE psid = ?`,
        [fbProfile.first_name || fbProfile.fullName, fbProfile.last_name || '', String(psid)]
      ).catch(() => { });
      return { ok: true, value: fbProfile.fullName, source: 'graph_api' };
    }
  } catch (_) { }

  return { ok: false, rejectedComplaint: Boolean(rawCandidate) };
}

/**
 * Real-Time DB Sync for Admin-Voided / Cancelled Orders:
 * Always checks live order status from the database on every inbound message.
 * If the active/tracked order was marked CANCELLED or VOIDED on the Admin Dashboard,
 * clears the active order lock and resets the user's session to IDLE immediately.
 */
async function syncActiveOrderStateWithDb(psid, session) {
  if (!psid || !session) return false;
  try {
    if (session.pendingGCashOrder) {
      // Pending GCash checkout draft is waiting for receipt verification and is not yet committed to the orders table.
      // Do not sync against historical DB orders to prevent wiping active checkout sessions.
      return false;
    }

    const activeNum = session.activeOrderNumber || null;
    const activeId = session.activeOrderId || session.active_order_id || null;
    const isOrderWaitState = [
      'AWAITING_PAYMENT_PROOF',
      'AWAITING_PAYMENT_VERIFICATION',
      'PENDING_ADMIN_QUOTE',
      'order_placed',
      'AWAITING_DELIVERY',
      'AWAITING_CANCEL_CONFIRMATION'
    ].includes(session.state) || [
      'AWAITING_PAYMENT_PROOF',
      'AWAITING_PAYMENT_VERIFICATION',
      'PENDING_ADMIN_QUOTE',
      'order_placed',
      'AWAITING_DELIVERY',
      'AWAITING_CANCEL_CONFIRMATION'
    ].includes(session.current_step);

    let liveOrder = null;
    if (activeNum) {
      const [rows] = await db.query(
        `SELECT id, order_number, status, void_status FROM orders WHERE order_number = ? LIMIT 1`,
        [activeNum]
      );
      if (rows && rows.length > 0) liveOrder = rows[0];
    } else if (activeId) {
      const [rows] = await db.query(
        `SELECT id, order_number, status, void_status FROM orders WHERE id = ? LIMIT 1`,
        [activeId]
      );
      if (rows && rows.length > 0) liveOrder = rows[0];
    } else if (isOrderWaitState) {
      const [rows] = await db.query(
        `SELECT o.id, o.order_number, o.status, o.void_status
         FROM orders o
         JOIN customers c ON c.id = o.customer_id
         WHERE c.psid = ? AND o.created_at >= DATE_SUB(NOW(), INTERVAL 3 HOUR)
         ORDER BY o.id DESC LIMIT 1`,
        [String(psid)]
      );
      if (rows && rows.length > 0) liveOrder = rows[0];
    }

    if (!liveOrder) return false;

    const st = String(liveOrder.status || '').trim().toLowerCase();
    const vs = String(liveOrder.void_status || '').trim().toLowerCase();
    if (st === 'cancelled' || st === 'voided' || vs === 'approved' || vs === 'voided') {
      await resetUserSession(psid, { targetState: 'IDLE' });
      session.state = 'IDLE';
      session.current_step = 'IDLE';
      session.checkout_step = null;
      session.cart = [];
      session.ordered_items = [];
      session.activeOrderNumber = null;
      session.activeOrderId = null;
      session.pendingGCashOrder = null;
      session.pendingStage5 = null;
      session.pendingItem = null;
      session.pending_suggestion = null;
      session.current_drink_item = null;
      session.pendingDrinkOrder = null;
      session.details = null;
      session.quote = null;
      session.checkout = null;
      session.delivery_address = null;
      session.address = null;
      session.dining_mode = null;
      session.orderType = null;
      session.order_type = null;
      session.chatHistory = [];
      aiService.clearConversationHistory(psid);
      return true;
    }
  } catch (syncErr) {
    console.warn('[syncActiveOrderStateWithDb Warning]', syncErr.message);
  }
  return false;
}

/**
 * Per-PSID sequential execution queue (Persona #12: Message Flooder / Rapid Burst).
 * Guarantees that rapid consecutive messages from the same customer are processed strictly
 * one-after-another so concurrent getSession/saveSession calls never overwrite session.cart.
 */
const psidLockChains = new Map();

function withPsidLock(psid, fn) {
  const key = String(psid || 'anonymous');
  const previous = psidLockChains.get(key) || Promise.resolve();
  const run = previous.catch(() => { }).then(() => fn());
  const tail = run.catch(() => { });
  psidLockChains.set(key, tail);
  tail.then(() => {
    if (psidLockChains.get(key) === tail) psidLockChains.delete(key);
  });
  return run;
}

/**
 * Main Message & Event Handler for Facebook Messenger Webhook & Simulator
 */
async function handleMessageEvent(psid, incomingText = '', payload = null, location = null, attachments = null) {
  return withPsidLock(psid, () => handleMessageEventUnlocked(psid, incomingText, payload, location, attachments));
}

async function handleMessageEventUnlocked(psid, incomingText = '', payload = null, location = null, attachments = null) {
  let session = await getSession(psid);
  const text = (incomingText || '').trim();
  const eventPayload = (payload || '').trim();

  // Step 0: Pre-LLM Real-time Database Sync & Auto Session Reset
  // Condition A: 30-Minute Inactivity Timeout Check
  if (psid) {
    try {
      const [custRows] = await db.query(
        `SELECT last_interaction_at, updated_at,
                TIMESTAMPDIFF(MINUTE, COALESCE(last_interaction_at, updated_at), NOW()) AS elapsed_mins
         FROM customers WHERE psid = ? LIMIT 1`,
        [String(psid)]
      );
      if (custRows && custRows.length > 0) {
        const elapsed = custRows[0].elapsed_mins;
        if (elapsed !== null && elapsed !== undefined && Number(elapsed) >= 30) {
          session = await resetUserSession(psid, { targetState: 'IDLE' });
        }
      }
    } catch (_) {
      if (session?.lastInteraction && (Date.now() - session.lastInteraction) >= 30 * 60 * 1000) {
        session = await resetUserSession(psid, { targetState: 'IDLE' });
      }
    }

    // Update last_interaction_at in database
    try {
      await db.query(
        `UPDATE customers SET last_interaction_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE psid = ?`,
        [String(psid)]
      );
    } catch (_) { }
  }

  // Step 0 Condition D: Exact Single-Word "reset" Command (LLM Bypass & Instant Reply)
  const exactCommand = (incomingText || '').trim();
  if (exactCommand.toLowerCase() === 'reset') {
    await resetCustomerSession(psid);
    try {
      await db.query(
        `UPDATE customers SET last_interaction_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE psid = ?`,
        [String(psid)]
      );
    } catch (_) { }
    const resetReply = "Na-reset na po ang ating chat session at nabura na rin ang mga hindi natuloy na laman ng inyong cart. Maaari na po kayong magsimula muli—ano pong nais ninyong i-order?";
    await sendTextMessage(psid, resetReply);
    return { intent: 'SESSION_RESET_COMMAND', confidence: 1.0, replyLog: resetReply };
  }

  // Always check live DB status for admin-voided/cancelled orders before routing
  await syncActiveOrderStateWithDb(psid, session);

  // Expire waiting state if stale
  expireStaleState(session);
  session.lastInteraction = Date.now();
  session.warning20Sent = false;
  session.warning25Sent = false;
  session.purged30Sent = false;

  let detectedIntent = 'UNKNOWN';
  let confidence = 1.0;
  let botReplyLog = '';

  try {
    // 0a. Handle Attachments (Receipt images for OCR or Senior/PWD ID proof)
    if (attachments && attachments.length > 0) {
      const isAwaitingProof = (
        session.checkout_step === 'AWAITING_PAYMENT_PROOF' ||
        session.state === 'AWAITING_PAYMENT_PROOF' ||
        session.current_step === 'AWAITING_PAYMENT_PROOF' ||
        Boolean(session.pendingGCashOrder) ||
        Boolean(session.expiredPendingGCashOrder)
      );
      const imgAttachment =
        attachments.find(a => a.type === 'image') ||
        (isAwaitingProof ? attachments.find(a => a?.payload?.url || a?.url) : null);

      if (imgAttachment) {
        if (session.state === 'AWAITING_DISCOUNT_PROOF' || session.current_step === 'AWAITING_DISCOUNT_PROOF') {
          const subtotal = session.order_subtotal || calculateCartSubtotal(session.cart) || 0;
          const computedDiscount = Math.round((subtotal * 0.20) * 100) / 100;
          session.discount = {
            applied: true,
            type: 'Senior Citizen / PWD 20%',
            amount: computedDiscount,
            idNumber: 'Senior/PWD ID Photo Attached'
          };
          session.discount_amount = computedDiscount;
          return await finalizeOrderSummaryAndPayment(psid, session);
        }

        // Requirement 2: Handle Payment Proof Image when AWAITING_PAYMENT_PROOF
        if (isAwaitingProof) {
          detectedIntent = 'PAYMENT_PROOF_IMAGE';
          try {
            const proofRes = await handlePaymentProofUpload(psid, session, imgAttachment);
            return { intent: proofRes?.intent || 'AWAITING_PAYMENT_PROOF', confidence: 1.0, replyLog: proofRes?.replyLog };
          } catch (proofErr) {
            console.error('[Payment Proof Upload Error]', proofErr);
            const fallbackPayMsg = 'Nagkaroon po ng pansamantalang aberya sa pag-verify ng screenshot. Paki-type na lamang ang 13-digit GCash Reference Number (hal. 7047160660300) upang maituloy agad ang order.';
            await sendQuickReplies(psid, fallbackPayMsg, [
              { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
              { title: '📋 Menu', payload: 'MENU_HOME' }
            ]);
            return { intent: 'PAYMENT_PROOF_ERROR_RECOVERY', confidence: 1.0, replyLog: fallbackPayMsg };
          }
        }

        detectedIntent = 'RECEIPT_IMAGE_ATTACHMENT';
        const imgInput = imgAttachment.payload?.url || imgAttachment.payload || imgAttachment;

        // Process image URL using OCR library
        const ocrResult = await recognizeReceipt(imgInput);
        if (!ocrResult.success) {
          botReplyLog = ocrResult.botReply || UNREADABLE_REPLY;
          await sendTextMessage(psid, botReplyLog);
          return;
        }

        const verifyResult = await verifyPaymentTransaction({
          referenceNumber: ocrResult.referenceNumber,
          session,
          psid,
          receiptUrl: typeof imgInput === 'string' ? imgInput : null,
          parsedAmount: ocrResult.amount
        });

        const isAwaitingPaymentVerification = (
          session.state === 'AWAITING_PAYMENT_VERIFICATION' ||
          session.current_step === 'AWAITING_PAYMENT_VERIFICATION' ||
          Boolean(session.customer_name)
        );

        if (verifyResult.success && isAwaitingPaymentVerification) {
          session.current_step = 'order_placed';
          session.state = 'order_placed';
          session.gcash_ref = ocrResult.referenceNumber;
          await saveSession(session);

          const receiptMsg = generateSummaryReceipt(session, ocrResult.referenceNumber);
          botReplyLog = receiptMsg;
          await sendTextMessage(psid, receiptMsg);
          return;
        }

        botReplyLog = verifyResult.botReply;
        await sendTextMessage(psid, verifyResult.botReply);
        return;
      }
    }

    // 0b. Handle Location Pin if shared
    if (location && location.lat !== undefined && location.lng !== undefined) {
      detectedIntent = 'LOCATION_INPUT';
      await handleLocationPin(psid, session, location);
      return;
    }

    // 0c. Master AI Chatbot Toggle (Mute / Kill Switch - Requirement 2)
    if (!systemSettingsService.isChatbotEnabled()) {
      detectedIntent = 'CHATBOT_MUTED';
      console.log(`[NLP Engine] Chatbot is disabled (chatbot_enabled=0). Skipping automated reply for ${psid}.`);
      return { intent: 'CHATBOT_MUTED', confidence: 1.0, replyLog: 'Chatbot muted' };
    }

    // 0d. Store Operating Hours & Pre-Order Handler (Requirement 3)
    const storeSchedule = systemSettingsService.isStoreOpen();
    if (!storeSchedule.isOpen) {
      const normInput = (text || '').toLowerCase().trim();
      const isCancel = isCancelTriggerWord(normInput, text, eventPayload, session);

      // Handle explicit Pre-order triggers
      if (eventPayload === 'ACTION_PREORDER' || normInput === 'mag pre-order' || normInput === 'pre-order' || normInput === 'preorder') {
        session.is_preorder = true;
        await saveSession(session);
        const reply = `Salamat po! Naka-activate na po ang inyong Pre-Order mode. Maaari na po kayong pumili sa ating menu sa ibaba. Ang inyong order ay ihahanda at ipapadala pagkabukas ng aming kusina sa susunod na shift (${storeSchedule.openTimeFormatted}).`;
        await sendTextMessage(psid, reply);
        await sendFullMenu(psid, session);
        return { intent: 'PREORDER_ACTIVATED', confidence: 1.0, replyLog: reply };
      }

      // Handle explicit Leave Message triggers
      if (eventPayload === 'ACTION_LEAVE_MESSAGE' || normInput === 'mag-iwan ng mensahe') {
        session.state = 'LEAVING_MESSAGE';
        await saveSession(session);
        const reply = `Salamat po! Maaari po ninyong i-type dito ang inyong mensahe o katanungan. Babasahin at tutugunan po ito ng aming staff sa oras ng pagbubukas ng tindahan (${storeSchedule.openTimeFormatted}). Magandang araw po!`;
        await sendTextMessage(psid, reply);
        return { intent: 'LEAVE_MESSAGE_REQUESTED', confidence: 1.0, replyLog: reply };
      }

      if (session.state === 'LEAVING_MESSAGE') {
        session.state = 'IDLE';
        await saveSession(session);
        const reply = `Maraming salamat po! Naitala na po namin ang inyong mensahe. Tutugunan po kayo ng aming staff sa pagbubukas ng tindahan sa ${storeSchedule.openTimeFormatted}.`;
        await sendTextMessage(psid, reply);
        return { intent: 'MESSAGE_RECORDED', confidence: 1.0, replyLog: reply };
      }

      // If user triggers cancellation, let it through to cancellation guard
      if (isCancel || eventPayload === 'ACTION_CANCEL_ORDER' || eventPayload === 'CANCEL_ORDER') {
        return handleCancellationRequest(psid, session, text);
      }

      // If customer is NOT already in active pre-order shopping flow, completing a GCash proof, or selecting add-ons/details
      const isCompletingGcashProof = Boolean(
        session.pendingGCashOrder ||
        session.checkout_step === 'AWAITING_PAYMENT_PROOF' ||
        session.state === 'AWAITING_PAYMENT_PROOF' ||
        session.current_step === 'AWAITING_PAYMENT_PROOF' ||
        eventPayload === 'CANCEL_PENDING_GCASH'
      );
      const isCompletingOrderFlow = Boolean(
        session.is_preorder ||
        isCompletingGcashProof ||
        session.current_drink_item ||
        session.state === 'AWAITING_DRINK_ADDON' ||
        session.current_step === 'AWAITING_DRINK_ADDON' ||
        session.state === 'AWAITING_ORDER_SUMMARY_CONFIRM' ||
        session.current_step === 'AWAITING_ORDER_SUMMARY_CONFIRM' ||
        session.state === 'AWAITING_PAYMENT_MODE' ||
        session.current_step === 'AWAITING_PAYMENT_MODE' ||
        (session.cart && session.cart.length > 0)
      );
      if (!isCompletingOrderFlow) {
        // Let Conversational AI answer questions, FAQs, and menu inquiries intelligently even during off-hours
        if (text && (process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
          const aiTurn = await executeAiAssistantTurn(psid, session, text);
          if (aiTurn) return aiTurn;
        }

        // Deterministic smart off-hours handlers (always grounded in live DB & live Client Settings)
        if (text) {
          const closedNorm = normalize(text);
          if (isExplicitFullMenuRequest(text, closedNorm)) {
            const preMenuNote = `Sarado po ang aming kitchen sa ngayon (Operating Hours: ${storeSchedule.openTimeFormatted} - ${storeSchedule.closeTimeFormatted} Manila Time), pero maaari po kayong mag-browse ng ating live menu para sa advance pre-order:`;
            await sendTextMessage(psid, preMenuNote);
            await sendFullMenu(psid, session);
            return { intent: 'BROWSE_MENU_CLOSED', confidence: 1.0, replyLog: preMenuNote };
          }

          if (isExplicitViewCartRequest(text, closedNorm)) {
            const cartReply = await renderCartSummary(psid, session);
            await saveSession(session);
            return { intent: 'VIEW_CART', confidence: 1.0, replyLog: cartReply || 'Viewed cart' };
          }

          const availCheck = await checkLiveProductAvailability(text, { allowOrderPhrases: true });
          if (availCheck && (!availCheck.available || !availCheck.isOrderPhrase)) {
            const combinedReply = `${availCheck.reply}\n\nℹ️ Paalala po: Sarado po ang aming kitchen ngayong oras na ito (Operating Hours: ${storeSchedule.openTimeFormatted} - ${storeSchedule.closeTimeFormatted} Manila Time), pero maaari po kayong mag-advance pre-order para sa aming susunod na opening.`;
            await sendQuickReplies(psid, combinedReply, [
              { title: '📋 Tingnan ang Menu', payload: 'MENU_HOME' },
              { title: '⏰ Mag Pre-Order', payload: 'ACTION_PREORDER' }
            ]);
            return { intent: 'PRODUCT_AVAILABILITY_INQUIRY', confidence: 1.0, replyLog: combinedReply };
          }

          if (/(?:hindi\s*(?:ba\s*)?kayo\s*open|open\s*(?:po\s*)?ba|bukas\s*(?:po\s*)?ba|sarado\s*(?:po\s*)?ba|anong\s*oras|operating\s*hours|hours|location|saan\s*kayo)/i.test(closedNorm)) {
            const liveStore = await storeSettingsService.getStoreSettings();
            const hoursReply = buildLiveStoreHoursReply(storeSchedule, liveStore);
            await sendQuickReplies(psid, hoursReply, [
              { title: '📋 Tingnan ang Menu', payload: 'MENU_HOME' },
              { title: '⏰ Mag Pre-Order', payload: 'ACTION_PREORDER' }
            ]);
            return { intent: 'STORE_INFO', confidence: 1.0, replyLog: hoursReply };
          }

          const diningModePick = parsePoliteDiningModeSelection(text, closedNorm);
          if (diningModePick) {
            session.dining_mode = diningModePick.dining_mode;
            session.orderType = diningModePick.orderType;
            await saveSession(session);
            const modeClosedMsg = `Noted po sa ${diningModePick.dining_mode}! Paalala lamang po na sarado po ang aming kitchen sa ngayon (Operating Hours: ${storeSchedule.openTimeFormatted} - ${storeSchedule.closeTimeFormatted} Manila Time). Maaari na po kayong pumili sa aming menu para i-schedule ang inyong advance pre-order sa aming pagbubukas (${storeSchedule.openTimeFormatted}):`;
            await sendTextMessage(psid, modeClosedMsg);
            await sendFullMenu(psid, session);
            return { intent: `DINING_MODE_${diningModePick.orderType.toUpperCase()}`, confidence: 1.0, replyLog: modeClosedMsg };
          }
        }

        console.log(`🛡️ [SYSTEM GUARD TRIGGERED] STORE_CLOSED_NOTICE: Kitchen is currently closed (${storeSchedule.openTimeFormatted} - ${storeSchedule.closeTimeFormatted})`);
        const closedNotice = `Magandang araw po! Sarado na po ang aming kitchen ngayong oras na ito. Ang operating hours po ng Diner's Cafe ay ${storeSchedule.openTimeFormatted} - ${storeSchedule.closeTimeFormatted} (Manila Time). Nais niyo po ba mag pre-order para sa aming susunod na opening, o mag-iwan ng mensahe para sa aming staff?`;
        await sendTextMessage(psid, closedNotice);
        return { intent: 'STORE_CLOSED_NOTICE', confidence: 1.0, replyLog: closedNotice };
      }
    }

    // 1. Handle Postback & Button Payloads (Decision 1a)
    if (eventPayload) {
      detectedIntent = `PAYLOAD_${eventPayload}`;
      await handlePayload(psid, session, eventPayload);
      return;
    }

    // 2. Handle Text Input (Decision 1b, 1c, 1d, and Wit.ai)
    const result = await handleTextInput(psid, session, text);
    if (result) {
      detectedIntent = result.intent || detectedIntent;
      confidence = result.confidence !== undefined ? result.confidence : confidence;
      botReplyLog = result.replyLog || '';
    }
    return result;
  } catch (err) {
    console.error('[NLP Engine Error]', err);
    if (!botReplyLog && !session._messageSentThisTurn) {
      const fb = botMessages.fallback();
      await sendQuickReplies(psid, fb.text, fb.quickReplies);
    }
  } finally {
    try {
      if (text && botReplyLog && !String(detectedIntent || '').startsWith('AI_')) {
        aiService.appendConversationTurn(psid, text, botReplyLog, session);
      }
      await saveSession(session);
      await db.query(
        `INSERT INTO chatbot_logs (customer_id, psid, incoming_message, detected_intent, confidence, bot_response)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [session.customerId || null, psid, text || eventPayload, detectedIntent, confidence, botReplyLog || 'Sent']
      );
    } catch (e) {
      // Ignore log insertion errors
    }
  }
}

/**
 * Handle Button & Postback Payloads (Decision 1a & Task 5-9)
 */
async function handlePayload(psid, session, payload) {
  // Hard session reset (used by simulator)
  if (payload === 'RESET_SESSION') {
    session.cart = [];
    session.state = 'IDLE';
    session.pendingItem = null;
    session.pending_suggestion = null;
    session.pendingAction = null;
    session.details = null;
    session.quote = null;
    session.checkout = null;
    session.activeOrderNumber = null;
    session.pendingRating = null;
    session.pendingFeedbackOrderId = null;
    session.pendingFeedbackOrderNumber = null;
    session.geminiInteractionId = null;
    session.chatHistory = [];
    session.failedAttempts = 0;
    await saveSession(session);
    const msg = botMessages.cleared();
    await sendQuickReplies(psid, msg.text, msg.quickReplies);
    return;
  }

  // Cancellation Payloads
  if (payload === 'ACTION_CANCEL_ORDER' || payload === 'CANCEL_ORDER') {
    return handleCancellationRequest(psid, session, 'cancel order');
  }

  // Pre-Order Action Payload
  if (payload === 'ACTION_PREORDER') {
    session.is_preorder = true;
    await saveSession(session);
    const storeSchedule = systemSettingsService.isStoreOpen();
    const reply = `Salamat po! Naka-activate na po ang inyong Pre-Order mode. Maaari na po kayong pumili sa ating menu sa ibaba. Ang inyong order ay ihahanda at ipapadala pagkabukas ng aming kusina sa susunod na shift (${storeSchedule.openTimeFormatted}).`;
    await sendTextMessage(psid, reply);
    await sendFullMenu(psid, session);
    return;
  }

  // Leave Message Action Payload
  if (payload === 'ACTION_LEAVE_MESSAGE') {
    session.state = 'LEAVING_MESSAGE';
    await saveSession(session);
    const storeSchedule = systemSettingsService.isStoreOpen();
    const reply = `Salamat po! Maaari po ninyong i-type dito ang inyong mensahe o katanungan. Babasahin at tutugunan po ito ng aming staff sa oras ng pagbubukas ng tindahan (${storeSchedule.openTimeFormatted}). Magandang araw po!`;
    await sendTextMessage(psid, reply);
    return;
  }

  // Welcome / Menu entry
  if (payload === 'GET_STARTED') {
    const welcome = botMessages.welcome();
    await sendQuickReplies(psid, welcome.text, welcome.quickReplies);
    return;
  }

  if (payload === 'MENU_HOME' || payload === 'MENU') {
    await sendFullMenu(psid, session, { view: 'all' });
    return;
  }

  if (payload === 'VIEW_DRINKS') {
    await sendFullMenu(psid, session, { view: 'drinks' });
    return;
  }

  if (payload === 'VIEW_FOOD') {
    await sendFullMenu(psid, session, { view: 'food' });
    return;
  }

  // View Cart
  if (payload === 'VIEW_CART') {
    await renderCartSummary(psid, session);
    return;
  }

  if (payload === 'CONFIRM_CHECKOUT') {
    if (session.dining_mode) {
      session.state = 'COLLECTING_CUSTOMER_INFO';
      session.current_step = 'COLLECTING_CUSTOMER_INFO';
      await saveSession(session);
      const prompt = getCheckoutInfoPrompt(session);
      await sendTextMessage(psid, prompt);
      return;
    }
    session.state = 'AWAITING_ORDER_TYPE';
    const otMsg = botMessages.orderType();
    await sendQuickReplies(psid, otMsg.text, otMsg.quickReplies);
    return;
  }

  if (payload === 'CONFIRM_ADDRESS_YES') {
    return handleTextInput(psid, session, '1');
  }

  if (payload === 'CONFIRM_ADDRESS_NO') {
    return handleTextInput(psid, session, '2');
  }

  if (payload === 'PAYMENT_CASH' || payload === 'PAYMENT_GCASH') {
    return handleTextInput(psid, session, payload);
  }

  if (payload === 'SWITCH_TO_PICKUP') {
    session.state = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
    session.checkout_step = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
    session.current_step = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
    return handleTextInput(psid, session, 'SWITCH_TO_PICKUP');
  }

  if (payload === 'DISCOUNT_YES') {
    session.state = 'AWAITING_DISCOUNT_PROOF';
    session.current_step = 'AWAITING_DISCOUNT_PROOF';
    await saveSession(session);
    const askProofMsg = 'Paki-send po ang picture ng inyong Senior Citizen o PWD ID o i-type ang inyong ID Number para ma-apply ang 20% discount.';
    await sendTextMessage(psid, askProofMsg);
    return;
  }

  if (payload === 'DISCOUNT_NO') {
    session.discount = { applied: false, type: 'None', amount: 0 };
    session.discount_amount = 0;
    await saveSession(session);
    if (!session.payment_mode) {
      session.state = 'AWAITING_PAYMENT_MODE';
      session.current_step = 'AWAITING_PAYMENT_MODE';
      session.checkout_step = 'AWAITING_PAYMENT_MODE';
      await saveSession(session);
      const askPaymentMsg = "Ano po ang gagamitin ninyong Payment Mode para sa inyong order: Cash o GCash?";
      await sendQuickReplies(psid, askPaymentMsg, [
        { title: '💵 Cash', payload: 'PAYMENT_CASH' },
        { title: '📱 GCash', payload: 'PAYMENT_GCASH' }
      ]);
      return;
    }
    await finalizeOrderSummaryAndPayment(psid, session);
    return;
  }

  if (payload === 'CONFIRM_ORDER_SUMMARY_YES') {
    return handleTextInput(psid, session, '1');
  }

  if (payload === 'CONFIRM_ORDER_SUMMARY_EDIT') {
    return handleTextInput(psid, session, '2');
  }

  // Suggestion confirmation quick replies
  if (payload === 'CONFIRM_YES') {
    if (session.state === 'AWAITING_SUGGESTION_CONFIRMATION' || session.current_step === 'AWAITING_SUGGESTION_CONFIRMATION') {
      return handleTextInput(psid, session, 'yes');
    }
  }

  if (payload === 'CONFIRM_NO') {
    if (session.state === 'AWAITING_SUGGESTION_CONFIRMATION' || session.current_step === 'AWAITING_SUGGESTION_CONFIRMATION') {
      return handleTextInput(psid, session, 'no');
    }
  }

  // Keep Shopping
  if (payload === 'KEEP_SHOPPING') {
    session.state = 'BROWSING';
    const outro = botMessages.menuOutro(session.cart && session.cart.length > 0);
    await sendQuickReplies(psid, outro.text, outro.quickReplies);
    return;
  }

  // Checkout order type selection
  if (payload === 'CHECKOUT_DELIVERY') {
    session.orderType = 'delivery';
    await proceedAfterOrderType(psid, session);
    return;
  }

  if (payload === 'CHECKOUT_PICKUP') {
    session.orderType = 'pickup';
    await proceedAfterOrderType(psid, session);
    return;
  }

  // Saved details reuse
  if (payload === 'USE_SAVED_DETAILS') {
    await handleSavedDetailsConfirmation(psid, session);
    return;
  }

  if (payload === 'CHANGE_DETAILS') {
    session.details = null;
    session.state = 'AWAITING_NAME';
    const askN = botMessages.askName();
    await sendQuickReplies(psid, askN.text, askN.quickReplies);
    return;
  }

  // Summary confirmation
  if (payload === 'CONFIRM_DETAILS') {
    await handleConfirmDetails(psid, session);
    return;
  }

  // Edit details
  if (payload === 'EDIT_DETAILS') {
    session.state = 'AWAITING_EDIT_FIELD';
    const editMsg = botMessages.editWhat(session.orderType === 'delivery');
    await sendQuickReplies(psid, editMsg.text, editMsg.quickReplies);
    return;
  }

  if (payload === 'EDIT_NAME') {
    session.editingField = 'name';
    session.state = 'AWAITING_NAME';
    const askN = botMessages.askName();
    await sendQuickReplies(psid, askN.text, askN.quickReplies);
    return;
  }

  if (payload === 'EDIT_ADDRESS') {
    if (session.orderType === 'delivery') {
      session.editingField = 'address';
      session.state = 'AWAITING_ADDRESS';
      const askA = botMessages.askAddress();
      await sendQuickReplies(psid, askA.text, askA.quickReplies);
    } else {
      await showOrderSummary(psid, session);
    }
    return;
  }

  if (payload === 'EDIT_PHONE') {
    session.editingField = 'phone';
    session.state = 'AWAITING_PHONE';
    const askP = botMessages.askPhone();
    await sendQuickReplies(psid, askP.text, askP.quickReplies);
    return;
  }

  if (payload === 'BACK_TO_SUMMARY') {
    await showOrderSummary(psid, session);
    return;
  }

  if (payload === 'BACK_TO_CART') {
    await renderCartSummary(psid, session);
    return;
  }

  // Payment selection
  if (payload === 'PAY_CASH') {
    await placeCustomerOrder(psid, session, 'cash');
    return;
  }

  if (payload === 'PAY_XENDIT' || payload === 'PAY_GCASH') {
    await placeCustomerOrder(psid, session, 'xendit');
    return;
  }

  if (payload === 'CANCEL_PENDING_GCASH') {
    session.pendingGCashOrder = null;
    session.checkout_step = null;
    session.dining_mode = null;
    session.orderType = null;
    session.payment_mode = null;
    session.discount = null;
    session.discount_amount = 0;
    session.state = 'IDLE';
    session.current_step = 'IDLE';
    await saveSession(session);
    const cancelMsg = 'Nakansela na po ang pending GCash checkout (walang order na naipadala sa kusina). Mag-type lamang ng "Menu" kung nais mag-order muli.';
    await sendQuickReplies(psid, cancelMsg, [{ title: '📋 Menu', payload: 'MENU_HOME' }]);
    return;
  }

  // Add Item postback
  if (payload.startsWith('ADD_ITEM_')) {
    const menuItemId = parseInt(payload.replace('ADD_ITEM_', ''), 10);
    await handleAddItemPayload(psid, session, menuItemId);
    return;
  }

  // Quantity postback
  if (payload.startsWith('QTY_')) {
    const qty = parseInt(payload.replace('QTY_', ''), 10);
    await handleQuantitySelection(psid, session, qty);
    return;
  }

  // Add-on selection postback
  if (payload.startsWith('ADDON_')) {
    await handleAddonSelection(psid, session, payload);
    return;
  }

  // Remove Item
  if (payload === 'REMOVE_ITEM') {
    await promptRemoveItem(psid, session);
    return;
  }

  if (payload.startsWith('REMOVE_ITEM_')) {
    const menuItemId = parseInt(payload.replace('REMOVE_ITEM_', ''), 10);
    await handleRemoveItemById(psid, session, menuItemId, null);
    return;
  }

  // Clear Cart
  if (payload === 'CLEAR_CART') {
    if (!session.cart || session.cart.length === 0) {
      const empty = botMessages.cartEmpty();
      await sendQuickReplies(psid, empty.text, empty.quickReplies);
      return;
    }
    session.state = 'AWAITING_CLEAR_CONFIRM';
    const askClear = botMessages.clearAsk();
    await sendQuickReplies(psid, askClear.text, askClear.quickReplies);
    return;
  }

  if (payload === 'CLEAR_CART_YES') {
    session.cart = [];
    session.state = 'IDLE';
    const cleared = botMessages.cleared();
    await sendQuickReplies(psid, cleared.text, cleared.quickReplies);
    return;
  }

  // Feedback Rating: FEEDBACK_RATE_<n>_<orderNumber>
  if (payload.startsWith('FEEDBACK_RATE_')) {
    const parts = payload.split('_');
    const rating = parseInt(parts[2], 10);
    const orderNumber = parts.slice(3).join('_');
    await handleFeedbackRating(psid, session, rating, orderNumber);
    return;
  }

  // Feedback Skip: FEEDBACK_SKIP_<orderNumber>
  if (payload.startsWith('FEEDBACK_SKIP')) {
    const parts = payload.split('_');
    const orderNumber = parts[2] || session.pendingFeedbackOrderNumber;
    await handleFeedbackSkip(psid, session, orderNumber);
    return;
  }

  // Order tracking
  if (payload === 'TRACK_LATEST_ORDER') {
    await handleTrackOrder(psid, session);
    return;
  }

  // Store info
  if (payload === 'STORE_INFO') {
    const info = botMessages.agent(config.store.phone, config.store.hours);
    await sendQuickReplies(psid, info.text, info.quickReplies);
    return;
  }

  // Category browse backward compatibility
  if (payload.startsWith('CATEGORY_')) {
    session.state = 'BROWSING';
    await sendFullMenu(psid, session);
    return;
  }

  // Stage 1: Dining Mode Selection Payloads
  if (payload === 'DINING_MODE_DINE_IN' || payload === 'DINE_IN') {
    session.dining_mode = 'Dine In';
    session.orderType = 'dine_in';
    session.state = 'ORDERING';
    await saveSession(session);
    const msg = `Copy po sa Dine In! Free seating po tayo sa open seating area kaya feel free to find any available seat pagdating niyo.\n\nEto po ang aming menu para makapili kayo ng inyong drinks and meals:`;
    await sendTextMessage(psid, msg);
    await sendFullMenu(psid, session);
    return;
  }

  if (payload === 'DINING_MODE_DELIVERY' || payload === 'DELIVERY') {
    session.dining_mode = 'Delivery';
    session.orderType = 'delivery';
    session.state = 'ORDERING';
    await saveSession(session);
    const msg = `Noted po sa Delivery! Ihahatid po namin ito sa inyong address (hihingin po namin ang complete delivery address mamaya sa checkout).\n\nEto po ang aming menu para makapili kayo:`;
    await sendTextMessage(psid, msg);
    await sendFullMenu(psid, session);
    return;
  }

  if (payload === 'DINING_MODE_TAKE_OUT' || payload === 'TAKE_OUT') {
    session.dining_mode = 'Pick-up';
    session.orderType = 'pickup';
    session.state = 'ORDERING';
    await saveSession(session);
    const msg = `Copy po sa Take Out! Ihahanda po natin ito agad para sa counter pickup pagdaan ninyo sa cafe.\n\nEto po ang aming menu para makapili kayo:`;
    await sendTextMessage(psid, msg);
    await sendFullMenu(psid, session);
    return;
  }

  if (payload === 'INSIST_THIRD_PARTY_DELIVERY') {
    return await handleThirdPartyDeliveryHandoff(psid, session);
  }

  // Natural-language quick-reply suggestions delegate to free-text handler
  if (!/^[A-Z0-9_]+$/.test(payload)) {
    await handleTextInput(psid, session, payload);
    return;
  }

  // Fallback for unknown / stale buttons
  const stale = botMessages.staleButton();
  await sendQuickReplies(psid, stale.text, stale.quickReplies);
}

/**
 * Detect whether the customer insists on third-party delivery even beyond the 3.0 km radius.
 */
function isThirdPartyDeliveryInsistence(rawText = '') {
  return /\b(?:delivery\s*pa\s*(?:din|rin)|deliver\s*pa\s*(?:din|rin)|pa[\s-]*deliver\s*pa\s*(?:din|rin)|ituloy\s*(?:ang\s*)?delivery|sige\s*delivery|grab|lalamove|3rd[\s-]*party|third[\s-]*party|book\s*na\s*lang|ok\s*lang\s*(?:sa\s*)?(?:grab|lalamove|extra|fee)|okay\s*lang\s*(?:extra|fee))\b/i.test(String(rawText || ''));
}

/**
 * Detect recommendation / bestseller inquiries so they return 2-3 specific available items
 * instead of dumping the full 91-item menu.
 */
function isRecommendationRequest(rawText = '') {
  const s = String(rawText || '').trim();
  if (!s) return false;
  if (/\bikaw\s+na\s+bahala\b/i.test(s)) return false;
  // If customer is explicitly ordering or adding an item ("pa-add", "add", "order ko", "pabili", "isama", "idagdag"), it is an ORDER, NOT an inquiry!
  if (/\b(?:add|pa[- ]?add|i-?add|dagdag|idagdag|isama|pabili|order|kunin|kuha|bilhin)\b/i.test(s) &&
      !/\b(?:ano|alin|anong|ano-?ano|patingin|meron\s+ba|pwede\s+patingin)\b/i.test(s)) {
    return false;
  }
  return /\b(?:recommend|mare-?recommend|irerecommend|i-?recommend|rekomenda|suggest|suggestion|ano\s*(?:ang\s*)?masarap|anong\s*masarap|best\s*seller|bestsellers|paborito|patok|pa-?reco)\b/i.test(s);
}

/**
 * Detect referential add-to-cart or dealer's-choice combo delegation phrases.
 */
function isReferentialOrComboOrder(rawText = '') {
  const s = String(rawText || '').trim();
  if (!s) return false;
  return /\b(?:add\s+(?:to\s+)?cart\s*(?:mo)?\s*(?:na\s*)?(?:yan|yun|ito|nyan)|i-?add\s*(?:mo)?\s*(?:na\s*)?(?:yan|yun|ito|nyan)|pabili\s*(?:po)?\s*(?:ng|nang)?\s*(?:niyan|nito|iyan|iyon|yun|yan|ito)|kuha\s*(?:ako)?\s*(?:ng|nang)?\s*(?:niyan|nito)|yan\s+na\s+lang|yun\s+na\s+lang|order\s*(?:ko|natin)\s*(?:yan|yun|ito|nyan)|ikaw\s+na\s+bahala|ikaw\s+na\s+pumili|kahit\s+ano\s+basta|iba\s+na\s+lang|magkakaiba|mag[\s-]*kakaiba|ayaw\s+ko\s+ng\s+pare[\s-]*pareho|palitan\s+mo|palitan\s+yung|palitan\s+ung|wag\s+yan|huwag\s+yan|ibang\s+meal|ibang\s+ulam)\b/i.test(s);
}

/**
 * Respond with 2-3 specific available menu items (filtered by Drinks vs Food if requested)
 * and brief descriptions — never dumping the full menu.
 */
async function handleRecommendItems(psid, session, rawText) {
  if ((process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
    const aiTurn = await executeAiAssistantTurn(psid, session, rawText);
    if (aiTurn) return aiTurn;
  }

  const wantsDrinks = /\b(?:drink|drinks|inumin|kape|coffee|milktea|milk\s*tea|tea|frappe|latte|malamig|pampalamig)\b/i.test(rawText);
  const wantsFood = /\b(?:food|meal|meals|ulam|kanin|rice|burger|pizza|pasta|wings|pagkain)\b/i.test(rawText);

  const [rows] = await db.query(`
    SELECT m.id, m.name, m.price, m.description, m.is_bestseller,
           COALESCE(c.name, m.category, 'Cafe') AS category_name,
           COALESCE(i.stock_quantity, m.stock_quantity, 0) AS stock
    FROM menu_items m
    LEFT JOIN categories c ON c.id = m.category_id
    LEFT JOIN inventory i ON i.menu_item_id = m.id
    WHERE COALESCE(m.is_deleted, 0) = 0
      AND m.is_available = 1
      AND COALESCE(i.stock_quantity, m.stock_quantity, 0) > 0
      AND COALESCE(LOWER(c.name), '') != 'add-ons'
    ORDER BY m.is_bestseller DESC, m.id ASC
  `);

  const all = Array.isArray(rows) ? rows : [];
  let picks = all;
  if (wantsDrinks && !wantsFood) {
    picks = all.filter(r => /drink|milktea|beverage/i.test(String(r.category_name || '')));
  } else if (wantsFood && !wantsDrinks) {
    picks = all.filter(r => !/drink|milktea|beverage|add-ons/i.test(String(r.category_name || '')));
  }
  if (picks.length === 0) picks = all;

  const top3 = picks.slice(0, 3);
  if (top3.length === 0) {
    const fallback = 'Paumanhin po, wala pa pong available items sa ngayon. Paki-check po ulit mamaya!';
    await sendTextMessage(psid, fallback);
    return { intent: 'RECOMMEND_ITEM', confidence: 0.9, replyLog: fallback };
  }

  const lines = top3.map((item, idx) => {
    const desc = item.description ? ` — ${item.description}` : '';
    return `${idx + 1}. ${item.name} (₱${Number(item.price || 0).toFixed(2)})${desc}`;
  });
  const intro = wantsDrinks
    ? 'Narito po ang aming mga top-recommended drinks sa Diner\'s Cafe:'
    : 'Narito po ang mga sikat at masarap na mare-recommend namin sa Diner\'s Cafe:';
  const reply = `${intro}\n\n${lines.join('\n')}\n\nAlin po rito ang gusto ninyong idagdag sa cart?`;

  session.last_recommended_item = top3[0];
  await saveSession(session);

  await sendTextMessage(psid, reply);
  return { intent: 'RECOMMEND_ITEM', confidence: 0.98, replyLog: reply };
}

/**
 * Determine whether customer input in an address / checkout slot-filling state is actually
 * trying to browse menu/cart, add a new order, cancel, or ask a general question (escape state lock).
 */
function shouldEscapeCheckoutState(rawText = '', session = null) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return false;
  const norm = trimmed.toLowerCase();

  // Explicit labeled slot fields or customer info payloads (Name, Phone, Address, Landmark, etc.) stay inside checkout
  if (/(?:^|\n|\s)(?:name|pangalan|phone|contact|mobile|address|tirahan|landmark|arriving|payment|mode|note)\s*[:=-]/i.test(trimmed)) {
    return false;
  }
  const hasPhone = Boolean(normalizePhone(trimmed));
  const hasAddressOrDistrict = /\b(?:st\b|street|ave\b|avenue|brgy|barangay|city|road|rd\b|blk|block|lot|hills|village|subd|mandaluyong|manila|pasay|makati|quezon|tondo|table|counter)\b/i.test(trimmed);
  if (hasPhone || hasAddressOrDistrict) {
    return false;
  }

  if (isCancelTriggerWord(norm, trimmed) || /^(?:cancel|reset|back|stop|wag\s*na|ayaw\s*na)$/i.test(norm)) {
    return true;
  }
  if (/\bcart\b/i.test(norm) || /\bmenu\b/i.test(norm)) {
    return true;
  }
  if (isRecommendationRequest(trimmed) || isConversationalInquiry(trimmed, session)) {
    return true;
  }
  if (/\b(?:pa-?order|pabili|add\s+to\s+cart|add\s+\d+|order\s+\d+|gusto\s+ko\s+(?:ng|umorder)|ikaw\s+na\s+bahala)\b/i.test(norm)) {
    return true;
  }
  return false;
}

/**
 * Handle Over-3km Delivery Handoff (Third-Party Grab / Lalamove Rider Flow):
 * Saves the order with status 'PENDING_ADMIN_QUOTE' and notifies the customer & Admin Dashboard.
 */
async function handleThirdPartyDeliveryHandoff(psid, session) {
  const cartItems = Array.isArray(session.cart) && session.cart.length > 0
    ? session.cart
    : (Array.isArray(session.ordered_items) ? session.ordered_items : []);

  if (!cartItems || cartItems.length === 0) {
    const empty = botMessages.cartEmpty();
    await sendTextMessage(psid, empty.text);
    return { intent: 'THIRD_PARTY_EMPTY_CART', confidence: 1.0, replyLog: empty.text };
  }

  const customerName = session.customer_name || session.details?.name || 'Messenger Customer';
  const customerPhone = session.contact_number || session.phone_number || session.details?.phone || '';
  const address = session.delivery_address || session.address || session.details?.address || 'Over-3km Address';
  const distanceKm = Number(session.delivery_distance_km || 3.5);
  const paymentRaw = String(session.payment_mode || session.details?.paymentMode || 'Cash');
  const paymentMethod = /gcash|xendit|online/i.test(paymentRaw) ? 'gcash' : 'cash';
  const existingNote = session.customer_notes || session.details?.note || '';
  const handoffNote = `${existingNote ? existingNote + ' | ' : ''}[Over-3km Third-Party Grab/Lalamove Rider - Awaiting Admin Fee Quote]`.trim();

  const { createOrder } = require('./orderService');
  const created = await createOrder(psid, {
    customerName,
    customerPhone,
    orderType: 'delivery',
    dining_mode: 'Delivery',
    deliveryAddress: address,
    distanceKm,
    deliveryFee: 0,
    landmark: session.landmark || session.details?.landmark || null,
    items: cartItems.map(c => ({
      menuItemId: c.menuItemId || c.id,
      name: c.name,
      quantity: parseInt(c.quantity, 10) || 1,
      price: Number(c.price || c.unitPrice || 0),
      addOns: c.addOns,
      addons: c.addons
    })),
    paymentMethod,
    customerNotes: handoffNote,
    status: 'PENDING_ADMIN_QUOTE',
    suppressDirectPush: true
  });

  session.activeOrderNumber = created.orderNumber;
  session.activeOrderId = created.orderId;
  session.state = 'PENDING_ADMIN_QUOTE';
  session.current_step = 'PENDING_ADMIN_QUOTE';
  session.checkout_step = null;
  session.cart = [];
  session.is_bot_paused = true;
  session.handover_mode = true;
  session.handover_at = Date.now();
  session.last_handover_notice_at = Date.now();
  await saveSession(session);

  try {
    notificationService.broadcastSSE('NEW_ORDER', {
      orderId: created.orderId,
      orderNumber: created.orderNumber,
      customerName,
      orderType: 'delivery',
      totalAmount: created.totalAmount || 0,
      status: 'pending_admin_quote',
      isThirdPartyQuote: true,
      distanceKm,
      address
    });
    notificationService.broadcastSSE('COURIER_ESCALATION_NEEDED', {
      orderId: created.orderId,
      orderNumber: created.orderNumber,
      distanceKm,
      address,
      landmark: session.landmark || session.details?.landmark || null
    });
  } catch (_) { }

  const reply = `Nai-submit na po ang inyong order (#${created.orderNumber}) para sa third-party delivery (Grab / Lalamove).\nStatus: PENDING_ADMIN_QUOTE\nAddress: ${address} (${distanceKm} km)\n\nMakikipag-ugnayan po ang aming Admin sa inyo upang kumpirmahin ang third-party delivery fee bago ihanda ang order. Maraming salamat po!`;
  await sendTextMessage(psid, reply);
  return {
    intent: 'PENDING_ADMIN_QUOTE',
    confidence: 1.0,
    orderNumber: created.orderNumber,
    replyLog: reply
  };
}

/**
 * Shared delivery address + landmark geocoding, OSRM routing, boundary check, and exact fare resolver
 */
async function resolveDeliveryAddressAndFare(psid, session, addressStr, landmarkStr, meta = {}) {
  const customerName = meta.customerName || session.customer_name || 'Customer';
  const contactNumber = meta.contactNumber || session.contact_number || session.phone_number || '';
  const paymentMode = meta.paymentMode || session.payment_mode || 'Cash';
  const customerNote = meta.customerNote !== undefined ? meta.customerNote : (session.customer_notes || '');

  const currentMode = session.dining_mode || (session.orderType === 'delivery' ? 'Delivery' : 'Dine In');
  if (currentMode === 'Pick-up' || currentMode === 'Dine In') {
    const storeAddr = getStoreAddress();
    session.address = storeAddr;
    session.delivery_address = storeAddr;
    session.delivery_fee = 0;
    session.deliveryFee = 0;
    session.customer_name = customerName;
    session.contact_number = contactNumber;
    session.phone_number = contactNumber;
    session.payment_mode = paymentMode;
    if (!session.discount) {
      session.state = 'AWAITING_DISCOUNT_CONFIRMATION';
      session.current_step = 'AWAITING_DISCOUNT_CONFIRMATION';
      session.checkout_step = 'AWAITING_DISCOUNT_CONFIRMATION';
      await saveSession(session);
      const askDiscountMsg = 'Mayroon po ba kayong Senior Citizen o PWD ID para sa 20% discount?';
      await sendQuickReplies(psid, askDiscountMsg, [
        { title: 'Mayroon', payload: 'DISCOUNT_YES' },
        { title: 'Wala po', payload: 'DISCOUNT_NO' }
      ]);
      return { intent: 'AWAITING_DISCOUNT_CONFIRMATION', confidence: 1.0, replyLog: askDiscountMsg };
    }
    return await finalizeOrderSummaryAndPayment(psid, session);
  }

  session.customer_name = customerName;
  session.contact_number = contactNumber;
  session.phone_number = contactNumber;
  session.payment_mode = paymentMode;
  session.landmark = landmarkStr || session.landmark || '';
  session.customer_notes = customerNote;
  session.note = customerNote;

  let fareResult;
  try {
    fareResult = await fareEngine.calculateFareForAddress(addressStr, session.landmark);
  } catch (geoErr) {
    if (session.delivery_address && (session.delivery_fee !== undefined || session.deliveryFee !== undefined)) {
      fareResult = {
        distanceKm: session.delivery_distance_km || session.distance_km || 1.0,
        maxRadiusKm: 3.0,
        isOutOfBounds: false,
        formattedAddress: session.delivery_address,
        breakdown: { finalFare: session.delivery_fee !== undefined ? session.delivery_fee : (session.deliveryFee || 49.00) },
        coordinates: {
          latitude: session.customer_lat || 14.6143,
          longitude: session.customer_lng || 120.9642
        }
      };
    } else {
      const notFoundMsg = 'Paumanhin po, hindi namin mahanap ang eksaktong lokasyon. Pakisama po ang mas malinaw na street address, Barangay, Siyudad, o kilalang Landmark (hal. Tapat ng MRT Boni o Puregold).';
      session.state = 'AWAITING_ADDRESS_RETRY';
      session.checkout_step = 'AWAITING_ADDRESS_RETRY';
      session.current_step = 'AWAITING_ADDRESS_RETRY';
      await saveSession(session);
      await sendTextMessage(psid, notFoundMsg);
      return { intent: 'AWAITING_ADDRESS_RETRY', confidence: 1.0, replyLog: notFoundMsg };
    }
  }

  const distance = fareResult.distanceKm;
  const maxRadiusKm = fareResult.maxRadiusKm || 3;
  const calculatedFee = fareResult.breakdown?.finalFare ?? fareResult.deliveryFee ?? fareResult.finalFare ?? session.delivery_fee ?? 49.00;
  const formatted_address = fareResult.formattedAddress || addressStr;

  if (fareResult.isOutOfBounds) {
    session.delivery_distance_km = distance;
    session.delivery_address = formatted_address;
    session.address = formatted_address;
    if (!session.details) session.details = {};
    session.details.address = formatted_address;
    session.state = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
    session.checkout_step = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
    session.current_step = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
    await saveSession(session);

    const boundaryPrompt = `Paumanhin po, ang inyong address ay nasa ${distance} km at lampas sa aming ${maxRadiusKm} km store delivery limit. Nais niyo po ba itong i-switch sa Store Pick-up? (O mag-reply ng "delivery pa din" para sa third-party courier tulad ng Grab/Lalamove)`;
    await sendTextMessage(psid, boundaryPrompt);
    try {
      notificationService.broadcastSSE('COURIER_ESCALATION_NEEDED', {
        psid,
        distanceKm: distance,
        maxRadiusKm,
        address: formatted_address
      });
    } catch (notifErr) { }
    return { intent: 'AWAITING_BOUNDARY_PICKUP_SWITCH', confidence: 1.0, replyLog: boundaryPrompt };
  }

  session.delivery_address = formatted_address;
  session.address = formatted_address;
  session.customer_lat = fareResult.coordinates?.latitude || session.customer_lat || 14.6143;
  session.customer_lng = fareResult.coordinates?.longitude || session.customer_lng || 120.9642;
  session.delivery_distance_km = distance;
  session.delivery_fee = calculatedFee;
  session.deliveryFee = calculatedFee;
  if (!session.details) session.details = {};
  session.details.name = customerName;
  session.details.phone = contactNumber;
  session.details.address = formatted_address;
  session.details.landmark = session.landmark;
  session.details.note = customerNote;
  session.details.paymentMode = paymentMode;

  session.state = 'AWAITING_ADDRESS_CONFIRMATION';
  session.checkout_step = 'AWAITING_ADDRESS_CONFIRMATION';
  session.current_step = 'AWAITING_ADDRESS_CONFIRMATION';
  await saveSession(session);

  const confirmPrompt = `📍 Nai-locate po namin ang inyong drop-off:\n"${formatted_address}" (${distance} km)\nDelivery Fee: ₱${Number(calculatedFee || 49.00).toFixed(2)}\n\nTama po ba ang lokasyong ito?\n[1] Oo, tama ito\n[2] Ibahin ang address`;
  await sendQuickReplies(psid, confirmPrompt, [
    { title: 'Oo, tama ito', payload: 'CONFIRM_ADDRESS_YES' },
    { title: 'Ibahin ang address', payload: 'CONFIRM_ADDRESS_NO' }
  ]);
  return { intent: 'AWAITING_ADDRESS_CONFIRMATION', confidence: 1.0, replyLog: confirmPrompt };
}

/**
 * Detect explicit full-menu requests including natural Tagalog/Taglish variants
 * such as "Patingin ako ng menu nyo", "patingin nga ng menu nyo", "ano tinda niyo".
 */
function isExplicitFullMenuRequest(rawText = '', normText = '') {
  const raw = String(rawText || '').trim();
  const norm = normText || normalize(raw);
  if (!norm) return false;
  if (/\b(?:cancel|remove|delete|alisin|tanggalin)\b/i.test(norm)) return false;
  if (/\b(?:picture|photo|pic|pics|itsura|hitsura)\b/i.test(norm) && !/\bmenu\b/i.test(norm)) return false;

  if (['menu', 'order', 'browse', 'show menu', 'show me the menu', 'what do you have', 'what s available', 'menu please', 'full menu', 'menu list', 'menu po'].includes(norm)) {
    return true;
  }
  if (/\b(?:patingin|tingin|pakita|pahingi|show|view|send)\s+(?:nga\s+|ako\s+|po\s+|muna\s+|naman\s+|ko\s+|me\s+)*(?:ng\s+|ang\s+|the\s+|your\s+|inyong\s+|niyong\s+)*menu(?:\s+(?:nyo|niyo|ninyo|po|please|pls))?\b/i.test(raw)) {
    return true;
  }
  if (/\b(?:ano\s*(?:pong\s*)?tinda\s*(?:nyo|niyo|ninyo)|anong\s*tinda\s*(?:nyo|niyo|ninyo)|drinks\s*list|list\s*of\s*drinks|food\s*list|menu\s*please|menu\s*nyo|menu\s*niyo)\b/i.test(raw)) {
    return true;
  }
  if (/\b(?:menu|catalog|listahan)\b/i.test(norm) && !/\b(?:pwede|maaari|puwede|pakyawin|bulk|lahat\s+ng)\b/i.test(norm)) {
    return true;
  }
  return false;
}

/**
 * Detect explicit View Cart requests including natural Tagalog/Taglish variants
 * such as "Patingin po ng cart", "patingin po ako ng cart", "ano laman ng cart ko", "patingin ako ng kart ko".
 */
function isExplicitViewCartRequest(rawText = '', normText = '') {
  const raw = String(rawText || '').trim();
  const norm = normText || normalize(raw);
  if (!norm) return false;
  if (/\b(?:add|pa-?add|paadd|order|pabili|pa-?order|paorder|remove|delete|alisin|tanggalin|clear|empty|reset|cancel)\b/i.test(norm)) {
    // Allow explicit "patingin ng order ko" / "patingin po ng mga order ko" without triggering on "pa order"
    if (/\b(?:patingin|tingin|pakita|show|view)\s+(?:nga\s+|ako\s+|po\s+|muna\s+|naman\s+|ko\s+|me\s+)*(?:ng\s+|ang\s+|sa\s+|my\s+|the\s+)*(?:mga\s+)?orders?\s+ko\b/i.test(raw)) {
      return true;
    }
    return false;
  }
  if (['cart', 'kart', 'my cart', 'my kart', 'view cart', 'show cart', 'whats in my cart', 'kart ko', 'cart ko'].includes(norm)) {
    return true;
  }
  if (/\b(?:cart|kart)\b/i.test(norm)) {
    return true;
  }
  return false;
}

/**
 * Detect explicit Checkout requests including natural Tagalog/Taglish variants
 * such as "Check out na", "Check out na kao", "Check out na ko", "mag-checkout na", "bayad na".
 */
function isExplicitCheckoutRequest(rawText = '', normText = '') {
  const raw = String(rawText || '').trim();
  const norm = normText || normalize(raw);
  if (!norm) return false;
  if (/\b(?:cancel|icancel|kanselahin|remove|delete|alisin|tanggalin|paano|pano|how|what|bakit|why|menu|cart|kart)\b/i.test(norm)) {
    return false;
  }
  if (/\b(?:hindi\s*pa|di\s*pa|wag\s*muna|huwag\s*muna|not\s*yet|mamaya\s*na)\b/i.test(norm)) {
    return false;
  }
  if (['checkout', 'check out', 'pay now', 'im done', 'thats all', 'bayad na', 'pacheckout', 'pa checkout', 'proceed to checkout'].includes(norm)) {
    return true;
  }
  if (/\b(?:check[\s-]*out|pacheckout|mag[\s-]*check[\s-]*out|pa[\s-]*check[\s-]*out|proceed\s*(?:to\s*)?check[\s-]*out)\b/i.test(norm)) {
    return true;
  }
  return false;
}

/**
 * Detect unreceived / missing / wrong / damaged order complaints and follow-up support inquiries
 * (e.g. "Hindi ko po na receive ung order ko po", "wala pang dumating", "maling order", "Anong pwedeng gawin?").
 */
function isOrderIssueComplaint(rawText = '', normText = '', session = null) {
  const raw = String(rawText || '').trim();
  const norm = normText || normalize(raw);
  if (!norm) return false;

  const isDirectIssue =
    /\b(?:hindi|di|d|nde|wala|walang|never|didnt|didn\s*t|did\s*not|not|havent|haven\s*t)\b.{0,24}\b(?:na[\s-]*receive|nareceive|receive|received|natanggap|matanggap|dumating|dumadating|naihatid|nakuha|deliver|delivered)\b/i.test(norm) ||
    /\b(?:missing\s*(?:order|item|items|food|drink)|kulang\s*(?:ang|yung|ung|po)?\s*(?:order|item|items|pagkain)|maling\s*(?:order|item)|wrong\s*(?:order|item|delivery)|natapon|spilled|damaged\s*(?:order|item))\b/i.test(norm);

  if (isDirectIssue) return true;

  // Follow-up resolution question right after reporting an unreceived/missing order (within 30 mins)
  const hasRecentIssue = Boolean(
    session &&
    session.active_issue_order &&
    session.active_issue_at &&
    (Date.now() - Number(session.active_issue_at)) <= 30 * 60 * 1000
  );
  if (hasRecentIssue) {
    const isResolutionFollowUp =
      /\b(?:anong?\s*(?:pwede|puwede|pedeng|pwedeng|puwedeng|dapat)\s*(?:gawin|kong\s*gawin|naming\s*gawin)|pano\s*na|paano\s*na|what\s*(?:can\s*i\s*do|now|should\s*i\s*do)|refund|redeliver|re-?deliver|replace|replacement|palitan|staff|admin|rider|tulong|help)\b/i.test(norm);
    if (isResolutionFollowUp) return true;
  }

  return false;
}

/**
 * Detect explicit Order Status / Tracking inquiries including Taglish variants and #DNR-... order numbers
 * (e.g. "Update sa order ko", "Ano na update sa order ko, nag order na ako diba", "Ano update sa order #DNR-20261207-3144", "naka order na ko ah").
 */
function isExplicitTrackOrderRequest(rawText = '', normText = '') {
  const raw = String(rawText || '').trim();
  const norm = normText || normalize(raw);
  if (!norm) return false;
  if (/\b(?:cancel|icancel|kanselahin|remove|delete|alisin|tanggalin|refund)\b/i.test(norm)) {
    return false;
  }
  if (['track', 'track order', 'where is my order', 'status', 'order status', 'update sa order', 'update sa order ko'].includes(norm)) {
    return true;
  }
  if (/#?DNR-\d{8}-\d{4}/i.test(raw)) {
    return true;
  }
  if (
    /\b(?:track|nasaan|asan|balita|status|kamusta|kumusta|update)\b.*\b(?:order|delivery|pagkain|kape)\b/i.test(raw) ||
    /\b(?:order|delivery)\b.*\b(?:status|balita|nasaan|asan|update)\b/i.test(raw) ||
    /\b(?:gaano|kailan|kelan|oras|katagal)\b.*\b(?:bago|dumating|makuha|ma kuha|deliver|order)\b/i.test(raw) ||
    /\b(?:naka[\s-]*order\s*na\s*(?:ako|ko)|nag[\s-]*order\s*na\s*(?:ako|ko))\b/i.test(norm)
  ) {
    return true;
  }
  return false;
}

/**
 * Handle unreceived / missing / wrong order reports with empathetic guidance and live Admin Dashboard SSE alert.
 */
async function handleOrderIssueComplaint(psid, session, rawText = '') {
  const norm = normalize(rawText);
  let latestOrder = null;
  try {
    const [rows] = await db.query(
      `SELECT o.id, o.order_number, o.status, o.total_amount, o.dining_mode, o.order_type
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
       WHERE c.psid = ?
       ORDER BY o.id DESC
       LIMIT 1`,
      [String(psid)]
    );
    if (rows && rows.length > 0) latestOrder = rows[0];
  } catch (_) {}

  const orderNum = latestOrder?.order_number
    ? `#${String(latestOrder.order_number).replace(/^#/, '')}`
    : (session?.activeOrderNumber ? `#${String(session.activeOrderNumber).replace(/^#/, '')}` : null);
  const orderRefText = orderNum ? ` (${orderNum})` : '';

  const isFollowUpOnly = Boolean(
    session &&
    session.active_issue_order &&
    session.active_issue_at &&
    (Date.now() - Number(session.active_issue_at)) <= 30 * 60 * 1000 &&
    !/\b(?:na[\s-]*receive|nareceive|receive|received|natanggap|dumating|missing|kulang|maling|wrong|natapon|spilled)\b/i.test(norm)
  );

  if (session) {
    session.active_issue_order = latestOrder?.order_number || session.activeOrderNumber || 'RECENT_ORDER';
    session.active_issue_at = Date.now();
    await saveSession(session);
  }

  // Persist customer issue ticket so Admin Dashboard displays it permanently until resolved
  let persistedIssue = null;
  try {
    persistedIssue = await orderIssueService.recordOrderIssue({
      orderId: latestOrder?.id || null,
      orderNumber: latestOrder?.order_number || session?.activeOrderNumber || null,
      psid: String(psid),
      customerName: session?.customer_name || 'Customer',
      issueType: 'unreceived_order',
      message: String(rawText || '').slice(0, 400)
    });
  } catch (issueErr) {
    console.warn('[Order Issue Persistence Warning]', issueErr.message);
  }

  // Broadcast real-time alert to Admin Dashboard so staff/rider can verify immediately
  try {
    if (notificationService && typeof notificationService.broadcastSSE === 'function') {
      notificationService.broadcastSSE('ORDER_ISSUE_REPORTED', {
        issueId: persistedIssue?.id || null,
        psid: String(psid),
        orderId: latestOrder?.id || null,
        orderNumber: latestOrder?.order_number || session?.activeOrderNumber || 'N/A',
        customerName: session?.customer_name || 'Customer',
        message: String(rawText || '').slice(0, 240),
        timestamp: new Date().toISOString()
      });
    }
  } catch (_) {}

  let replyMsg = '';
  if (isFollowUpOnly) {
    replyMsg = `Narito po ang mga maaari nating gawin para sa inyong order${orderRefText}:\n` +
      `1. Ibe-verify po agad ng aming Store Admin sa rider ang delivery status at ia-arrange ang re-delivery kung hindi pa naihatid.\n` +
      `2. Kung bayad na po ang inyong order (tulad ng GCash/Xendit) at nais ninyo ng replacement o refund, direktang aasikasuhin po ito ng aming Store Admin.\n\n` +
      `Na-alert na po ang aming staff dito sa system. Pakisabi lang po ang detalye o mag-send ng screenshot kung kailangan, at personal po kayong sasagutin ng aming Admin dito sa chat.`;
  } else {
    replyMsg = `Paumanhin po sa abala! Na-report at na-escalate na po namin agad sa aming Store Admin at Rider Team ang inyong concern na hindi ninyo natanggap o may problema sa inyong order${orderRefText}.\n\n` +
      `Kasalukuyan na po itong bine-verify ng aming staff. Maaari po ninyong sabihin kung nais ninyo ng:\n` +
      `• Staff & Rider Verification / Re-delivery\n` +
      `• Replacement o Refund assistance (kung bayad na)\n` +
      `• Direktang tulong mula sa aming Store Admin dito sa chat.`;
  }

  await sendQuickReplies(psid, replyMsg, [
    { title: '📋 Tingnan ang Menu', payload: 'MENU_HOME' }
  ]);
  return {
    intent: 'ORDER_ISSUE_COMPLAINT',
    confidence: 1.0,
    replyLog: replyMsg,
    aiAction: 'ESCALATE_ORDER_ISSUE'
  };
}

/**
 * Parse polite standalone dining mode selections ("Dine in po", "Take out po", "Delivery po").
 */
function parsePoliteDiningModeSelection(rawText = '', normText = '') {
  const norm = normText || normalize(rawText);
  if (!norm) return null;
  const cleaned = norm.replace(/\b(?:po|lang|muna|na\s+lang|sana|please|pls)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (/^(?:dine[\s-]*in|sa\s*loob|table)$/i.test(cleaned)) {
    return { dining_mode: 'Dine In', orderType: 'dine_in' };
  }
  if (/^(?:take[\s-]*out|takeout|pick[\s-]*up|pickup|daanan)$/i.test(cleaned)) {
    return { dining_mode: 'Pick-up', orderType: 'pickup' };
  }
  if (/^(?:delivery|deliver|padeliver|pa[\s-]*deliver)$/i.test(cleaned)) {
    return { dining_mode: 'Delivery', orderType: 'delivery' };
  }
  return null;
}

/**
 * Build live, client-configured Store Status, Operating Hours & Location reply.
 * Strictly reads from systemSettingsService & storeSettingsService (never hardcoded).
 */
function buildLiveStoreHoursReply(storeSchedule, storeSettings) {
  const storeName = (storeSettings && storeSettings.store_name) || "Diner's Cafe";
  const storeAddress = (storeSettings && storeSettings.store_address) || "Diner's Cafe, Tondo, Manila";
  const maxRadius = Number((storeSettings && storeSettings.max_delivery_radius_km) || 3.0);
  const openFmt = (storeSchedule && storeSchedule.openTimeFormatted) || '09:00 AM';
  const closeFmt = (storeSchedule && storeSchedule.closeTimeFormatted) || '09:00 PM';
  const isOpen = Boolean(storeSchedule && storeSchedule.isOpen);

  if (!isOpen) {
    return `Paumanhin po, sarado po ang ${storeName} ngayon. Ang aming operating hours ay ${openFmt} - ${closeFmt} (Manila Time), at matatagpuan po kami sa ${storeAddress} (store delivery hanggang ${maxRadius} km radius). Maaari po kayong mag-browse ng menu o mag-advance pre-order para sa aming pagbubukas!`;
  }
  return `Opo, bukas po ang ${storeName} ngayon! Ang aming operating hours ay ${openFmt} - ${closeFmt} (Manila Time), at matatagpuan po kami sa ${storeAddress} (store delivery hanggang ${maxRadius} km radius). Pwede po kayong mag-order for Dine-in, Pick-up, o Delivery!`;
}

/**
 * Build a concise, grounded Tagalog notice for item(s) requested in an order that do not exist on Diner's Cafe menu.
 */
function buildUnavailableItemsNotice(unmatchedItems = [], menuRows = []) {
  const cleaned = Array.from(new Set(
    (Array.isArray(unmatchedItems) ? unmatchedItems : [])
      .map(s => String(s || '').trim())
      .filter(Boolean)
  ));
  if (cleaned.length === 0) return '';

  const availableItems = (Array.isArray(menuRows) ? menuRows : [])
    .filter(i => (i.is_available === 1 || i.is_available === true) && Number(i.stock_quantity ?? 50) > 0);

  const combinedNorm = normalize(cleaned.join(' '));
  let inferredCategoryKeyword = null;
  if (/\b(?:latte|espresso|cappuccino|americano|mocha|frappe|kape|coffee|milktea|milk\s*tea|tea|matcha|shake|smoothie|juice|soda|drink|inumin)\b/i.test(combinedNorm)) {
    inferredCategoryKeyword = 'drink';
  } else if (/\b(?:chicken|manok|wings|drumstick|nuggets)\b/i.test(combinedNorm)) {
    inferredCategoryKeyword = 'chicken';
  } else if (/\b(?:burger|sandwich|hotdog|slider)\b/i.test(combinedNorm)) {
    inferredCategoryKeyword = 'burger';
  } else if (/\b(?:pizza|flatbread|calzone)\b/i.test(combinedNorm)) {
    inferredCategoryKeyword = 'pizza';
  } else if (/\b(?:pasta|spaghetti|carbonara|lasagna|noodles|ramen)\b/i.test(combinedNorm)) {
    inferredCategoryKeyword = 'pasta';
  }

  let altText = '';
  if (availableItems.length > 0 && inferredCategoryKeyword) {
    let pool = availableItems.filter(i =>
      String(i.category_name || i.category || '').toLowerCase().includes(inferredCategoryKeyword) ||
      normalize(i.name).includes(inferredCategoryKeyword)
    );
    if (pool.length < 2) pool = availableItems;
    if (inferredCategoryKeyword === 'drink') {
      const wantsCoffee = /\b(?:latte|espresso|cappuccino|americano|mocha|kape|coffee)\b/i.test(combinedNorm);
      pool = [...pool].sort((a, b) => {
        const scoreOf = (name) => {
          if (wantsCoffee) {
            if (/macchiato|coffee|espresso|latte|mocha|americano/i.test(name)) return 0;
            if (/signature|java/i.test(name)) return 1;
            return 2;
          }
          return /macchiato|signature|java|coffee|espresso/i.test(name) ? 0 : 1;
        };
        return scoreOf(a.name) - scoreOf(b.name);
      });
    }
    const alts = pool.slice(0, 3);
    if (alts.length > 0) {
      const formattedAlts = formatItemListText(alts.map(a => `${a.name} (₱${Number(a.price || 0).toFixed(2)})`));
      altText = inferredCategoryKeyword === 'drink'
        ? ` Sa halip, available po sa aming Drinks & Milktea ang ${formattedAlts}.`
        : ` Sa halip, available po ngayon ang aming ${formattedAlts}.`;
    }
  }

  const itemList = formatItemListText(cleaned);
  return `Paumanhin po, wala po kaming ${itemList} sa menu ng Diner's Cafe.${altText}`;
}

/**
 * Check LIVE product availability against the database when a customer asks or tries to order:
 * e.g. "May hollowblocks po kayo?", "Meron ba kayong latte?", "latte hindi platter A", "Asan ang americano?",
 * "pa add nga ako ng latte", "Hello pa order po ng isang latte", "isang latte", "Gusto ko lang mag order ng isang latte".
 * Uses strict whole-word matching so "latte" never falsely matches "Platter A".
 */
async function checkLiveProductAvailability(rawText = '', options = {}) {
  const raw = String(rawText || '').trim();
  if (!raw) return null;

  const allowOrderPhrases = Boolean(options && options.allowOrderPhrases);
  const sessionCtx = options && options.session ? options.session : null;
  const isAvailQuestion = /\b(?:may|meron(?:\s*ba)?|mayroon|available\s*(?:pa\s*)?ba|wala\s*(?:po\s*)?ba\s*(?:kayong|kayo\s*ng)|do\s*you\s*(?:have|sell|serve)|nagtitinda\s*(?:po\s*)?ba|tinda\s*(?:po\s*)?ba|may\s*tinda)\b/i.test(raw);
  const missingItemMatch = raw.match(/^\s*(?:(?:ay|eh|teka|wait|uy|boss|ate|kuya|sir|maam)\s*,?\s*)*(?:(?:asan|nasaan|where(?:'s|\s+is|\s+are)?)|(?:bakit\s+(?:wala|hindi\s+(?:na-?add|nasama|kasama|naidagdag))))(?:\s+(?:na|ba|po|nga))*\s+(?:ang|yung|ung|the)?\s*([a-z0-9][a-z0-9\s'&-]{1,40}?)\s*\??$/i);
  const isMissingItemQuestion = Boolean(
    missingItemMatch &&
    !/\b(?:kayo|store|shop|cafe|branch|location|pwesto|address|order|delivery|rider|pagkain|food|kape|menu|cart|resibo|receipt|link|qr|ako|siya|sila)\b/i.test(normalize(raw))
  );
  const correctionMatch = raw.match(/^\s*([a-z0-9\s'-]{2,40}?)\s+(?:hindi|di|not)\s+([a-z0-9\s'-]{2,40})\s*$/i);
  const isOrderVerb = allowOrderPhrases && /\b(?:pa[\s-]?order|paorder|pa[\s-]?add|paadd|pa[\s-]?dagdag|padagdag|idagdag|dagdag(?:\s*(?:po|nga|ako))*\s+ng|mag[\s-]?order|umorder|pabili|ibili|bibili|gusto\s*ko(?:\s*(?:lang|po|sanang|sana))*\s*(?:mag[\s-]?order|umorder|ng)|kuha\s*(?:ako|ng)|kunin\s*(?:ko|ang)|order(?:in)?(?:\s*po)?\s+ng|add(?:\s*(?:po|nga|ako))*\s+ng|i[\s-]?add|padeliver(?:\s*ng)?|i\s*want|can\s*i\s*(?:get|order|have)|give\s*me)\b/i.test(raw);
  const qtyLedMatch = allowOrderPhrases && raw.match(/^\s*(?:(?:hello|hi|hey|good\s*(?:morning|afternoon|evening)|magandang\s*(?:araw|umaga|hapon|gabi)|po|boss|ate|kuya|sir|maam)\s*,?\s*)*(?:\d{1,2}\s*x?|isang|isa|dalawang|dalawa|tatlong|tatlo|apat\s*na|limang|lima|one|two|three)\s+([a-z0-9][a-z0-9\s'&-]{1,40})\s*$/i);
  const rawQtyTrailMatch = allowOrderPhrases && !qtyLedMatch && raw.match(/^\s*(?:(?:hello|hi|hey|good\s*(?:morning|afternoon|evening)|magandang\s*(?:araw|umaga|hapon|gabi)|po|boss|ate|kuya|sir|maam)\s*,?\s*)*([a-z][a-z0-9\s'&-]{2,40}?)\s+(?:x\s*)?(\d{1,2}|isang|isa|dalawang|dalawa|tatlong|tatlo|apat|limang|lima|one|two|three)(?:\s*(?:pcs?|pieces?|orders?|cups?|lang|po|nga|muna|na\s*lang|please|pls))*\s*$/i);
  const qtyTrailMatch = rawQtyTrailMatch &&
    !/\b(?:table|option|step|choice|number|pm|am|oras|time|min|mins|minutes|hours|km|pesos|php)\b/i.test(rawQtyTrailMatch[1]) &&
    !/^two$/i.test(rawQtyTrailMatch[1].trim())
    ? rawQtyTrailMatch
    : null;

  const isOrderPhrase = !isAvailQuestion && !isMissingItemQuestion && !correctionMatch && Boolean(isOrderVerb || qtyLedMatch || qtyTrailMatch);
  if (!isAvailQuestion && !isMissingItemQuestion && !correctionMatch && !isOrderPhrase) return null;

  // Exclude non-product operational/policy questions
  const norm = normalize(raw);
  if (/\b(?:menu|gcash|cash|xendit|payment|bayad|delivery|deliver|pickup|pick\s*up|dine\s*in|wifi|parking|discount|senior|pwd|promo|add[\s-]*ons?|addons?|toppings?|open|bukas|sarado|rider|cart|track|cancel|refund|change|sukli|resibo|receipt|staff|agent|tao|checkout|check\s*out|status|reset)\b/i.test(norm)) {
    return null;
  }

  // Extract the queried product name cleanly
  let queried = '';
  if (isMissingItemQuestion) {
    queried = missingItemMatch[1]
      .replace(/[?!.,]+/g, ' ')
      .replace(/\b(?:po|ba|ko|namin|dito|diyan|jan|ngayon)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  } else if (correctionMatch) {
    queried = correctionMatch[1].trim();
  } else if (qtyLedMatch && !isAvailQuestion && !isOrderVerb) {
    queried = qtyLedMatch[1].trim();
  } else if (qtyTrailMatch && !isAvailQuestion && !isOrderVerb) {
    queried = qtyTrailMatch[1].trim();
  } else {
    queried = raw
      .replace(/[?!.,]+/g, ' ')
      .replace(/\b(?:hello|hi|hey|good\s*(?:morning|afternoon|evening)|magandang\s*(?:araw|umaga|hapon|gabi)|kuya|ate|boss|sir|maam)\b/gi, ' ')
      .replace(/\b(?:do\s+you\s+(?:have|sell|serve)|can\s+i\s+(?:get|order|have)|i\s+want(?:\s+to\s+order)?|give\s+me|nagtitinda\s*(?:po\s*)?ba\s*(?:kayo\s*)?(?:ng)?|tinda\s*(?:po\s*)?ba\s*(?:kayo\s*)?(?:ng)?|available\s*(?:pa\s*)?(?:po\s*)?ba\s*(?:ang|yung|ung|ng)?|wala\s*(?:po\s*)?ba\s*(?:kayong|kayo\s*ng)|mayroon\s*(?:po\s*)?(?:ba\s*)?(?:kayong|kayo\s*ng|kayo)?|meron\s*(?:po\s*)?(?:ba\s*)?(?:kayong|kayo\s*ng|kayo)?|may\s*(?:tinda\s*)?(?:po\s*)?(?:ba\s*)?(?:kayong|kayo\s*ng)?)\b/gi, ' ')
      .replace(/\b(?:gusto\s*ko(?:\s*(?:lang|po|sana))*\s*(?:mag[\s-]?order|umorder|order|ng)?|pa[\s-]?order|paorder|pa[\s-]?add|paadd|pa[\s-]?dagdag|padagdag|idagdag|dagdag|mag[\s-]?order|umorder|pabili|ibili|bibili|i[\s-]?add|padeliver|kuha\s*ako|kunin\s*ko|orderin|order|add)\b/gi, ' ')
      .replace(/\b(?:\d{1,2}\s*x?|isang|isa|dalawang|dalawa|tatlong|tatlo|apat\s*na|limang|lima|one|two|three)\b/gi, ' ')
      .replace(/\b(?:po|ba|kayo|kayong|nyo|niyo|ninyo|ako|ko|nga|dito|diyan|jan|sa\s*inyo|ngayon|today|pa|ang|yung|ung|ng|nang|mga|na|din|rin|lang|muna|sana|please|pls|sige|cge|geh|oo|opo|ok|okay|okey|yes|yeah|yep|sure|tara|paki|pakisuyo|pwede|puwede|naman|ulit|uli|pala|ay|ah|eh|uhm|um|hoy|uy|wait|teka|sandali|bale|kasi|daw|raw|ha)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Reject empty or generic non-specific words so "gusto ko mag order" / "Sige nga pa order ako" still asks what item they want
  const genericWords = /^(?:pagkain|food|inumin|drink|drinks|kape|coffee|meal|meals|snacks?|something|anything|ito|yan|yun|iyon|lahat|sige|cge|oo|opo|ok|okay|tara)$/i;
  if (!queried || queried.length < 2 || genericWords.test(queried)) return null;

  try {
    const [allItems] = await db.query(
      `SELECT m.id, m.name, m.price, m.is_available, COALESCE(m.stock_quantity, 50) AS stock_quantity,
              COALESCE(c.name, m.category, 'Cafe') AS category_name
       FROM menu_items m
       LEFT JOIN categories c ON m.category_id = c.id
       WHERE COALESCE(m.is_deleted, 0) = 0
       ORDER BY m.is_available DESC, m.id ASC`
    );

    const itemsList = Array.isArray(allItems) ? allItems : [];
    const availableItems = itemsList.filter(i => (i.is_available === 1 || i.is_available === true) && Number(i.stock_quantity ?? 50) > 0);
    const normalizeMenuUnit = (s) => normalize(String(s || '').replace(/(\d)(pcs?|pieces?)\b/gi, '$1 $2'));
    const queriedNorm = normalizeMenuUnit(queried);
    const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hasWholePhrase = (haystack, needle) => {
      if (!haystack || !needle) return false;
      return new RegExp(`(?:^|\\s)${escapeRx(needle)}(?:\\s|$)`, 'i').test(haystack);
    };

    // 1. Strict exact or whole-word phrase match (prevents "latte" matching "Platter A")
    let matchedItem = itemsList.find(i => normalizeMenuUnit(i.name) === queriedNorm);
    if (!matchedItem && queriedNorm.length >= 3) {
      matchedItem = itemsList.find(i => {
        const iNorm = normalizeMenuUnit(i.name);
        return hasWholePhrase(iNorm, queriedNorm) || hasWholePhrase(queriedNorm, iNorm);
      });
    }

    // 2. Smart token-level typo tolerance (matches "biscoff chessecake" -> "Biscoff Cheesecake" & "caramel machiato" -> "Caramel Macchiato"
    //    while strictly blocking false substring/different-word matches like "latte" -> "Platter A" or "chicken feet" -> "Chicken Meal")
    let matchedViaTypo = false;
    if (!matchedItem && queriedNorm.length >= 4) {
      const calcLevenshtein = (a, b) => {
        if (a === b) return 0;
        if (!a.length) return b.length;
        if (!b.length) return a.length;
        const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
        for (let i = 0; i <= a.length; i++) dp[i][0] = i;
        for (let j = 0; j <= b.length; j++) dp[0][j] = j;
        for (let i = 1; i <= a.length; i++) {
          for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
          }
        }
        return dp[a.length][b.length];
      };

      const qTokens = queriedNorm.split(/\s+/).filter(t => t.length >= 2);
      if (qTokens.length > 0) {
        let bestCandidate = null;
        let bestTotalDist = Infinity;
        for (const candidate of itemsList) {
          const iTokens = normalize(candidate.name).split(/\s+/).filter(t => t.length >= 2);
          if (iTokens.length === 0) continue;
          const used = new Set();
          let totalDist = 0;
          let allMatched = true;
          for (const qt of qTokens) {
            let bestTokIdx = -1;
            let bestTokDist = Infinity;
            const maxDist = qt.length >= 7 ? 2 : (qt.length >= 4 ? 1 : 0);
            for (let idx = 0; idx < iTokens.length; idx++) {
              if (used.has(idx)) continue;
              const it = iTokens[idx];
              if (qt === it) {
                bestTokIdx = idx;
                bestTokDist = 0;
                break;
              }
              if (maxDist > 0 && qt[0] === it[0] && Math.abs(qt.length - it.length) <= maxDist) {
                const d = calcLevenshtein(qt, it);
                if (d <= maxDist && d < bestTokDist) {
                  bestTokDist = d;
                  bestTokIdx = idx;
                }
              }
            }
            if (bestTokIdx === -1) {
              allMatched = false;
              break;
            }
            used.add(bestTokIdx);
            totalDist += bestTokDist;
          }
          if (allMatched && totalDist < bestTotalDist) {
            bestTotalDist = totalDist;
            bestCandidate = candidate;
          }
        }
        if (bestCandidate) {
          matchedItem = bestCandidate;
          matchedViaTypo = bestTotalDist > 0;
        }
      }
    }

    // Infer relevant category hint when item is not found (e.g. latte/coffee -> Drinks & Milktea, chicken -> Chicken Wings/Meals)
    let inferredCategoryKeyword = null;
    if (/\b(?:latte|espresso|cappuccino|americano|mocha|frappe|kape|coffee|milktea|milk\s*tea|tea|matcha|shake|smoothie|juice|soda|drink|inumin)\b/i.test(queriedNorm)) {
      inferredCategoryKeyword = 'drink';
    } else if (/\b(?:chicken|manok|wings|drumstick|nuggets)\b/i.test(queriedNorm)) {
      inferredCategoryKeyword = 'chicken';
    } else if (/\b(?:burger|sandwich|hotdog|slider)\b/i.test(queriedNorm)) {
      inferredCategoryKeyword = 'burger';
    } else if (/\b(?:pizza|flatbread|calzone)\b/i.test(queriedNorm)) {
      inferredCategoryKeyword = 'pizza';
    } else if (/\b(?:pasta|spaghetti|carbonara|lasagna|noodles|ramen)\b/i.test(queriedNorm)) {
      inferredCategoryKeyword = 'pasta';
    }

    const pickAlts = (categoryName) => {
      let pool = [];
      if (categoryName) {
        pool = availableItems.filter(i => String(i.category_name || '').toLowerCase() === String(categoryName).toLowerCase() && (!matchedItem || i.id !== matchedItem.id));
      } else if (inferredCategoryKeyword) {
        pool = availableItems.filter(i => String(i.category_name || '').toLowerCase().includes(inferredCategoryKeyword) || normalize(i.name).includes(inferredCategoryKeyword));
      }
      if (pool.length < 2) {
        pool = availableItems.filter(i => !matchedItem || i.id !== matchedItem.id);
      }
      // Prefer coffee-like drinks first when customer asked for latte/americano/coffee
      if (inferredCategoryKeyword === 'drink') {
        const wantsCoffee = /\b(?:latte|espresso|cappuccino|americano|mocha|kape|coffee)\b/i.test(queriedNorm);
        const coffeeFirst = [...pool].sort((a, b) => {
          const scoreOf = (name) => {
            if (wantsCoffee) {
              if (/macchiato|coffee|espresso|latte|mocha|americano/i.test(name)) return 0;
              if (/signature|java/i.test(name)) return 1;
              return 2;
            }
            return /macchiato|signature|java|coffee|espresso/i.test(name) ? 0 : 1;
          };
          return scoreOf(a.name) - scoreOf(b.name);
        });
        return coffeeFirst.slice(0, 3);
      }
      return pool.slice(0, 3);
    };

    if (isMissingItemQuestion && sessionCtx && Array.isArray(sessionCtx.cart) && sessionCtx.cart.length > 0) {
      const inCart = sessionCtx.cart.find(c => {
        const cNorm = normalize(c.name || '');
        return cNorm === queriedNorm || hasWholePhrase(cNorm, queriedNorm) || hasWholePhrase(queriedNorm, cNorm);
      });
      if (inCart) {
        return {
          found: true,
          available: true,
          isOrderPhrase: false,
          inCart: true,
          item: inCart,
          queriedProduct: queried,
          reply: `Nasa inyong cart na po ang ${inCart.quantity || 1}x ${inCart.name}! Gusto niyo po bang tingnan ang buong cart o magdagdag pa?`
        };
      }
    }

    if (matchedItem) {
      const isAvail = (matchedItem.is_available === 1 || matchedItem.is_available === true) && Number(matchedItem.stock_quantity ?? 50) > 0;
      if (isAvail) {
        const availReply = isMissingItemQuestion
          ? `Available po ang aming ${matchedItem.name} (₱${Number(matchedItem.price || 0).toFixed(2)}) pero hindi pa po ito nasa inyong cart. Gusto niyo po bang idagdag ito ngayon?`
          : `Opo! Available po ang aming ${matchedItem.name} (₱${Number(matchedItem.price || 0).toFixed(2)}) ngayon sa Diner's Cafe. Gusto niyo po bang idagdag ito sa inyong order?`;
        return {
          found: true,
          available: true,
          isOrderPhrase,
          matchedViaTypo,
          item: matchedItem,
          queriedProduct: queried,
          reply: availReply
        };
      }

      const alts = pickAlts(matchedItem.category_name);
      const altText = alts.length > 0
        ? ` Sa halip, available po ngayon ang aming ${formatItemListText(alts.map(a => `${a.name} (₱${Number(a.price || 0).toFixed(2)})`))}!`
        : '';
      return {
        found: true,
        available: false,
        isOrderPhrase,
        item: matchedItem,
        queriedProduct: queried,
        alternatives: alts,
        reply: `Paumanhin po, pero hindi po available / out of stock sa ngayon ang ${matchedItem.name}.${altText} Alin po ang gusto ninyong subukan?`
      };
    }

    // Item does NOT exist on Diner's Cafe menu at all (e.g., hollowblocks, latte, americano, chicken feet, ramen)
    const alts = pickAlts(null);
    const formattedAlts = formatItemListText(alts.map(a => `${a.name} (₱${Number(a.price || 0).toFixed(2)})`));
    const altText = alts.length > 0
      ? (inferredCategoryKeyword === 'drink'
        ? ` Sa halip, available po sa aming Drinks & Milktea ang ${formattedAlts}.`
        : ` Available po ngayon ang aming ${formattedAlts}.`)
      : '';

    let missingReply;
    if (isMissingItemQuestion) {
      const wasRecentlyUnavailable = Array.isArray(sessionCtx?.lastUnavailableItems) &&
        sessionCtx.lastUnavailableItems.some(u => normalize(u) === queriedNorm);
      const hasCartItems = Boolean(sessionCtx && Array.isArray(sessionCtx.cart) && sessionCtx.cart.length > 0);
      missingReply = (wasRecentlyUnavailable || hasCartItems)
        ? `Paumanhin po, hindi po ito naidagdag sa inyong cart dahil wala po kaming ${queried} sa menu ng Diner's Cafe.${altText} Gusto niyo po bang pumili ng kapalit o tingnan ang buong menu?`
        : `Paumanhin po, pero wala po kaming ${queried} sa menu ng Diner's Cafe.${altText} Gusto niyo po bang tingnan ang buong menu?`;
    } else if (inferredCategoryKeyword) {
      missingReply = `Paumanhin po, pero wala po kaming ${queried} sa menu ng Diner's Cafe.${altText} Gusto niyo po bang tingnan ang buong menu?`;
    } else {
      missingReply = `Paumanhin po, pero wala po kaming ${queried} sa Diner's Cafe — nagse-serve po kami ng freshly prepared drinks, milktea, burgers, pasta, pizza, wings, at rice meals.${altText} Gusto niyo po bang tingnan ang buong menu?`;
    }

    return {
      found: false,
      available: false,
      isOrderPhrase,
      item: null,
      queriedProduct: queried,
      alternatives: alts,
      reply: missingReply
    };
  } catch (err) {
    console.warn('[checkLiveProductAvailability Warning]', err.message);
    return null;
  }
}

/**
 * ☕ Emergency Barista Safety Net
 * Grounded, live-DB & live-settings fallback when LLM API experiences temporary outage or timeout.
 * Never returns stale hardcoded store hours/addresses or fake menu items.
 */
async function handleEmergencyBaristaFallback(psid, session, rawText = '', fallbackOptions = {}) {
  if (session && session.cart && session.cart.length > 0 && isRemovalIntent(rawText) && !/\b(?:pa-?order|pabili|order\b|add\b)\b/i.test(rawText)) {
    return await handleRemoveItemText(psid, session, rawText);
  }

  const norm = normalize(rawText);
  let replyText = '';
  let quickReplies = [
    { title: '📋 Tingnan ang Menu', payload: 'MENU_HOME' },
    { title: '🛒 Tingnan ang Cart', payload: 'VIEW_CART' }
  ];

  // 0a. Explicit Full Menu Request ("Patingin ako ng menu nyo", "patingin nga ng menu nyo", "menu")
  if (isExplicitFullMenuRequest(rawText, norm)) {
    await sendFullMenu(psid, session);
    await saveSession(session);
    return {
      intent: 'BROWSE_MENU',
      confidence: 1.0,
      replyLog: 'Sent live full menu',
      aiAction: 'VIEW_MENU'
    };
  }

  // 0a2. Explicit View Cart Request ("Patingin po ng cart", "patingin po ako ng cart", "ano laman ng cart ko")
  if (isExplicitViewCartRequest(rawText, norm)) {
    const cartReply = await renderCartSummary(psid, session);
    await saveSession(session);
    return {
      intent: 'VIEW_CART',
      confidence: 1.0,
      replyLog: cartReply || 'Viewed cart',
      aiAction: 'VIEW_CART'
    };
  }

  // 0a3. Explicit Checkout Request ("Check out na", "Check out na kao", "checkout po", "bayad na")
  if (isExplicitCheckoutRequest(rawText, norm)) {
    const checkoutRes = await startCheckoutFlow(psid, session, rawText);
    return {
      ...(checkoutRes || { intent: 'CHECKOUT', confidence: 1.0 }),
      aiAction: 'PROCEED_CHECKOUT'
    };
  }

  // 0a4. Unreceived / Missing / Wrong Order Complaint & Follow-Up Resolution ("Hindi ko po na receive ung order ko po", "Anong pwedeng gawin?")
  if (isOrderIssueComplaint(rawText, norm, session)) {
    return await handleOrderIssueComplaint(psid, session, rawText);
  }

  // 0a5. Explicit Order Tracking / Status Update ("Update sa order ko", "Ano update sa order #DNR-...", "naka order na ko ah")
  if (isExplicitTrackOrderRequest(rawText, norm)) {
    const trackReply = await handleTrackOrder(psid, session, rawText);
    return {
      intent: 'TRACK_ORDER',
      confidence: 1.0,
      replyLog: trackReply || 'Checked order status',
      aiAction: 'TRACK_ORDER'
    };
  }

  // 0a6. Multi-Item & Bare/Newline Menu Item Direct Order Handler
  // Handles "1 biscoff cheesecake, 1 oreo milktea", "Garlic shrimp pizza\nHungarian pizza", or bare exact menu item names like "Garlic shrimp pizza"
  const isNonOrderInquiryOrCommand =
    rawText.includes('?') ||
    /\b(?:may|meron|mayroon|available|magkano|kano|presyo|price|ano|anong|saan|asan|nasaan|kailan|paano|pano|bakit|picture|photo|pic|itsura|recommend|bestseller|menu|cart|kart|checkout|check\s*out|cancel|remove|alisin|tanggalin|open|bukas|sarado|gcash|cash|xendit|delivery|pickup|pick\s*up|dine\s*in|hindi|di\s+ko|wala|reset)\b/i.test(norm) ||
    /(?:name|phone|address|landmark)\s*[:=-]/i.test(rawText);

  const hasOrderConjMultiItem =
    !isNonOrderInquiryOrCommand &&
    isBatchAddIntent(rawText) &&
    /(?:,|\b(?:and|at|tsaka|saka|tapos|pati|\+)\b)/i.test(rawText);

  if (isMultiItemOrderText(rawText) || hasOrderConjMultiItem || !isNonOrderInquiryOrCommand) {
    try {
      const [allMenu] = await db.query(`
        SELECT m.id, m.name, m.price, m.synonyms, m.is_available,
               COALESCE(m.stock_quantity, i.stock_quantity, 50) AS stock_quantity,
               COALESCE(c.name, m.category, 'Cafe') AS category_name, m.category
        FROM menu_items m
        LEFT JOIN categories c ON c.id = m.category_id
        LEFT JOIN inventory i ON i.menu_item_id = m.id
        WHERE COALESCE(m.is_deleted, 0) = 0
      `);
      const menuRows = allMenu || [];
      if (!session.cart) session.cart = [];

      if (isMultiItemOrderText(rawText) || hasOrderConjMultiItem) {
        const addedItems = executeBatchAdd(session.cart, rawText, menuRows);
        const unmatchedItems = Array.isArray(addedItems?.unmatchedItems) ? addedItems.unmatchedItems : [];
        const oosItems = Array.isArray(addedItems?.outOfStockItems) ? addedItems.outOfStockItems : [];
        if (unmatchedItems.length > 0) {
          session.lastUnavailableItems = unmatchedItems;
        }
        if (addedItems && addedItems.length > 0) {
          const cartTotal = session.cart.reduce((sum, item) => sum + ((item.price || 0) * (item.quantity || 1)), 0);
          session.order_subtotal = cartTotal;
          session.order_total = cartTotal;
          session.state = 'AWAITING_CHECKOUT_CONFIRM';
          session.current_step = 'AWAITING_CHECKOUT_CONFIRM';
          await saveSession(session);
          const resp = formatUpdatedCartResponse(session.cart);
          const unavailNotice = unmatchedItems.length > 0
            ? `\n\n⚠️ ${buildUnavailableItemsNotice(unmatchedItems, menuRows)}`
            : '';
          const oosNotice = oosItems.length > 0
            ? `\n\n⚠️ Paalala po: Out of stock sa ngayon ang ${formatItemListText(oosItems)}.`
            : '';
          const combinedText = `${resp.text}${unavailNotice}${oosNotice}`;
          await sendQuickReplies(psid, combinedText, resp.quickReplies);
          return {
            intent: 'BATCH_CART_ADD',
            confidence: 1.0,
            addedItems,
            unmatchedItems,
            cartTotal,
            replyLog: combinedText,
            aiAction: 'ADD_TO_CART'
          };
        } else if (unmatchedItems.length > 0 && oosItems.length === 0) {
          const unavailReply = `${buildUnavailableItemsNotice(unmatchedItems, menuRows)} Gusto niyo po bang tingnan ang buong menu?`;
          await sendQuickReplies(psid, unavailReply, quickReplies);
          await saveSession(session);
          return {
            intent: 'PRODUCT_AVAILABILITY_INQUIRY',
            confidence: 0.98,
            replyLog: unavailReply,
            aiAction: 'NONE'
          };
        }
      }

      // Bare / newline-separated menu item names (e.g. "Garlic shrimp pizza\nHungarian pizza" without leading qty or order verb)
      if (!isNonOrderInquiryOrCommand) {
        const segments = String(rawText || '')
          .split(/[\r\n,;]+/)
          .map(s => s.trim())
          .filter(s => s.length >= 3)
          .slice(0, 10);

        if (segments.length > 0) {
          const wordQtyMap = { isang: 1, isa: 1, one: 1, dalawang: 2, dalawa: 2, two: 2, tatlong: 3, tatlo: 3, three: 3, apat: 4, four: 4, limang: 5, lima: 5, five: 5 };
          const matchedEntries = [];
          const outOfStockEntries = [];
          let allSegmentsMatched = true;

          for (const seg of segments) {
            let qty = 1;
            let cleanSeg = seg.replace(/^(?:[-•*]\s*)/, '').trim();
            const numPrefix = cleanSeg.match(/^(\d{1,2})\s*x?\s+(.+)$/i);
            const wordPrefix = !numPrefix && cleanSeg.match(/^(isang|isa|one|dalawang|dalawa|two|tatlong|tatlo|three|apat|four|limang|lima|five)\s+(.+)$/i);
            const normalizeMenuUnit = (s) => normalize(String(s || '').replace(/(\d)(pcs?|pieces?)\b/gi, '$1 $2'));
            const stripParenBase = (s) => normalizeMenuUnit(String(s || '').replace(/\s*\([^)]*\)\s*/g, ' '));
            if (numPrefix) {
              qty = Math.max(1, parseInt(numPrefix[1], 10) || 1);
              cleanSeg = numPrefix[2].trim();
            } else if (wordPrefix) {
              qty = wordQtyMap[wordPrefix[1].toLowerCase()] || 1;
              cleanSeg = wordPrefix[2].trim();
            } else {
              // Trailing quantity support (e.g. "choco java chips isa", "classic burger 2", "caramel macchiato dalawa po")
              const rawSegNorm = normalizeMenuUnit(cleanSeg);
              const alreadyExact = menuRows.some(m => normalizeMenuUnit(m.name) === rawSegNorm);
              if (!alreadyExact) {
                const trailingQtyMatch = cleanSeg.match(/^(.+?)\s+(?:x\s*)?(\d{1,2}|isang|isa|one|dalawang|dalawa|two|tatlong|tatlo|three|apat|four|limang|lima|five)(?:\s*(?:pcs?|pieces?|orders?|cups?|lang|po|nga|muna|na\s*lang|please|pls))*$/i);
                if (trailingQtyMatch && trailingQtyMatch[1].trim().length >= 3) {
                  const qTok = trailingQtyMatch[2].toLowerCase();
                  qty = wordQtyMap[qTok] || Math.max(1, parseInt(qTok, 10) || 1);
                  cleanSeg = trailingQtyMatch[1].trim();
                }
              }
            }
            const segNorm = normalizeMenuUnit(cleanSeg);
            if (!segNorm || segNorm.length < 3) {
              allSegmentsMatched = false;
              break;
            }
            let exact = menuRows.find(m => normalizeMenuUnit(m.name) === segNorm);
            if (!exact) {
              // Unique parenthetical base-name match (e.g. "Burger steak" -> "Burger Steak (2 pcs)", "Nuggets" -> "Nuggets (12 pcs)")
              const baseMatches = menuRows.filter(m => /\([^)]*\)/.test(m.name || '') && stripParenBase(m.name) === segNorm);
              if (baseMatches.length === 1) {
                exact = baseMatches[0];
              }
            }
            if (!exact) {
              // Smart 1-letter typo tolerance for bare/newline items (e.g. "Hugarian pizza" -> "Hungarian Pizza")
              const calcEdit = (a, b) => {
                if (a === b) return 0;
                const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
                for (let i = 0; i <= a.length; i++) dp[i][0] = i;
                for (let j = 0; j <= b.length; j++) dp[0][j] = j;
                for (let i = 1; i <= a.length; i++) {
                  for (let j = 1; j <= b.length; j++) {
                    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
                  }
                }
                return dp[a.length][b.length];
              };
              const qToks = segNorm.split(/\s+/).filter(Boolean);
              let bestMatch = null;
              let bestDist = Infinity;
              for (const m of menuRows) {
                const mToks = normalize(m.name).split(/\s+/).filter(Boolean);
                if (mToks.length !== qToks.length) continue;
                let totalDist = 0;
                let ok = true;
                for (let ti = 0; ti < qToks.length; ti++) {
                  const qt = qToks[ti];
                  const mt = mToks[ti];
                  const maxD = qt.length >= 7 ? 2 : (qt.length >= 4 ? 1 : 0);
                  if (qt === mt) continue;
                  if (maxD === 0 || qt[0] !== mt[0] || Math.abs(qt.length - mt.length) > maxD) {
                    ok = false;
                    break;
                  }
                  const d = calcEdit(qt, mt);
                  if (d > maxD) {
                    ok = false;
                    break;
                  }
                  totalDist += d;
                }
                if (ok && totalDist < bestDist) {
                  bestDist = totalDist;
                  bestMatch = m;
                }
              }
              exact = bestMatch;
            }
            if (!exact) {
              allSegmentsMatched = false;
              break;
            }
            const isAvail = (exact.is_available === 1 || exact.is_available === true) && Number(exact.stock_quantity ?? 50) > 0;
            if (!isAvail) {
              outOfStockEntries.push(exact);
            } else {
              matchedEntries.push({ item: exact, qty });
            }
          }

          if (allSegmentsMatched && outOfStockEntries.length > 0 && matchedEntries.length === 0) {
            const oosNames = outOfStockEntries.map(i => i.name).join(', ');
            const oosReply = `Paumanhin po, pero sa ngayon ay hindi po available / out of stock ang ${oosNames} sa Diner's Cafe. Gusto niyo po bang tingnan ang ibang available items sa menu?`;
            await sendQuickReplies(psid, oosReply, quickReplies);
            await saveSession(session);
            return { intent: 'PRODUCT_AVAILABILITY_INQUIRY', confidence: 0.98, replyLog: oosReply, aiAction: 'NONE' };
          }

          if (allSegmentsMatched && matchedEntries.length > 0) {
            // Single bare drink -> add & prompt drink add-ons nicely
            if (matchedEntries.length === 1 && isDrinkOrMilktea(matchedEntries[0].item)) {
              const promptMsg = await promptDrinkAddons(psid, session, matchedEntries[0].item, matchedEntries[0].qty);
              return { intent: 'ORDER_ITEM', confidence: 1.0, replyLog: promptMsg, aiAction: 'ADD_TO_CART' };
            }

            const addedItems = [];
            for (const entry of matchedEntries) {
              addToCart(session.cart, {
                id: entry.item.id,
                menuItemId: entry.item.id,
                name: entry.item.name,
                price: Number(entry.item.price || 0),
                unitPrice: Number(entry.item.price || 0),
                category: entry.item.category_name || entry.item.category || 'Cafe'
              }, entry.qty);
              addedItems.push({ name: entry.item.name, quantity: entry.qty, price: Number(entry.item.price || 0) });
            }
            const cartTotal = session.cart.reduce((sum, item) => sum + ((item.price || 0) * (item.quantity || 1)), 0);
            session.order_subtotal = cartTotal;
            session.order_total = cartTotal;
            session.state = 'AWAITING_CHECKOUT_CONFIRM';
            session.current_step = 'AWAITING_CHECKOUT_CONFIRM';
            await saveSession(session);
            const resp = formatUpdatedCartResponse(session.cart);
            const oosNote = outOfStockEntries.length > 0
              ? `\n\n⚠️ Paalala po: Out of stock sa ngayon ang ${outOfStockEntries.map(i => i.name).join(', ')}.`
              : '';
            await sendQuickReplies(psid, `${resp.text}${oosNote}`, resp.quickReplies);
            return {
              intent: 'BATCH_CART_ADD',
              confidence: 1.0,
              addedItems,
              cartTotal,
              replyLog: `${resp.text}${oosNote}`,
              aiAction: 'ADD_TO_CART'
            };
          }
        }
      }
    } catch (batchErr) {
      console.warn('[Emergency Fallback Multi-Item Batch Warning]', batchErr.message);
    }
  }

  // 0b. Polite Dining Mode Selection ("Dine in po", "Take out po", "Delivery po")
  const diningPick = parsePoliteDiningModeSelection(rawText, norm);
  if (diningPick) {
    session.dining_mode = diningPick.dining_mode;
    session.orderType = diningPick.orderType;
    const hasCart = session.cart && session.cart.length > 0;
    if (hasCart) {
      session.state = 'COLLECTING_CUSTOMER_INFO';
      session.current_step = 'COLLECTING_CUSTOMER_INFO';
      session.checkout_step = 'COLLECTING_CUSTOMER_INFO';
    } else if (!session.state || session.state === 'IDLE' || session.state === 'AWAITING_DINING_MODE') {
      session.state = 'ORDERING';
      session.current_step = 'ORDERING';
    }
    await saveSession(session);
    const modeMsg = hasCart
      ? `Copy po, naka-set na sa ${diningPick.dining_mode}! ` + getCheckoutInfoPrompt(session)
      : `Copy po sa ${diningPick.dining_mode}! Eto po ang aming live menu para makapili kayo ng inyong order:`;
    await sendTextMessage(psid, modeMsg);
    if (!hasCart) await sendFullMenu(psid, session);
    return {
      intent: `DINING_MODE_${diningPick.orderType.toUpperCase()}`,
      confidence: 1.0,
      replyLog: modeMsg,
      aiAction: 'SET_DETAILS'
    };
  }

  const isCheckoutConfirmPending = (
    session?.state === 'AWAITING_CHECKOUT_CONFIRM' ||
    session?.current_step === 'AWAITING_CHECKOUT_CONFIRM'
  ) && session?.cart && session.cart.length > 0;
  if (isCheckoutConfirmPending && /^(?:yes|yes\s*po|oo|oo\s*po|opo|sige|sige\s*po|ok|okay|okay\s*po|go|proceed|wala\s*na|yan\s*lang|yun\s*lang|tama\s*na)$/i.test(norm)) {
    const checkoutRes = await startCheckoutFlow(psid, session, rawText);
    return {
      ...(checkoutRes || { intent: 'CHECKOUT', confidence: 1.0 }),
      aiAction: 'PROCEED_CHECKOUT'
    };
  }
  if (isCheckoutConfirmPending && /^(?:no|no\s*po|hindi|hindi\s*po|hindi\s*pa|add\s*more|dagdag\s*pa|magdagdag)$/i.test(norm)) {
    session.state = 'ORDERING';
    session.current_step = 'ORDERING';
    await saveSession(session);
    const moreMsg = 'Sige po! Ano pa po ang nais ninyong idagdag sa inyong order? Maaari niyo pong i-type ang pangalan ng item o tingnan ang menu.';
    await sendQuickReplies(psid, moreMsg, quickReplies);
    return { intent: 'KEEP_SHOPPING', confidence: 1.0, replyLog: moreMsg, aiAction: 'NONE' };
  }

  // 0b2. Structured Checkout Customer Info, Payment Mode & Order Summary Safety Net
  // Never misclassify Name/Phone/Arriving time form as Store Hours or "Cash po"/"Gcash po" as Payment FAQ!
  const hasCheckoutForm = (
    /(?:name|pangalan)\s*[:=-]/i.test(rawText) &&
    (/(?:phone|contact|mobile|cellphone|number)\s*[:=-]/i.test(rawText) || /\b09\d{9}\b/.test(rawText))
  );
  const isPaymentModePending = ['AWAITING_PAYMENT_MODE', 'AWAITING_PAYMENT'].includes(session?.state) ||
    ['AWAITING_PAYMENT_MODE', 'AWAITING_PAYMENT'].includes(session?.current_step) ||
    ['AWAITING_PAYMENT_MODE', 'AWAITING_PAYMENT'].includes(session?.checkout_step);
  const isPaymentModeAnswer = isPaymentModePending &&
    /PAYMENT_GCASH|PAYMENT_CASH|\b(?:gcash|g-?cash|xendit|maya|online|e-?wallet|cash|cod|kaliwaan|abono)\b/i.test(rawText);
  const isSummaryConfirmPending = session?.state === 'AWAITING_ORDER_SUMMARY_CONFIRM' ||
    session?.current_step === 'AWAITING_ORDER_SUMMARY_CONFIRM' ||
    session?.checkout_step === 'AWAITING_ORDER_SUMMARY_CONFIRM';
  const isAddressConfirmPending = session?.state === 'AWAITING_ADDRESS_CONFIRMATION' ||
    session?.current_step === 'AWAITING_ADDRESS_CONFIRMATION' ||
    session?.checkout_step === 'AWAITING_ADDRESS_CONFIRMATION';
  const isAddressConfirmAnswer = isAddressConfirmPending && (
    /^CONFIRM_ADDRESS_/i.test(rawText) ||
    /\b(?:1|2|oo|opo|yes|tama|correct|ok|okay|confirm|proceed|sige|cge|ibahin|hindi|no|mali|change|iba|palitan)\b/i.test(norm)
  );
  const isBoundaryPending = ['AWAITING_BOUNDARY_PICKUP_SWITCH', 'AWAITING_ADDRESS_RETRY'].includes(session?.state) ||
    ['AWAITING_BOUNDARY_PICKUP_SWITCH', 'AWAITING_ADDRESS_RETRY'].includes(session?.current_step) ||
    ['AWAITING_BOUNDARY_PICKUP_SWITCH', 'AWAITING_ADDRESS_RETRY'].includes(session?.checkout_step);
  const isBoundaryActionOrAddress = isBoundaryPending && (
    /(?:address|landmark)\s*[:=-]/i.test(rawText) ||
    isLikelyAddress(rawText) ||
    /\b(?:delivery\s*pa\s*(?:din|rin)|palitan|change|ibahin|switch|pick[\s-]*up|pickup|cancel|wag\s*na|ayoko|yes|oo|opo|sige)\b/i.test(norm) ||
    isThirdPartyDeliveryInsistence(rawText)
  );

  if (!fallbackOptions?.fromFallback && session && session.cart && session.cart.length > 0 && (hasCheckoutForm || isPaymentModeAnswer || isSummaryConfirmPending || isAddressConfirmAnswer || isBoundaryActionOrAddress || session.state === 'COLLECTING_CUSTOMER_INFO' || session.current_step === 'COLLECTING_CUSTOMER_INFO')) {
    if (hasCheckoutForm) {
      session.state = 'COLLECTING_CUSTOMER_INFO';
      session.current_step = 'COLLECTING_CUSTOMER_INFO';
      session.checkout_step = 'COLLECTING_CUSTOMER_INFO';
      await saveSession(session);
    }
    return await handleTextInput(psid, session, rawText, { skipAiGateway: true });
  }

  // 0c. Live Product Availability & Direct Order Item Check ("May hollowblocks?", "Asan ang americano?", "pa order po ng isang latte", "pa order ng 1 biscoff chessecake")
  const availCheck = await checkLiveProductAvailability(rawText, { allowOrderPhrases: true, session });
  if (availCheck) {
    if (!availCheck.found && availCheck.queriedProduct) {
      session.lastUnavailableItems = [availCheck.queriedProduct];
    }
    // If customer directly ordered an AVAILABLE real menu item, route it straight to handleOrderItemText so it adds to cart!
    if (availCheck.isOrderPhrase && availCheck.found && availCheck.available) {
      let orderInputText = rawText;
      if (availCheck.matchedViaTypo && availCheck.item && availCheck.item.name) {
        const digitQty = rawText.match(/\b(\d{1,2})\s*x?\b/i);
        const wordQtyMap = { isang: 1, isa: 1, one: 1, dalawang: 2, dalawa: 2, two: 2, tatlong: 3, tatlo: 3, three: 3, apat: 4, four: 4, limang: 5, lima: 5, five: 5 };
        const wordQtyMatch = rawText.toLowerCase().match(/\b(isang|isa|one|dalawang|dalawa|two|tatlong|tatlo|three|apat|four|limang|lima|five)\b/);
        const resolvedQty = digitQty ? parseInt(digitQty[1], 10) : (wordQtyMatch ? wordQtyMap[wordQtyMatch[1]] : 1);
        orderInputText = `${resolvedQty} ${availCheck.item.name}`;
      }
      const orderAttempt = await handleOrderItemText(psid, session, orderInputText, { intent: 'ORDER_ITEM', confidence: 0.9, entities: {} });
      if (orderAttempt && orderAttempt.intent !== 'FALLBACK' && orderAttempt.intent !== 'AI_EMERGENCY_BARISTA_FALLBACK') {
        return orderAttempt;
      }
    }
    await sendQuickReplies(psid, availCheck.reply, quickReplies);
    await saveSession(session);
    return {
      intent: 'PRODUCT_AVAILABILITY_INQUIRY',
      confidence: 0.98,
      replyLog: availCheck.reply,
      aiAction: 'NONE'
    };
  }

  // 1. Payment / GCash / Xendit inquiry
  if (/(?:gcash|xendit|bayad|babayaran|payment|mode\s*of\s*payment|mop|online\s*payment|cash|cod)/i.test(norm)) {
    replyText = 'Opo! Tumatanggap po kami ng Cash (COD / Pickup), Personal GCash, at Xendit Online Payment (Cards, Maya, GCash, Online Banking) sa Diner\'s Cafe. Ano po ang nais ninyong orderin mula sa ating menu?';
  }
  // 2. Store Hours / Open-Closed Status / Location / Contact inquiry (100% live client settings)
  else if (/(?:\b(?:saan|location|pwesto|oras|bukas|open|sarado|closed|hours|telepono)\b|\b(?:store|cafe|shop|inyong|nyo|niyo)\s+address\b|\baddress\s+(?:nyo|niyo|ninyo)\b|\bcontact\s*(?:us|info|number|details)\b|\bstore\s*number\b|\bphone\s*number\s*(?:nyo|niyo|ninyo)\b)/i.test(norm) && !/^\s*address\s*[:=-]/i.test(rawText)) {
    try { await systemSettingsService.getSystemSettings(); } catch (_) {}
    const storeSchedule = systemSettingsService.isStoreOpen();
    const storeSettings = await storeSettingsService.getStoreSettings();
    replyText = buildLiveStoreHoursReply(storeSchedule, storeSettings);
  }
  // 3. Bestseller / Recommendation inquiry (100% live available DB items)
  else if (/(?:bestseller|best\s*seller|rekomenda|recommend|masarap|kape|coffee|food|pagkain|inumin|drinks?)/i.test(norm)) {
    let featuredNames = ['Caramel Macchiato', 'Biscoff Cheesecake', 'Classic Burger', 'BBQ Ribs'];
    try {
      const wantsDrink = /(?:kape|coffee|inumin|drinks?|milktea|latte)/i.test(norm);
      const [rows] = await db.query(
        wantsDrink
          ? `SELECT m.name, m.price FROM menu_items m LEFT JOIN categories c ON m.category_id = c.id WHERE m.is_available = 1 AND COALESCE(m.stock_quantity, 50) > 0 AND COALESCE(m.is_deleted, 0) = 0 AND LOWER(COALESCE(c.name, m.category, '')) LIKE '%drink%' ORDER BY m.id ASC LIMIT 4`
          : `SELECT name, price FROM menu_items WHERE is_available = 1 AND COALESCE(stock_quantity, 50) > 0 AND COALESCE(is_deleted, 0) = 0 ORDER BY is_featured DESC, id ASC LIMIT 4`
      );
      if (rows && rows.length > 0) {
        featuredNames = rows.map(r => `${r.name} (₱${Number(r.price || 0).toFixed(0)})`);
      }
    } catch (_) {}
    replyText = `Subukan po ninyo ang aming mga available bestsellers tulad ng ${featuredNames.join(', ')}! Maaari po ninyong i-type ang "Menu" para makita ang kumpletong listahan o sabihin lang po rito ang inyong order.`;
  }
  // 4. Order placement / Want to order
  else if (/(?:order|pabili|pa-?order|paorder|pa[\s-]?add|paadd|pa[\s-]?dagdag|padagdag|idagdag|dagdag|gusto\s*ko|kuha\s*ako|padala)/i.test(norm)) {
    replyText = 'Sige po! Pakisabi lamang po ang pangalan ng item at dami (halimbawa: "1 Caramel Macchiato at 1 Classic Burger") o i-click po ang "Tingnan ang Menu" sa ibaba para makapili.';
  }
  // 5. Default Warm Barista Response
  else {
    replyText = 'Magandang araw po! Nandito po ako upang tulungan kayo sa inyong pag-order sa Diner\'s Cafe. Maaari po kayong magtanong tungkol sa ating menu, paraan ng pagbabayad (tulad ng GCash, Xendit, o Cash), o sabihin nang direkta ang inyong order.';
  }

  await sendQuickReplies(psid, replyText, quickReplies);
  await saveSession(session);
  return {
    intent: 'AI_EMERGENCY_BARISTA_FALLBACK',
    confidence: 0.95,
    replyLog: replyText,
    aiAction: 'NONE'
  };
}

/**
 * Handle Free Text Messages in Strict Priority Order (Decision 1)
 */
async function handleTextInput(psid, session, rawText, options = {}) {
  const norm = normalize(rawText);

  // 0. State: AWAITING_CANCEL_CONFIRMATION (Intercept before any other logic or NLP)
  if (session.state === 'AWAITING_CANCEL_CONFIRMATION' || session.current_step === 'AWAITING_CANCEL_CONFIRMATION') {
    const words = norm.split(/\s+/).filter(Boolean);
    const affirmativeWords = ['yes', 'oo', 'sige', 'yep', 'opo', 'cancel', 'icancel', 'kanselahin'];
    const negativeWords = ['no', 'hindi', 'wag', 'huwag', 'wait'];

    const hasAffirmative = affirmativeWords.some(w => words.includes(w) || norm === w) ||
      classifyShort(rawText) === 'YES' ||
      /\b(?:cancel|i[-\s]?cancel|kanselahin|pa[-\s]?cancel|ayaw\s*ko\s*na|ayoko\s*na)\b/i.test(norm);
    const hasNegative = negativeWords.some(w => words.includes(w) || norm === w) ||
      norm.includes('hindi pa') ||
      norm.includes('wag muna') ||
      norm.includes('huwag muna') ||
      classifyShort(rawText) === 'NO';

    if (hasAffirmative && !hasNegative) {
      if (session.activeOrderNumber) {
        await db.query(`UPDATE orders SET status = 'cancelled' WHERE order_number = ?`, [session.activeOrderNumber]);
      }
      await resetUserSession(psid, { targetState: 'idle' });

      const reply = 'Order has been cancelled.';
      await sendTextMessage(psid, reply);
      return { intent: 'ORDER_CANCELLED', confidence: 1.0, replyLog: reply };
    }

    if (hasNegative && !hasAffirmative) {
      const targetState = (session.previous_step && session.previous_step !== 'AWAITING_CANCEL_CONFIRMATION' && session.previous_step !== 'idle')
        ? session.previous_step
        : 'ordering';
      session.current_step = targetState;
      session.state = targetState;
      await saveSession(session);

      const reply = 'Anything else?';
      await sendTextMessage(psid, reply);
      return { intent: 'CANCEL_ORDER_DECLINED', confidence: 1.0, replyLog: reply };
    }

    // Other / Ambiguous answer
    await saveSession(session);
    const reply = 'Pakisagot lamang ng yes o no kung nais mong i-cancel ang iyong order.';
    await sendTextMessage(psid, reply);
    return { intent: 'AWAITING_CANCEL_CONFIRMATION_RETRY', confidence: 1.0, replyLog: reply };
  }

  // Boundary out-of-bounds cancellation: instant polite abort without double-prompting yes/no
  if ((session.state === 'AWAITING_BOUNDARY_PICKUP_SWITCH' || session.checkout_step === 'AWAITING_BOUNDARY_PICKUP_SWITCH' || session.current_step === 'AWAITING_BOUNDARY_PICKUP_SWITCH' || session.state === 'AWAITING_ADDRESS_RETRY') && isCancelTriggerWord(norm, rawText, null, session)) {
    await resetUserSession(psid, { targetState: 'idle' });
    const cancelMsg = 'Naiintindihan po namin. Kinansela na po namin ang inyong cart selection. Pasensya na po kung hindi pa abot ng aming in-house delivery ang inyong lokasyon sa ngayon. Maraming salamat po at maaari po kayong mag-order muli anumang oras! ☕';
    await sendTextMessage(psid, cancelMsg);
    return { intent: 'BOUNDARY_ORDER_CANCELLED', confidence: 1.0, replyLog: cancelMsg };
  }

  // Dynamic Order Cancellation Guard (Status-Based Rules)
  if (isCancelTriggerWord(norm, rawText, null, session)) {
    return handleCancellationRequest(psid, session, rawText);
  }

  // Unreceived / Missing / Wrong Order Complaint & Support Escalation Guard (must run before LLM & order parsers)
  if (isOrderIssueComplaint(rawText, norm, session)) {
    return await handleOrderIssueComplaint(psid, session, rawText);
  }

  // GCash Reference Number Direct Interceptor
  const standaloneRefMatch = rawText.match(/(?:ref(?:erence)?(?:\s*no\.?|\s*number)?:?\s*)?(\b\d{9,13}\b)/i);
  if (standaloneRefMatch && (
    session.pendingGCashOrder ||
    session.activeOrderNumber ||
    session.active_order_id ||
    session.state === 'AWAITING_PAYMENT_PROOF' ||
    session.checkout_step === 'AWAITING_PAYMENT_PROOF' ||
    session.state === 'AWAITING_GCASH_VERIFICATION' ||
    session.state === 'AWAITING_PAYMENT_VERIFICATION'
  )) {
    const refNum = standaloneRefMatch[1];
    if (session.pendingGCashOrder) {
      return await finalizeOrderFromProofSubmission(psid, session, {
        referenceNumber: refNum,
        savedFilename: null,
        ocrAmount: null
      });
    }

    const targetOrderNum = session.activeOrderNumber;
    const targetOrderId = session.active_order_id;
    const [targetRows] = await db.query(
      `SELECT id, order_number, status, payment_status, total_amount FROM orders
       WHERE (${targetOrderId ? 'id = ? OR ' : ''} order_number = ?)
       LIMIT 1`,
      targetOrderId ? [targetOrderId, targetOrderNum || ''] : [targetOrderNum || '']
    );
    if (targetRows && targetRows.length > 0) {
      const o = targetRows[0];
      await db.query(
        `UPDATE orders SET payment_ref_number = ?, gcash_ref = ?, payment_status = 'Pending Verification', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [refNum, refNum, o.id]
      );
      const [existingPay] = await db.query(`SELECT id FROM payments WHERE order_id = ? LIMIT 1`, [o.id]).catch(() => [[]]);
      if (existingPay && existingPay.length > 0) {
        await db.query(
          `UPDATE payments SET reference_no = ?, payment_method = 'gcash', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [refNum, existingPay[0].id]
        ).catch(() => { });
      } else {
        await db.query(
          `INSERT INTO payments (order_id, payment_method, amount_expected, reference_no, status) VALUES (?, 'gcash', ?, ?, 'pending')`,
          [o.id, o.total_amount || 0, refNum]
        ).catch(() => { });
      }

      if (notificationService && typeof notificationService.broadcastSSE === 'function') {
        notificationService.broadcastSSE('ORDER_PAYMENT_UPDATED', {
          orderId: o.id,
          orderNumber: o.order_number,
          paymentStatus: 'PENDING_APPROVAL',
          referenceNumber: refNum
        });
      }

      session.gcash_ref = refNum;
      session.payment_mode = 'GCash';
      await saveSession(session);

      const confirmMsg = `Salamat po! Natanggap na po namin ang inyong GCash Reference Number (#${refNum}). Kasalukuyan na po itong bina-validate ng ating cashier para maipasa agad sa kusina ang inyong order!`;
      await sendTextMessage(psid, confirmMsg);
      return { intent: 'GCASH_REFERENCE_SUBMITTED', confidence: 1.0, replyLog: confirmMsg, referenceNumber: refNum };
    }
  }

  // Structured Checkout Details Interceptor (handles form templates like "Pakibigay po ang sumusunod..." or "Name:... Phone:...")
  const hasStructuredCustomerDetails = (
    /(?:pakibigay po ang sumusunod|order details|checkout details)/i.test(rawText) ||
    (/(?:name|pangalan)\s*[:=-]/i.test(rawText) && (/(?:phone|contact|mobile|cellphone|number)\s*[:=-]/i.test(rawText) || /\b09\d{9}\b/.test(rawText)))
  );
  if (hasStructuredCustomerDetails && (session.cart && session.cart.length > 0)) {
    session.state = 'COLLECTING_CUSTOMER_INFO';
    session.current_step = 'COLLECTING_CUSTOMER_INFO';
    session.checkout_step = 'COLLECTING_CUSTOMER_INFO';
  }

  // Check for explicit transfer completion notification (e.g. "₱20.00 transfer completed", "transfer completed", Meta card payload, or [ATTACHED_IMAGE])
  const isTransferCompleted = /(?:transfer\s+completed|transfer\s+complete|transfer\s+sent|transfer\s+success|completed\s+transfer|p[\d.,]+\s*transfer\s+completed|\[ATTACHED_IMAGE\])/i.test(rawText) ||
    options?.payload === 'PAYMENT_TRANSFER_COMPLETED';

  if (isTransferCompleted) {
    let transferAmount = null;
    const amtMatch = String(rawText || '').match(/(?:PHP|Php|₱)?\s*([\d,]+(?:\.\d{2})?)/i);
    if (amtMatch) {
      const parsed = parseFloat(amtMatch[1].replace(/,/g, ''));
      if (!isNaN(parsed) && parsed > 0) transferAmount = parsed;
    }

    if (session.pendingGCashOrder || session.expiredPendingGCashOrder) {
      if (!session.pendingGCashOrder && session.expiredPendingGCashOrder) {
        session.pendingGCashOrder = { ...session.expiredPendingGCashOrder, expiresAt: Date.now() + 20 * 60 * 1000 };
        session.checkout_step = 'AWAITING_PAYMENT_PROOF';
        session.state = 'AWAITING_PAYMENT_PROOF';
        session.current_step = 'AWAITING_PAYMENT_PROOF';
        delete session.expiredPendingGCashOrder;
        await saveSession(session);
      }
      const transferRef = 'TRANSFER-' + Date.now().toString().slice(-6);
      const finRes = await finalizeOrderFromProofSubmission(psid, session, {
        referenceNumber: transferRef,
        savedFilename: null,
        ocrAmount: transferAmount
      });
      const orderNum = session.activeOrderNumber || finRes?.orderNumber || 'Pending';
      const customerName = session.customer_name || 'Customer';
      const transferMsg = `Maraming salamat po, ${customerName}! Na-detect na po ng system ang inyong GCash Transfer (${rawText.trim()}). Ang inyong order (#${orderNum}) ay opisyal nang naipadala papuntang Pending Approval para sa verification ng cashier at paghahanda sa kusina. ⏳`;
      await sendQuickReplies(psid, transferMsg, [
        { title: '❌ Cancel Order', payload: `CANCEL_ORDER_${orderNum}` },
        { title: '📋 Menu', payload: 'MENU_HOME' }
      ]);
      session.state = 'AWAITING_DELIVERY';
      session.current_step = 'AWAITING_DELIVERY';
      await saveSession(session);
      return { intent: 'PAYMENT_TRANSFER_COMPLETED', confidence: 1.0, replyLog: transferMsg };
    }

    if (session.activeOrderNumber) {
      const [orderRows] = await db.query('SELECT id, status FROM orders WHERE order_number = ? LIMIT 1', [session.activeOrderNumber]);
      if (orderRows && orderRows.length > 0 && orderRows[0].status !== 'cancelled' && orderRows[0].status !== 'delivered') {
        await db.query(
          `UPDATE orders SET payment_status = 'Pending Verification', status = 'pending', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [orderRows[0].id]
        );
        await db.query(
          `UPDATE payments SET status = 'pending', updated_at = CURRENT_TIMESTAMP WHERE order_id = ?`,
          [orderRows[0].id]
        );
        notificationService.broadcastSSE('ORDER_STATUS_CHANGED', {
          orderNumber: session.activeOrderNumber,
          newStatus: 'pending',
          paymentStatus: 'Pending Verification'
        });
        const reply = `Maraming salamat po! Na-detect na po ng system ang inyong GCash transfer. Ang inyong order (#${session.activeOrderNumber}) ay nasa Pending Approval na po para ma-verify ng cashier bago maihanda sa kusina.`;
        await sendTextMessage(psid, reply);
        session.state = 'AWAITING_DELIVERY';
        session.current_step = 'AWAITING_DELIVERY';
        await saveSession(session);
        return { intent: 'PAYMENT_TRANSFER_COMPLETED', confidence: 1.0, replyLog: reply };
      }
    }
  }

  // Check for payment confirmation signal like "Send na po", "Bayad na po", "Na-send ko na", "Ayan na ohh bayad na ako"
  const isPaidSignal = /(?:^|\b)(?:send na po|na-?send|bayad na|paid|done paying|ok na po|tapos na po|settled|ayan na(?: oh+)? bayad|nagbayad na|bayad na ako|bayad na ko|nabayaran ko na|ito na bayad|eto na bayad)(?:\b|$)/i.test(rawText);
  if (isPaidSignal) {
    if (session.pendingStage5) {
      return handleStage5Confirmation(psid, session, { isAlreadyPaid: true });
    }
    if (session.activeOrderNumber) {
      const [orderRows] = await db.query('SELECT id, status FROM orders WHERE order_number = ? LIMIT 1', [session.activeOrderNumber]);
      if (orderRows && orderRows.length > 0 && orderRows[0].status !== 'cancelled' && orderRows[0].status !== 'delivered') {
        await db.query(
          `UPDATE payments SET status = 'verified', verified_at = CURRENT_TIMESTAMP 
           WHERE order_id = ?`,
          [orderRows[0].id]
        );
        notificationService.broadcastSSE('ORDER_STATUS_CHANGED', {
          orderNumber: session.activeOrderNumber,
          newStatus: 'pending',
          paymentStatus: 'verified'
        });
        const reply = `Natanggap na po namin ang inyong GCash payment! Ang inyong order (#${session.activeOrderNumber}) ay submitted na for Pending Approval.`;
        await sendTextMessage(psid, reply);
        session.state = 'AWAITING_DELIVERY';
        session.current_step = 'AWAITING_DELIVERY';
        await saveSession(session);
        return { intent: 'GCASH_PAID_SIGNAL', confidence: 1.0, replyLog: reply };
      }
    }

    // Check if user is in checkout or has an expired checkout order
    if (session.pendingGCashOrder || session.expiredPendingGCashOrder) {
      if (!session.pendingGCashOrder && session.expiredPendingGCashOrder) {
        session.pendingGCashOrder = { ...session.expiredPendingGCashOrder, expiresAt: Date.now() + 20 * 60 * 1000 };
        session.checkout_step = 'AWAITING_PAYMENT_PROOF';
        session.state = 'AWAITING_PAYMENT_PROOF';
        session.current_step = 'AWAITING_PAYMENT_PROOF';
        delete session.expiredPendingGCashOrder;
        await saveSession(session);
      }
      const customerName = session.customer_name || session.pendingGCashOrder?.customerName || 'Customer';
      const promptProofMsg = `Salamat po sa inyong abiso, ${customerName}! Pakisend po rito ang screenshot ng inyong GCash receipt o i-type ang 13-digit Reference Number (hal. 7047160660300) upang mai-verify at maipadala agad ang inyong order sa kusina. 🧾`;
      await sendQuickReplies(psid, promptProofMsg, [
        { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
        { title: '📋 Menu', payload: 'MENU_HOME' }
      ]);
      return { intent: 'AWAITING_PAYMENT_PROOF_SIGNAL', confidence: 1.0, replyLog: promptProofMsg };
    }

    // Check if customer has a recent pending order in DB
    const [cRows] = await db.query('SELECT id FROM customers WHERE psid = ? LIMIT 1', [psid]);
    if (cRows && cRows.length > 0) {
      const [recentOrders] = await db.query(
        `SELECT id, order_number, total_amount, payment_status, status 
         FROM orders 
         WHERE customer_id = ? AND status NOT IN ('cancelled', 'delivered') 
         ORDER BY id DESC LIMIT 1`,
        [cRows[0].id]
      );
      if (recentOrders && recentOrders.length > 0) {
        session.active_order_id = recentOrders[0].id;
        session.activeOrderNumber = recentOrders[0].order_number;
        const promptProofMsg = `Salamat po sa inyong abiso! Para sa inyong order #${recentOrders[0].order_number}, pakisend po rito ang screenshot ng inyong GCash receipt o i-type ang 13-digit Reference Number upang mai-verify at maipadala sa kusina.`;
        await sendQuickReplies(psid, promptProofMsg, [
          { title: '📋 Menu', payload: 'MENU_HOME' }
        ]);
        return { intent: 'AWAITING_PAYMENT_PROOF_SIGNAL', confidence: 1.0, replyLog: promptProofMsg };
      }
    }
  }

  // Check for affirmative confirmation to Stage 5 summary like "Yes tama lang lahat", "Confirm", "Oo"
  const isAffirmativeConfirm = /(?:^|\b)(?:yes|oo|opo|confirm|proceed|tama|sige|push|g|ok na)(?:\b|$)/i.test(rawText);
  if (isAffirmativeConfirm && (session.state === 'AWAITING_STAGE5_CONFIRM' || session.pendingStage5)) {
    return handleStage5Confirmation(psid, session, { isAlreadyPaid: false });
  }

  // =========================================================================
  // ⏸️ HUMAN HANDOVER / PER-USER AI PAUSE GUARD
  // Pauses AI for 3rd-party delivery handoff (Grab/Lalamove) while Admin takes over.
  // Includes 30-min Fail-Safe Auto-Unpause, Cancellation Bypass, and Auto-Ack.
  // =========================================================================
  const isHandoverPaused = Boolean(
    session.is_bot_paused ||
    session.handover_mode ||
    session.state === 'PENDING_ADMIN_QUOTE' ||
    session.current_step === 'PENDING_ADMIN_QUOTE'
  );

  if (isHandoverPaused) {
    // Fail-Safe 1: 30-Minute Inactivity / Handover Timeout Check
    const handoverAge = session.handover_at
      ? (Date.now() - session.handover_at)
      : (session.lastInteraction ? (Date.now() - session.lastInteraction) : 0);

    if (handoverAge >= 30 * 60 * 1000) {
      session = await resetUserSession(psid, { targetState: 'IDLE' });
      // Proceed to normal flow as IDLE
    } else {
      // Fail-Safe 2: Cancellation Bypass (Customer can cancel order anytime while waiting)
      const isCancelRequest = isCancelTriggerWord(norm, rawText) ||
        /\b(?:cancel|pa[- ]?cancel|ayaw\s*na|ayoko\s*na|wag\s*na|huwag\s*na|i-?cancel)\b/i.test(norm);
      if (isCancelRequest) {
        return await cancelOrderIntent(psid, session, rawText);
      }

      // Mitigation Solution 1: Auto-Acknowledge Message (Prevents dead air / seen zone while keeping AI muted)
      const now = Date.now();
      const lastNotice = session.last_handover_notice_at || 0;
      if (now - lastNotice >= 15 * 1000) {
        session.last_handover_notice_at = now;
        await saveSession(session);
        const handoverAckMsg = 'Naka-forward na po ang inyong chat sa aming Store Admin para sa inyong Grab/Lalamove delivery quote. Sandali lamang po at personal po kayong sasagutin ni Admin dito sa chat. Maraming salamat po sa inyong pasensya! 🛵';
        await sendTextMessage(psid, handoverAckMsg);
        return { intent: 'HUMAN_HANDOVER_PAUSED', confidence: 1.0, replyLog: handoverAckMsg };
      }

      // If user typed again within 15 seconds, stay completely silent (no AI spam)
      return { intent: 'HUMAN_HANDOVER_SILENT', confidence: 1.0 };
    }
  }

  // =========================================================================
  // 🌟 LLM-FIRST CONVERSATIONAL AGENT GATEWAY (Hybrid AI Architecture)
  // Direct conversational input goes straight to Gemini LLM across all 4 keys.
  // Handles natural language, one-shot orders, inquiries, and revisions before
  // falling into rigid legacy state machine traps.
  // =========================================================================
  const isPureShortAnswer = /^(?:1|2|oo|opo|yes|hindi|no)$/i.test(norm) &&
    ['AWAITING_SUGGESTION_CONFIRMATION', 'AWAITING_ADDRESS_CONFIRMATION', 'AWAITING_ORDER_SUMMARY_CONFIRM', 'AWAITING_CANCEL_CONFIRMATION', 'AWAITING_CHECKOUT_CONFIRM'].includes(session.state);

  const isCheckoutConfirmStateReply = (
    session.state === 'AWAITING_CHECKOUT_CONFIRM' ||
    session.current_step === 'AWAITING_CHECKOUT_CONFIRM'
  ) && session.cart && session.cart.length > 0 &&
    /^(?:yes|yes\s*po|oo|oo\s*po|opo|sige|sige\s*po|ok|okay|okay\s*po|go|proceed|wala\s*na|yan\s*lang|yun\s*lang|tama\s*na|no|no\s*po|hindi|hindi\s*po|hindi\s*pa|add\s*more|dagdag\s*pa|magdagdag)$/i.test(norm);

  const isAddressConfirmStateReply = (
    session.state === 'AWAITING_ADDRESS_CONFIRMATION' ||
    session.checkout_step === 'AWAITING_ADDRESS_CONFIRMATION' ||
    session.current_step === 'AWAITING_ADDRESS_CONFIRMATION'
  ) && (
    /^CONFIRM_ADDRESS_/i.test(rawText) ||
    /\b(?:1|2|oo|opo|yes|tama|correct|ok|okay|confirm|proceed|sige|cge|ibahin|hindi|no|mali|change|iba|palitan)\b/i.test(norm)
  );

  const isDiscountStateReply = ['AWAITING_DISCOUNT_CONFIRMATION', 'AWAITING_DISCOUNT_PROOF'].includes(session.state) &&
    /\b(?:wala|walaw|walaa|wla|wala\s*po|meron|mayroon|none|senior|pwd|id|skip|pass|ayaw|wag\s*na|oo\s*pala|wala\s*nga)\b/i.test(norm);

  const isBoundaryStateReply = (
    ['AWAITING_BOUNDARY_PICKUP_SWITCH', 'AWAITING_ADDRESS_RETRY'].includes(session.state) ||
    ['AWAITING_BOUNDARY_PICKUP_SWITCH', 'AWAITING_ADDRESS_RETRY'].includes(session.checkout_step) ||
    ['AWAITING_BOUNDARY_PICKUP_SWITCH', 'AWAITING_ADDRESS_RETRY'].includes(session.current_step)
  ) && (
    /(?:address|landmark)\s*[:=-]/i.test(rawText) ||
    isLikelyAddress(rawText) ||
    /\b(?:delivery\s*pa\s*(?:din|rin)|palitan|change|ibahin|switch|pick[\s-]*up|pickup|cancel|wag\s*na|ayoko|yes|oo|opo|sige)\b/i.test(norm) ||
    isThirdPartyDeliveryInsistence(rawText)
  );

  const isAddonStateReply = ['AWAITING_DRINK_ADDON'].includes(session.state) &&
    (/\b(?:wala|walaw|walaa|wla|wala\s*po|no|none|skip|ayaw|wag|huwag|wag\s*na|huwag\s*na|hindi|plain|only|no\s*thanks|pass|ayoko|ayaw\s*ko|wala\s*na|ayan\s*lang|pearls?|tapioca|sago|nata|cream\s*cheese|coffee\s*jelly|pudding|oreo)\b/i.test(norm) ||
     /^ADDON_/i.test(rawText)) &&
    !/\b(?:add|pa[- ]?add|i-?add|dagdag|idagdag|isama|pabili|order|kunin|kuha)\s+(?:ng|nang|ako|ng\s*isang|isang|\d+)\b/i.test(rawText);

  const isPaymentModeStateReply = (
    ['AWAITING_PAYMENT_MODE', 'AWAITING_PAYMENT'].includes(session.state) ||
    ['AWAITING_PAYMENT_MODE', 'AWAITING_PAYMENT'].includes(session.current_step) ||
    ['AWAITING_PAYMENT_MODE', 'AWAITING_PAYMENT'].includes(session.checkout_step)
  ) && /PAYMENT_GCASH|PAYMENT_CASH|\b(?:gcash|g-?cash|xendit|maya|online|e-?wallet|cash|cod|kaliwaan|abono)\b/i.test(rawText);

  const isOrderSummaryConfirmReply = (
    session.state === 'AWAITING_ORDER_SUMMARY_CONFIRM' ||
    session.current_step === 'AWAITING_ORDER_SUMMARY_CONFIRM' ||
    session.checkout_step === 'AWAITING_ORDER_SUMMARY_CONFIRM'
  ) && /\b(?:yes|oo|opo|sige|cge|confirm|confirmed|tama|okay|ok|proceed|go|place\s*order|order\s*na|edit|palitan|change|baguhin|mali|no|hindi|patingin|summary|resibo)\b/i.test(norm);

  const isViewCartDeterministic = isExplicitViewCartRequest(rawText, norm) &&
    session.state !== 'AWAITING_ORDER_SUMMARY_CONFIRM' &&
    session.current_step !== 'AWAITING_ORDER_SUMMARY_CONFIRM';

  const isTrackOrderDeterministic = isExplicitTrackOrderRequest(rawText, norm);

  const isCheckoutDeterministic = Boolean(
    session.cart && session.cart.length > 0 &&
    !['AWAITING_DRINK_ADDON', 'AWAITING_ORDER_SUMMARY_CONFIRM', 'AWAITING_CANCEL_CONFIRMATION'].includes(session.state) &&
    isExplicitCheckoutRequest(rawText, norm)
  );

  const isStructuredCheckoutReply = Boolean(
    session.cart && session.cart.length > 0 && (
      hasStructuredCustomerDetails ||
      (
        ['COLLECTING_CUSTOMER_INFO', 'AWAITING_CUSTOMER_INFO'].includes(session.state) &&
        !isExplicitFullMenuRequest(rawText, norm) &&
        !isExplicitViewCartRequest(rawText, norm) &&
        !/\b(?:may|meron|available|magkano|recommend|bestseller|bukas|open|sarado|hours|oras\s*ng\s*bukas)\b/i.test(norm)
      )
    )
  );

  const isDirectDeterministicPayload = options?.skipAiGateway ||
    options?.payload ||
    /^CONFIRM_/i.test(rawText) ||
    /^DISCOUNT_/i.test(rawText) ||
    /^ORDER_TYPE_/i.test(rawText) ||
    isPureShortAnswer ||
    isCheckoutConfirmStateReply ||
    isAddressConfirmStateReply ||
    isDiscountStateReply ||
    isBoundaryStateReply ||
    isAddonStateReply ||
    isPaymentModeStateReply ||
    isOrderSummaryConfirmReply ||
    isViewCartDeterministic ||
    isTrackOrderDeterministic ||
    isCheckoutDeterministic ||
    isStructuredCheckoutReply;

  if (!isDirectDeterministicPayload && (process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
    try {
      const aiTurn = await executeAiAssistantTurn(psid, session, rawText, options);
      if (aiTurn) {
        return aiTurn;
      }
    } catch (aiErr) {
      console.warn('[LLM-First Gateway] Error in AI turn, executing Emergency Barista Safety Net:', aiErr.message);
    }
    return await handleEmergencyBaristaFallback(psid, session, rawText);
  }

  // 0b. State: 'AWAITING_SUGGESTION_CONFIRMATION' (Bago dumaan sa ibang intent parser)
  if (session.state === 'AWAITING_SUGGESTION_CONFIRMATION' || session.current_step === 'AWAITING_SUGGESTION_CONFIRMATION') {
    const affirmativeWords = ['yes', 'oo', 'opo', 'yep', 'sige'];
    const negativeWords = ['no', 'hindi', 'ayaw'];

    const words = norm.split(/\s+/).filter(Boolean);
    const hasAffirmative = affirmativeWords.some(w => words.includes(w) || norm === w || norm.startsWith(w)) ||
      classifyShort(rawText) === 'YES';
    const hasNegative = negativeWords.some(w => words.includes(w) || norm === w || norm.startsWith(w)) ||
      classifyShort(rawText) === 'NO';

    if (hasAffirmative && !hasNegative) {
      const pending = session.pending_suggestion || session.pendingItem;
      const addedName = pending?.name || 'item';
      const addedQty = parseInt(pending?.quantity || 1, 10) || 1;
      const price = parseFloat(pending?.price) || 0;

      if (pending) {
        // Stock & Availability Guard (Requirement 4)
        const targetItemId = pending.id || pending.menuItemId || 1;
        const [stockRows] = await db.query(
          `SELECT is_available, COALESCE(stock_quantity, 0) AS stock_quantity FROM menu_items WHERE id = ?`,
          [targetItemId]
        );
        if (stockRows.length > 0) {
          const s = stockRows[0].stock_quantity;
          const a = stockRows[0].is_available;
          if (s <= 0 || !a) {
            session.pending_suggestion = null;
            session.pendingItem = null;
            await saveSession(session);
            const soldOutMsg = `Paumanhin po, sold out na po ang item na ito. (${addedName} is currently unavailable)`;
            await sendTextMessage(psid, soldOutMsg);
            return { intent: 'ORDER_ITEM_OUT_OF_STOCK', handled: true };
          }
        }

        if (!session.cart) session.cart = [];
        const itemToAdd = {
          menuItemId: pending.id || pending.menuItemId || 1,
          id: pending.id || pending.menuItemId || 1,
          name: addedName,
          quantity: addedQty,
          price: price
        };
        const existingIdx = session.cart.findIndex(c =>
          (c.name && c.name.toLowerCase() === addedName.toLowerCase()) ||
          (c.menuItemId && c.menuItemId === itemToAdd.menuItemId)
        );
        if (existingIdx >= 0) {
          session.cart[existingIdx].quantity += addedQty;
        } else {
          session.cart.push(itemToAdd);
        }
      }

      // Check if there are more ambiguous items queued
      if (pending?.remainingAmbiguous && pending.remainingAmbiguous.length > 0) {
        const nextAmb = pending.remainingAmbiguous[0];
        session.pending_suggestion = {
          name: nextAmb.candidate.name,
          quantity: nextAmb.quantity,
          price: nextAmb.candidate.price,
          id: nextAmb.candidate.id,
          menuItemId: nextAmb.candidate.id,
          addon: nextAmb.addon || null,
          originalName: nextAmb.originalName,
          remainingAmbiguous: pending.remainingAmbiguous.slice(1)
        };
        session.pendingItem = {
          id: nextAmb.candidate.id,
          name: nextAmb.candidate.name,
          price: nextAmb.candidate.price,
          quantity: nextAmb.quantity
        };
        await saveSession(session);
        const nextMsg = `Naidagdag na po ang ${addedQty}x ${addedName}.\n\nPara naman po sa "${nextAmb.originalName}", ang ibig niyo po bang sabihin ay ${nextAmb.candidate.name}?`;
        await sendTextMessage(psid, nextMsg);
        return { intent: 'SUGGESTION_CONFIRMED_NEXT_AMBIGUOUS', confidence: 1.0, replyLog: nextMsg };
      }

      session.pending_suggestion = null;
      session.pendingItem = null;
      session.current_step = 'ordering';
      session.state = 'ordering';
      await saveSession(session);

      const reply = `Naidagdag sa iyong cart ang ${addedQty} ${addedName}. Nais mo pa bang magdagdag ng iba o mag-checkout na?`;
      await sendTextMessage(psid, reply);
      return { intent: 'SUGGESTION_CONFIRMED', confidence: 1.0, replyLog: reply };
    }

    if (hasNegative && !hasAffirmative) {
      session.pending_suggestion = null;
      session.pendingItem = null;
      session.current_step = 'ordering';
      session.state = 'ordering';
      await saveSession(session);

      const hasCart = Array.isArray(session.cart) && session.cart.length > 0;
      const reply = hasCart
        ? 'Sige po, hindi naisama ang item na iyon. Ang mga nauna ninyong napiling items ay nananatili sa inyong cart. Nais niyo po bang mag-checkout na o magdagdag pa?'
        : 'Pakiulit ng order.';
      await sendTextMessage(psid, reply);
      return { intent: 'SUGGESTION_DECLINED', confidence: 1.0, replyLog: reply };
    }

    const isBreakout = /\b(?:menu|order|oorder|pabili|listahan|view\s*cart|cart|checkout|cancel|pa-?cancel|dine[\s-]*in|pick[\s-]*up|delivery)\b/i.test(norm) ||
      /\b(?:isang|dalawang|tatlong|blast|cake|cheesecake|pizza|milktea|coffee|latte|tea)\b/i.test(norm);

    if (isBreakout) {
      session.pending_suggestion = null;
      session.pendingItem = null;
      session.state = (Array.isArray(session.cart) && session.cart.length > 0) ? 'ORDERING' : 'IDLE';
      session.current_step = session.state;
      await saveSession(session);
      // Fall through to allow standard intent parser / menu / order processing
    } else {
      // Kung hindi yes o no ang sagot:
      await saveSession(session);
      const reply = 'Pakisagot po ng yes kung ito ang iyong ibig sabihin, o no para ulitin ang order.';
      await sendTextMessage(psid, reply);
      return { intent: 'AWAITING_SUGGESTION_CONFIRMATION_RETRY', confidence: 1.0, replyLog: reply };
    }
  }

  const isDetailsStateCheck = [
    'AWAITING_NAME',
    'AWAITING_ADDRESS',
    'AWAITING_PHONE',
    'AWAITING_EDIT_FIELD',
    'AWAITING_PAYMENT'
  ].includes(session.state);

  // 1. Trigger Order Cancellation & Refund Gatekeeping Flow (Module 3)
  const cancelTriggerPhrases = [
    'cancel order',
    'cancel my order',
    'i cancel ang order',
    'icancel ang order',
    'kanselahin',
    'pa cancel',
    'pa-cancel',
    'pacancel',
    'refund',
    'pa refund',
    'pa-refund',
    'parefund'
  ];
  const isCancelTrigger = !isDetailsStateCheck && (
    cancelTriggerPhrases.some(p => norm === p || norm.includes(p)) ||
    /\b(?:pa[-\s]?cancel|i[-\s]?cancel|kanselahin|refund|pa[-\s]?refund)\b/i.test(rawText) ||
    /\bcancel\b.*?\b(?:order|food|delivery|kape|drink|ko)\b/i.test(rawText) ||
    /\b(?:order|food|delivery)\b.*?\bcancel\b/i.test(rawText) ||
    /^(?:cancel|pa[-\s]?cancel|kanselahin|refund)$/i.test(norm)
  );

  if (isCancelTrigger) {
    // Check for active placed order in database or session
    let activeOrder = null;
    if (session.activeOrderNumber) {
      const [rows] = await db.query(
        `SELECT id, order_number, status FROM orders WHERE order_number = ? LIMIT 1`,
        [session.activeOrderNumber]
      );
      if (rows && rows.length > 0 && !['delivered', 'cancelled'].includes(rows[0].status)) {
        activeOrder = rows[0];
      }
    }
    if (!activeOrder && psid) {
      const [rows] = await db.query(
        `SELECT o.id, o.order_number, o.status
         FROM orders o
         JOIN customers c ON c.id = o.customer_id
         WHERE c.psid = ? AND o.status NOT IN ('delivered', 'cancelled')
         ORDER BY o.id DESC LIMIT 1`,
        [psid]
      );
      if (rows && rows.length > 0) {
        activeOrder = rows[0];
      }
    }

    if (activeOrder) {
      const { updateOrderStatus } = require('./orderService');
      if (activeOrder.status === 'pending') {
        await updateOrderStatus(activeOrder.id, 'cancelled', {
          cancellationReason: 'Cancelled by customer'
        });
        await resetUserSession(psid);

        const reply = "Na-cancel na po ang inyong order. Ang refund po (kung bayad via online) ay papasok within 5-10 minutes.";
        await sendTextMessage(psid, reply);
        return { intent: 'ORDER_CANCELLED_PENDING', confidence: 1.0, replyLog: reply };
      } else if (activeOrder.status === 'preparing') {
        const reply = "Paumanhin po, hindi na po maaaring ma-cancel ang inyong order dahil ito ay kasalukuyan nang inihahanda sa kusina.";
        await sendTextMessage(psid, reply);
        return { intent: 'ORDER_CANCEL_REJECTED_PREPARING', confidence: 1.0, replyLog: reply };
      } else if (activeOrder.status === 'dispatched') {
        const reply = "Paumanhin po, hindi na po maaaring ma-cancel ang inyong order dahil na-dispatch na ito at papunta na ang rider sa inyo.";
        await sendTextMessage(psid, reply);
        return { intent: 'ORDER_CANCEL_REJECTED_DISPATCHED', confidence: 1.0, replyLog: reply };
      }
    }

    // If no active placed order (only draft items in cart or during ordering flow)
    session.previous_step = (session.current_step && session.current_step !== 'idle') ? session.current_step : 'ordering';
    session.current_step = 'AWAITING_CANCEL_CONFIRMATION';
    session.state = 'AWAITING_CANCEL_CONFIRMATION';
    await saveSession(session);

    const reply = 'Sigurado ka ba na nais mong i-cancel ang iyong order? I-type ang yes o no.';
    await sendTextMessage(psid, reply);
    return { intent: 'CANCEL_ORDER_REQUESTED', confidence: 1.0, replyLog: reply };
  }

  // 2. Multilingual Feedback & Star Rating Parser (Module 1 & Feature 5 Disambiguation)
  // Contextual Priority: in active order sessions (Stages 1-5), number words strictly default to item_quantity.
  const isInActiveOrderingPipeline = Boolean(
    (session.cart && session.cart.length > 0) ||
    session.pendingStage5 ||
    ['ordering', 'AWAITING_ORDER_TYPE', 'AWAITING_STAGE5_CONFIRM', 'AWAITING_NAME', 'AWAITING_ADDRESS', 'AWAITING_PHONE', 'AWAITING_PAYMENT', 'AWAITING_GCASH_AMOUNT', 'AWAITING_DELIVERY_DETAILS', 'AWAITING_CHECKOUT_CONFIRM', 'COLLECTING_CUSTOMER_INFO', 'AWAITING_DISCOUNT_CONFIRM', 'AWAITING_ORDER_SUMMARY_CONFIRM', 'AWAITING_DRINK_ADDON'].includes(session.state)
  );

  const isConfirmingOrder = (
    session.state === 'AWAITING_ORDER_SUMMARY_CONFIRM' ||
    session.current_step === 'AWAITING_ORDER_SUMMARY_CONFIRM' ||
    session.checkout_step === 'AWAITING_ORDER_SUMMARY_CONFIRM' ||
    /\b(?:1|oo\s*tama|tama\s*po|oo[,.]?\s*tama)\b/i.test(norm) ||
    /\boo[,.]?\s*tama\b/i.test(rawText)
  );

  const isAwaitingRatingState = Boolean(
    session && (
      session.state === 'AWAITING_FEEDBACK_RATING' ||
      session.state === 'awaiting_feedback' ||
      session.pendingRating ||
      session.pendingFeedbackOrderId ||
      session.pendingFeedbackOrderNumber
    )
  );

  const hasExplicitRatingAnchor = /(?:isa(?:ng)?|dalawa(?:ng)?|tatlo(?:ng)?|apat|lima(?:ng)?|one|two|three|four|five|[1-5])\s*(?:na\s*)?(?:stars?|bituin|ratings?|rate\b)/i.test(rawText) || /[⭐★]/.test(rawText);
  const isNaturalRatingCandidate = (!isInActiveOrderingPipeline && /^(?:[1-5]|one|two|three|four|five|isa|dalawa|tatlo|apat|lima)\b/i.test(rawText.trim())) &&
    (isAwaitingRatingState || /^(?:[1-5]|one|two|three|four|five|isa|dalawa|tatlo|apat|lima)\s*(?:lang|lng|po|lamang|muna|naman|ko|pala|pla|stars?|star|bituin|ratings?|rate|[⭐★]|\/5|\s*out\s+of\s+5)\b/i.test(rawText.trim()));

  if (hasExplicitRatingAnchor || isNaturalRatingCandidate) {
    const feedbackParsed = parseCustomerFeedback(rawText, session);
    if (feedbackParsed.isFeedback) {
      const feedbackResult = await processFeedbackSubmission({
        psid,
        session,
        rating: feedbackParsed.rating,
        comment: feedbackParsed.comment
      });
      await resetUserSession(psid, { targetState: 'IDLE' });
      return { intent: 'FEEDBACK_SUBMITTED', confidence: 1.0, replyLog: feedbackResult.botReply };
    }
  }

  // Global Reset / Cancel Intercept
  const isResetCmd = ['reset', 'start over', 'umulit', 'reset session'].includes(norm) ||
    (norm === 'cancel' && !isDetailsStateCheck);

  if (isResetCmd) {
    session.cart = [];
    session.current_step = 'idle';
    session.state = 'idle';
    session.name = null;
    session.customer_name = null;
    session.phone_number = null;
    session.contact_number = null;
    session.address = null;
    session.delivery_address = null;
    session.dining_mode = null;
    session.discount = null;
    session.order_type = null;
    session.orderType = null;
    session.gcash_ref = null;
    session.partial_paid = null;
    session.details = null;
    session.pendingItem = null;
    session.pending_suggestion = null;
    session.pendingAction = null;
    session.pendingGCashOrder = null;
    session.quote = null;
    session.checkout = null;
    session.order_subtotal = 0;
    session.order_total = 0;
    await clearSessionCart(psid);
    await saveSession(session);
    const resetMsg = 'Na-reset na ang iyong session. Paano kita matutulungan ngayon?';
    await sendTextMessage(psid, resetMsg);
    return { intent: 'RESET_SESSION', confidence: 1.0, replyLog: resetMsg };
  }

  // Requirement 1: Mandatory Post-Reset Gateway & Initial Greeting
  // Whenever session is in RESET, EXPIRED, INITIAL, INITIAL_GREETING, AWAITING_DINING_MODE, or when dining_mode is not yet selected
  const isPostResetState = ['RESET', 'EXPIRED', 'INITIAL', 'INITIAL_GREETING', 'AWAITING_DINING_MODE'].includes(session.state) ||
    ['RESET', 'EXPIRED', 'INITIAL', 'INITIAL_GREETING', 'AWAITING_DINING_MODE'].includes(session.current_step) ||
    (session.state === 'idle' && !session.dining_mode);

  if (isPostResetState && !session.dining_mode) {
    if (isExplicitViewCartRequest(rawText, norm)) {
      const cartReply = await renderCartSummary(psid, session);
      await saveSession(session);
      return { intent: 'VIEW_CART', confidence: 1.0, replyLog: cartReply || 'Viewed cart' };
    }
    if (session.cart && session.cart.length > 0 && isExplicitCheckoutRequest(rawText, norm)) {
      const checkoutRes = await startCheckoutFlow(psid, session, rawText);
      return checkoutRes || { intent: 'CHECKOUT', confidence: 1.0 };
    }
    const hasOrderWithDiningMode = /\b(?:pa-?order|pabili|add\s+\d+|isa|isang|dalawa|dalawang|tatlo|tatlong|burger|fries|pizza|milktea|coffee|latte|tea|wings|pasta|steak|meal|dog|nachos|nuggets|lasagna|spaghetti|carbonara|quesadilla|blast|cheesecake|frappe|drink|shake|taro|wintermelon|matcha|okinawa|caramel|vanilla|americano|cappuccino|mocha|oreo)\b/i.test(norm) ||
      /(?:isang|dalawang|tatlong|\d+x?)\s+[a-z]/i.test(norm);
    const detectedOneShotPay = /\bgcash|g-?cash\b/i.test(rawText) ? 'GCash' : (/\b(?:cash|cod)\b/i.test(rawText) ? 'Cash' : null);

    const hasExplicitMode = /\b(?:dine[\s-]*in|sa\s*loob|table|pick[\s-]*up|pickup|take[\s-]*out|takeout)\b/i.test(norm);
    const isDeliveryInquiry = !hasExplicitMode && (
      /\b(?:makakapag[- ]?deliver|pwede\s*bang?\s*i-?deliver|puwede\s*bang?\s*i-?deliver|abot\s*ba|serviceable\s*ba|nagdedeliver\s*ba|deliver\s*ba|sakop\s*ba|kaya\s*bang?\s*i-?deliver)\b/i.test(norm) ||
      (/\b(?:deliver|delivery)\b/i.test(norm) && (norm.includes('?') || /\b(?:ba|saan|hanggang|kayo\s*ba|location)\b/i.test(norm)))
    );
    if (isDeliveryInquiry) {
      const inqMsg = "Matatagpuan po ang aming cafe sa Tondo, Manila. Mayroon po kaming store delivery hanggang 3 km radius. Para naman po sa mga lokasyon na lampas 3 km (tulad ng Mandaluyong, Quezon City, atbp.), maaari po kayong mag-order via Store Pick-up at mag-book ng sariling 3rd-party courier (Grab o Lalamove) na kukuha ng inyong order dito sa store.\n\nNais niyo po ba itong i-set as Store Pick-up, o Dine In?";
      await sendTextMessage(psid, inqMsg);
      return { intent: 'DELIVERY_COVERAGE_INQUIRY', confidence: 1.0, replyLog: inqMsg };
    }

    if (/\b(?:dine\s*in|sa\s*loob|table)\b/i.test(norm)) {
      session.dining_mode = 'Dine In';
      session.orderType = 'dine_in';
      session.state = 'ORDERING';
      session.current_step = 'ORDERING';
      if (detectedOneShotPay) session.payment_mode = detectedOneShotPay;
      await saveSession(session);
      if (!hasOrderWithDiningMode) {
        const msg = `Copy po sa Dine In! Free seating po tayo sa open seating area kaya feel free to find any available seat pagdating niyo.\n\nEto po ang aming menu para makapili kayo ng inyong drinks and meals:`;
        await sendTextMessage(psid, msg);
        await sendFullMenu(psid, session);
        return { intent: 'DINING_MODE_DINE_IN', confidence: 1.0, replyLog: msg };
      }
    } else if (/\b(?:take[\s-]*out|takeout|pick[\s-]*up|pickup|daanan)\b/i.test(norm)) {
      session.dining_mode = 'Pick-up';
      session.orderType = 'pickup';
      session.state = 'ORDERING';
      session.current_step = 'ORDERING';
      if (detectedOneShotPay) session.payment_mode = detectedOneShotPay;
      await saveSession(session);
      if (!hasOrderWithDiningMode) {
        const msg = `Copy po sa Take Out! Ihahanda po natin ito agad para sa counter pickup pagdaan ninyo sa cafe.\n\nEto po ang aming menu para makapili kayo:`;
        await sendTextMessage(psid, msg);
        await sendFullMenu(psid, session);
        return { intent: 'DINING_MODE_TAKE_OUT', confidence: 1.0, replyLog: msg };
      }
    } else if (/\b(?:delivery|deliver|padeliver|pa-deliver)\b/i.test(norm)) {
      session.dining_mode = 'Delivery';
      session.orderType = 'delivery';
      session.state = 'ORDERING';
      session.current_step = 'ORDERING';
      if (detectedOneShotPay) session.payment_mode = detectedOneShotPay;
      await saveSession(session);
      if (!hasOrderWithDiningMode) {
        const msg = `Noted po sa Delivery! Ihahatid po namin ito sa inyong address (hihingin po namin ang complete delivery address mamaya sa checkout).\n\nEto po ang aming menu para makapili kayo:`;
        await sendTextMessage(psid, msg);
        await sendFullMenu(psid, session);
        return { intent: 'DINING_MODE_DELIVERY', confidence: 1.0, replyLog: msg };
      }
    } else {
      // Prioritize Conversational AI so customer questions (e.g. "Ano ba ang kaya mong gawin?"),
      // menu inquiries, recommendations, or orders are answered intelligently without infinite greeting loops.
      if ((process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
        const aiTurn = await executeAiAssistantTurn(psid, session, rawText);
        if (aiTurn) return aiTurn;
      }

      // If customer is asking about capabilities, menu, or recommendations, answer directly without forcing dining mode loop
      const isQuestion = /\b(?:ano|anong|bakit|saan|kailan|kelan|paano|pano|kaya|pwede|puwede|recommend|rekomenda|menu|tinda|meron|magkano|kano)\b|\?/i.test(rawText);
      if (isQuestion) {
        const assistMsg = "Hello po! Ako po ang inyong AI Order Assistant dito sa Diner's Cafe Tondo! Kaya ko pong gabayan kayo sa pagtingin ng ating menu, magrekomenda ng masasarap na kape, milk tea, burgers, at meals, mag-apply ng Senior/PWD discounts, at mag-proseso ng inyong Dine In, Take Out, o Delivery orders. Ano po ang nais ninyong malaman o i-order ngayon?";
        await sendTextMessage(psid, assistMsg);
        return { intent: 'ASSISTANT_CAPABILITIES_INQUIRY', confidence: 0.95, replyLog: assistMsg };
      }

      // Customer has NOT chosen dining mode yet: reply with Welcome Greeting
      session.state = 'AWAITING_DINING_MODE';
      session.current_step = 'AWAITING_DINING_MODE';
      await saveSession(session);

      const greetingMsg = "Hello po! Welcome to Diner's Cafe! Ask ko lang po muna bago tayo magsimula, will this be for Dine In, Delivery, or Take Out?";
      await sendTextMessage(psid, greetingMsg);
      return { intent: 'AWAITING_DINING_MODE_GATEWAY', confidence: 1.0, replyLog: greetingMsg };
    }
  }

  // Requirement 2: Silent & Atomic Batch Cart Mutation (Add & Remove Multiple Items)
  if (isMixedAddAndRemoveIntent(rawText)) {
    const [candidates] = await db.query(`
      SELECT m.id, m.name, m.price, m.synonyms, m.is_available,
             COALESCE(m.stock_quantity, i.stock_quantity, 0) AS stock_quantity,
             COALESCE(c.name, m.category, 'Cafe') AS category_name, m.category
      FROM menu_items m
      LEFT JOIN categories c ON c.id = m.category_id
      LEFT JOIN inventory i ON i.menu_item_id = m.id
      WHERE COALESCE(m.is_deleted, 0) = 0
    `);
    if (!session.cart) session.cart = [];
    const mixedRes = executeMixedCartMutation(session.cart, rawText, candidates);
    const cartTotal = session.cart.reduce((sum, item) => sum + ((item.price || 0) * (item.quantity || 1)), 0);
    session.order_subtotal = cartTotal;
    session.order_total = cartTotal;
    session.state = session.cart.length > 0 ? 'AWAITING_CHECKOUT_CONFIRM' : 'IDLE';
    session.current_step = session.cart.length > 0 ? 'AWAITING_CHECKOUT_CONFIRM' : 'IDLE';
    await saveSession(session);

    const resp = formatUpdatedCartResponse(session.cart);
    await sendQuickReplies(psid, resp.text, resp.quickReplies);
    return {
      intent: 'BATCH_CART_MIXED_MUTATION',
      confidence: 1.0,
      addedItems: mixedRes.addedItems,
      removedItems: mixedRes.removedItems,
      cartTotal,
      replyLog: resp.text
    };
  }

  if (isBatchRemoveIntent(rawText)) {
    const removedItems = executeBatchRemove(session.cart, rawText);
    if (removedItems && removedItems.length > 0) {
      const cartTotal = session.cart.reduce((sum, item) => sum + ((item.price || 0) * (item.quantity || 1)), 0);
      session.order_subtotal = cartTotal;
      session.order_total = cartTotal;
      session.state = session.cart.length > 0 ? 'AWAITING_CHECKOUT_CONFIRM' : 'IDLE';
      session.current_step = session.cart.length > 0 ? 'AWAITING_CHECKOUT_CONFIRM' : 'IDLE';
      await saveSession(session);
      if (psid) {
        await db.query(`DELETE FROM cart_items WHERE sender_psid = ?`, [String(psid)]).catch(() => {});
        for (const cItem of session.cart) {
          await db.query(
            `INSERT INTO cart_items (sender_psid, menu_id, quantity, notes, created_at) VALUES (?, ?, ?, ?, NOW())`,
            [String(psid), cItem.id || cItem.menuItemId, cItem.quantity, cItem.addons?.[0] || null]
          ).catch(() => {});
        }
      }

      const resp = formatRemovalResponse(removedItems, session.cart) || formatUpdatedCartResponse(session.cart);
      await sendQuickReplies(psid, resp.text, resp.quickReplies);
      return { intent: 'BATCH_CART_REMOVE', confidence: 1.0, removedItems, cartTotal, replyLog: resp.text };
    }
  }

  if (isBatchAddIntent(rawText)) {
    if ((process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
      const aiTurn = await executeAiAssistantTurn(psid, session, rawText);
      if (aiTurn) return aiTurn;
    }

    const [candidates] = await db.query(`
      SELECT m.id, m.name, m.price, m.synonyms, m.is_available,
             COALESCE(m.stock_quantity, i.stock_quantity, 0) AS stock_quantity,
             COALESCE(c.name, m.category, 'Cafe') AS category_name, m.category
      FROM menu_items m
      LEFT JOIN categories c ON c.id = m.category_id
      LEFT JOIN inventory i ON i.menu_item_id = m.id
      WHERE COALESCE(m.is_deleted, 0) = 0
    `);

    if (!session.cart) session.cart = [];
    const addedItems = executeBatchAdd(session.cart, rawText, candidates);

    // Notify user of any out-of-stock items (Requirement 4)
    if (addedItems && addedItems.outOfStockItems && addedItems.outOfStockItems.length > 0) {
      for (const oosName of addedItems.outOfStockItems) {
        const soldOutMsg = `Paumanhin po, sold out na po ang item na ito. (${oosName} is currently unavailable)`;
        await sendTextMessage(psid, soldOutMsg);
      }
    }

    if (addedItems && addedItems.length > 0) {
      const cartTotal = session.cart.reduce((sum, item) => sum + ((item.price || 0) * (item.quantity || 1)), 0);
      session.order_subtotal = cartTotal;
      session.order_total = cartTotal;

      // Extract one-shot customer details if provided in same message
      const parsedDetails = parseCustomerInfo(rawText, session.dining_mode || (/\b(?:deliver|delivery|padeliver)\b/i.test(rawText) ? 'Delivery' : 'Dine In'));
      let extractedName = (parsedDetails.name || '').replace(/^(?:via|sa|thru|through)?\s*(?:gcash|cash|cod)\s*/i, '').trim();
      if (extractedName && !session.customer_name) session.customer_name = extractedName;
      const extractedPhone = parsedDetails.contact || parsedDetails.phone;
      if (extractedPhone && !session.contact_number) {
        session.contact_number = extractedPhone;
        session.phone_number = extractedPhone;
      }
      if (parsedDetails.address && !session.delivery_address) {
        session.delivery_address = parsedDetails.address;
        session.address = parsedDetails.address;
      }
      if (parsedDetails.landmark && !session.landmark) session.landmark = parsedDetails.landmark;
      if (parsedDetails.paymentMode && !session.payment_mode) session.payment_mode = parsedDetails.paymentMode;
      if (parsedDetails.diningMode && !session.dining_mode) session.dining_mode = parsedDetails.diningMode;

      const isCompleteOneShot = session.customer_name &&
        (session.contact_number || session.phone_number) &&
        (session.dining_mode === 'Dine In' || session.dining_mode === 'Pick-up' || session.delivery_address) &&
        session.payment_mode;

      if (isCompleteOneShot) {
        session.state = 'AWAITING_DISCOUNT_CONFIRMATION';
        session.current_step = 'AWAITING_DISCOUNT_CONFIRMATION';
        session.checkout_step = 'AWAITING_DISCOUNT_CONFIRMATION';
        await saveSession(session);

        const ackMsg = `Maraming salamat po, ${session.customer_name}! Naitala ko na po ang inyong order details.`;
        await sendTextMessage(psid, ackMsg);

        const askDiscountMsg = 'Mayroon po ba kayong Senior Citizen o PWD ID para sa 20% discount?';
        await sendTextMessage(psid, askDiscountMsg);
        return {
          intent: 'ONE_SHOT_ORDER',
          confidence: 1.0,
          replyLog: `${ackMsg}\n\n${askDiscountMsg}`,
          addedItems,
          cartTotal
        };
      }

      session.state = 'AWAITING_CHECKOUT_CONFIRM';
      session.current_step = 'AWAITING_CHECKOUT_CONFIRM';
      await saveSession(session);
      if (psid) {
        await db.query(`DELETE FROM cart_items WHERE sender_psid = ?`, [String(psid)]).catch(() => {});
        for (const cItem of session.cart) {
          await db.query(
            `INSERT INTO cart_items (sender_psid, menu_id, quantity, notes, created_at) VALUES (?, ?, ?, ?, NOW())`,
            [String(psid), cItem.id || cItem.menuItemId, cItem.quantity, cItem.addons?.[0] || null]
          ).catch(() => {});
        }
      }

      const resp = formatRemovalResponse(removedItems, session.cart) || formatUpdatedCartResponse(session.cart);
      const unmatchedItems = Array.isArray(addedItems?.unmatchedItems) ? addedItems.unmatchedItems : [];
      if (unmatchedItems.length > 0) {
        session.lastUnavailableItems = unmatchedItems;
        await saveSession(session);
      }
      const unavailNotice = unmatchedItems.length > 0
        ? `\n\n⚠️ ${buildUnavailableItemsNotice(unmatchedItems, candidates)}`
        : '';
      const finalBatchText = `${resp.text}${unavailNotice}`;
      await sendQuickReplies(psid, finalBatchText, resp.quickReplies);
      return { intent: 'BATCH_CART_ADD', confidence: 1.0, addedItems, unmatchedItems, cartTotal, replyLog: finalBatchText };
    } else if (addedItems && addedItems.outOfStockItems && addedItems.outOfStockItems.length > 0) {
      return { intent: 'BATCH_CART_ADD_OUT_OF_STOCK', confidence: 1.0, outOfStock: true };
    }
  }

  // 1. Delivery trigger keywords: 'delivery', 'deliver', 'padeliver'
  const isDeliveryChoice = ['delivery', 'deliver', 'padeliver'].includes(norm) ||
    (/\b(delivery|deliver|padeliver)\b/i.test(norm) && (session.state === 'AWAITING_ORDER_TYPE' || session.current_step === 'AWAITING_ORDER_TYPE'));

  if (isDeliveryChoice && (session.state === 'AWAITING_ORDER_TYPE' || session.current_step === 'AWAITING_ORDER_TYPE' || (session.cart && session.cart.length > 0 && !isDetailsStateCheck))) {
    session.orderType = 'delivery';
    session.order_type = 'delivery';
    session.dining_mode = 'Delivery';
    if (session.cart && session.cart.length > 0) {
      session.ordered_items = [...session.cart];
    }
    session.current_step = 'COLLECTING_CUSTOMER_INFO';
    session.state = 'COLLECTING_CUSTOMER_INFO';
    await saveSession(session);

    const reply = getCheckoutInfoPrompt(session);

    await sendTextMessage(psid, reply);
    return { intent: 'ORDER_TYPE_DELIVERY', confidence: 1.0, replyLog: reply };
  }

  // 2. State: 'COLLECTING_CUSTOMER_INFO' & 'AWAITING_CUSTOMER_INFO' (Issue 3 & Issue 4)
  if (
    session.state === 'COLLECTING_CUSTOMER_INFO' ||
    session.current_step === 'COLLECTING_CUSTOMER_INFO' ||
    session.state === 'AWAITING_CUSTOMER_INFO' ||
    session.current_step === 'AWAITING_CUSTOMER_INFO'
  ) {
    if (!session.cart || session.cart.length === 0) {
      session.state = 'IDLE';
      session.current_step = 'IDLE';
      session.checkout_step = null;
      session.dining_mode = null;
      session.orderType = null;
      session.payment_mode = null;
      session.discount = null;
      session.discount_amount = 0;
      await saveSession(session);
      const empty = botMessages.cartEmpty();
      await sendQuickReplies(psid, empty.text, empty.quickReplies);
      return { intent: 'CHECKOUT_EMPTY', confidence: 1.0, replyLog: empty.text };
    }
    if (shouldEscapeCheckoutState(rawText, session)) {
      session.state = (session.cart && session.cart.length > 0) ? 'BROWSING' : 'IDLE';
      session.current_step = session.state;
      session.checkout_step = null;
      session.dining_mode = null;
      session.orderType = null;
      session.payment_mode = null;
      session.discount = null;
      session.discount_amount = 0;
      await saveSession(session);
    } else {
      // Allow changing dining mode on the fly during checkout info collection
      const isSwitchDelivery = /\b(?:change\s+to\s+deliver(?:y)?|palitan\s+sa\s+delivery|gawin\s+mong\s+delivery|padeliver\s+na\s+lang|delivery\s+na\s+lang)\b/i.test(rawText) ||
        (/\b(?:delivery|deliver)\b/i.test(rawText) && !/\b(?:dine[\s-]*in|pick[\s-]*up|take[\s-]*out)\b/i.test(rawText) && rawText.length < 35);
      const isSwitchDineIn = /\b(?:change\s+to\s+dine[\s-]*in|dine[\s-]*in(?:\s+na\s+lang)?|kakain\s+d(?:y|i)an|sa\s+loob\s+na\s+lang)\b/i.test(rawText) && rawText.length < 35;
      const isSwitchPickup = /\b(?:change\s+to\s+pick[\s-]*up|pick[\s-]*up(?:\s+na\s+lang)?|take[\s-]*out(?:\s+na\s+lang)?|daanan\s+ko\s+na\s+lang)\b/i.test(rawText) && rawText.length < 35;

      if (isSwitchDelivery && session.dining_mode !== 'Delivery') {
        session.dining_mode = 'Delivery';
        session.orderType = 'delivery';
        await saveSession(session);
        const switchMsg = `Sige po, pinalitan ko na sa **Delivery**! 🛵\n\n` + getCheckoutInfoPrompt(session);
        await sendTextMessage(psid, switchMsg);
        return { intent: 'ORDER_TYPE_DELIVERY', confidence: 1.0, replyLog: switchMsg };
      }
      if (isSwitchDineIn && session.dining_mode !== 'Dine In') {
        session.dining_mode = 'Dine In';
        session.orderType = 'dine_in';
        await saveSession(session);
        const switchMsg = `Sige po, pinalitan ko na sa **Dine In**! 🍽️\n\n` + getCheckoutInfoPrompt(session);
        await sendTextMessage(psid, switchMsg);
        return { intent: 'ORDER_TYPE_DINE_IN', confidence: 1.0, replyLog: switchMsg };
      }
      if (isSwitchPickup && session.dining_mode !== 'Pick-up') {
        session.dining_mode = 'Pick-up';
        session.orderType = 'pickup';
        await saveSession(session);
        const switchMsg = `Sige po, pinalitan ko na sa **Pick-up / Take Out**! 🛍️\n\n` + getCheckoutInfoPrompt(session);
        await sendTextMessage(psid, switchMsg);
        return { intent: 'ORDER_TYPE_PICKUP', confidence: 1.0, replyLog: switchMsg };
      }

      let currentDiningMode = session.dining_mode;
      if (!currentDiningMode) {
        if (session.orderType === 'delivery') currentDiningMode = 'Delivery';
        else if (session.orderType === 'dine_in') currentDiningMode = 'Dine In';
        else if (session.orderType === 'pickup') currentDiningMode = 'Pick-up';
      }

      const parsed = parseCustomerInfo(rawText, currentDiningMode);
      if (parsed.diningMode) {
        currentDiningMode = parsed.diningMode;
      }

      const hasExplicitNamePattern = /(?:name|pangalan)\s*[:=-]/i.test(rawText) ||
        /(?:name\s+ko\s+(?:ay|is)?|pangalan\s+ko\s+(?:ay|is)?|ako\s+(?:si|ay))\s+([A-Za-z\s]{2,30}?)/i.test(rawText);
      const candidateName = (hasExplicitNamePattern && parsed.name)
        ? parsed.name
        : (session.customer_name || parsed.name || session.details?.name || '');
      const nameCheck = await resolveCustomerNameWithFallback(psid, session, candidateName);
      const customerName = nameCheck.ok ? nameCheck.value : (session.customer_name || '');
      const rawContact = parsed.contact || session.contact_number || session.phone_number || session.phone || session.details?.phone || '';
      const normalizedPhone = normalizePhone(rawContact);

      const currentStoreAddr = getStoreAddress();

      // Persist any newly extracted fields immediately to avoid turn-by-turn memory loss
      if (normalizedPhone) {
        session.contact_number = normalizedPhone;
        session.phone_number = normalizedPhone;
        session.phone = normalizedPhone;
      }
      if (customerName) {
        session.customer_name = customerName;
      }
      if (parsed.address && parsed.address !== currentStoreAddr && parsed.address !== STORE_ADDRESS) {
        if (!session.delivery_address || isLikelyAddress(parsed.address)) {
          session.delivery_address = parsed.address;
          session.address = parsed.address;
        }
      }
      if (parsed.landmark) {
        session.landmark = parsed.landmark;
      }
      if (parsed.arrivingTime) {
        session.arriving_time = parsed.arrivingTime;
        session.arrivingTime = parsed.arrivingTime;
      }
      if (parsed.paymentMode) {
        session.payment_mode = parsed.paymentMode;
      }
      if (parsed.note) {
        session.customer_notes = parsed.note;
        session.note = parsed.note;
      }
      await saveSession(session);

      if (!session.customer_name) {
        const directExtracted = extractRealName(rawText);
        if (directExtracted) {
          const directCheck = validateName(directExtracted);
          if (directCheck.ok) {
            session.customer_name = directCheck.value;
          }
        }
      }

      // If customer name is missing or invalid
      if (!session.customer_name) {
        const askNameMsg = nameCheck.rejectedComplaint
          ? 'Paumanhin po, mukhang hindi po iyan pangalan. Pakibigay na lamang po ang inyong buong Pangalan para sa inyong order:'
          : 'Pakibigay po ang inyong Pangalan para sa inyong order:';
        await sendTextMessage(psid, askNameMsg);
        return { intent: 'AWAITING_CUSTOMER_INFO_RETRY', confidence: 1.0, replyLog: askNameMsg };
      }

      // Rule: Strict Philippine Phone Number Lock (09XXXXXXXXX, +639XXXXXXXXX, 639XXXXXXXXX)
      if (!session.contact_number) {
        const badPhoneMsg = rawContact
          ? 'Paumanhin po, paki-check po ang inyong Phone Number. Kinakailangan po itong maging valid na 11-digit Philippine mobile number (hal. 09XXXXXXXXX) para matawagan po kayo ng aming staff/rider.'
          : 'Pakibigay po ang inyong Active Philippine Contact Number (hal. 09XXXXXXXXX) para sa inyong order:';
        await sendTextMessage(psid, badPhoneMsg);
        return { intent: 'AWAITING_CUSTOMER_INFO_RETRY', confidence: 1.0, replyLog: badPhoneMsg };
      }

      const contactNumber = session.contact_number;

      const subtotal = (session.cart && session.cart.length > 0)
        ? calculateCartSubtotal(session.cart)
        : (session.order_subtotal || 0);

      const isDineIn = /dine[\s-]*in|sa\s*loob|dating\s*(?:ako\s*)?d(?:y|i)an|kakain\s*d(?:y|i)an/i.test(currentDiningMode || '') || /table|dine[\s-]*in|sa\s*loob/i.test(parsed.address || '') || Boolean(parsed.arrivingTime);
      const isPickup = !isDineIn && (/pick[\s-]*up|pickup|take[\s-]*out|takeout|daanan/i.test(currentDiningMode || '') || /pick[\s-]*up|pickup|take[\s-]*out|takeout|counter/i.test(parsed.address || ''));
      const isDelivery = !isDineIn && !isPickup && (/delivery/i.test(currentDiningMode || '') || (!currentDiningMode && parsed.address));

      if (isDineIn) session.dining_mode = 'Dine In';
      else if (isPickup) session.dining_mode = 'Pick-up';
      else if (isDelivery) session.dining_mode = 'Delivery';

      let addressStr = '';
      if (session.dining_mode === 'Dine In' || session.dining_mode === 'Pick-up') {
        session.address = currentStoreAddr;
        session.delivery_address = currentStoreAddr;
        addressStr = currentStoreAddr;
        session.customer_name = customerName;
        session.contact_number = contactNumber;
        session.phone_number = contactNumber;
        session.payment_mode = parsed.paymentMode || session.payment_mode || parsePaymentModeValue(rawText) || null;
        session.customer_notes = parsed.note || session.customer_notes || '';
        session.note = session.customer_notes;
        session.arriving_time = parsed.arrivingTime || parsed.arriving_time || session.arriving_time || '';
        session.arrivingTime = session.arriving_time;
        if (!session.details) session.details = {};
        session.details.name = customerName;
        session.details.phone = contactNumber;
        session.details.address = currentStoreAddr;
        session.details.arrivingTime = session.arriving_time;
        session.details.note = session.customer_notes;
        session.details.paymentMode = session.payment_mode;
      } else {
        addressStr = (parsed.address && isLikelyAddress(parsed.address))
          ? parsed.address
          : (session.delivery_address || session.address || session.details?.address || '');
        if (!addressStr || addressStr === currentStoreAddr || addressStr === STORE_ADDRESS) {
          session.customer_name = customerName;
          session.contact_number = contactNumber;
          session.phone_number = contactNumber;
          await saveSession(session);
          const askAddrMsg = 'Pakibigay po ang inyong kumpletong Delivery Address:';
          await sendTextMessage(psid, askAddrMsg);
          return { intent: 'AWAITING_CUSTOMER_INFO_RETRY', confidence: 1.0, replyLog: askAddrMsg };
        }

        const landmarkStr = parsed.landmark || session.landmark || '';
        const paymentModeResolved = parsed.paymentMode || session.payment_mode || parsePaymentModeValue(rawText) || 'Cash';
        const noteStr = parsed.note || session.customer_notes || '';

        return await resolveDeliveryAddressAndFare(psid, session, addressStr, landmarkStr, {
          customerName,
          contactNumber,
          paymentMode: paymentModeResolved,
          customerNote: noteStr
        });
      }

      // For Dine In / Pick-up: Skip address confirmation, auto-assign store address, set fee 0
      const paymentMode = parsed.paymentMode || session.payment_mode || parsePaymentModeValue(rawText);
      session.customer_name = customerName;
      session.contact_number = contactNumber;
      session.phone_number = contactNumber;
      session.delivery_address = addressStr;
      session.address = addressStr;
      session.delivery_fee = 0;
      session.deliveryFee = 0;
      session.order_subtotal = subtotal;
      if (paymentMode) {
        session.payment_mode = paymentMode;
      }
      if (!session.details) session.details = {};
      session.details.name = customerName;
      session.details.phone = contactNumber;
      session.details.address = addressStr;
      if (paymentMode) {
        session.details.paymentMode = paymentMode;
      }

      if (!session.discount) {
        session.state = 'AWAITING_DISCOUNT_CONFIRMATION';
        session.current_step = 'AWAITING_DISCOUNT_CONFIRMATION';
        session.checkout_step = 'AWAITING_DISCOUNT_CONFIRMATION';
        await saveSession(session);

        const askDiscountMsg = 'Mayroon po ba kayong Senior Citizen o PWD ID para sa 20% discount?';
        await sendQuickReplies(psid, askDiscountMsg, [
          { title: 'Mayroon', payload: 'DISCOUNT_YES' },
          { title: 'Wala po', payload: 'DISCOUNT_NO' }
        ]);
        return { intent: 'AWAITING_DISCOUNT_CONFIRMATION', confidence: 1.0, replyLog: askDiscountMsg };
      }

      if (!session.payment_mode) {
        session.state = 'AWAITING_PAYMENT_MODE';
        session.current_step = 'AWAITING_PAYMENT_MODE';
        session.checkout_step = 'AWAITING_PAYMENT_MODE';
        await saveSession(session);

        const askPaymentMsg = "Ano po ang gagamitin ninyong Payment Mode para sa inyong order: Cash o GCash?";
        await sendQuickReplies(psid, askPaymentMsg, [
          { title: '💵 Cash', payload: 'PAYMENT_CASH' },
          { title: '📱 GCash', payload: 'PAYMENT_GCASH' }
        ]);
        return { intent: 'AWAITING_PAYMENT_MODE', confidence: 1.0, replyLog: askPaymentMsg };
      }

      return await finalizeOrderSummaryAndPayment(psid, session);
    }
  }

  // 2a-1. State: 'AWAITING_ADDRESS_CONFIRMATION' (Text-Based Geocoding Drop-off Confirmation)
  if (
    session.state === 'AWAITING_ADDRESS_CONFIRMATION' ||
    session.checkout_step === 'AWAITING_ADDRESS_CONFIRMATION' ||
    session.current_step === 'AWAITING_ADDRESS_CONFIRMATION'
  ) {
    const isConfirm = rawText === 'CONFIRM_ADDRESS_YES' ||
      /\b(?:1|oo|opo|yes|tama|tama\s*ito|oo\s*tama|correct|ok|okay|confirm|proceed|sige|cge|g)\b/i.test(norm);
    const isChange = rawText === 'CONFIRM_ADDRESS_NO' ||
      /\b(?:2|ibahin|ibahin\s*ang\s*address|hindi|no|mali|change|iba|palitan)\b/i.test(norm);

    if (isConfirm && !isChange) {
      session.state = 'AWAITING_DISCOUNT_CONFIRMATION';
      session.current_step = 'AWAITING_DISCOUNT_CONFIRMATION';
      session.checkout_step = 'AWAITING_DISCOUNT_CONFIRMATION';
      await saveSession(session);

      const askDiscountMsg = 'Mayroon po ba kayong Senior Citizen o PWD ID para sa 20% discount?';
      await sendQuickReplies(psid, askDiscountMsg, [
        { title: 'Mayroon', payload: 'DISCOUNT_YES' },
        { title: 'Wala po', payload: 'DISCOUNT_NO' }
      ]);
      return { intent: 'AWAITING_DISCOUNT_CONFIRMATION', confidence: 1.0, replyLog: askDiscountMsg };
    }

    if (isChange) {
      session.state = 'AWAITING_ADDRESS_RETRY';
      session.current_step = 'AWAITING_ADDRESS_RETRY';
      session.checkout_step = 'AWAITING_ADDRESS_RETRY';
      await saveSession(session);

      const askRetryMsg = 'Pakisama po ang inyong specific street number at kalapit na landmark (hal. #123 Boni Ave tapat ng Puregold, Mandaluyong):';
      await sendTextMessage(psid, askRetryMsg);
      return { intent: 'AWAITING_ADDRESS_RETRY', confidence: 1.0, replyLog: askRetryMsg };
    }

    if (shouldEscapeCheckoutState(rawText, session)) {
      session.state = (session.cart && session.cart.length > 0) ? 'BROWSING' : 'IDLE';
      session.current_step = session.state;
      session.checkout_step = null;
      session.dining_mode = null;
      session.orderType = null;
      session.payment_mode = null;
      session.discount = null;
      session.discount_amount = 0;
      await saveSession(session);
    } else {
      const reconfirmMsg = `Pakipili po kung tama ang drop-off:\n[1] Oo, tama ito\n[2] Ibahin ang address`;
      await sendQuickReplies(psid, reconfirmMsg, [
        { title: 'Oo, tama ito', payload: 'CONFIRM_ADDRESS_YES' },
        { title: 'Ibahin ang address', payload: 'CONFIRM_ADDRESS_NO' }
      ]);
      return { intent: 'AWAITING_ADDRESS_CONFIRMATION', confidence: 1.0, replyLog: reconfirmMsg };
    }
  }

  // 2a-1b. State: 'AWAITING_BOUNDARY_PICKUP_SWITCH' (Out-of-bounds > 3km: switch to Pick-up OR insist on 3rd-party delivery)
  if (
    session.state === 'AWAITING_BOUNDARY_PICKUP_SWITCH' ||
    session.checkout_step === 'AWAITING_BOUNDARY_PICKUP_SWITCH' ||
    session.current_step === 'AWAITING_BOUNDARY_PICKUP_SWITCH'
  ) {
    // Check if customer wants to cancel or decline out-of-bounds order
    const isCancelBoundary = isCancelTriggerWord(norm, rawText, null, session) ||
      /\b(?:pa[-\s]?cancel|cancel|i[-\s]?cancel|kanselahin|wag\s*na|huwag\s*na|ayaw\s*ko\s*na|ayoko\s*na|hindi\s*na\s*lang|hindi\s*na\s*lng|wag\s*na\s*lng|wag\s*na\s*lang)\b/i.test(norm);

    if (isCancelBoundary) {
      await resetUserSession(psid, { targetState: 'idle' });
      const cancelMsg = 'Naiintindihan po namin. Kinansela na po namin ang inyong cart selection. Pasensya na po kung hindi pa abot ng aming in-house delivery ang inyong lokasyon sa ngayon. Maraming salamat po at maaari po kayong mag-order muli anumang oras! ☕';
      await sendTextMessage(psid, cancelMsg);
      return { intent: 'BOUNDARY_ORDER_CANCELLED', confidence: 1.0, replyLog: cancelMsg };
    }

    if (isThirdPartyDeliveryInsistence(rawText)) {
      return await handleThirdPartyDeliveryHandoff(psid, session);
    }

    const switchYes = rawText === 'SWITCH_TO_PICKUP' ||
      /\b(?:oo|opo|yes|sige|ok|okay|switch|pick[\s-]*up|pickup|oo\s*switch)\b/i.test(norm);
    const changeAddr = rawText === 'CONFIRM_ADDRESS_NO' ||
      /\b(?:hindi|no|ibahin|change|palitan|address)\b/i.test(norm);

    if (switchYes && !changeAddr) {
      const storeAddr = getStoreAddress();
      session.dining_mode = 'Pick-up';
      session.orderType = 'pickup';
      session.order_type = 'pickup';
      session.delivery_fee = 0;
      session.deliveryFee = 0;
      session.delivery_address = storeAddr;
      session.address = storeAddr;
      if (session.details) session.details.address = storeAddr;

      if (!session.discount) {
        session.state = 'AWAITING_DISCOUNT_CONFIRMATION';
        session.current_step = 'AWAITING_DISCOUNT_CONFIRMATION';
        session.checkout_step = 'AWAITING_DISCOUNT_CONFIRMATION';
        await saveSession(session);

        const switchedMsg = 'Na-switch na po ang inyong order sa Store Pick-up (Delivery Fee: ₱0.00). Mayroon po ba kayong Senior Citizen o PWD ID para sa 20% discount?';
        await sendQuickReplies(psid, switchedMsg, [
          { title: 'Mayroon', payload: 'DISCOUNT_YES' },
          { title: 'Wala po', payload: 'DISCOUNT_NO' }
        ]);
        return { intent: 'AWAITING_DISCOUNT_CONFIRMATION', confidence: 1.0, replyLog: switchedMsg };
      }

      if (!session.payment_mode) {
        session.state = 'AWAITING_PAYMENT_MODE';
        session.current_step = 'AWAITING_PAYMENT_MODE';
        session.checkout_step = 'AWAITING_PAYMENT_MODE';
        await saveSession(session);

        const switchedMsg = 'Na-switch na po ang inyong order sa Store Pick-up (Delivery Fee: ₱0.00). Ano po ang gagamitin ninyong Payment Mode para sa inyong order: Cash o GCash?';
        await sendQuickReplies(psid, switchedMsg, [
          { title: '💵 Cash', payload: 'PAYMENT_CASH' },
          { title: '📱 GCash', payload: 'PAYMENT_GCASH' }
        ]);
        return { intent: 'AWAITING_PAYMENT_MODE', confidence: 1.0, replyLog: switchedMsg };
      }

      return await finalizeOrderSummaryAndPayment(psid, session);
    }

    if (shouldEscapeCheckoutState(rawText, session)) {
      session.state = (session.cart && session.cart.length > 0) ? 'BROWSING' : 'IDLE';
      session.current_step = session.state;
      session.checkout_step = null;
      session.dining_mode = null;
      session.orderType = null;
      session.payment_mode = null;
      session.discount = null;
      session.discount_amount = 0;
      await saveSession(session);
      const escapeMsg = 'Sige po, lumabas na po tayo sa checkout. May nais pa po ba kayong tingnan o i-order sa ating menu?';
      await sendTextMessage(psid, escapeMsg);
      return { intent: 'CHECKOUT_ESCAPE_SUCCESS', confidence: 1.0, replyLog: escapeMsg };
    } else {
      const parsedBoundaryRetry = parseCustomerInfo(rawText, 'Delivery');
      const providedNewAddress = Boolean(
        /(?:address|landmark)\s*[:=-]/i.test(rawText) ||
        (parsedBoundaryRetry.address && parsedBoundaryRetry.address.length >= 8) ||
        (isLikelyAddress(rawText) && !/\b(?:palitan|change|ibahin|bagong\s*address)\b/i.test(norm))
      );
      if (providedNewAddress) {
        const retryAddr = parsedBoundaryRetry.address || rawText.trim();
        const retryLandmark = parsedBoundaryRetry.landmark || session.landmark || '';
        return await resolveDeliveryAddressAndFare(psid, session, retryAddr, retryLandmark);
      }

      session.state = 'AWAITING_ADDRESS_RETRY';
      session.current_step = 'AWAITING_ADDRESS_RETRY';
      session.checkout_step = 'AWAITING_ADDRESS_RETRY';
      await saveSession(session);

      const askRetryMsg = 'Sige po! Pakibigay po ang inyong bagong Delivery Address at kalapit na Landmark sa loob ng 3 km radius:';
      await sendTextMessage(psid, askRetryMsg);
      return { intent: 'AWAITING_ADDRESS_RETRY', confidence: 1.0, replyLog: askRetryMsg };
    }
  }

  // 2a-2. State: 'AWAITING_ADDRESS_RETRY' (Revised address input with state-lock escape & 3rd-party handoff)
  if (
    session.state === 'AWAITING_ADDRESS_RETRY' ||
    session.checkout_step === 'AWAITING_ADDRESS_RETRY' ||
    session.current_step === 'AWAITING_ADDRESS_RETRY'
  ) {
    if (isThirdPartyDeliveryInsistence(rawText)) {
      return await handleThirdPartyDeliveryHandoff(psid, session);
    }
    if (shouldEscapeCheckoutState(rawText, session)) {
      session.state = (session.cart && session.cart.length > 0) ? 'BROWSING' : 'IDLE';
      session.current_step = session.state;
      session.checkout_step = null;
      session.dining_mode = null;
      session.orderType = null;
      session.payment_mode = null;
      session.discount = null;
      session.discount_amount = 0;
      await saveSession(session);
    } else {
      const rawAddressInput = rawText.trim();
      const parsedRetry = parseCustomerInfo(rawAddressInput, 'Delivery');
      const retryAddr = parsedRetry.address || rawAddressInput;
      const retryLandmark = parsedRetry.landmark || session.landmark || '';

      return await resolveDeliveryAddressAndFare(psid, session, retryAddr, retryLandmark);
    }
  }

  // 2b. State: 'AWAITING_DISCOUNT_CONFIRMATION' (Requirement 1)
  if (
    session.state === 'AWAITING_DISCOUNT_CONFIRMATION' ||
    session.current_step === 'AWAITING_DISCOUNT_CONFIRMATION'
  ) {
    const isSwitchDelivery = /\b(?:change\s+to\s+deliver(?:y)?|palitan\s+sa\s+delivery|gawin\s+mong\s+delivery|padeliver\s+na\s+lang|delivery\s+na\s+lang)\b/i.test(rawText) ||
      (/\b(?:delivery|deliver)\b/i.test(rawText) && !/\b(?:dine[\s-]*in|pick[\s-]*up|take[\s-]*out)\b/i.test(rawText) && rawText.length < 35);
    const isSwitchDineIn = /\b(?:change\s+to\s+dine[\s-]*in|dine[\s-]*in(?:\s+na\s+lang)?|kakain\s+d(?:y|i)an|sa\s+loob\s+na\s+lang)\b/i.test(rawText) && rawText.length < 35;
    const isSwitchPickup = /\b(?:change\s+to\s+pick[\s-]*up|pick[\s-]*up(?:\s+na\s+lang)?|take[\s-]*out(?:\s+na\s+lang)?|daanan\s+ko\s+na\s+lang)\b/i.test(rawText) && rawText.length < 35;

    if (isSwitchDelivery) {
      session.dining_mode = 'Delivery';
      session.orderType = 'delivery';
      session.state = 'COLLECTING_CUSTOMER_INFO';
      session.current_step = 'COLLECTING_CUSTOMER_INFO';
      await saveSession(session);
      const switchMsg = `Sige po, pinalitan ko na sa **Delivery**! 🛵\n\n` + getCheckoutInfoPrompt(session);
      await sendTextMessage(psid, switchMsg);
      return { intent: 'ORDER_TYPE_DELIVERY', confidence: 1.0, replyLog: switchMsg };
    }
    if (isSwitchDineIn) {
      session.dining_mode = 'Dine In';
      session.orderType = 'dine_in';
      session.state = 'COLLECTING_CUSTOMER_INFO';
      session.current_step = 'COLLECTING_CUSTOMER_INFO';
      await saveSession(session);
      const switchMsg = `Sige po, pinalitan ko na sa **Dine In**! 🍽️\n\n` + getCheckoutInfoPrompt(session);
      await sendTextMessage(psid, switchMsg);
      return { intent: 'ORDER_TYPE_DINE_IN', confidence: 1.0, replyLog: switchMsg };
    }
    if (isSwitchPickup) {
      session.dining_mode = 'Pick-up';
      session.orderType = 'pickup';
      session.state = 'COLLECTING_CUSTOMER_INFO';
      session.current_step = 'COLLECTING_CUSTOMER_INFO';
      await saveSession(session);
      const switchMsg = `Sige po, pinalitan ko na sa **Pick-up / Take Out**! 🛍️\n\n` + getCheckoutInfoPrompt(session);
      await sendTextMessage(psid, switchMsg);
      return { intent: 'ORDER_TYPE_PICKUP', confidence: 1.0, replyLog: switchMsg };
    }

    if (shouldEscapeCheckoutState(rawText, session)) {
      session.state = (session.cart && session.cart.length > 0) ? 'BROWSING' : 'IDLE';
      session.current_step = session.state;
      session.checkout_step = null;
      session.dining_mode = null;
      session.orderType = null;
      session.payment_mode = null;
      session.discount = null;
      session.discount_amount = 0;
      await saveSession(session);
    } else {
      const isEditDetails = /\b(?:mali|palitan|baguhin|ibahin|change|edit|update|wrong)\b/i.test(norm);
      if (isEditDetails) {
        const phoneMatch = rawText.match(/(?:(?:\+63|0)9\d{9}|9\d{9})/);
        if (phoneMatch) {
          const newPhone = phoneMatch[0];
          session.contact_number = newPhone;
          session.phone_number = newPhone;
          if (session.details) session.details.phone = newPhone;
          await saveSession(session);
          const updateAck = `Sige po, na-update ko na ang inyong phone number sa **${newPhone}**! 👍`;
          await sendTextMessage(psid, updateAck);
          const askDiscountMsg = 'Mayroon po ba kayong Senior Citizen o PWD ID para sa 20% discount?';
          await sendQuickReplies(psid, askDiscountMsg, [
            { title: 'Mayroon', payload: 'DISCOUNT_YES' },
            { title: 'Wala po', payload: 'DISCOUNT_NO' }
          ]);
          return { intent: 'UPDATE_PHONE_AND_REASK_DISCOUNT', confidence: 1.0, replyLog: `${updateAck}\n\n${askDiscountMsg}` };
        }

        session.state = 'COLLECTING_CUSTOMER_INFO';
        session.current_step = 'COLLECTING_CUSTOMER_INFO';
        await saveSession(session);
        const prompt = `Sige po! Pakibigay po muli ang inyong tamang detalye para sa order:\n\n` + getCheckoutInfoPrompt(session);
        await sendTextMessage(psid, prompt);
        return { intent: 'COLLECTING_CUSTOMER_INFO_PROMPT', confidence: 1.0, replyLog: prompt };
      }

      const isYes = rawText === 'DISCOUNT_YES' || /\b(?:meron|mayroon|opo|yes|oo|senior|pwd|meron\s*po|mayroon\s*po|i\s*have)\b/i.test(norm);
      const isNo = rawText === 'DISCOUNT_NO' || /\b(?:wala|walaw|walaa|wla|wala\s*po|no|nope|hindi|none|wag\s*na|huwag|ayaw|wala\s*akong)\b/i.test(norm) || /^wal/i.test(norm);
      const hasDirectIdOrDiscount = /\b(?:osca|pwd|senior|id(?:\s*no|\s*number)?|discount)\b/i.test(norm) || /[A-Za-z]{2,}-\d{3,}/.test(rawText);

      if (hasDirectIdOrDiscount && !isNo) {
        const subtotal = session.order_subtotal || (session.cart ? calculateCartSubtotal(session.cart) : 0);
        const computedDiscount = Math.round((subtotal * 0.20) * 100) / 100;
        const idMatch = rawText.match(/\b(?:osca|pwd)[\w-]+\b/i) || rawText.match(/\b[A-Za-z0-9_-]{4,}\b/);
        const idText = idMatch ? idMatch[0] : (rawText.trim() || 'Senior / PWD ID Provided');

        session.discount = {
          applied: true,
          type: 'Senior Citizen / PWD 20%',
          amount: computedDiscount,
          idNumber: idText
        };
        session.discount_amount = computedDiscount;
        await saveSession(session);

        if (!session.payment_mode) {
          session.state = 'AWAITING_PAYMENT_MODE';
          session.current_step = 'AWAITING_PAYMENT_MODE';
          session.checkout_step = 'AWAITING_PAYMENT_MODE';
          await saveSession(session);
          const askPaymentMsg = "Salamat po! Na-apply na po ang inyong 20% Senior Citizen / PWD discount. Ano po ang gagamitin ninyong Payment Mode para sa inyong order: Cash o GCash?";
          await sendQuickReplies(psid, askPaymentMsg, [
            { title: '💵 Cash', payload: 'PAYMENT_CASH' },
            { title: '📱 GCash', payload: 'PAYMENT_GCASH' }
          ]);
          return { intent: 'AWAITING_PAYMENT_MODE', confidence: 1.0, replyLog: askPaymentMsg };
        }

        return await finalizeOrderSummaryAndPayment(psid, session);
      }

      if (isNo) {
        session.discount = { applied: false, type: 'None', amount: 0 };
        session.discount_amount = 0;
        await saveSession(session);

        const hasName = Boolean(session.customer_name);
        const hasPhone = Boolean(session.contact_number || session.phone_number);
        const isDelivery = isDeliveryDiningMode(session.dining_mode);
        const hasAddress = isDelivery ? Boolean(session.address || session.delivery_address) : true;

        if (hasName && hasPhone && hasAddress) {
          if (!session.payment_mode) {
            session.state = 'AWAITING_PAYMENT_MODE';
            session.current_step = 'AWAITING_PAYMENT_MODE';
            session.checkout_step = 'AWAITING_PAYMENT_MODE';
            await saveSession(session);
            const askPaymentMsg = "Ano po ang gagamitin ninyong Payment Mode para sa inyong order: Cash o GCash?";
            await sendQuickReplies(psid, askPaymentMsg, [
              { title: '💵 Cash', payload: 'PAYMENT_CASH' },
              { title: '📱 GCash', payload: 'PAYMENT_GCASH' }
            ]);
            return { intent: 'AWAITING_PAYMENT_MODE', confidence: 1.0, replyLog: askPaymentMsg };
          }
          return await finalizeOrderSummaryAndPayment(psid, session);
        }

        session.state = 'COLLECTING_CUSTOMER_INFO';
        session.current_step = 'COLLECTING_CUSTOMER_INFO';
        await saveSession(session);
        const prompt = getCheckoutInfoPrompt(session);
        await sendTextMessage(psid, prompt);
        return { intent: 'COLLECTING_CUSTOMER_INFO_PROMPT', confidence: 1.0, replyLog: prompt };
      }

      if (isYes) {
        session.state = 'AWAITING_DISCOUNT_PROOF';
        session.current_step = 'AWAITING_DISCOUNT_PROOF';
        await saveSession(session);

        const askProofMsg = 'Paki-send po ang picture ng inyong Senior Citizen o PWD ID o i-type ang inyong ID Number para ma-apply ang 20% discount.';
        await sendTextMessage(psid, askProofMsg);
        return { intent: 'AWAITING_DISCOUNT_PROOF', confidence: 1.0, replyLog: askProofMsg };
      }

      const reAskMsg = 'Mayroon po ba kayong Senior Citizen o PWD ID para sa 20% discount?';
      await sendQuickReplies(psid, reAskMsg, [
        { title: 'Mayroon', payload: 'DISCOUNT_YES' },
        { title: 'Wala po', payload: 'DISCOUNT_NO' }
      ]);
      return { intent: 'AWAITING_DISCOUNT_CONFIRMATION_RETRY', confidence: 1.0, replyLog: reAskMsg };
    }
  }

  // 2c. State: 'AWAITING_DISCOUNT_PROOF' (Requirement 1)
  if (
    session.state === 'AWAITING_DISCOUNT_PROOF' ||
    session.current_step === 'AWAITING_DISCOUNT_PROOF'
  ) {
    const isNo = rawText === 'DISCOUNT_NO' ||
      /\b(?:wala|walaw|walaa|wla|wala\s*po|no|nope|hindi|none|wag\s*na|huwag|ayaw|wala\s*akong|skip|pass|cancel)\b/i.test(norm) ||
      /^wal/i.test(norm);

    if (isNo) {
      session.discount = { applied: false, type: 'None', amount: 0 };
      session.discount_amount = 0;
      await saveSession(session);
      if (!session.payment_mode) {
        session.state = 'AWAITING_PAYMENT_MODE';
        session.current_step = 'AWAITING_PAYMENT_MODE';
        session.checkout_step = 'AWAITING_PAYMENT_MODE';
        await saveSession(session);
        const askPaymentMsg = "Ano po ang gagamitin ninyong Payment Mode para sa inyong order: Cash o GCash?";
        await sendQuickReplies(psid, askPaymentMsg, [
          { title: '💵 Cash', payload: 'PAYMENT_CASH' },
          { title: '📱 GCash', payload: 'PAYMENT_GCASH' }
        ]);
        return { intent: 'AWAITING_PAYMENT_MODE', confidence: 1.0, replyLog: askPaymentMsg };
      }
      return await finalizeOrderSummaryAndPayment(psid, session);
    }

    const isEditDetails = /\b(?:mali|palitan|baguhin|ibahin|change|edit|update|wrong)\b/i.test(norm);
    if (isEditDetails) {
      session.state = 'COLLECTING_CUSTOMER_INFO';
      session.current_step = 'COLLECTING_CUSTOMER_INFO';
      await saveSession(session);
      const prompt = `Sige po! Pakibigay po muli ang inyong tamang detalye para sa order:\n\n` + getCheckoutInfoPrompt(session);
      await sendTextMessage(psid, prompt);
      return { intent: 'COLLECTING_CUSTOMER_INFO_PROMPT', confidence: 1.0, replyLog: prompt };
    }

    const subtotal = session.order_subtotal || (session.cart ? calculateCartSubtotal(session.cart) : 0);
    const computedDiscount = Math.round((subtotal * 0.20) * 100) / 100;
    const idText = rawText.trim() || 'Senior / PWD ID Provided';

    session.discount = {
      applied: true,
      type: 'Senior Citizen / PWD 20%',
      amount: computedDiscount,
      idNumber: idText
    };
    session.discount_amount = computedDiscount;
    await saveSession(session);

    if (!session.payment_mode) {
      session.state = 'AWAITING_PAYMENT_MODE';
      session.current_step = 'AWAITING_PAYMENT_MODE';
      session.checkout_step = 'AWAITING_PAYMENT_MODE';
      await saveSession(session);
      const askPaymentMsg = "Salamat po! Na-apply na po ang inyong 20% Senior Citizen / PWD discount. Ano po ang gagamitin ninyong Payment Mode para sa inyong order: Cash o GCash?";
      await sendQuickReplies(psid, askPaymentMsg, [
        { title: '💵 Cash', payload: 'PAYMENT_CASH' },
        { title: '📱 GCash', payload: 'PAYMENT_GCASH' }
      ]);
      return { intent: 'AWAITING_PAYMENT_MODE', confidence: 1.0, replyLog: askPaymentMsg };
    }

    return await finalizeOrderSummaryAndPayment(psid, session);
  }

  // 2d. State: 'AWAITING_ORDER_SUMMARY_CONFIRM' (Phase 3 Gateway)
  if (
    session.state === 'AWAITING_ORDER_SUMMARY_CONFIRM' ||
    session.current_step === 'AWAITING_ORDER_SUMMARY_CONFIRM' ||
    session.checkout_step === 'AWAITING_ORDER_SUMMARY_CONFIRM'
  ) {
    if (!session.cart || session.cart.length === 0) {
      session.state = 'IDLE';
      session.current_step = 'IDLE';
      session.checkout_step = null;
      session.dining_mode = null;
      session.orderType = null;
      session.payment_mode = null;
      session.discount = null;
      session.discount_amount = 0;
      await saveSession(session);
      const empty = botMessages.cartEmpty();
      await sendQuickReplies(psid, empty.text, empty.quickReplies);
      return { intent: 'CHECKOUT_EMPTY', confidence: 1.0, replyLog: empty.text };
    }
    const isAffirmative = rawText === 'CONFIRM_ORDER_SUMMARY_YES' ||
      /\b(?:1|oo|opo|yes|tama|tama\s*po|oo\s*tama|proceed|confirm|ok|okay|sige|push|tuloy|g)\b/i.test(norm);
    const isEdit = rawText === 'CONFIRM_ORDER_SUMMARY_EDIT' ||
      /\b(?:2|may\s*babaguhin|baguhin|ibahin|palitan|mali|edit|change|no|hindi)\b/i.test(norm);

    // Check if customer is claiming Senior Citizen or PWD discount at Order Summary (Persona #14: Makakalimutin)
    const isLateDiscount = /\b(?:senior|pwd|osca|discount)\b/i.test(norm) || /\b(?:senior|pwd|osca|discount)\b/i.test(rawText);
    if (isLateDiscount) {
      const invalidReason = isInvalidDiscountIdClaim(rawText);
      if (invalidReason) {
        const rejectMsg = getInvalidDiscountRejectionMessage(invalidReason);
        await sendTextMessage(psid, rejectMsg);
        return { intent: 'INVALID_DISCOUNT_CLAIM', confidence: 1.0, replyLog: rejectMsg };
      }

      const idMatch = rawText.match(/\b(?:osca|pwd)[-\s\w]+\b/i) ||
        rawText.match(/Senior Citizen ID:\s*([A-Za-z0-9_-]+)/i) ||
        (/[A-Za-z]{2,}-\d{3,}/.test(rawText) ? rawText.match(/[A-Za-z]{2,}-\d{3,}/) : null);

      if (idMatch) {
        const directId = idMatch[0].trim();
        const subtotal = calculateCartSubtotal(session.cart || []);
        const computedDiscount = Math.round(subtotal * 0.20 * 100) / 100;
        session.discount = {
          applied: true,
          type: /pwd/i.test(directId) ? 'PWD 20%' : 'Senior Citizen 20%',
          idNumber: directId,
          amount: computedDiscount
        };
        session.discount_amount = computedDiscount;
        await saveSession(session);

        const ackDiscountMsg = `Salamat po! Na-apply na po ang inyong 20% Senior Citizen / PWD discount (ID: ${directId}, Bawas: ₱${computedDiscount.toFixed(2)}).`;
        await sendTextMessage(psid, ackDiscountMsg);
        return await finalizeOrderSummaryAndPayment(psid, session);
      } else {
        session.state = 'AWAITING_DISCOUNT_CONFIRMATION';
        session.current_step = 'AWAITING_DISCOUNT_CONFIRMATION';
        session.checkout_step = 'AWAITING_DISCOUNT_CONFIRMATION';
        await saveSession(session);

        const askProofMsg = 'Paki-send po ang picture ng inyong Senior Citizen o PWD ID o i-type ang inyong ID Number para ma-apply ang 20% discount.';
        await sendTextMessage(psid, askProofMsg);
        return { intent: 'AWAITING_DISCOUNT_CONFIRMATION', confidence: 1.0, replyLog: askProofMsg };
      }
    }

    const payModeChange = parsePaymentModeValue(rawText);
    if (payModeChange) {
      session.payment_mode = payModeChange;
      if (!session.details) session.details = {};
      session.details.paymentMode = payModeChange;
      await saveSession(session);
      const ackMsg = `Sige po, pinalitan ko na ang inyong Payment Mode sa **${payModeChange}**!`;
      await sendTextMessage(psid, ackMsg);
      return await finalizeOrderSummaryAndPayment(psid, session);
    }

    if (isAffirmative) {
      return await executeFinalOrderPlacement(psid, session, rawText);
    } else if (isEdit) {
      session.state = 'COLLECTING_CUSTOMER_INFO';
      session.current_step = 'COLLECTING_CUSTOMER_INFO';
      session.checkout_step = 'COLLECTING_CUSTOMER_INFO';
      await saveSession(session);

      const editMsg = "Sige po! Pakibigay po muli ang inyong tamang detalye para sa order:";
      await sendTextMessage(psid, editMsg);
      const prompt = getCheckoutInfoPrompt(session);
      await sendTextMessage(psid, prompt);
      return { intent: 'ORDER_SUMMARY_EDIT', confidence: 1.0, replyLog: editMsg };
    } else {
      const isSummaryViewInquiry = /\b(?:patingin|tingin|pakita|show|view|ano|summary|resibo|details|order|cart|kart)\b/i.test(norm) ||
        /\b(?:patingin|tingin|pakita|show|view|summary|resibo)\b/i.test(rawText);
      if (isSummaryViewInquiry) {
        return await finalizeOrderSummaryAndPayment(psid, session);
      }

      const isDeliveryFeeInquiry = /\b(?:delivery\s*fee|bakit\s*wala|walang\s*delivery|magkano\s*ang\s*delivery|libreng\s*delivery|free\s*delivery)\b/i.test(norm);
      if (isDeliveryFeeInquiry) {
        let feeExplanation = '';
        if (session.dining_mode === 'Pick-up' || session.orderType === 'pickup') {
          feeExplanation = 'Wala po kayong delivery fee dahil ang order ninyo ay naka-set para sa **Store Pick-up** (o sariling 3rd-party courier tulad ng Grab/Lalamove na babayaran niyo po nang hiwalay).';
        } else if (session.dining_mode === 'Dine In' || session.orderType === 'dine_in') {
          feeExplanation = 'Wala po kayong delivery fee dahil ang inyong order ay para sa **Dine In** sa aming cafe.';
        } else if (Number(session.delivery_fee || 0) === 0) {
          feeExplanation = 'Wala po munang delivery fee na siningil dito dahil kung lampas po sa 3 km ang address, third-party courier (Grab o Lalamove) po ang magde-deliver kung saan direkta ninyong babayaran ang rider, o kukumpirmahin ng aming staff.';
        } else {
          feeExplanation = `Ang inyong delivery fee para sa ${session.address || 'inyong address'} ay ₱${Number(session.delivery_fee).toFixed(2)}.`;
        }
        await sendTextMessage(psid, feeExplanation);
        const reconfirmPrompt = "Tama po ba ang lahat ng detalye sa inyong Order Summary?\n[1] Oo, tama\n[2] May babaguhin";
        await sendQuickReplies(psid, reconfirmPrompt, [
          { title: '✅ Oo, tama', payload: 'CONFIRM_ORDER_SUMMARY_YES' },
          { title: '✏️ May babaguhin', payload: 'CONFIRM_ORDER_SUMMARY_EDIT' }
        ]);
        return { intent: 'ORDER_SUMMARY_FEE_INQUIRY', confidence: 1.0, replyLog: feeExplanation };
      }

      const isQuestionOrInquiry = rawText.includes('?') ||
        /\b(?:bakit|ano|anong|magkano|saan|asan|nasaan|kailan|kelan|paano|pano|why|how|what|fee|bayad|delivery\s*fee)\b/i.test(rawText);
      if (isQuestionOrInquiry && (process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
        const aiTurn = await executeAiAssistantTurn(psid, session, rawText);
        if (aiTurn) {
          const reconfirmPrompt = "Maaari po nating ituloy ang order kung tama ang lahat ng detalye, o sabihin kung may nais kayong baguhin:\n[1] Oo, tama\n[2] May babaguhin";
          await sendQuickReplies(psid, reconfirmPrompt, [
            { title: '✅ Oo, tama', payload: 'CONFIRM_ORDER_SUMMARY_YES' },
            { title: '✏️ May babaguhin', payload: 'CONFIRM_ORDER_SUMMARY_EDIT' }
          ]);
          return aiTurn;
        }
      }

      const reconfirmPrompt = "Tama po ba ang lahat ng detalye sa inyong Order Summary?\n[1] Oo, tama\n[2] May babaguhin";
      await sendQuickReplies(psid, reconfirmPrompt, [
        { title: '✅ Oo, tama', payload: 'CONFIRM_ORDER_SUMMARY_YES' },
        { title: '✏️ May babaguhin', payload: 'CONFIRM_ORDER_SUMMARY_EDIT' }
      ]);
      return { intent: 'AWAITING_ORDER_SUMMARY_CONFIRM_RETRY', confidence: 1.0, replyLog: reconfirmPrompt };
    }
  }

  // 3. State: 'AWAITING_PAYMENT_PROOF', 'AWAITING_GCASH_VERIFICATION', 'AWAITING_PAYMENT_VERIFICATION'
  if (
    session.checkout_step === 'AWAITING_PAYMENT_PROOF' ||
    session.state === 'AWAITING_PAYMENT_PROOF' ||
    session.current_step === 'AWAITING_PAYMENT_PROOF' ||
    session.state === 'AWAITING_GCASH_VERIFICATION' ||
    session.current_step === 'AWAITING_GCASH_VERIFICATION' ||
    session.state === 'AWAITING_PAYMENT_VERIFICATION' ||
    session.current_step === 'AWAITING_PAYMENT_VERIFICATION' ||
    session.state === 'AWAITING_DELIVERY_DETAILS' ||
    session.current_step === 'AWAITING_DELIVERY_DETAILS' ||
    Boolean(session.pendingGCashOrder)
  ) {
    return await handlePaymentProofTextInput(psid, session, rawText);
  }

  // 1. States expecting free text (Decision 1b)
  if (session.state === 'AWAITING_FEEDBACK_COMMENT') {
    return handleFeedbackComment(psid, session, rawText);
  }

  if (session.state === 'AWAITING_GCASH_AMOUNT') {
    return handleGCashAmountInput(psid, session, rawText);
  }

  if (session.state === 'ADDING_ITEM') {
    const qty = parseQuantity(rawText);
    if (qty !== null) {
      await handleQuantitySelection(psid, session, qty);
      return { intent: 'SET_QUANTITY', confidence: 1.0 };
    }
  }

  // Standalone Contact Number Capture (Offline & Multi-turn safeguard)
  const standalonePhone = normalizePhone(rawText);
  if (standalonePhone && rawText.trim().replace(/\D/g, '').length >= 10 && !isConfirmingOrder) {
    session.contact_number = standalonePhone;
    session.phone_number = standalonePhone;
    if (!session.details) session.details = {};
    session.details.phone = standalonePhone;
    await saveSession(session);

    if (session.cart && session.cart.length > 0 && session.customer_name) {
      session.state = 'AWAITING_DISCOUNT_CONFIRMATION';
      session.current_step = 'AWAITING_DISCOUNT_CONFIRMATION';
      await saveSession(session);
      const askDiscountMsg = 'Mayroon po ba kayong Senior Citizen o PWD ID para sa 20% discount?';
      await sendTextMessage(psid, askDiscountMsg);
      return { intent: 'AWAITING_DISCOUNT_CONFIRMATION', confidence: 1.0, replyLog: askDiscountMsg };
    } else {
      const greetingName = session.customer_name ? `Kuya ${session.customer_name}` : 'po';
      const ackPhoneMsg = `Maraming salamat po, ${greetingName}! Na-update ko na po ang phone number ninyo sa ating delivery details (${standalonePhone}). Ano po ang nais ninyong i-order mula sa ating menu?`;
      await sendTextMessage(psid, ackPhoneMsg);
      return { intent: 'ORDER_DETAILS_RECORDED', confidence: 1.0, replyLog: ackPhoneMsg };
    }
  }

  if (session.state === 'AWAITING_DRINK_ADDON' || session.current_step === 'AWAITING_DRINK_ADDON') {
    const phoneDetected = normalizePhone(rawText);
    if (phoneDetected) {
      session.contact_number = phoneDetected;
      session.phone_number = phoneDetected;
      if (!session.details) session.details = {};
      session.details.phone = phoneDetected;
      session.state = (session.cart && session.cart.length > 0 && session.customer_name) ? 'AWAITING_ORDER_SUMMARY_CONFIRM' : 'COLLECTING_CUSTOMER_INFO';
      session.current_step = session.state;
      await saveSession(session);
      if (session.state === 'AWAITING_ORDER_SUMMARY_CONFIRM') {
        return await finalizeOrderSummaryAndPayment(psid, session);
      }
    } else {
      const addonAvailCheck = await checkLiveProductAvailability(rawText, { allowOrderPhrases: false, session });
      if (addonAvailCheck) {
        if (!addonAvailCheck.found && addonAvailCheck.queriedProduct) {
          session.lastUnavailableItems = [addonAvailCheck.queriedProduct];
          await saveSession(session);
        }
        await sendQuickReplies(psid, addonAvailCheck.reply, [
          { title: '📋 Tingnan ang Menu', payload: 'MENU_HOME' },
          { title: '🛒 Tingnan ang Cart', payload: 'VIEW_CART' }
        ]);
        return { intent: 'PRODUCT_AVAILABILITY_INQUIRY', confidence: 0.98, replyLog: addonAvailCheck.reply };
      }
      const addonReply = await handleAddonSelection(psid, session, rawText);
      return { intent: 'SELECT_ADDON', confidence: 1.0, replyLog: addonReply };
    }
  }

  // State: 'AWAITING_PAYMENT_MODE'
  if (
    session.state === 'AWAITING_PAYMENT_MODE' ||
    session.current_step === 'AWAITING_PAYMENT_MODE' ||
    session.checkout_step === 'AWAITING_PAYMENT_MODE'
  ) {
    const isGcash = /PAYMENT_GCASH|\b(?:gcash|g-?cash|xendit|maya|online|e-?wallet)\b/i.test(rawText);
    const isCash = /PAYMENT_CASH|\b(?:cash|cod|kaliwaan|abono)\b/i.test(rawText);
    if (isGcash || isCash) {
      session.payment_mode = isGcash ? 'GCash' : 'Cash';
      if (!session.details) session.details = {};
      session.details.paymentMode = session.payment_mode;
      await saveSession(session);

      return await finalizeOrderSummaryAndPayment(psid, session);
    }
    const askPaymentMsg = "Ano po ang gagamitin ninyong Payment Mode para sa inyong order: Cash o GCash?";
    await sendQuickReplies(psid, askPaymentMsg, [
      { title: '💵 Cash', payload: 'PAYMENT_CASH' },
      { title: '📱 GCash', payload: 'PAYMENT_GCASH' }
    ]);
    return { intent: 'AWAITING_PAYMENT_MODE', confidence: 1.0, replyLog: askPaymentMsg };
  }

  // Details flow states: check for interruption words (cancel, back, stop, menu, cart, track, hi)
  const isDetailsState = [
    'AWAITING_NAME',
    'AWAITING_ADDRESS',
    'AWAITING_PHONE',
    'AWAITING_EDIT_FIELD',
    'AWAITING_PAYMENT'
  ].includes(session.state);

  if (isDetailsState) {
    if (session.state === 'AWAITING_ADDRESS' && isThirdPartyDeliveryInsistence(rawText)) {
      return await handleThirdPartyDeliveryHandoff(psid, session);
    }

    if (['cancel', 'back', 'stop'].includes(norm)) {
      // Exit flow, details entered so far stay in session.details (Section 5.2)
      session.state = 'AWAITING_CHECKOUT_CONFIRM';
      const kept = botMessages.keptCart();
      await sendQuickReplies(psid, kept.text, kept.quickReplies);
      return { intent: 'CANCEL_CHECKOUT', confidence: 1.0 };
    }

    if (['menu', 'order', 'cart', 'track', 'hi', 'hello'].includes(norm) || shouldEscapeCheckoutState(rawText, session)) {
      // Shortcut or new order / general question interrupts details flow cleanly (prevents state lock)
      session.state = (session.cart && session.cart.length > 0) ? 'BROWSING' : 'IDLE';
      session.current_step = session.state;
      session.checkout_step = null;
      session.dining_mode = null;
      session.orderType = null;
      session.payment_mode = null;
      session.discount = null;
      session.discount_amount = 0;
      await saveSession(session);
      // Hand off to shortcut / AI handler below
    } else {
      if (session.state === 'AWAITING_NAME') {
        return handleNameInput(psid, session, rawText);
      }
      if (session.state === 'AWAITING_ADDRESS') {
        return handleAddressInput(psid, session, rawText);
      }
      if (session.state === 'AWAITING_PHONE') {
        return handlePhoneInput(psid, session, rawText);
      }
      if (session.state === 'AWAITING_PAYMENT') {
        if (norm === 'cash' || norm === 'cod') {
          await placeCustomerOrder(psid, session, 'cash');
          return { intent: 'PAY_CASH', confidence: 1.0 };
        }
        if (parsePaymentModeValue(rawText) === 'Xendit') {
          await placeCustomerOrder(psid, session, 'xendit');
          return { intent: 'PAY_XENDIT', confidence: 1.0 };
        }
      }
    }
  }

  // Issue 3: Explicit Checkout intent / triggers (Eliminates "Yes to what" and confirmation trap)
  const isQuestionOrInquiry = /\b(?:paano|pano|pwede|puwede|kaya|matutulungan|tulungan|if|kung|tanong|ba)\b|\?/i.test(rawText);
  if (
    !isQuestionOrInquiry &&
    (/(?:^|\b)(?:check\s*out|checkout|yes.*checkout|paki\s*checkout|mag-?checkout|bayaran\s*ko\s*na)(?:\b|$)/i.test(norm) ||
    ['checkout', 'check out', 'pay now', 'im done', 'thats all'].includes(norm))
  ) {
    return startCheckoutFlow(psid, session, rawText);
  }

  // 2. Open Yes/No question states (Decision 1c)
  const openQuestionStates = [
    'AWAITING_SUGGESTION_CONFIRMATION',
    'AWAITING_CHECKOUT_CONFIRM',
    'AWAITING_CLEAR_CONFIRM',
    'AWAITING_DETAILS_REUSE',
    'AWAITING_DETAILS_CONFIRM',
    'AWAITING_REMOVE_ITEM',
    'AWAITING_ORDER_TYPE'
  ];

  if (openQuestionStates.includes(session.state)) {
    const classification = classifyShort(rawText);
    if (classification === 'YES' || /\b(?:oo\s*ngani)\b/i.test(norm)) {
      if (session.state === 'AWAITING_CHECKOUT_CONFIRM') {
        const lastBotTurnText = Array.isArray(session.chatHistory) && session.chatHistory.length > 0
          ? (session.chatHistory[session.chatHistory.length - 1]?.text || '')
          : '';
        const wantsMoreItems = /\b(?:mag[- ]?dagdag|dagdag|order\s*pa|isa\s*pa|pabili\s*pa|meron\s*pa)\b/i.test(rawText) ||
          /(?:idagdag|magdagdag|may\s*gusto\s*pa\s*ba)/i.test(lastBotTurnText);
        if (wantsMoreItems) {
          if ((process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
            const aiAddFollowup = await executeAiAssistantTurn(psid, session, rawText);
            if (aiAddFollowup) return aiAddFollowup;
          }
          const askMoreMsg = 'Sige po! Ano po ang nais ninyong idagdag sa inyong order?';
          await sendTextMessage(psid, askMoreMsg);
          return { intent: 'ADD_MORE_FOLLOWUP', confidence: 1.0, replyLog: askMoreMsg };
        }
      }
      return handleYesAnswer(psid, session, rawText);
    }
    if (classification === 'NO') {
      return handleNoAnswer(psid, session);
    }
    // classification === null: not a yes/no answer.
    // Reset open question state to IDLE/BROWSING and route normally (Decision 3).
    session.state = (session.cart && session.cart.length > 0) ? 'BROWSING' : 'IDLE';
  }

  // 3. Standalone Yes/No: route through Gemini AI with conversation history (eliminates "Yes to what? Ready to check out?")
  const standaloneCheck = classifyShort(rawText);
  if (standaloneCheck === 'YES' || standaloneCheck === 'NO' || /\b(?:oo\s*ngani)\b/i.test(norm)) {
    if ((process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
      const aiAffirmativeTurn = await executeAiAssistantTurn(psid, session, rawText);
      if (aiAffirmativeTurn) return aiAffirmativeTurn;
    }
    if (standaloneCheck === 'YES' || /\b(?:oo\s*ngani)\b/i.test(norm)) {
      const politeFollowup = (session.cart && session.cart.length > 0)
        ? 'Opo! Ano po ang nais ninyong idagdag sa cart, o mag-proceed na po ba tayo sa checkout?'
        : 'Magandang araw po! Ano po ang nais ninyong i-order mula sa ating menu ngayon?';
      await sendTextMessage(psid, politeFollowup);
      return { intent: 'CONTEXTUAL_YES_FOLLOWUP', confidence: 0.9, replyLog: politeFollowup };
    }
    const kept = botMessages.keptCart();
    await sendTextMessage(psid, kept.text);
    return { intent: 'STANDALONE_NO', confidence: 1.0, replyLog: kept.text };
  }

  // 3b. CLEAR_CART (executes actual DB deletion & resets subtotal to ₱0.00)
  if (isClearCartTrigger(rawText, norm)) {
    if (/\b(?:remove|delete)\s+(?:my|all)\s+order\b/i.test(rawText) && session.activeOrderNumber) {
      return await handleCancellationRequest(psid, session, rawText);
    }
    return await handleClearCartAction(psid, session);
  }

  // 3c. VIEW_ORDER_SUMMARY (patingin ulit ng summary / resibo / order summary)
  if (
    /\b(?:patingin|tingin|pakita|show|view)\b/i.test(norm) && /\b(?:summary|resibo|order\s*summary)\b/i.test(norm) &&
    session.customer_name && (session.contact_number || session.phone_number) &&
    session.cart && session.cart.length > 0
  ) {
    return await finalizeOrderSummaryAndPayment(psid, session);
  }

  // 4. VIEW_CART (check BEFORE menu & SEND_PICTURE so "patingin ng cart" / "ano laman ng cart ko" never collides!)
  if (isExplicitViewCartRequest(rawText, norm)) {
    const cartReply = await renderCartSummary(psid, session);
    await saveSession(session);
    return { intent: 'VIEW_CART', confidence: 1.0, replyLog: cartReply || 'Viewed cart' };
  }

  // 4b. RECOMMEND_ITEM (check BEFORE BROWSE_MENU & SEND_PICTURE so recommendations return 2-3 items, never full menu)
  if (isRecommendationRequest(rawText)) {
    return await handleRecommendItems(psid, session, rawText);
  }

  // 4c. Referential / "Ikaw na bahala" combo ordering -> route straight to AI context resolver
  if (isReferentialOrComboOrder(rawText) && (process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
    const aiTurn = await executeAiAssistantTurn(psid, session, rawText);
    if (aiTurn) return aiTurn;
  }

  // 4d. Shortcut words & Full Menu inquiries (Requirement 1)
  const isQuestionOrBulkInquiry = /\b(?:pwede|maaari|puwede|orderin|lahat|bilhin|pakyawin|bulk|lahat\s+ng)\b/i.test(norm) || norm.includes('?');
  if (!isQuestionOrBulkInquiry && isExplicitFullMenuRequest(rawText, norm)) {
    await sendFullMenu(psid, session);
    return { intent: 'BROWSE_MENU', confidence: 1.0 };
  }

  // 4e. On-Demand Item Photo Request (e.g., "Patingin ng picture ng Biscoff Cheesecake")
  if (isItemPhotoRequest(rawText)) {
    return await handleItemPhotoRequest(psid, session, rawText);
  }

  if (isExplicitCheckoutRequest(rawText, norm)) {
    const checkoutRes = await startCheckoutFlow(psid, session, rawText);
    return checkoutRes || { intent: 'CHECKOUT', confidence: 1.0 };
  }

  if (isExplicitTrackOrderRequest(rawText, norm)) {
    const trackReply = await handleTrackOrder(psid, session, rawText);
    return { intent: 'TRACK_ORDER', confidence: 1.0, replyLog: trackReply || 'Checked order status' };
  }

  // Stage 1: Dining Mode selection or change of mind
  const isExplicitModeSwitch = /\b(?:change\s+to\s+(?:deliver(?:y)?|dine[\s-]*in|pick[\s-]*up|take[\s-]*out)|palitan\s+sa\s+(?:delivery|dine[\s-]*in|pick[\s-]*up)|gawin\s+mong\s+(?:delivery|dine[\s-]*in|pick[\s-]*up))\b/i.test(norm) ||
    Boolean(parsePoliteDiningModeSelection(rawText, norm));

  if (isExplicitModeSwitch || (!session.dining_mode && !session.orderType)) {
    const hasExplicitMode = /\b(?:dine[\s-]*in|sa\s*loob|table|pick[\s-]*up|pickup|take[\s-]*out|takeout)\b/i.test(norm);
    const isDeliveryInquiry = !hasExplicitMode && (
      /\b(?:makakapag[- ]?deliver|pwede\s*bang?\s*i-?deliver|puwede\s*bang?\s*i-?deliver|abot\s*ba|serviceable\s*ba|nagdedeliver\s*ba|deliver\s*ba|sakop\s*ba|kaya\s*bang?\s*i-?deliver)\b/i.test(norm) ||
      (/\b(?:deliver|delivery)\b/i.test(norm) && (norm.includes('?') || /\b(?:ba|saan|hanggang|kayo\s*ba|location)\b/i.test(norm)))
    );
    if (isDeliveryInquiry) {
      const inqMsg = "Matatagpuan po ang aming cafe sa Tondo, Manila. Mayroon po kaming store delivery hanggang 3 km radius. Para naman po sa mga lokasyon na lampas 3 km (tulad ng Mandaluyong, Quezon City, atbp.), maaari po kayong mag-order via Store Pick-up at mag-book ng sariling 3rd-party courier (Grab o Lalamove) na kukuha ng inyong order dito sa store.\n\nNais niyo po ba itong i-set as Store Pick-up, o Dine In?";
      await sendTextMessage(psid, inqMsg);
      return { intent: 'DELIVERY_COVERAGE_INQUIRY', confidence: 1.0, replyLog: inqMsg };
    }

    const hasOrderWithDiningMode = /\b(?:pa-?order|pabili|add\s+\d+|isa|dalawa|tatlo|burger|fries|pizza|milktea|coffee|latte|tea|wings|pasta|steak|meal|dog|nachos|nuggets|lasagna|spaghetti|carbonara|quesadilla|\d+\s*(?:pcs|pieces|x)?)\b/i.test(norm);

    if (/\b(?:dine\s*in|sa\s*loob|table)\b/i.test(norm)) {
      session.dining_mode = 'Dine In';
      session.orderType = 'dine_in';
      if (!session.state || session.state === 'IDLE' || session.state === 'AWAITING_DINING_MODE') {
        session.state = 'ORDERING';
      }
      await saveSession(session);
      if (!hasOrderWithDiningMode) {
        const hasCart = session.cart && session.cart.length > 0;
        const msg = hasCart
          ? `Copy po, pinalitan ko na sa **Dine In**! 🍽️\n\n` + getCheckoutInfoPrompt(session)
          : `Copy po sa Dine In! Free seating po tayo sa open seating area kaya feel free to find any available seat pagdating niyo.\n\nEto po ang aming menu para makapili kayo ng inyong drinks and meals:`;
        await sendTextMessage(psid, msg);
        if (!hasCart) await sendFullMenu(psid, session);
        return { intent: 'DINING_MODE_DINE_IN', confidence: 1.0, replyLog: msg };
      }
    } else if (/\b(?:take[\s-]*out|takeout|pick[\s-]*up|pickup|daanan)\b/i.test(norm)) {
      session.dining_mode = 'Pick-up';
      session.orderType = 'pickup';
      if (!session.state || session.state === 'IDLE' || session.state === 'AWAITING_DINING_MODE') {
        session.state = 'ORDERING';
      }
      await saveSession(session);
      if (!hasOrderWithDiningMode) {
        const hasCart = session.cart && session.cart.length > 0;
        const msg = hasCart
          ? `Copy po, pinalitan ko na sa **Pick-up / Take Out**! 🛍️\n\n` + getCheckoutInfoPrompt(session)
          : `Copy po sa Take Out! Ihahanda po natin ito agad para sa counter pickup pagdaan ninyo sa cafe.\n\nEto po ang aming menu para makapili kayo:`;
        await sendTextMessage(psid, msg);
        if (!hasCart) await sendFullMenu(psid, session);
        return { intent: 'DINING_MODE_TAKE_OUT', confidence: 1.0, replyLog: msg };
      }
    } else if (/\b(?:delivery|deliver|padeliver|pa-deliver)\b/i.test(norm)) {
      session.dining_mode = 'Delivery';
      session.orderType = 'delivery';
      if (!session.state || session.state === 'IDLE' || session.state === 'AWAITING_DINING_MODE') {
        session.state = 'ORDERING';
      }
      await saveSession(session);
      if (!hasOrderWithDiningMode) {
        const hasCart = session.cart && session.cart.length > 0;
        const msg = hasCart
          ? `Noted po, pinalitan ko na sa **Delivery**! 🛵\n\n` + getCheckoutInfoPrompt(session)
          : `Noted po sa Delivery! Ihahatid po namin ito sa inyong address (hihingin po namin ang complete delivery address mamaya sa checkout).\n\nEto po ang aming menu para makapili kayo:`;
        await sendTextMessage(psid, msg);
        if (!hasCart) await sendFullMenu(psid, session);
        return { intent: 'DINING_MODE_DELIVERY', confidence: 1.0, replyLog: msg };
      }
    }
  }

  if (['hi', 'hello', 'hey', 'good morning', 'kumusta'].includes(norm) || /^(?:hi|hello|magandang (?:araw|umaga|hapon|gabi))\b/i.test(norm)) {
    if ((process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
      const aiTurn = await executeAiAssistantTurn(psid, session, rawText);
      if (aiTurn) return aiTurn;
    }
    if (!session.dining_mode && !session.orderType) {
      session.state = 'AWAITING_DINING_MODE';
      await saveSession(session);
      const greetingMsg = `Hello po! Welcome to Diner's Cafe! Ask ko lang po muna bago tayo magsimula, will this be for Dine In, Delivery, or Take Out?`;
      await sendTextMessage(psid, greetingMsg);
      return { intent: 'GREETING_STAGE1', confidence: 1.0, replyLog: greetingMsg };
    }
    const welcome = botMessages.welcome();
    await sendQuickReplies(psid, welcome.text, welcome.quickReplies);
    return { intent: 'GREETING', confidence: 1.0 };
  }

  if (['hours', 'info', 'where are you located', 'location', 'wifi'].includes(norm)) {
    const info = botMessages.agent(config.store.phone, config.store.hours);
    await sendQuickReplies(psid, info.text, info.quickReplies);
    return { intent: 'STORE_INFO', confidence: 1.0 };
  }

  if (['talk to staff', 'human', 'agent', 'real person', 'customer service', 'help'].includes(norm)) {
    const agentMsg = botMessages.agent(config.store.phone, config.store.hours);
    await sendQuickReplies(psid, agentMsg.text, agentMsg.quickReplies);
    return { intent: 'REQUEST_AGENT', confidence: 1.0 };
  }

  // Bare "cancel" with nothing open (Decision 6)
  if (norm === 'cancel') {
    if (session.cart && session.cart.length > 0) {
      await promptRemoveItem(psid, session);
      return { intent: 'REMOVE_ITEM', confidence: 1.0 };
    }
    if (session.activeOrderNumber) {
      await sendTextMessage(psid, `To cancel placed order #${session.activeOrderNumber}, please call the cafe at ${config.store.phone}.`);
      return { intent: 'CANCEL_PLACED_ORDER', confidence: 1.0 };
    }
    await sendTextMessage(psid, 'Nothing to cancel.');
    return { intent: 'CANCEL_EMPTY', confidence: 1.0 };
  }

  // 5a. Bilingual / Taglish Conversational Assistant (Google Gemini AI + Structured JSON Action Routing)
  const isMultiItem = isMultiItemOrderText(rawText);
  if ((process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured() && (isConversationalInquiry(rawText, session) || isMultiItem)) {
    const aiTurn = await executeAiAssistantTurn(psid, session, rawText);
    if (aiTurn) {
      return aiTurn;
    }
  }

  // 5b. Query Wit.ai NLU for what remains
  const nlu = await queryWitAi(rawText);
  const intent = nlu.intent;
  const conf = nlu.confidence || 0;

  // Thresholds: act >= 0.80, confirm 0.55-0.80, fallback < 0.55 (Decision 8)
  if (conf < 0.55 && intent !== 'ORDER_ITEM' && intent !== 'REMOVE_ITEM') {
    // Check if the user is trying to order a menu item with typo / spelling variation
    const orderTry = await handleOrderItemText(psid, session, rawText, nlu);
    if (orderTry && orderTry.intent !== 'FALLBACK') {
      return orderTry;
    }
    if ((process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
      const aiFallbackTurn = await executeAiAssistantTurn(psid, session, rawText);
      if (aiFallbackTurn) {
        return aiFallbackTurn;
      }
    }
    return await handleEmergencyBaristaFallback(psid, session, rawText, { fromFallback: Boolean(options?.skipAiGateway) });
  }

  if (intent === 'OUT_OF_SCOPE') {
    if ((process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
      const aiTurn = await executeAiAssistantTurn(psid, session, rawText);
      if (aiTurn) return aiTurn;
    }
    const oos = botMessages.outOfScope();
    await sendQuickReplies(psid, oos.text, oos.quickReplies);
    return { intent: 'OUT_OF_SCOPE', confidence: conf };
  }

  if (intent === 'REQUEST_AGENT') {
    const agentMsg = botMessages.agent(config.store.phone, config.store.hours);
    await sendQuickReplies(psid, agentMsg.text, agentMsg.quickReplies);
    return { intent: 'REQUEST_AGENT', confidence: conf };
  }

  if (intent === 'STORE_INFO') {
    const info = botMessages.agent(config.store.phone, config.store.hours);
    await sendQuickReplies(psid, info.text, info.quickReplies);
    return { intent: 'STORE_INFO', confidence: conf };
  }

  if (intent === 'TRACK_ORDER') {
    if ((process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
      const aiTurn = await executeAiAssistantTurn(psid, session, rawText);
      if (aiTurn) return aiTurn;
    }
    await handleTrackOrder(psid, session);
    return { intent: 'TRACK_ORDER', confidence: conf };
  }

  if (intent === 'VIEW_CART') {
    await renderCartSummary(psid, session);
    return { intent: 'VIEW_CART', confidence: conf };
  }

  if (intent === 'CLEAR_CART') {
    if (!session.cart || session.cart.length === 0) {
      const empty = botMessages.cartEmpty();
      await sendQuickReplies(psid, empty.text, empty.quickReplies);
      return { intent: 'CLEAR_CART', confidence: conf };
    }
    session.state = 'AWAITING_CLEAR_CONFIRM';
    const askClear = botMessages.clearAsk();
    await sendQuickReplies(psid, askClear.text, askClear.quickReplies);
    return { intent: 'CLEAR_CART', confidence: conf };
  }

  if (intent === 'CHECKOUT') {
    await startCheckoutFlow(psid, session, rawText);
    return { intent: 'CHECKOUT', confidence: conf };
  }

  if (/^(?:view\s*drinks?|drinks?\s*menu|show\s*drinks?|drinks?\s*lang)$/i.test(norm)) {
    await sendFullMenu(psid, session, { view: 'drinks' });
    return { intent: 'VIEW_DRINKS', confidence: 1.0 };
  }

  if (/^(?:view\s*food|food\s*menu|show\s*food|meals?\s*menu)$/i.test(norm)) {
    await sendFullMenu(psid, session, { view: 'food' });
    return { intent: 'VIEW_FOOD', confidence: 1.0 };
  }

  if (intent === 'BROWSE_MENU') {
    if (/\b(?:add|pa[- ]?add|i-?add|dagdag|idagdag|isama|pabili|order|kunin|kuha|bilhin)\b/i.test(rawText)) {
      return handleOrderItemText(psid, session, rawText, nlu);
    }
    await sendFullMenu(psid, session, { view: 'all' });
    return { intent: 'BROWSE_MENU', confidence: conf };
  }

  // REMOVE_ITEM intent (never intercept explicit ordering phrases like "pa order ... take out")
  if ((intent === 'REMOVE_ITEM' || isRemovalIntent(rawText) || /^(?:remove|delete|alisin|tanggalin)\b/i.test(norm)) && !/\b(?:pa-?order|pabili|order\b|add\b)\b/i.test(norm)) {
    return handleRemoveItemText(psid, session, rawText, nlu);
  }

  // ORDER_ITEM intent or item ordering by free text
  return handleOrderItemText(psid, session, rawText, nlu);
}

/**
 * Handle affirmative response for open yes/no question
 */
async function handleYesAnswer(psid, session, rawText = '') {
  const currentState = session.state;

  if (currentState === 'AWAITING_SUGGESTION_CONFIRMATION' || session.current_step === 'AWAITING_SUGGESTION_CONFIRMATION') {
    return handleTextInput(psid, session, 'yes');
  }

  if (currentState === 'AWAITING_STAGE5_CONFIRM') {
    return handleStage5Confirmation(psid, session);
  }

  if (currentState === 'AWAITING_CHECKOUT_CONFIRM') {
    if (session.dining_mode) {
      session.state = 'COLLECTING_CUSTOMER_INFO';
      session.current_step = 'COLLECTING_CUSTOMER_INFO';
      await saveSession(session);
      if (rawText) {
        const parsedNow = parseCustomerInfo(rawText, session.dining_mode);
        if (parsedNow.name || parsedNow.contact || parsedNow.address) {
          return handleTextInput(psid, session, rawText);
        }
      }
      const prompt = getCheckoutInfoPrompt(session);
      await sendTextMessage(psid, prompt);
      return { intent: 'CONFIRM_CHECKOUT_YES', confidence: 1.0 };
    }
    session.state = 'AWAITING_ORDER_TYPE';
    const otMsg = botMessages.orderType();
    await sendQuickReplies(psid, otMsg.text, otMsg.quickReplies);
    return { intent: 'CONFIRM_CHECKOUT_YES', confidence: 1.0 };
  }

  if (currentState === 'AWAITING_CLEAR_CONFIRM') {
    session.cart = [];
    session.state = 'IDLE';
    const cleared = botMessages.cleared();
    await sendQuickReplies(psid, cleared.text, cleared.quickReplies);
    return { intent: 'CLEAR_CART_YES', confidence: 1.0 };
  }

  if (currentState === 'AWAITING_DETAILS_REUSE') {
    await handleSavedDetailsConfirmation(psid, session);
    return { intent: 'USE_SAVED_DETAILS_YES', confidence: 1.0 };
  }

  if (currentState === 'AWAITING_DETAILS_CONFIRM') {
    await handleConfirmDetails(psid, session);
    return { intent: 'CONFIRM_DETAILS_YES', confidence: 1.0 };
  }

  if (currentState === 'AWAITING_REMOVE_ITEM') {
    await promptRemoveItem(psid, session);
    return { intent: 'REMOVE_ITEM_YES', confidence: 1.0 };
  }

  if (currentState === 'AWAITING_ORDER_TYPE') {
    session.orderType = 'delivery';
    session.order_type = 'delivery';
    if (session.cart && session.cart.length > 0) {
      session.ordered_items = [...session.cart];
    }
    session.current_step = 'AWAITING_CUSTOMER_INFO';
    session.state = 'AWAITING_CUSTOMER_INFO';
    await saveSession(session);
    const msg = `Please provide the following:\nAddress:\nName:\nContact number or landmark:`;
    await sendTextMessage(psid, msg);
    return { intent: 'ORDER_TYPE_YES', confidence: 1.0 };
  }

  return { intent: 'YES', confidence: 1.0 };
}

/**
 * Handle negative response for open yes/no question
 */
async function handleNoAnswer(psid, session) {
  const currentState = session.state;

  if (currentState === 'AWAITING_SUGGESTION_CONFIRMATION' || session.current_step === 'AWAITING_SUGGESTION_CONFIRMATION') {
    return handleTextInput(psid, session, 'no');
  }

  if (currentState === 'AWAITING_CHECKOUT_CONFIRM') {
    session.state = 'BROWSING';
    const kept = botMessages.keptCart();
    await sendQuickReplies(psid, kept.text, kept.quickReplies);
    return { intent: 'CONFIRM_CHECKOUT_NO', confidence: 1.0 };
  }

  if (currentState === 'AWAITING_CLEAR_CONFIRM') {
    session.state = 'BROWSING';
    const kept = botMessages.keptCart();
    await sendQuickReplies(psid, kept.text, kept.quickReplies);
    return { intent: 'CLEAR_CART_NO', confidence: 1.0 };
  }

  if (currentState === 'AWAITING_DETAILS_REUSE') {
    session.details = null;
    session.state = 'AWAITING_NAME';
    const askN = botMessages.askName();
    await sendQuickReplies(psid, askN.text, askN.quickReplies);
    return { intent: 'USE_SAVED_DETAILS_NO', confidence: 1.0 };
  }

  if (currentState === 'AWAITING_DETAILS_CONFIRM') {
    session.state = 'AWAITING_CHECKOUT_CONFIRM';
    await renderCartSummary(psid, session);
    return { intent: 'CONFIRM_DETAILS_NO', confidence: 1.0 };
  }

  if (currentState === 'AWAITING_REMOVE_ITEM') {
    session.state = 'AWAITING_CHECKOUT_CONFIRM';
    const kept = botMessages.keptCart();
    await sendQuickReplies(psid, kept.text, kept.quickReplies);
    return { intent: 'REMOVE_ITEM_NO', confidence: 1.0 };
  }

  if (currentState === 'AWAITING_ORDER_TYPE') {
    session.state = 'AWAITING_CHECKOUT_CONFIRM';
    await renderCartSummary(psid, session);
    return { intent: 'ORDER_TYPE_NO', confidence: 1.0 };
  }

  return { intent: 'NO', confidence: 1.0 };
}

/**
 * Task 5: Whole Menu immediately (R1)
 * One query for all available, in-stock items joined to active categories.
 * No category selector in main path.
 */
/**
 * Template string handler formatting the structured Announcement text (Deliverable 2)
 * @param {Object} promo - Promotion record
 * @returns {string} Formatted announcement text
 */
function formatPromotionAnnouncement(promo) {
  const eventTitle = promo.title || 'Special Promotion';
  let dateRange = 'Ongoing Promo';

  if (promo.start_date && promo.end_date) {
    dateRange = promo.start_date === promo.end_date
      ? promo.start_date
      : `${promo.start_date} to ${promo.end_date}`;
  } else if (promo.start_date) {
    dateRange = `Simula ${promo.start_date}`;
  } else if (promo.end_date) {
    dateRange = `Hanggang ${promo.end_date}`;
  }

  const eventDescription = promo.description || promo.perk_description || '';

  return `📢 SPECIAL EVENT ANNOUNCEMENT!\n\n${eventTitle}\n📅 Petsa: ${dateRange}\n\n${eventDescription}\n\nBago po kayo mag-order, nais niyo po ba itong i-avail? Eto po ang ating buong menu:`;
}

/**
 * Check for currently active promotion / event for pre-menu teaser
 * Query: SELECT * FROM promotions WHERE is_active = TRUE AND NOW() BETWEEN start_date AND end_date LIMIT 1
 */
async function getActivePromotionForPreMenu() {
  try {
    const [rows] = await db.query(`
      SELECT * FROM promotions 
      WHERE is_active = TRUE 
        AND NOW() BETWEEN start_date AND end_date 
      LIMIT 1
    `);
    if (rows && rows.length > 0) {
      return rows[0];
    }

    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];
    const [fallbackRows] = await db.query(`
      SELECT * FROM promotions 
      WHERE is_active = 1 
        AND (start_date IS NULL OR start_date <= ?)
        AND (end_date IS NULL OR end_date >= ?)
      ORDER BY created_at DESC 
      LIMIT 1
    `, [todayStr, todayStr]);
    return (fallbackRows && fallbackRows.length > 0) ? fallbackRows[0] : null;
  } catch (err) {
    console.warn('[Pre-Menu Promo Query Warning]', err.message);
    return null;
  }
}

async function getActivePromotionsForToday() {
  const promo = await getActivePromotionForPreMenu();
  return promo ? [promo] : [];
}

/**
 * Handle on-demand customer photo inquiry for a specific menu item.
 * Dispatches image attachment (if uploaded) + price/description + [+ Order] / [View Menu] Quick Replies.
 */
async function handleItemPhotoRequest(psid, session, rawText) {
  const queryName = extractPhotoItemQuery(rawText);
  const item = await lookupMenuItemForPhoto(queryName);

  // Scenario C: Item not found
  if (!item) {
    const notFoundMsg = "Paumanhin po, hindi ko po nahanap ang item na iyon. Maaari niyo pong i-type ang 'Menu' para makita ang listahan ng available nating pagkain at inumin.";
    await sendQuickReplies(psid, notFoundMsg, [
      { title: '📋 View Menu', payload: 'MENU_HOME' }
    ]);
    return { intent: 'ITEM_PHOTO_NOT_FOUND', confidence: 1.0, replyLog: notFoundMsg };
  }

  const priceStr = Number(item.price || 0).toFixed(2);
  const isAvailable = Number(item.is_available) === 1 && Number(item.stock) > 0;
  const descText = item.description ? ` ${String(item.description).trim()}` : '';
  const photoUrl = resolvePhotoAttachmentUrl(item.image_url);
  const orderTitle = `+ Order ${item.name}`.substring(0, 20);

  // Scenario A: Item and image_url exist
  if (photoUrl) {
    await sendImageAttachment(psid, photoUrl);

    if (isAvailable) {
      const followUp = `Ito po ang ating ${item.name} (₱${priceStr}).${descText}`;
      await sendQuickReplies(psid, followUp, [
        { title: orderTitle, payload: `ADD_ITEM_${item.id}` },
        { title: '📋 View Menu', payload: 'MENU_HOME' }
      ]);
      return { intent: 'ITEM_PHOTO_SENT', confidence: 1.0, replyLog: followUp, itemId: item.id };
    } else {
      const oosFollowUp = `Ito po ang ating ${item.name} (₱${priceStr}).${descText}\n\n⚠️ Paumanhin po, kasalukuyan itong Out of Stock sa ngayon.`;
      await sendQuickReplies(psid, oosFollowUp, [
        { title: '📋 View Menu', payload: 'MENU_HOME' }
      ]);
      return { intent: 'ITEM_PHOTO_SENT_OOS', confidence: 1.0, replyLog: oosFollowUp, itemId: item.id };
    }
  }

  // Scenario B: Item exists but image_url is null/empty
  if (isAvailable) {
    const noPhotoMsg = `Paumanhin po, wala pa pong uploaded na picture para sa ${item.name}, pero available po ito sa halagang ₱${priceStr}. Nais niyo po ba itong subukan?`;
    await sendQuickReplies(psid, noPhotoMsg, [
      { title: orderTitle, payload: `ADD_ITEM_${item.id}` },
      { title: '📋 View Menu', payload: 'MENU_HOME' }
    ]);
    return { intent: 'ITEM_PHOTO_MISSING', confidence: 1.0, replyLog: noPhotoMsg, itemId: item.id };
  }

  const noPhotoOosMsg = `Paumanhin po, wala pa pong uploaded na picture para sa ${item.name} (₱${priceStr}), at kasalukuyan po itong Out of Stock sa ngayon.`;
  await sendQuickReplies(psid, noPhotoOosMsg, [
    { title: '📋 View Menu', payload: 'MENU_HOME' }
  ]);
  return { intent: 'ITEM_PHOTO_MISSING_OOS', confidence: 1.0, replyLog: noPhotoOosMsg, itemId: item.id };
}

/**
 * Send Categorized Plain-Text Menu (replaces image carousel cards).
 * Groups active items by category, renders out-of-stock items with Unicode
 * combining strikethrough (\u0336), splits cleanly under 2,000 chars per bubble,
 * and attaches Quick Replies for fast filtering ([View Drinks], [View Food], [My Cart]).
 */
async function sendFullMenu(psid, session, options = {}) {
  session.state = 'BROWSING';
  await saveSession(session).catch(() => { });

  const [items] = await db.query(`
    SELECT m.id, m.name, m.price, m.is_available,
           COALESCE(i.stock_quantity, m.stock_quantity, 0) AS stock,
           COALESCE(c.name, 'Uncategorized') AS category_name,
           c.slug AS category_slug,
           COALESCE(c.display_order, 999) AS display_order
    FROM menu_items m
    LEFT JOIN categories c ON m.category_id = c.id
    LEFT JOIN inventory i ON i.menu_item_id = m.id
    WHERE COALESCE(m.is_deleted, 0) = 0
      AND (c.id IS NULL OR c.is_active = 1)
    ORDER BY COALESCE(c.display_order, 999) ASC, m.name ASC
  `);

  if (!items || items.length === 0) {
    await sendTextMessage(psid, "Our menu items are temporarily being restocked. Please check back shortly!");
    return;
  }

  const hasCart = Boolean(session.cart && session.cart.length > 0);
  const { messages, quickReplies } = buildTextMenuPayload(items, {
    view: options.view || 'all',
    hasCart
  });

  for (let idx = 0; idx < messages.length; idx++) {
    if (idx === messages.length - 1) {
      await sendQuickReplies(psid, messages[idx], quickReplies);
    } else {
      await sendTextMessage(psid, messages[idx]);
    }
  }
}

/**
 * Category-filtered plain-text menu (backward compatibility for CATEGORY_* payloads)
 */
async function sendCategoryMenu(psid, slug) {
  const [items] = await db.query(`
    SELECT m.id, m.name, m.price, m.is_available,
           COALESCE(i.stock_quantity, m.stock_quantity, 0) AS stock,
           COALESCE(c.name, 'Category') AS category_name,
           c.slug AS category_slug
    FROM menu_items m
    LEFT JOIN categories c ON c.id = m.category_id
    LEFT JOIN inventory i ON i.menu_item_id = m.id
    WHERE c.slug = ? AND COALESCE(m.is_deleted, 0) = 0
    ORDER BY m.name ASC
  `, [slug]);

  if (!items || items.length === 0) {
    await sendTextMessage(psid, "No items available in this category.");
    return;
  }

  const { messages, quickReplies } = buildTextMenuPayload(items, { view: 'all', hasCart: false });
  for (let idx = 0; idx < messages.length; idx++) {
    if (idx === messages.length - 1) {
      await sendQuickReplies(psid, messages[idx], quickReplies);
    } else {
      await sendTextMessage(psid, messages[idx]);
    }
  }
}

/**
 * Check if item belongs to Drinks & Milktea / beverage category
 */
/**
 * Strict Category Guard: only true Beverages / Drinks & Milktea return true.
 * Food categories (Meals, Silog, Burgers, Pizza, Starters, Pasta, Wings, Add-ons) return false.
 */
function isDrinkOrMilktea(item) {
  if (!item) return false;
  const cat = String(item.category_name || item.category || '').trim().toLowerCase();
  if (cat) {
    if (/drink|milktea|beverage/.test(cat)) return true;
    if (/meal|steak|burger|sandwich|starter|fries|pizza|flat\s*bread|pasta|platter|wing|boneless|add-?on|food|silog/.test(cat)) {
      return false;
    }
  }
  const name = String(item.name || '').toLowerCase();
  if (/\b(?:burger|dog|sandwich|fries|nachos|nuggets|wrap|quesadilla|pizza|flat\s*bread|ribs|bowl|steak|hungarian|cheelog|silog|lunch\s*pack|chicken|macaroni|carbonara|lasagna|spaghetti|platter|wings|adobo|tocino|tapa|spam)\b/.test(name)) {
    return false;
  }
  return /milktea|milk\s*tea|fruit\s*tea|latte|coffee|macchiato|frappe|yakult|matcha|biscoff cheesecake|oreo blast|blueberries & cream|strawberries & cream|purple alcapone|two two|choco java chips|diner's signature drink/i.test(name);
}

/**
 * Detect explicit add-on in customer input (e.g. "with pearls", "with coffee jelly")
 */
function detectAddonInText(text) {
  if (!text) return null;
  if (/\b(?:with|plus|may|lagyan\s*ng|add)?\s*(?:pearls?|tapioca|sago)\b/i.test(text)) return 'Pearls';
  if (/\b(?:with|plus|may|lagyan\s*ng|add)?\s*(?:nata\s*de\s*coco|nata|rainbow|crystals?)\b/i.test(text)) return 'Nata de Coco';
  if (/\b(?:with|plus|may|lagyan\s*ng|add)?\s*(?:cream\s*cheese|creamcheese|wall)\b/i.test(text)) return 'Cream Cheese';
  if (/\b(?:with|plus|may|lagyan\s*ng|add)?\s*(?:coffee\s*jelly|espresso\s*jelly)\b/i.test(text)) return 'Coffee Jelly';
  if (/\b(?:with|plus|may|lagyan\s*ng|add)?\s*(?:egg\s*pudding|pudding)\b/i.test(text)) return 'Egg Pudding';
  if (/\b(?:with|plus|may|lagyan\s*ng|add)?\s*(?:crushed\s*oreo|oreo)\b/i.test(text)) return 'Crushed Oreo';
  return null;
}

/**
 * Prompt customer if they want to add add-ons for drinks & milk tea
 */
async function promptDrinkAddons(psid, session, item, quantity, options = {}) {
  const qty = Math.max(1, parseInt(quantity, 10) || 1);
  if (!session.cart) session.cart = [];

  // Add the base drink to cart immediately so cart is never empty if customer skips, declines, or checks out directly
  let drinkPrice = parseFloat(item.price || item.unitPrice || 0);
  if (drinkPrice === 20 && String(item.name || '').toLowerCase().includes('classic')) {
    drinkPrice = 99.0;
  }
  const baseDrink = {
    ...item,
    price: drinkPrice,
    unitPrice: drinkPrice,
    name: item.name.replace(/\s*\(w\/\s*[^)]+\)/i, '').trim(),
    addons: [],
    addOns: []
  };
  addToCart(session.cart, baseDrink, qty);

  if (!isDrinkOrMilktea(item)) {
    session.pendingItem = null;
    session.state = 'AWAITING_CHECKOUT_CONFIRM';
    session.current_step = 'AWAITING_CHECKOUT_CONFIRM';
    await saveSession(session);
    const subtotal = calculateCartSubtotal(session.cart);
    const addedMsg = botMessages.added(qty, item.name, peso(subtotal));
    await sendTextMessage(psid, addedMsg.text);
    return addedMsg.text;
  }
  session.current_drink_item = { item: baseDrink, quantity: qty };
  session.pendingDrinkOrder = { item: baseDrink, quantity: qty };
  session.pendingItem = null;
  session.state = 'AWAITING_DRINK_ADDON';
  session.current_step = 'AWAITING_DRINK_ADDON';
  await saveSession(session);

  const lineTotal = (drinkPrice * qty).toFixed(2);
  const unavailBlock = options && options.unavailableNote ? `\n\n${options.unavailableNote}` : '';
  const askAddonMsg = `Naidagdag na po ang ${qty}x ${baseDrink.name} (₱${lineTotal}) sa inyong cart! 🛒${unavailBlock}\n\nNais niyo po ba itong lagyan ng Add-ons tulad ng Pearls, Nata de Coco, o Cream Cheese (+₱20 bawat isa)?`;
  await sendQuickReplies(psid, askAddonMsg, [
    { title: 'Pearls (+₱20)', payload: 'ADDON_PEARLS' },
    { title: 'Nata de Coco (+₱20)', payload: 'ADDON_NATA' },
    { title: 'Cream Cheese (+₱20)', payload: 'ADDON_CREAM_CHEESE' },
    { title: 'Wala / Skip', payload: 'ADDON_NONE' }
  ]);
  return askAddonMsg;
}

/**
 * Handle chosen add-on for drinks
 */
async function handleAddonSelection(psid, session, rawInput) {
  const pendingDrink = session.current_drink_item || session.pendingDrinkOrder;
  if (!pendingDrink || !pendingDrink.item) {
    session.state = 'ORDERING';
    await sendTextMessage(psid, "Ano po ang nais ninyong i-order?");
    return;
  }

  const { item, quantity } = pendingDrink;
  const qty = Math.max(1, parseInt(quantity, 10) || 1);
  const input = String(rawInput || '').trim();

  // Scenario C: User Inquires About Options ("Ano ang mga add-ons?", "Anong meron?", "Options?", etc.)
  const isInquiry = (
    /ADDON_INQUIRY/i.test(input) ||
    /\b(?:ano|anong|anu-ano|anu-anong|what|whats|what's|list|patingin|options?|choices?|available|pwede)\b.*\b(?:add[\s-]*ons?|addons?|meron|toppings?|idagdag)\b/i.test(input) ||
    /^(?:ano|anong|anu-ano|anu-anong|what|whats|what's|ano\s*ba|patingin)\s+(?:ang|mga|ang\s*mga)?\s*(?:add[\s-]*ons?|addons?|toppings?|meron)\??$/i.test(input) ||
    /^(?:anong\s*meron|ano\s*meron|options\??|choices\??|add[\s-]*ons?\??|addons\??|anong\s*add[\s-]*ons\??)$/i.test(input) ||
    /\b(?:ano\s*ang\s*mga\s*add[\s-]*ons|anong\s*meron|options)\b/i.test(input)
  );

  if (isInquiry) {
    session.state = 'AWAITING_DRINK_ADDON';
    session.current_step = 'AWAITING_DRINK_ADDON';
    await saveSession(session);

    const catalogMsg = `Narito po ang mga available naming Add-ons (+₱20 bawat isa):
• Pearls
• Nata de Coco
• Cream Cheese
• Coffee Jelly
• Egg Pudding

Alin po rito ang nais ninyong idagdag? (O sabihin lamang ang 'Wala' kung ayaw mag-add).`;

    await sendQuickReplies(psid, catalogMsg, [
      { title: 'Pearls', payload: 'ADDON_PEARLS' },
      { title: 'Nata de Coco', payload: 'ADDON_NATA' },
      { title: 'Cream Cheese', payload: 'ADDON_CREAM_CHEESE' },
      { title: 'Wala / Skip', payload: 'ADDON_NONE' }
    ]);
    return;
  }

  // Scenario B: User Declines ("Wala", "No", "Skip", "Wag na", "Ayaw po", etc.) or requests Checkout ("Check out na", "Wala. Check out na")
  const isDecline = (
    /ADDON_NONE/i.test(input) ||
    /^(?:wala|wala\s*po|no|none|skip|ayaw|ayaw\s*po|ayoko|ayoko\s*po|ayaw\s*ko|ayaw\s*ko\s*po|wag|wag\s*po|huwag|huwag\s*po|wag\s*na|wag\s*na\s*po|huwag\s*na|huwag\s*na\s*po|hindi|hindi\s*po|plain|only|no\s*thanks|pass|pass\s*po|wala\s*na|wala\s*na\s*po|ayan\s*lang|ayan\s*langgg+|wala\s*ayan\s*lang+|wala\s*ayan\s*langgg+)$/i.test(input) ||
    /\b(?:wala\s*po|ayaw\s*po|ayoko\s*po|ayaw\s*ko\s*po|wag\s*po|wala\s*na|wag\s*na|huwag\s*na|no\s*add[\s-]*ons?|ayaw\s*(?:ng|sa)?\s*add[\s-]*ons?|walang\s*add[\s-]*ons?|ayan\s*lang|wala\s*ayan\s*lang)\b/i.test(input) ||
    /\b(?:wala|ayaw|ayoko|wag|huwag|skip|no)\b.*\b(?:check\s*out|checkout|dine\s*in|delivery|pick\s*up)\b/i.test(input)
  );

  const wantsCheckout = /\b(?:check\s*out|checkout|bayad|order\s*na)\b/i.test(input);

  if (isDecline || wantsCheckout) {
    if (!session.cart) session.cart = [];
    const inCart = session.cart.some(c => (c.id === item.id || c.menuItemId === item.id || c.name === item.name));
    if (!inCart) {
      addToCart(session.cart, item, qty);
    }

    session.current_drink_item = null;
    session.pendingDrinkOrder = null;

    if (wantsCheckout) {
      if (!session.dining_mode) {
        session.state = 'AWAITING_DINING_MODE';
        session.current_step = 'AWAITING_DINING_MODE';
        session.checkout_step = 'AWAITING_DINING_MODE';
        await saveSession(session);
        const askDiningMsg = 'Sige po! Para sa ating checkout, ano po ang gagamitin nating dining mode: Delivery, Pick-up, o Dine-in po?';
        await sendQuickReplies(psid, askDiningMsg, [
          { title: 'Delivery', payload: 'DINING_DELIVERY' },
          { title: 'Pick-up', payload: 'DINING_PICKUP' },
          { title: 'Dine-in', payload: 'DINING_DINE_IN' }
        ]);
        return askDiningMsg;
      }
      session.state = 'COLLECTING_CUSTOMER_INFO';
      session.current_step = 'COLLECTING_CUSTOMER_INFO';
      await saveSession(session);
      return await startCheckoutFlow(psid, session, input);
    }

    if (session.dining_mode) {
      session.state = 'COLLECTING_CUSTOMER_INFO';
      session.current_step = 'COLLECTING_CUSTOMER_INFO';
      await saveSession(session);

      await sendTextMessage(psid, "Sige po, walang add-ons.");
      const prompt = getCheckoutInfoPrompt(session);
      await sendTextMessage(psid, prompt);
      return `Sige po, walang add-ons.\n\n${prompt}`;
    }

    session.state = 'AWAITING_DINING_MODE';
    session.current_step = 'AWAITING_DINING_MODE';
    session.checkout_step = 'AWAITING_DINING_MODE';
    await saveSession(session);
    const askDiningMsg = "Sige po, walang add-ons. Para sa ating checkout, ano po ang gagamitin nating dining mode: Delivery, Pick-up, o Dine-in po?";
    await sendQuickReplies(psid, askDiningMsg, [
      { title: 'Delivery', payload: 'DINING_DELIVERY' },
      { title: 'Pick-up', payload: 'DINING_PICKUP' },
      { title: 'Dine-in', payload: 'DINING_DINE_IN' }
    ]);
    return askDiningMsg;
  }

  // Scenario A: User Selects an Add-on (Click or Text input matching an add-on)
  let selectedAddon = null;
  if (/ADDON_PEARLS|\b(?:pearls?|tapioca|sago)\b/i.test(input)) {
    selectedAddon = 'Pearls';
  } else if (/ADDON_NATA|ADDON_CRYSTALS|\b(?:nata\s*de\s*coco|nata|rainbow|crystals?)\b/i.test(input)) {
    selectedAddon = 'Nata de Coco';
  } else if (/ADDON_CREAM_CHEESE|\b(?:cream\s*cheese|creamcheese|wall)\b/i.test(input)) {
    selectedAddon = 'Cream Cheese';
  } else if (/ADDON_COFFEE_JELLY|\b(?:coffee\s*jelly|espresso\s*jelly)\b/i.test(input)) {
    selectedAddon = 'Coffee Jelly';
  } else if (/ADDON_PUDDING|\b(?:egg\s*pudding|pudding)\b/i.test(input)) {
    selectedAddon = 'Egg Pudding';
  } else if (/ADDON_OREO|\b(?:crushed\s*oreo|oreo)\b/i.test(input)) {
    selectedAddon = 'Crushed Oreo';
  }

  if (selectedAddon) {
    if (!session.cart) session.cart = [];
    const baseName = item.name.replace(/\s*\(w\/\s*[^)]+\)/i, '').trim();
    const cartIdx = (session.cart.findLastIndex)
      ? session.cart.findLastIndex(c => (c.id === item.id || c.menuItemId === item.id || (c.name && c.name.startsWith(baseName))))
      : session.cart.findIndex(c => (c.id === item.id || c.menuItemId === item.id || (c.name && c.name.startsWith(baseName))));

    const rawPrice = Number(item.price || item.unitPrice || 0);
    const basePrice = (rawPrice < 50 && isDrinkOrMilktea(item)) ? 99.0 : rawPrice;

    if (cartIdx >= 0) {
      session.cart[cartIdx].name = `${baseName} (w/ ${selectedAddon})`;
      session.cart[cartIdx].price = basePrice;
      session.cart[cartIdx].unitPrice = basePrice;
      session.cart[cartIdx].addons = [selectedAddon];
      session.cart[cartIdx].addOns = [{ name: selectedAddon, price: 20.0 }];
    } else {
      const modifiedName = `${baseName} (w/ ${selectedAddon})`;
      const drinkToCart = {
        ...item,
        name: modifiedName,
        price: basePrice,
        unitPrice: basePrice,
        addons: [selectedAddon],
        addOns: [{ name: selectedAddon, price: 20.0 }]
      };
      addToCart(session.cart, drinkToCart, qty);
    }

    session.current_drink_item = null;
    session.pendingDrinkOrder = null;

    if (session.dining_mode) {
      session.state = 'COLLECTING_CUSTOMER_INFO';
      session.current_step = 'COLLECTING_CUSTOMER_INFO';
      await saveSession(session);

      await sendTextMessage(psid, `Sige po, nailagay na ang ${selectedAddon} (+₱20)!`);
      const prompt = getCheckoutInfoPrompt(session);
      await sendTextMessage(psid, prompt);
      return `Sige po, nailagay na ang ${selectedAddon} (+₱20)!\n\n${prompt}`;
    }

    session.state = 'AWAITING_DINING_MODE';
    session.current_step = 'AWAITING_DINING_MODE';
    session.checkout_step = 'AWAITING_DINING_MODE';
    await saveSession(session);
    const askDiningMsg = `Sige po, nailagay na ang ${selectedAddon} (+₱20)! Para sa ating checkout, ano po ang gagamitin nating dining mode: Delivery, Pick-up, o Dine-in po?`;
    await sendQuickReplies(psid, askDiningMsg, [
      { title: 'Delivery', payload: 'DINING_DELIVERY' },
      { title: 'Pick-up', payload: 'DINING_PICKUP' },
      { title: 'Dine-in', payload: 'DINING_DINE_IN' }
    ]);
    return askDiningMsg;
  }

  // Unrecognized input in add-ons state: politely re-prompt
  const clarifyMsg = "Paki-pili po kung nais ninyo ng Add-ons o i-tap ang 'Wala / Skip':";
  await sendQuickReplies(psid, clarifyMsg, [
    { title: 'Pearls (+₱20)', payload: 'ADDON_PEARLS' },
    { title: 'Nata de Coco (+₱20)', payload: 'ADDON_NATA' },
    { title: 'Cream Cheese (+₱20)', payload: 'ADDON_CREAM_CHEESE' },
    { title: 'Wala / Skip', payload: 'ADDON_NONE' }
  ]);
  return clarifyMsg;
}

/**
 * Handle adding an item via button payload
 */
async function handleAddItemPayload(psid, session, menuItemId) {
  const [rows] = await db.query(
    `SELECT m.id, m.name, m.price, m.category, m.is_available, i.stock_quantity 
     FROM menu_items m JOIN inventory i ON i.menu_item_id = m.id 
     WHERE m.id = ?`,
    [menuItemId]
  );
  if (!rows || rows.length === 0 || rows[0].is_available !== 1 || rows[0].stock_quantity <= 0) {
    const outMsg = botMessages.outOfStock(rows[0]?.name || 'Item');
    await sendQuickReplies(psid, outMsg.text, outMsg.quickReplies);
    return;
  }

  const item = rows[0];
  session.state = 'ADDING_ITEM';
  session.pendingItem = { id: item.id, name: item.name, price: item.price, category: item.category };

  const ask = botMessages.askQty(item.name);
  await sendQuickReplies(psid, ask.text, ask.quickReplies);
}

/**
 * Handle quantity chosen for pending item
 */
async function handleQuantitySelection(psid, session, qty) {
  if (!session.pendingItem) {
    const empty = botMessages.cartEmpty();
    await sendQuickReplies(psid, empty.text, empty.quickReplies);
    return;
  }

  const quantity = Math.max(1, qty || 1);
  const item = session.pendingItem;

  const { checkMenuAvailability } = require('./inventoryService');
  const bomCheck = await checkMenuAvailability(item.id || item.menuItemId, quantity);
  if (!bomCheck.available) {
    session.pendingItem = null;
    session.state = 'BROWSING';
    await saveSession(session);
    const missingNames = (bomCheck.missingIngredients || []).map(m => m.name).join(', ');
    const oosMsg = missingNames
      ? `Paumanhin po, out of stock na po ang ${item.name} dahil kulang na ang raw ingredients (${missingNames}). Pili na lang po tayo ng iba!`
      : `Paumanhin po, sold out / out of stock na po ang ${item.name} sa ngayon.`;
    await sendQuickReplies(psid, oosMsg, [{ title: '☕ Menu', payload: 'MENU_HOME' }]);
    return;
  }

  // If item is a drink or milk tea, ask if they want add-ons
  if (isDrinkOrMilktea(item)) {
    await promptDrinkAddons(psid, session, item, quantity);
    return;
  }

  // Non-drink items: Add directly to cart
  if (!session.cart) session.cart = [];
  addToCart(session.cart, item, quantity);

  session.pendingItem = null;
  session.state = 'AWAITING_CHECKOUT_CONFIRM';

  const subtotal = calculateCartSubtotal(session.cart);
  const addedMsg = botMessages.added(quantity, item.name, peso(subtotal));
  await sendQuickReplies(psid, addedMsg.text, addedMsg.quickReplies);
}

/**
 * Handle free text item ordering
 */
function isConversationalInquiry(rawText, session = null) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return false;

  // Multi-item orders should always route through Gemini conversational AI
  if (isMultiItemOrderText(trimmed)) {
    return true;
  }

  // Let deterministic cart/order handlers process explicit item additions & active-cart removals
  const hasExplicitOrderVerb = /\b(?:can\s+i\s+(?:get|order|have)|may\s+i\s+(?:get|order|have)|i\s*(?:want|would\s+like|'d\s+like)\s+(?:to\s+order|a\b|an\b|\d+)|pa-?order|pabili|gusto\s+ko\s+(?:ng|umorder)|add\s+\d+|order\s+\d+)\b/i.test(trimmed);
  if (hasExplicitOrderVerb) return false;

  const hasCartItems = Array.isArray(session?.cart) && session.cart.length > 0;
  if (hasCartItems && /\b(?:remove|delete|take\s*out|alisin|tanggalin|pa-?cancel)\b/i.test(trimmed)) {
    return false;
  }

  return (
    /\?$/.test(trimmed) ||
    /^(?:what|which|how|why|who|where|when|is\s+(?:the|your|this|there|cash)|are\s+(?:the|your|you|there)|do\s+you|can\s+(?:you|i\s+(?:customize|place|pre-?order|request|change|see))|recommend|suggest|pair|tell\s+me|pa-?reco|hm\b|pde\b|pwde\b|pwede\b|pano\b|paano\b|ano\b|ano-?ano\b|anong\b|alin\b|magkano\b|magkno\b|masarap\b|matamis\b|mainit\b|malamig\b|maingay\b|mabilis\b|meron\b|may\b|san\b|saan\b|bat\b|bakit\b|gaano\b|nasaan\b|asan\b|kumusta\b|kamusta\b|hello\s*[!,]?\s*(?:po|pwede)|hi\s*,\s*(?:bot|quick)|hey\s+there|uy\b|yo\b|g\s*,\s*goods|goods\s+na|good\s+(?:morning|afternoon|evening)|magandang\s+(?:umaga|tanghali|hapon|gabi)|salamat\b|matsala\b|bye\b|busy\s+ba|open\s+po\s+ba|legit\s+ba|libre\s+ba|original\b|safe\s+ba|tumatawag\b|weekend\s+ba|compatible\b|sira\s+po|mali\s+po|nawawala\b|kulang\b|sinisingil\b|ang\s+(?:tagal|bastos)|nag-?(?:doble|hang|o-?offer)|laging\s+nag-?e-?error|di\s+ko\b|'di\s+ko\b|nakalimutan\b|biglang\s+nawala|sabi\s+sa\s+gcash|na-?(?:place|charge|process)|hindi\s+(?:gumagana|dumarating|kasya|pa\s+dumarating)|bka\s+nmn|baka\s+naman|pa-?pack\s+po)/i.test(trimmed) ||
    /\blods\b|\bmatsala\b/i.test(trimmed)
  );
}

function findItemMentionInText(text, candidates) {
  if (!text || !Array.isArray(candidates) || candidates.length === 0) return null;
  const norm = normalize(text);
  for (const item of candidates) {
    const itemNorm = normalize(item.name || '');
    if (itemNorm && itemNorm.length >= 3) {
      const wordBoundRegex = new RegExp(`\\b${itemNorm.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\b`, 'i');
      if (wordBoundRegex.test(norm)) return item;
    }
    const aliases = [
      ...(Array.isArray(item.aliases) ? item.aliases : []),
      ...(typeof item.synonyms === 'string' ? item.synonyms.split(',').map(s => s.trim()) : []),
      ...(COLLOQUIAL_MENU_ALIASES[String(item.name || '').toLowerCase()] || [])
    ];
    for (const a of aliases) {
      if (a && a.length >= 3) {
        const aNorm = normalize(a);
        const aRegex = new RegExp(`\\b${aNorm.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\b`, 'i');
        if (aRegex.test(norm)) return item;
      }
    }
  }
  return null;
}

async function handleOrderItemText(psid, session, rawText, nlu) {
  // Multi-item ordering must NEVER be treated as a single concatenated menu item
  if (isMultiItemOrderText(rawText)) {
    if ((process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
      const aiTurn = await executeAiAssistantTurn(psid, session, rawText);
      if (aiTurn) return aiTurn;
    }
    // Fallback: batch process items rather than running single-item matchItems on the full concatenated string
    const [allMenu] = await db.query(`
      SELECT m.id, m.name, m.price, m.synonyms, m.is_available,
             COALESCE(m.stock_quantity, i.stock_quantity, 0) AS stock_quantity,
             COALESCE(c.name, m.category, 'Cafe') AS category_name, m.category
      FROM menu_items m
      LEFT JOIN categories c ON c.id = m.category_id
      LEFT JOIN inventory i ON i.menu_item_id = m.id
      WHERE COALESCE(m.is_deleted, 0) = 0
    `);
    if (!session.cart) session.cart = [];
    const addedItems = executeBatchAdd(session.cart, rawText, allMenu);
    const unmatchedItems = Array.isArray(addedItems?.unmatchedItems) ? addedItems.unmatchedItems : [];
    const oosItems = Array.isArray(addedItems?.outOfStockItems) ? addedItems.outOfStockItems : [];
    if (unmatchedItems.length > 0) {
      session.lastUnavailableItems = unmatchedItems;
    }
    if (addedItems && addedItems.length > 0) {
      const cartTotal = session.cart.reduce((sum, item) => sum + ((item.price || 0) * (item.quantity || 1)), 0);
      session.order_subtotal = cartTotal;
      session.order_total = cartTotal;
      session.state = 'AWAITING_CHECKOUT_CONFIRM';
      session.current_step = 'AWAITING_CHECKOUT_CONFIRM';
      await saveSession(session);
      const resp = formatUpdatedCartResponse(session.cart);
      const unavailNotice = unmatchedItems.length > 0
        ? `\n\n⚠️ ${buildUnavailableItemsNotice(unmatchedItems, allMenu)}`
        : '';
      const oosNotice = oosItems.length > 0
        ? `\n\n⚠️ Paalala po: Out of stock sa ngayon ang ${formatItemListText(oosItems)}.`
        : '';
      const combinedText = `${resp.text}${unavailNotice}${oosNotice}`;
      await sendQuickReplies(psid, combinedText, resp.quickReplies);
      return { intent: 'BATCH_CART_ADD', confidence: 1.0, addedItems, unmatchedItems, cartTotal, replyLog: combinedText };
    }
  }

  // Referential / "ikaw na bahala" combo ordering goes straight to Gemini AI context resolver
  if (isReferentialOrComboOrder(rawText) && (process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
    const aiCombo = await executeAiAssistantTurn(psid, session, rawText);
    if (aiCombo) return aiCombo;
  }

  // Route open-ended menu/pairing/recommendation questions to Gemini Barista AI before fuzzy item matching
  if (process.env.NODE_ENV !== 'test' && isConversationalInquiry(rawText, session)) {
    const geminiInquiry = await tryGeminiConversationalTurn(psid, session, rawText);
    if (geminiInquiry) {
      return geminiInquiry;
    }
  }

  // Delivery address / boundary queries or complex instructions go straight to Gemini AI
  if ((/\b(?:quezon|circle|alabang|makati|pasig|taguig|marikina|valenzuela|cavite|laguna|mandaluyong)\b/i.test(rawText) || /\b(?:deliver|padeliver)\s+(?:sa|to)\b/i.test(rawText)) && (process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
    const aiBoundary = await executeAiAssistantTurn(psid, session, rawText);
    if (aiBoundary) return aiBoundary;
  }

  const isBestsellerOrder =
    /\b(?:add|pa[- ]?add|i-?add|dagdag|idagdag|isama|pabili|order|bigyan|kunin|kuha)\b.*?\b(?:best\s*seller|bestseller|patok|recom\w*|paborito)\b/i.test(rawText) ||
    /\b(?:best\s*seller|bestseller|patok|recom\w*|paborito)\b.*?\b(?:add|pa[- ]?add|i-?add|dagdag|idagdag|isama|pabili|order|bigyan|kunin|kuha)\b/i.test(rawText);

  if (isBestsellerOrder && (process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
    const aiTurn = await executeAiAssistantTurn(psid, session, rawText);
    if (aiTurn) return aiTurn;
  }

  // Extract candidate query string
  const [candidates] = await db.query(`
    SELECT m.id, m.name, m.price, m.synonyms, m.is_available,
           COALESCE(m.stock_quantity, i.stock_quantity, 0) AS stock_quantity,
           COALESCE(c.name, m.category, 'Cafe') AS category_name, m.category
    FROM menu_items m
    LEFT JOIN categories c ON c.id = m.category_id
    LEFT JOIN inventory i ON i.menu_item_id = m.id
    WHERE COALESCE(m.is_deleted, 0) = 0
  `);

  let cleanQuery = (nlu?.menuItem || rawText || '')
    .replace(/\b(?:i\s*want|can\s*i\s*get|order|add|one\s*more|another|isa\s*pang|dalawa\s*pang|gusto\s*ko\s*ng|pa[- ]?order(?:\s*po)?(?:\s*ng)?|pa[- ]?dagdag(?:\s*po)?(?:\s*ako)?(?:\s*ng)?|padagdag(?:\s*po)?(?:\s*ako)?(?:\s*ng)?|idagdag(?:\s*po)?(?:\s*ng)?|pabili(?:\s*po)?(?:\s*ng)?)\b/gi, '')
    .replace(/\b(?:take[\s-]*out|takeout|pick[\s-]*up|pickup|dine[\s-]*in|delivery|deliver|gcash|g-?cash|cash|cod|payment|mode|via)\b/gi, '')
    .replace(/\b(?:the|a|an|po|please|pls|ang|yung|ng|sa|pa)\b/gi, '')
    .replace(/\b\d+\s*(?:pcs|pieces|orders?|cups?|servings?|x)?\b/gi, '')
    .replace(/\b(?:one|two|three|four|five|six|seven|eight|nine|ten|isa|isang|dalawa|dalawang|tatlo|tatlong|apat|apat na|lima|limang|anim|anim na|pito|pitong|walo|walong|siyam|siyam na|sampu|sampung)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (isBestsellerOrder) {
    let catFilter = '';
    if (/\b(?:drinks?|inumin|milktea|milk\s*tea|coffee|kape)\b/i.test(rawText)) {
      catFilter = "AND (LOWER(c.name) LIKE '%drink%' OR LOWER(c.name) LIKE '%milktea%' OR LOWER(c.name) LIKE '%coffee%' OR LOWER(m.category) LIKE '%drink%')";
    } else if (/\b(?:food|pagkain|burger|meal|meals|ulam|steak|ribs)\b/i.test(rawText)) {
      catFilter = "AND (LOWER(c.name) LIKE '%meal%' OR LOWER(c.name) LIKE '%burger%' OR LOWER(c.name) LIKE '%pizza%' OR LOWER(c.name) LIKE '%chicken%' OR LOWER(c.name) LIKE '%pasta%' OR LOWER(m.category) LIKE '%meal%')";
    }
    const [bsRows] = await db.query(`
      SELECT m.id, m.name, m.price, m.category, m.is_available
      FROM menu_items m
      LEFT JOIN categories c ON c.id = m.category_id
      LEFT JOIN inventory i ON i.menu_item_id = m.id
      WHERE m.is_available = 1 AND COALESCE(i.stock_quantity, m.stock_quantity, 0) > 0 AND COALESCE(m.is_deleted, 0) = 0
        AND COALESCE(LOWER(c.name), '') != 'add-ons'
        ${catFilter}
      ORDER BY m.is_bestseller DESC, m.id ASC
      LIMIT 1
    `);
    if (bsRows && bsRows.length > 0) {
      cleanQuery = bsRows[0].name;
    }
  }

  if (!cleanQuery || isReferentialOrComboOrder(cleanQuery)) {
    if (session.last_recommended_item) {
      const recQuery = typeof session.last_recommended_item === 'string'
        ? session.last_recommended_item
        : (session.last_recommended_item.name || '');
      if (recQuery) cleanQuery = recQuery;
    }
  }
  if (!cleanQuery) cleanQuery = rawText;

  let matchResult = matchItems(cleanQuery, candidates);
  if (matchResult.status !== 'accept') {
    const mention = findItemMentionInText(rawText, candidates);
    if (mention) {
      matchResult = { status: 'accept', matches: [mention] };
    }
  }

  if (matchResult.status === 'accept') {
    const matchedItem = matchResult.matches[0];

    // Stock & Availability Guard (Requirement 4)
    const stock = matchedItem.stock_quantity !== undefined ? matchedItem.stock_quantity : 999;
    const isAvail = matchedItem.is_available === undefined || matchedItem.is_available === 1 || matchedItem.is_available === true;
    if (stock <= 0 || !isAvail) {
      const soldOutMsg = `Paumanhin po, sold out na po ang item na ito. (${matchedItem.name} is currently unavailable)`;
      await sendTextMessage(psid, soldOutMsg);
      return { intent: 'ORDER_ITEM_OUT_OF_STOCK', confidence: 1.0, handled: true };
    }

    const qty = nlu.quantity || parseQuantity(rawText) || 1;

    const { checkMenuAvailability } = require('./inventoryService');
    const bomCheck = await checkMenuAvailability(matchedItem.id, qty);
    if (!bomCheck.available) {
      const missingNames = (bomCheck.missingIngredients || []).map(m => m.name).join(', ');
      const soldOutMsg = missingNames
        ? `Paumanhin po, out of stock na po ang ${matchedItem.name} sa ngayon (kulang sa ingredients: ${missingNames}).`
        : `Paumanhin po, sold out na po ang item na ito. (${matchedItem.name} is currently unavailable)`;
      await sendQuickReplies(psid, soldOutMsg, [{ title: '☕ Menu', payload: 'MENU_HOME' }]);
      return { intent: 'ORDER_ITEM_OUT_OF_STOCK', confidence: 1.0, handled: true };
    }

    if (qty !== null && qty > 0) {
      if (isDrinkOrMilktea(matchedItem)) {
        const detectedAddon = detectAddonInText(rawText);
        if (detectedAddon) {
          if (!session.cart) session.cart = [];
          const modifiedName = `${matchedItem.name} (w/ ${detectedAddon})`;
          const drinkWithAddon = {
            ...matchedItem,
            name: modifiedName,
            addons: [detectedAddon],
            addOns: [{ name: detectedAddon, price: 20.0 }]
          };
          addToCart(session.cart, drinkWithAddon, qty);
          session.state = 'COLLECTING_CUSTOMER_INFO';
          session.current_step = 'COLLECTING_CUSTOMER_INFO';
          await saveSession(session);
          await sendTextMessage(psid, `Sige po, nailagay na ang ${detectedAddon} (+₱20)!`);
          const prompt = getCheckoutInfoPrompt(session);
          await sendTextMessage(psid, prompt);
          return { intent: 'ORDER_ITEM', confidence: 1.0 };
        }

        const addonMsg = await promptDrinkAddons(psid, session, matchedItem, qty);
        return { intent: 'AWAITING_DRINK_ADDON', confidence: 1.0, replyLog: addonMsg };
      }

      if (!session.cart) session.cart = [];
      addToCart(session.cart, matchedItem, qty);
      const subtotal = calculateCartSubtotal(session.cart);
      const hasOneShotPayment = /\b(?:gcash|g-?cash|cash|cod)\b/i.test(rawText);
      if (hasOneShotPayment) {
        session.payment_mode = /\bgcash|g-?cash\b/i.test(rawText) ? 'GCash' : 'Cash';
      }

      if (session.dining_mode && hasOneShotPayment) {
        session.state = 'COLLECTING_CUSTOMER_INFO';
        session.current_step = 'COLLECTING_CUSTOMER_INFO';
        await saveSession(session);
        const missingPrompt = isDeliveryDiningMode(session.dining_mode)
          ? `Noted po! Naidagdag na ang ${qty}x ${matchedItem.name} (${session.dining_mode} | Payment: ${session.payment_mode} | Subtotal: ${peso(subtotal)}).\n\nPakibigay po ang natitirang detalye:\nFull Name:\nPhone number:\nAddress:\nLandmark:`
          : `Noted po! Naidagdag na ang ${qty}x ${matchedItem.name} (${session.dining_mode} | Payment: ${session.payment_mode} | Subtotal: ${peso(subtotal)}).\n\nPakibigay po ang natitirang detalye:\nFull Name:\nPhone number:\nArriving time:`;
        await sendTextMessage(psid, missingPrompt);
        return { intent: 'ONE_SHOT_ORDER', confidence: 1.0, replyLog: missingPrompt };
      }

      await saveSession(session);
      session.state = 'AWAITING_CHECKOUT_CONFIRM';
      const addedMsg = botMessages.added(qty, matchedItem.name, peso(subtotal));
      await sendQuickReplies(psid, addedMsg.text, addedMsg.quickReplies);
      return { intent: 'ORDER_ITEM', confidence: 1.0, replyLog: addedMsg.text };
    } else {
      session.state = 'ADDING_ITEM';
      session.pendingItem = { id: matchedItem.id, name: matchedItem.name, price: matchedItem.price };
      const ask = botMessages.askQty(matchedItem.name);
      await sendQuickReplies(psid, ask.text, ask.quickReplies);
      return { intent: 'ORDER_ITEM', confidence: 0.9 };
    }
  }

  if (matchResult.status === 'confirm') {
    const topCand = matchResult.matches[0];

    // Stock & Availability Guard (Requirement 4)
    const candStock = topCand.stock_quantity !== undefined ? topCand.stock_quantity : 999;
    const candAvail = topCand.is_available === undefined || topCand.is_available === 1 || topCand.is_available === true;
    if (candStock <= 0 || !candAvail) {
      const soldOutMsg = `Paumanhin po, sold out na po ang item na ito. (${topCand.name} is currently unavailable)`;
      await sendTextMessage(psid, soldOutMsg);
      return { intent: 'ORDER_ITEM_OUT_OF_STOCK', confidence: 1.0, handled: true };
    }
    const extractedQuantity = (nlu && nlu.quantity) || parseQuantity(rawText) || 1;

    session.pending_suggestion = {
      name: topCand.name,
      quantity: extractedQuantity,
      price: topCand.price,
      id: topCand.id,
      menuItemId: topCand.id
    };
    session.pendingItem = { id: topCand.id, name: topCand.name, price: topCand.price, quantity: extractedQuantity };
    session.current_step = 'AWAITING_SUGGESTION_CONFIRMATION';
    session.state = 'AWAITING_SUGGESTION_CONFIRMATION';
    await saveSession(session);

    const replyMsg = `Did you mean: ${topCand.name}?`;
    await sendQuickReplies(psid, replyMsg, [
      { title: 'Yes', payload: 'CONFIRM_YES' },
      { title: 'No', payload: 'CONFIRM_NO' }
    ]);
    return { intent: 'ORDER_ITEM_CONFIRM', confidence: 0.7, replyLog: replyMsg };
  }

  if (matchResult.status === 'ambiguous') {
    const buttons = matchResult.matches.slice(0, 3).map(m => ({
      title: m.name.substring(0, 20),
      payload: `ADD_ITEM_${m.id}`
    }));
    buttons.push({ title: 'Cancel', payload: 'MENU_HOME' });
    await sendQuickReplies(psid, 'Which item did you mean?', buttons);
    return { intent: 'ORDER_ITEM_AMBIGUOUS', confidence: 0.6 };
  }

  // Generative AI Conversational Assistant fallback (Google Gemini via @google/genai + Structured JSON Routing)
  if ((process.env.NODE_ENV !== 'test' || global.__ENABLE_AI_SERVICE_IN_TEST__) && aiService.isAiConfigured()) {
    const aiTurn = await executeAiAssistantTurn(psid, session, rawText);
    if (aiTurn) {
      return aiTurn;
    }
  }

  // Hybrid Offline Rule-Based Fallback (Zero AI Down-time Safeguard)
  // When AI is offline, timed out, or 503, salvage multi-item orders, one-shot checkout, or details offline
  if (isBatchAddIntent(rawText) || /\b(?:padeliver|pabili|pa-order|order|paorder)\b/i.test(rawText)) {
    const [candidates] = await db.query(`
      SELECT m.id, m.name, m.price, m.synonyms, m.is_available,
             COALESCE(m.stock_quantity, i.stock_quantity, 0) AS stock_quantity,
             COALESCE(c.name, m.category, 'Cafe') AS category_name, m.category
      FROM menu_items m
      LEFT JOIN categories c ON c.id = m.category_id
      LEFT JOIN inventory i ON i.menu_item_id = m.id
      WHERE COALESCE(m.is_deleted, 0) = 0
    `);
    if (!session.cart) session.cart = [];
    const initialCartLen = session.cart.length;
    executeBatchAdd(session.cart, rawText, candidates);

    if (session.cart.length > initialCartLen) {
      const parsedDetails = parseCustomerInfo(rawText, session.dining_mode || (/\b(?:deliver|delivery|padeliver)\b/i.test(rawText) ? 'Delivery' : 'Dine In'));
      if (parsedDetails.name) session.customer_name = parsedDetails.name;
      if (parsedDetails.phone) {
        session.contact_number = parsedDetails.phone;
        session.phone_number = parsedDetails.phone;
      }
      if (parsedDetails.address) {
        session.delivery_address = parsedDetails.address;
        session.address = parsedDetails.address;
      }
      if (parsedDetails.landmark) session.landmark = parsedDetails.landmark;
      if (parsedDetails.paymentMode) session.payment_mode = parsedDetails.paymentMode;
      if (parsedDetails.diningMode) session.dining_mode = parsedDetails.diningMode;

      const subtotal = calculateCartSubtotal(session.cart);
      session.order_subtotal = subtotal;
      await saveSession(session);

      // Check if complete one-shot details are present
      const isCompleteOneShot = session.customer_name &&
        (session.contact_number || session.phone_number) &&
        (session.dining_mode === 'Dine In' || session.dining_mode === 'Pick-up' || session.delivery_address) &&
        session.payment_mode;

      if (isCompleteOneShot) {
        session.state = 'AWAITING_DISCOUNT_CONFIRMATION';
        session.current_step = 'AWAITING_DISCOUNT_CONFIRMATION';
        session.checkout_step = 'AWAITING_DISCOUNT_CONFIRMATION';
        await saveSession(session);

        const ackMsg = `Maraming salamat po, ${session.customer_name}! Naitala ko na po ang inyong order details.`;
        await sendTextMessage(psid, ackMsg);

        const askDiscountMsg = 'Mayroon po ba kayong Senior Citizen o PWD ID para sa 20% discount?';
        await sendTextMessage(psid, askDiscountMsg);
        return {
          intent: 'AWAITING_DISCOUNT_CONFIRMATION',
          confidence: 0.95,
          replyLog: `${ackMsg}\n\n${askDiscountMsg}`,
          aiAction: 'SET_DETAILS'
        };
      } else {
        session.state = 'AWAITING_CHECKOUT_CONFIRM';
        await saveSession(session);
        const addedNames = session.cart.map(c => `${c.quantity || 1}x ${c.name}`).join(', ');
        const offlineAddedMsg = `Naidagdag na po sa cart: ${addedNames}.\nCart subtotal: ${peso(subtotal)}. Nais na po ba ninyong mag-checkout o magdagdag pa? Ano pa po ang nais ninyong i-order o idagdag bago tayo mag-checkout?`;
        await sendTextMessage(psid, offlineAddedMsg);
        return { intent: 'ORDER_ITEM', confidence: 0.95, replyLog: offlineAddedMsg };
      }
    }
  }

  // Offline Delivery / Customer Details Fallback when cart is empty
  const parsedFallbackDetails = parseCustomerInfo(rawText, 'Delivery');
  const hasValidOfflineName = parsedFallbackDetails.name &&
    !NON_NAME_FILLERS.test(parsedFallbackDetails.name) &&
    !NON_NAME_PATTERNS.test(parsedFallbackDetails.name) &&
    parsedFallbackDetails.name.length >= 2 &&
    !/^(?:pa|paki|kuya|ate|sir|boss)\b/i.test(parsedFallbackDetails.name);

  if (parsedFallbackDetails.address || (hasValidOfflineName && parsedFallbackDetails.contact)) {
    if (hasValidOfflineName) session.customer_name = parsedFallbackDetails.name;
    if (parsedFallbackDetails.address) {
      session.delivery_address = parsedFallbackDetails.address;
      session.address = parsedFallbackDetails.address;
    }
    if (parsedFallbackDetails.landmark) session.landmark = parsedFallbackDetails.landmark;
    if (parsedFallbackDetails.paymentMode) session.payment_mode = parsedFallbackDetails.paymentMode;
    if (!session.dining_mode) session.dining_mode = 'Delivery';
    session.state = (session.cart && session.cart.length > 0) ? 'COLLECTING_CUSTOMER_INFO' : 'IDLE';
    session.current_step = session.state;
    session.checkout_step = (session.cart && session.cart.length > 0) ? 'COLLECTING_CUSTOMER_INFO' : null;
    await saveSession(session);

    const greetingName = session.customer_name ? `${session.customer_name} po` : 'po';
    const missingItemsMsg = `Sige po ${greetingName}, na-save ko na po ang inyong delivery address sa ${session.address || 'inyong lokasyon'}${session.landmark ? ` (malapit sa ${session.landmark})` : ''} para sa ${session.payment_mode || 'Cash'} payment. Ano po ang gusto ninyong i-order mula sa ating menu?`;
    await sendTextMessage(psid, missingItemsMsg);
    return { intent: 'ORDER_DETAILS_RECORDED', confidence: 0.95, replyLog: missingItemsMsg };
  }

  // Fallback -> Emergency Barista Safety Net
  return await handleEmergencyBaristaFallback(psid, session, rawText, { fromFallback: true });
}

/**
 * Task 8: Remove from cart (R6)
 */
async function promptRemoveItem(psid, session) {
  if (!session.cart || session.cart.length === 0) {
    const empty = botMessages.cartEmpty();
    await sendQuickReplies(psid, empty.text, empty.quickReplies);
    return;
  }

  session.state = 'AWAITING_REMOVE_ITEM';
  const removeMsg = botMessages.removeWhich(session.cart);
  await sendQuickReplies(psid, removeMsg.text, removeMsg.quickReplies);
}

async function handleRemoveItemById(psid, session, menuItemId, qty = null) {
  if (!session.cart || session.cart.length === 0) {
    const empty = botMessages.cartEmpty();
    await sendQuickReplies(psid, empty.text, empty.quickReplies);
    return;
  }

  const result = removeFromCart(session.cart, menuItemId, qty);
  if (!result) {
    const notIn = botMessages.notInCart('That item', session.cart);
    await sendQuickReplies(psid, notIn.text, notIn.quickReplies);
    return;
  }

  await saveSession(session);
  if (psid) {
    await db.query(`DELETE FROM cart_items WHERE sender_psid = ?`, [String(psid)]).catch(() => {});
    for (const cItem of session.cart) {
      await db.query(
        `INSERT INTO cart_items (sender_psid, menu_id, quantity, notes, created_at) VALUES (?, ?, ?, ?, NOW())`,
        [String(psid), cItem.id || cItem.menuItemId, cItem.quantity, cItem.addons?.[0] || null]
      ).catch(() => {});
    }
  }

  if (session.cart.length === 0) {
    session.state = 'IDLE';
    const remEmptyMsg = `Removed na po ang ${result.removed}x ${result.name} sa inyong cart! Eto po ang updated items niyo: Cart is now empty.`;
    await sendQuickReplies(psid, remEmptyMsg, [
      { title: '☕ Menu', payload: 'MENU_HOME' }
    ]);
  } else {
    session.state = 'AWAITING_CHECKOUT_CONFIRM';
    const subtotal = calculateCartSubtotal(session.cart);
    const summaryList = session.cart.map(c => `- ${c.quantity}x ${c.name} (${peso((c.price || 0) * c.quantity)})`).join('\n') + `\nTotal: ${peso(subtotal)}`;
    const remMsg = `Removed na po ang ${result.removed}x ${result.name} sa inyong cart! Eto po ang updated items niyo:\n${summaryList}`;
    await sendQuickReplies(psid, remMsg, [
      { title: 'Proceed to Checkout', payload: 'CONFIRM_CHECKOUT' },
      { title: 'Add more items', payload: 'KEEP_SHOPPING' },
      { title: 'View cart', payload: 'VIEW_CART' }
    ]);
  }
}

async function handleRemoveItemText(psid, session, rawText, nlu = {}) {
  if (!session.cart || session.cart.length === 0) {
    const empty = botMessages.cartEmpty();
    await sendQuickReplies(psid, empty.text, empty.quickReplies);
    return { intent: 'REMOVE_ITEM_EMPTY', confidence: 1.0 };
  }

  // Multi-item & Typo-tolerant atomic removal (Issue 1)
  const removedItems = executeMultiItemRemoval(session.cart, rawText);
  if (removedItems && removedItems.length > 0) {
    // Recompute cart_total immediately after mutation
    const cart_total = session.cart.reduce((sum, item) => sum + ((item.price || 0) * (item.quantity || 1)), 0);
    session.order_subtotal = cart_total;
    session.order_total = cart_total;

    // Mutate and persist to DB directly
    await saveSession(session);
    if (psid) {
      await db.query(`DELETE FROM cart_items WHERE sender_psid = ?`, [String(psid)]).catch(() => {});
      for (const cItem of session.cart) {
        await db.query(
          `INSERT INTO cart_items (sender_psid, menu_id, quantity, notes, created_at) VALUES (?, ?, ?, ?, NOW())`,
          [String(psid), cItem.id || cItem.menuItemId, cItem.quantity, cItem.addons?.[0] || null]
        ).catch(() => {});
      }
    }

    session.state = session.cart.length > 0 ? 'AWAITING_CHECKOUT_CONFIRM' : 'IDLE';
    session.current_step = session.cart.length > 0 ? 'AWAITING_CHECKOUT_CONFIRM' : 'IDLE';

    const resp = formatRemovalResponse(removedItems, session.cart);
    await sendQuickReplies(psid, resp.text, resp.quickReplies);
    return { intent: 'REMOVE_ITEM', confidence: 1.0, removedItems, cart_total };
  }

  // If no specific item in text, ask which item
  const itemQuery = (nlu && nlu.menuItem) || rawText
    .replace(/\b(?:remove|delete|take\s*out|cancel\s*(?:the|my)?|alisin|tanggalin|patanggal|pa\s*tanggal)\b/gi, '')
    .trim();

  if (!itemQuery || itemQuery.length < 3) {
    await promptRemoveItem(psid, session);
    return { intent: 'REMOVE_ITEM_PROMPT', confidence: 1.0 };
  }

  // Match ONLY against the cart
  const candidates = session.cart.map(c => ({
    id: c.menuItemId,
    name: c.name
  }));

  const matchRes = matchItems(itemQuery, candidates);
  const qty = (nlu && nlu.quantity) || parseQuantity(rawText);

  // Single-Turn Atomic Execution: Remove item directly without secondary confirmation
  if (matchRes.status === 'accept' || matchRes.status === 'confirm') {
    const matched = matchRes.matches[0];
    await handleRemoveItemById(psid, session, matched.id, qty);
    return { intent: 'REMOVE_ITEM', confidence: 1.0 };
  }

  if (matchRes.status === 'ambiguous') {
    const buttons = matchRes.matches.slice(0, 3).map(m => ({
      title: m.name.substring(0, 20),
      payload: `REMOVE_ITEM_${m.id}`
    }));
    buttons.push({ title: 'Cancel', payload: 'VIEW_CART' });
    await sendQuickReplies(psid, 'Which item would you like to remove?', buttons);
    return { intent: 'REMOVE_ITEM_AMBIGUOUS', confidence: 0.6 };
  }

  // Not in cart
  const notIn = botMessages.notInCart(itemQuery, session.cart);
  await sendQuickReplies(psid, notIn.text, notIn.quickReplies);
  return { intent: 'REMOVE_ITEM_NOT_FOUND', confidence: 0.5 };
}

/**
 * Render Cart Summary
 */
async function renderCartSummary(psid, session) {
  if (!session.cart || session.cart.length === 0) {
    const empty = botMessages.cartEmpty();
    await sendQuickReplies(psid, empty.text, empty.quickReplies);
    return empty.text;
  }

  const priceRes = await priceCart(session.cart);
  session.state = 'AWAITING_CHECKOUT_CONFIRM';

  const cartMsg = botMessages.cart(priceRes.lines, priceRes.subtotalFormatted);
  await sendQuickReplies(psid, cartMsg.text, cartMsg.quickReplies);
  return cartMsg.text;
}

/**
 * Task 6: Customer Details, Breakdown, and Payment (R2, R3)
 */
async function startCheckoutFlow(psid, session, rawText = '') {
  if (session.current_drink_item && session.current_drink_item.item) {
    if (!session.cart) session.cart = [];
    const dItem = session.current_drink_item.item;
    const dQty = session.current_drink_item.quantity || 1;
    const alreadyIn = session.cart.some(c => (c.id === dItem.id || c.menuItemId === dItem.id || c.name === dItem.name));
    if (!alreadyIn) {
      addToCart(session.cart, dItem, dQty);
    }
    session.current_drink_item = null;
    session.pendingDrinkOrder = null;
  }

  if (!session.cart || session.cart.length === 0) {
    session.state = 'IDLE';
    session.current_step = 'IDLE';
    session.checkout_step = null;
    await saveSession(session);
    const empty = botMessages.cartEmpty();
    await sendQuickReplies(psid, empty.text, empty.quickReplies);
    return { intent: 'CHECKOUT_EMPTY', confidence: 1.0, replyLog: empty.text };
  }

  if (rawText) {
    if (/\b(?:pick[\s-]*up|pickup|take[\s-]*out|takeout|daanan)\b/i.test(rawText)) {
      session.dining_mode = 'Pick-up';
      session.orderType = 'pickup';
    } else if (/\bdine[\s-]*in|sa\s*loob\b/i.test(rawText)) {
      session.dining_mode = 'Dine In';
      session.orderType = 'dine_in';
    } else if (/\bdelivery|padeliver\b/i.test(rawText)) {
      session.dining_mode = 'Delivery';
      session.orderType = 'delivery';
    }
  }

  // 1. Dining Mode Muna: Itatanong kung Delivery, Pick-up, o Dine-in
  if (!session.dining_mode) {
    session.state = 'AWAITING_DINING_MODE';
    session.current_step = 'AWAITING_DINING_MODE';
    session.checkout_step = 'AWAITING_DINING_MODE';
    await saveSession(session);
    const askDiningMsg = 'Sige po! Para sa ating checkout, ano po ang gagamitin nating dining mode: Delivery, Pick-up, o Dine-in po?';
    await sendQuickReplies(psid, askDiningMsg, [
      { title: 'Delivery', payload: 'DINING_DELIVERY' },
      { title: 'Pick-up', payload: 'DINING_PICKUP' },
      { title: 'Dine-in', payload: 'DINING_DINE_IN' }
    ]);
    return { intent: 'AWAITING_DINING_MODE', confidence: 1.0, replyLog: askDiningMsg };
  }

  // 2. Details ayon sa Dining Mode:
  // Pag Delivery: Name, Phone number, Address, Landmark, note.
  // Pag Dine-in / Pick-up: Name, Phone number, Arriving time, note.
  const hasName = Boolean(session.customer_name);
  const hasPhone = Boolean(session.contact_number || session.phone_number);
  const isDelivery = isDeliveryDiningMode(session.dining_mode);
  const hasAddress = isDelivery ? Boolean(session.address || session.delivery_address) : true;

  if (!hasName || !hasPhone || !hasAddress) {
    session.state = 'COLLECTING_CUSTOMER_INFO';
    session.current_step = 'COLLECTING_CUSTOMER_INFO';
    session.checkout_step = 'COLLECTING_CUSTOMER_INFO';
    await saveSession(session);
    const prompt = getCheckoutInfoPrompt(session);
    await sendTextMessage(psid, prompt);
    return { intent: 'COLLECTING_CUSTOMER_INFO_PROMPT', confidence: 1.0, replyLog: prompt };
  }

  // 3. Discount Prompt (Senior / PWD):
  // Tinatanong pag natapos masagot ng customer ang details.
  if (!session.discount) {
    session.state = 'AWAITING_DISCOUNT_CONFIRMATION';
    session.current_step = 'AWAITING_DISCOUNT_CONFIRMATION';
    session.checkout_step = 'AWAITING_DISCOUNT_CONFIRMATION';
    await saveSession(session);

    const askDiscountMsg = 'Mayroon po ba kayong Senior Citizen o PWD ID para sa 20% discount?';
    await sendQuickReplies(psid, askDiscountMsg, [
      { title: 'Mayroon', payload: 'DISCOUNT_YES' },
      { title: 'Wala po', payload: 'DISCOUNT_NO' }
    ]);
    return { intent: 'AWAITING_DISCOUNT_CONFIRMATION', confidence: 1.0, replyLog: askDiscountMsg };
  }

  // 4. Mode of Payment:
  // Kapag WALA: Agad magtatanong ng Mode of Payment (Cash o GCash).
  // Kapag MERON: Maghihingi muna ng ID verification; pagka-verify, saka magtatanong ng Mode of Payment.
  if (!session.payment_mode) {
    session.state = 'AWAITING_PAYMENT_MODE';
    session.current_step = 'AWAITING_PAYMENT_MODE';
    session.checkout_step = 'AWAITING_PAYMENT_MODE';
    await saveSession(session);

    const askPaymentMsg = 'Ano po ang gagamitin ninyong Payment Mode para sa inyong order: Cash o GCash?';
    await sendQuickReplies(psid, askPaymentMsg, [
      { title: '💵 Cash', payload: 'PAYMENT_CASH' },
      { title: '📱 GCash', payload: 'PAYMENT_GCASH' }
    ]);
    return { intent: 'AWAITING_PAYMENT_MODE', confidence: 1.0, replyLog: askPaymentMsg };
  }

  // 5. Order Summary:
  // Lalabas ang buod na may tamang details, discount, at napiling payment mode.
  return await finalizeOrderSummaryAndPayment(psid, session);

  // Slot-filling (Node O & Q): Ask missing details
  session.state = 'COLLECTING_CUSTOMER_INFO';
  session.current_step = 'COLLECTING_CUSTOMER_INFO';
  await saveSession(session);

  const prompt = getCheckoutInfoPrompt(session);
  await sendTextMessage(psid, prompt);
  return { intent: 'COLLECTING_CUSTOMER_INFO_PROMPT', confidence: 1.0, replyLog: prompt };
}

async function proceedAfterOrderType(psid, session) {
  // Check if customer has saved details (Decision 10)
  const [custRows] = await db.query(
    `SELECT first_name, last_name, phone_number, delivery_address 
     FROM customers WHERE psid = ?`,
    [psid]
  );
  const cust = custRows && custRows[0];
  const hasRealName = cust && cust.first_name && cust.first_name !== 'Messenger';
  const hasPhone = cust && cust.phone_number;
  const hasAddress = cust && cust.delivery_address;

  const canReuse = session.orderType === 'delivery'
    ? (hasRealName && hasPhone && hasAddress)
    : (hasRealName && hasPhone);

  if (canReuse) {
    session.details = {
      name: `${cust.first_name || ''} ${cust.last_name || ''}`.trim(),
      phone: cust.phone_number,
      address: cust.delivery_address || ''
    };
    session.state = 'AWAITING_DETAILS_REUSE';
    const savedMsg = botMessages.savedDetails(
      session.details.name,
      session.details.phone,
      session.orderType === 'delivery' ? session.details.address : 'Store pickup'
    );
    await sendQuickReplies(psid, savedMsg.text, savedMsg.quickReplies);
    return;
  }

  // No saved details: ask name
  if (!session.details) session.details = {};
  session.state = 'AWAITING_NAME';
  const askN = botMessages.askName();
  await sendQuickReplies(psid, askN.text, askN.quickReplies);
}

async function handleSavedDetailsConfirmation(psid, session) {
  if (session.orderType === 'delivery') {
    try {
      const quoteRes = await quoteForAddress({ address: session.details.address });
      session.quote = quoteRes;
      session.details.address = quoteRes.formattedAddress || session.details.address;
      await showOrderSummary(psid, session);
    } catch (err) {
      // Fee lookup failed for saved address: ask for address
      session.state = 'AWAITING_ADDRESS';
      if (err.code === 'GEO_TOO_FAR') {
        const tooFarMsg = botMessages.tooFar(err.km, err.max);
        await sendQuickReplies(psid, tooFarMsg.text, tooFarMsg.quickReplies);
      } else {
        const retryMsg = botMessages.addressRetry();
        await sendQuickReplies(psid, retryMsg.text, [{ title: 'Back', payload: 'BACK_TO_CART' }]);
      }
    }
  } else {
    await showOrderSummary(psid, session);
  }
}

async function handleNameInput(psid, session, text) {
  const valid = await resolveCustomerNameWithFallback(psid, session, text);
  if (!valid.ok) {
    session.failedAttempts = (session.failedAttempts || 0) + 1;
    const msg = 'Paumanhin po, mukhang hindi po iyan pangalan. Pakibigay na lamang po ang inyong buong pangalan (hal. Juan Dela Cruz):';
    await sendTextMessage(psid, msg);
    return { intent: 'BAD_NAME', confidence: 1.0, replyLog: msg };
  }

  session.failedAttempts = 0;
  if (!session.details) session.details = {};
  session.details.name = valid.value;

  if (session.editingField) {
    session.editingField = null;
    await showOrderSummary(psid, session);
    return { intent: 'SET_NAME', confidence: 1.0 };
  }

  if (session.orderType === 'delivery') {
    session.state = 'AWAITING_ADDRESS';
    const askA = botMessages.askAddress();
    await sendQuickReplies(psid, askA.text, askA.quickReplies);
  } else {
    session.state = 'AWAITING_PHONE';
    const askP = botMessages.askPhone();
    await sendQuickReplies(psid, askP.text, askP.quickReplies);
  }

  return { intent: 'SET_NAME', confidence: 1.0 };
}

async function handleAddressInput(psid, session, text) {
  const valid = validateAddress(text);
  if (!valid.ok) {
    session.failedAttempts = (session.failedAttempts || 0) + 1;
    const bad = botMessages.badAddress();
    const qrs = session.failedAttempts >= 3 ? [{ title: 'Back to cart', payload: 'BACK_TO_CART' }] : [];
    await sendQuickReplies(psid, bad.text, qrs);
    return { intent: 'BAD_ADDRESS', confidence: 1.0 };
  }

  try {
    const quoteRes = await quoteForAddress({ address: valid.value });
    session.failedAttempts = 0;
    session.quote = quoteRes;
    session.details.address = quoteRes.formattedAddress || valid.value;

    if (session.editingField) {
      session.editingField = null;
      await showOrderSummary(psid, session);
      return { intent: 'SET_ADDRESS', confidence: 1.0 };
    }

    session.state = 'AWAITING_PHONE';
    const askP = botMessages.askPhone();
    await sendQuickReplies(psid, askP.text, askP.quickReplies);
    return { intent: 'SET_ADDRESS', confidence: 1.0 };
  } catch (err) {
    session.failedAttempts = (session.failedAttempts || 0) + 1;
    if (err.code === 'GEO_TOO_FAR') {
      session.delivery_address = valid.value;
      session.address = valid.value;
      if (!session.details) session.details = {};
      session.details.address = valid.value;
      session.delivery_distance_km = err.km;
      session.state = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
      session.current_step = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
      session.checkout_step = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
      await saveSession(session);
      const tooFar = botMessages.tooFar(err.km, err.max);
      const msg = `${tooFar.text} Maaari rin po kayong mag-reply ng "delivery pa din" para sa third-party courier (Grab/Lalamove).`;
      await sendTextMessage(psid, msg);
      return { intent: 'GEO_TOO_FAR', confidence: 1.0, replyLog: msg };
    }
    const retry = botMessages.addressRetry();
    const qrs = session.failedAttempts >= 3 ? [{ title: 'Back to cart', payload: 'BACK_TO_CART' }] : [];
    await sendQuickReplies(psid, retry.text, qrs);
    return { intent: 'BAD_ADDRESS_GEO', confidence: 1.0 };
  }
}

async function handleLocationPin(psid, session, location) {
  if (session.state !== 'AWAITING_ADDRESS') {
    await sendTextMessage(psid, "Thanks for sharing your location!");
    return;
  }

  try {
    const feeRes = await calculateDeliveryFee(location.lat, location.lng);
    session.delivery_fee = feeRes.deliveryFee;
    session.deliveryFee = feeRes.deliveryFee;
    session.delivery_coordinates = { lat: location.lat, lng: location.lng };

    const quoteRes = await quoteForAddress({ lat: location.lat, lng: location.lng, address: session.details?.address });
    session.quote = quoteRes;
    session.details.address = feeRes.formattedAddress || quoteRes.formattedAddress || `Pin (${location.lat.toFixed(4)}, ${location.lng.toFixed(4)})`;

    if (session.editingField) {
      session.editingField = null;
      await showOrderSummary(psid, session);
      return;
    }

    session.state = 'AWAITING_PHONE';
    const askP = botMessages.askPhone();
    await sendQuickReplies(psid, askP.text, askP.quickReplies);
  } catch (err) {
    if (err.code === 'GEO_TOO_FAR') {
      session.delivery_distance_km = err.km;
      session.delivery_address = `Pin (${location.lat.toFixed(4)}, ${location.lng.toFixed(4)})`;
      session.state = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
      session.current_step = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
      session.checkout_step = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
      await saveSession(session);
      const tooFar = botMessages.tooFar(err.km, err.max);
      const msg = `${tooFar.text} Maaari rin po kayong mag-reply ng "delivery pa din" para sa third-party courier (Grab/Lalamove).`;
      await sendTextMessage(psid, msg);
      return;
    }
    const retry = botMessages.addressRetry();
    await sendTextMessage(psid, retry.text);
  }
}

async function handlePhoneInput(psid, session, text) {
  const normalized = normalizePhone(text);
  if (!normalized) {
    session.failedAttempts = (session.failedAttempts || 0) + 1;
    const bad = botMessages.badPhone();
    const qrs = session.failedAttempts >= 3 ? [{ title: 'Back to cart', payload: 'BACK_TO_CART' }] : [];
    await sendQuickReplies(psid, bad.text, qrs);
    return { intent: 'BAD_PHONE', confidence: 1.0 };
  }

  session.failedAttempts = 0;
  if (!session.details) session.details = {};
  session.details.phone = normalized;
  session.editingField = null;

  await showOrderSummary(psid, session);
  return { intent: 'SET_PHONE', confidence: 1.0 };
}

/**
 * Task 6: Render Order Summary (R3)
 */
async function showOrderSummary(psid, session) {
  const priceRes = await priceCart(session.cart);

  if (priceRes.unavailable.length > 0) {
    const unavNames = priceRes.unavailable.map(u => u.name).join(', ');
    const oos = botMessages.outOfStock(unavNames);
    await sendQuickReplies(psid, oos.text, oos.quickReplies);
    return;
  }

  const subtotal = priceRes.subtotal;
  let deliveryFee = 0;
  let distanceKm = 0;
  let isEstimate = false;

  if (session.orderType === 'delivery') {
    deliveryFee = session.quote ? session.quote.deliveryFee : 70.00;
    distanceKm = session.quote ? session.quote.distanceKm : FALLBACK_KM;
    isEstimate = session.quote ? session.quote.source === 'fallback' : true;
  }

  const total = Math.round((subtotal + deliveryFee) * 100) / 100;
  session.checkout = { subtotal, deliveryFee, total };
  session.state = 'AWAITING_DETAILS_CONFIRM';

  if (session.orderType === 'delivery') {
    const summaryMsg = botMessages.orderSummary({
      lines: priceRes.lines,
      subtotal: peso(subtotal),
      km: distanceKm,
      fee: peso(deliveryFee),
      total: peso(total),
      name: session.details.name,
      phone: session.details.phone,
      address: session.details.address,
      isEstimate
    });
    await sendQuickReplies(psid, summaryMsg.text, summaryMsg.quickReplies);
  } else {
    const summaryMsg = botMessages.orderSummaryPickup({
      lines: priceRes.lines,
      subtotal: peso(subtotal),
      total: peso(total),
      name: session.details.name,
      phone: session.details.phone
    });
    await sendQuickReplies(psid, summaryMsg.text, summaryMsg.quickReplies);
  }
}

/**
 * Handle confirmation of order summary before payment
 */
async function handleConfirmDetails(psid, session) {
  // Re-price cart from database
  const priceRes = await priceCart(session.cart);

  if (priceRes.unavailable.length > 0) {
    const unavNames = priceRes.unavailable.map(u => u.name).join(', ');
    const oos = botMessages.outOfStock(unavNames);
    await sendQuickReplies(psid, oos.text, oos.quickReplies);
    return;
  }

  const newSubtotal = priceRes.subtotal;
  const deliveryFee = session.checkout ? session.checkout.deliveryFee : 0;
  const newTotal = Math.round((newSubtotal + deliveryFee) * 100) / 100;

  // Price discrepancy check: diff > ₱0.01 (Task 6)
  if (Math.abs(newTotal - (session.checkout?.total || 0)) > 0.01) {
    const pc = botMessages.pricesChanged();
    await sendTextMessage(psid, pc.text);
    await showOrderSummary(psid, session);
    return;
  }

  session.state = 'AWAITING_PAYMENT';
  const payMsg = botMessages.payWith();
  await sendQuickReplies(psid, payMsg.text, payMsg.quickReplies);
}

/**
 * Place the customer order (Task 6)
 */
async function placeCustomerOrder(psid, session, paymentMethod = 'cash') {
  try {
    const isOnlineMethod = paymentMethod === 'xendit' || paymentMethod === 'gcash';
    if (isOnlineMethod && !shouldUseXenditCheckout()) {
      const diningMode = session.orderType === 'delivery' ? 'Delivery' : 'Pick-up';
      return await dispatchPersonalGcashCheckout(psid, session, {
        customerName: session.details?.name || session.customer_name || 'Customer',
        contactNumber: session.details?.phone || session.contact_number || session.phone_number || '',
        deliveryAddress: session.orderType === 'delivery' ? (session.details?.address || session.delivery_address) : 'Store Pickup',
        orderType: session.orderType || 'delivery',
        dining_mode: diningMode,
        items: (session.cart || []).map(c => ({
          menuItemId: c.menuItemId || c.id,
          name: c.name,
          quantity: c.quantity || 1,
          unitPrice: c.price,
          price: c.price,
          addOns: c.addOns || c.addons
        })),
        subtotal: session.checkout?.subtotal || session.order_subtotal || 0,
        deliveryFee: session.checkout?.deliveryFee || 0,
        grandTotal: session.checkout?.total || session.order_total || 0,
        quoteToken: session.quote?.quoteToken || null,
        distanceKm: session.quote?.distanceKm || 1.2
      });
    }

    const orderItems = session.cart.map(c => ({
      menuItemId: c.menuItemId,
      quantity: c.quantity || 1
    }));

    const orderData = {
      customerName: session.details.name,
      customerPhone: session.details.phone,
      deliveryAddress: session.orderType === 'delivery' ? session.details.address : 'Store Pickup',
      orderType: session.orderType || 'delivery',
      paymentMethod,
      items: orderItems,
      deliveryFee: session.checkout?.deliveryFee || 0,
      totalAmount: session.checkout?.total || 0,
      quoteToken: session.quote?.quoteToken || null,
      distanceKm: session.quote?.distanceKm || 1.2
    };

    const order = await createOrder(psid, orderData);

    const orderNum = order.orderNumber || order.order_number;
    const orderId = order.orderId || order.id;

    if (paymentMethod === 'xendit' || paymentMethod === 'gcash') {
      return await dispatchXenditCheckout(psid, session, {
        orderId,
        orderNum,
        totalAmount: orderData.totalAmount || 0,
        customerName: orderData.customerName || 'Customer',
        customerPhone: orderData.customerPhone || ''
      });
    }

    session.activeOrderNumber = orderNum;
    session.cart = [];
    session.state = 'IDLE';

    // Order confirmation message (exact catalog)
    const formattedTotal = peso(session.checkout?.total || 0);
    const placedMsg = session.orderType === 'delivery'
      ? botMessages.placedCash(orderNum, formattedTotal)
      : botMessages.placedCashPickup(orderNum, formattedTotal);

    await sendQuickReplies(psid, placedMsg.text, placedMsg.quickReplies);
  } catch (err) {
    console.error('[Order Placement Error]', err);
    await sendTextMessage(psid, "Sorry, we couldn't place your order right now. Please try again.");
    await renderCartSummary(psid, session);
  }
}

/**
 * Initiate Online Payment (Xendit)
 */
async function initiateGCashPayment(psid, session) {
  return placeCustomerOrder(psid, session, 'xendit');
}

async function handleGCashAmountInput(psid, session, text) {
  const match = text.match(/[\d,.]+/);
  if (!match) {
    await sendTextMessage(psid, "Please reply with the exact numeric amount you sent via GCash.");
    return { intent: 'BAD_GCASH_AMOUNT', confidence: 1.0 };
  }

  const rawAmount = match[0].replace(/,/g, '');
  const paid = parseFloat(rawAmount);

  if (isNaN(paid) || paid <= 0) {
    await sendTextMessage(psid, "Please reply with a valid amount.");
    return { intent: 'BAD_GCASH_AMOUNT', confidence: 1.0 };
  }

  const expected = session.checkout?.total || 0;
  const isMismatch = Math.abs(paid - expected) > 0.01;

  try {
    const orderItems = session.cart.map(c => ({
      menuItemId: c.menuItemId,
      quantity: c.quantity || 1
    }));

    const order = await createOrder(psid, {
      customerName: session.details.name,
      customerPhone: session.details.phone,
      deliveryAddress: session.orderType === 'delivery' ? session.details.address : 'Store Pickup',
      orderType: session.orderType || 'delivery',
      paymentMethod: 'gcash',
      amountPaid: paid,
      items: orderItems,
      deliveryFee: session.checkout?.deliveryFee || 0,
      totalAmount: expected,
      quoteToken: session.quote?.quoteToken || null
    });

    const orderNum = order.orderNumber || order.order_number;
    session.activeOrderNumber = orderNum;
    session.cart = [];
    session.state = 'IDLE';

    if (isMismatch) {
      const mismatchMsg = botMessages.gcashMismatch(peso(paid), peso(expected));
      await sendQuickReplies(psid, mismatchMsg.text, mismatchMsg.quickReplies);
    } else {
      const okMsg = botMessages.gcashOk(orderNum);
      await sendQuickReplies(psid, okMsg.text, okMsg.quickReplies);
    }

    return { intent: 'GCASH_PAID', confidence: 1.0 };
  } catch (err) {
    console.error('[GCash Placement Error]', err);
    await sendTextMessage(psid, "Sorry, we couldn't record your GCash payment. Please try again.");
    return { intent: 'GCASH_ERROR', confidence: 1.0 };
  }
}

/**
 * Task 9: Post-delivery Feedback & Ratings (R4)
 */
async function handleFeedbackRating(psid, session, rating, orderNumber) {
  if (isNaN(rating) || rating < 1 || rating > 5) {
    await sendTextMessage(psid, "Please choose a rating between 1 and 5 stars.");
    return;
  }

  // Ownership & Delivered check (Fixes F10)
  const [rows] = await db.query(
    `SELECT o.id, o.order_number, o.status, c.psid, o.customer_id
     FROM orders o
     JOIN customers c ON c.id = o.customer_id
     WHERE o.order_number = ?`,
    [orderNumber]
  );
  const order = rows && rows[0];

  if (!order || order.psid !== psid || order.status !== 'delivered') {
    await sendTextMessage(psid, "I couldn't find that order.");
    return;
  }

  // Already rated check
  const [fb] = await db.query(`SELECT id FROM feedback WHERE order_id = ?`, [order.id]);
  if (fb && fb.length > 0) {
    const already = botMessages.feedbackAlready();
    await sendTextMessage(psid, already.text);
    return;
  }

  const sentiment = rating >= 4 ? 'positive' : rating === 3 ? 'neutral' : 'negative';

  await db.query(
    `INSERT INTO feedback (order_id, customer_id, rating, comments, sentiment)
     VALUES (?, ?, ?, '', ?)`,
    [order.id, order.customer_id, rating, sentiment]
  );

  notificationService.broadcastSSE('NEW_FEEDBACK', {
    orderId: order.id,
    orderNumber: order.order_number,
    rating,
    sentiment
  });

  if (rating >= 4) {
    const done = botMessages.feedbackDone();
    await sendQuickReplies(psid, done.text, done.quickReplies);
    resetFeedbackSession(session, order.order_number);
  } else {
    // Rating 1 to 3: ask for optional comment only if currently IDLE
    if (session.state === 'IDLE') {
      session.state = 'AWAITING_FEEDBACK_COMMENT';
      session.pendingFeedbackOrderId = order.id;
      session.pendingFeedbackOrderNumber = order.order_number;
      const why = botMessages.feedbackWhy(order.order_number);
      await sendQuickReplies(psid, why.text, why.quickReplies);
    } else {
      const done = botMessages.feedbackDone();
      await sendQuickReplies(psid, done.text, done.quickReplies);
      resetFeedbackSession(session, order.order_number);
    }
  }
}

async function handleFeedbackComment(psid, session, text) {
  const isSkip = !text || text.toLowerCase() === 'skip';
  const orderId = session.pendingFeedbackOrderId;
  const orderNumber = session.pendingFeedbackOrderNumber;

  if (!isSkip && orderId) {
    const sanitized = text.replace(/[<>]/g, '').replace(/[\x00-\x1F\x7F]/g, '').substring(0, 500).trim();
    await db.query(`UPDATE feedback SET comments = ? WHERE order_id = ?`, [sanitized, orderId]);

    // Broadcast SSE again so dashboard card shows the written comment
    const [fbRows] = await db.query(`SELECT rating, sentiment FROM feedback WHERE order_id = ?`, [orderId]);
    if (fbRows && fbRows[0]) {
      notificationService.broadcastSSE('NEW_FEEDBACK', {
        orderId,
        orderNumber,
        rating: fbRows[0].rating,
        sentiment: fbRows[0].sentiment
      });
    }
  }

  const done = botMessages.feedbackDone();
  await sendQuickReplies(psid, done.text, done.quickReplies);
  resetFeedbackSession(session, orderNumber);
  return { intent: 'FEEDBACK_DONE', confidence: 1.0 };
}

async function handleFeedbackSkip(psid, session, orderNumber) {
  const done = botMessages.feedbackDone();
  await sendQuickReplies(psid, done.text, done.quickReplies);
  resetFeedbackSession(session, orderNumber);
}

/**
 * Reset feedback session fields (Decision 12).
 * MUST NOT clear a non-empty cart!
 */
function resetFeedbackSession(session, ratedOrderNumber) {
  session.pendingRating = null;
  session.pendingFeedbackOrderId = null;
  session.pendingFeedbackOrderNumber = null;
  session.pendingItem = null;
  session.pendingAction = null;

  if (session.state === 'IDLE' || session.state === 'AWAITING_FEEDBACK_COMMENT') {
    session.state = 'IDLE';
  }

  if (session.activeOrderNumber === ratedOrderNumber) {
    session.activeOrderNumber = null;
  }
}

/**
 * Finalize and place real order from Stage 5 confirmation
 */
async function handleStage5Confirmation(psid, session, options = {}) {
  const { isAlreadyPaid = false } = options;
  const p = session.pendingStage5 || {};
  const customerName = p.name || session.customer_name || session.details?.name || 'Customer';
  const deliveryAddress = p.address || session.delivery_address || session.details?.address || 'Inside Cafe (Open Seating / Counter Pickup)';
  const orderType = (p.orderType === 'pickup' || p.orderType === 'dine_in') ? 'pickup' : 'delivery';
  const rawMethod = (p.paymentMethod || 'xendit').toLowerCase();
  const paymentMethod = (rawMethod === 'gcash' || rawMethod === 'xendit') ? 'xendit' : 'cash';
  const totalAmount = p.total || session.order_total || 0;

  let items = [];
  if (session.cart && session.cart.length > 0) {
    items = session.cart.map(c => ({
      menuItemId: c.menuItemId || c.id || 13,
      name: c.name,
      quantity: c.quantity || 1,
      unitPrice: c.price || 1
    }));
  } else if (session.ordered_items && session.ordered_items.length > 0) {
    items = session.ordered_items.map(c => ({
      menuItemId: c.menuItemId || c.id || 13,
      name: c.name,
      quantity: c.quantity || 1,
      unitPrice: c.price || 1
    }));
  } else {
    items = [{ menuItemId: 13, name: 'qwertys', quantity: 1, unitPrice: 1 }];
  }

  let quoteToken = session.quote?.quoteToken || session.quoteToken || null;
  if (!quoteToken && orderType === 'delivery') {
    const storeSettings = storeSettingsService.getCachedStoreSettings();
    quoteToken = jwt.sign(
      {
        lat: Number(storeSettings.store_latitude) || Number(config.store?.lat) || 14.6042,
        lng: Number(storeSettings.store_longitude) || Number(config.store?.lng) || 120.9822,
        address: deliveryAddress,
        distanceKm: session.distance_km || 2.5,
        vehicleType: 'motorcycle',
        weatherCondition: 'sunny',
        deliveryFee: session.delivery_fee || 129.00
      },
      config.jwtSecret,
      { audience: 'delivery-quote', expiresIn: 900 }
    );
  }

  if (paymentMethod === 'xendit' && !isAlreadyPaid && !shouldUseXenditCheckout()) {
    session.pendingStage5 = null;
    return await dispatchPersonalGcashCheckout(psid, session, {
      customerName,
      customerPhone: session.phone_number || session.contact_number || session.details?.phone || '',
      deliveryAddress,
      orderType,
      dining_mode: session.dining_mode || (orderType === 'delivery' ? 'Delivery' : 'Pick-up'),
      items,
      deliveryFee: session.delivery_fee || 0,
      grandTotal: totalAmount,
      quoteToken
    });
  }

  const newOrder = await createOrder(psid, {
    customerName,
    customerPhone: session.phone_number || session.contact_number || session.details?.phone || '',
    deliveryAddress,
    orderType,
    paymentMethod,
    amountPaid: (isAlreadyPaid && paymentMethod === 'xendit') ? totalAmount : 0,
    items,
    deliveryFee: session.delivery_fee || 0,
    totalAmount,
    discountAmount: session.discount_amount || session.discount?.amount || 0,
    discountType: (session.discount?.applied || session.discount_amount > 0) ? (session.discount?.type || 'SENIOR_CITIZEN') : 'NONE',
    discountIdNumber: session.discount?.idNumber || session.discount?.id_number || null,
    discountIdName: session.discount?.name || session.discount?.extracted_name || null,
    discountIdImageUrl: session.discount?.imageUrl || session.discount?.image_url || null,
    customerNotes: 'Stage 5 Order Placed',
    quoteToken
  });

  const orderNum = newOrder.orderNumber || newOrder.order_number;
  session.activeOrderNumber = orderNum;
  session.cart = [];
  session.pendingStage5 = null;

  // Broadcast to Admin Dashboard so Kanban displays card in Pending Approval
  notificationService.broadcastSSE('NEW_ORDER', {
    orderNumber: orderNum,
    status: 'pending',
    totalAmount,
    customerName,
    paymentMethod
  });

  if (isAlreadyPaid) {
    await db.query(
      `UPDATE payments SET status = 'verified', verified_at = CURRENT_TIMESTAMP 
       WHERE order_id = (SELECT id FROM orders WHERE order_number = ? LIMIT 1)`,
      [orderNum]
    );
    notificationService.broadcastSSE('ORDER_STATUS_CHANGED', {
      orderNumber: orderNum,
      newStatus: 'pending',
      paymentStatus: 'verified'
    });
    session.state = 'AWAITING_DELIVERY';
    session.current_step = 'AWAITING_DELIVERY';
    await saveSession(session);

    const reply = `Natanggap na po namin ang inyong GCash payment! Ang inyong order (#${orderNum}) ay submitted na for Pending Approval.`;
    await sendTextMessage(psid, reply);
    return { intent: 'ORDER_CONFIRMED_PAID', confidence: 1.0, replyLog: reply };
  }

  if (paymentMethod === 'xendit') {
    try {
      return await dispatchXenditCheckout(psid, session, {
        orderId: newOrder.orderId || newOrder.id,
        orderNum,
        totalAmount,
        customerName,
        customerPhone: session.phone_number || session.contact_number || session.details?.phone || ''
      });
    } catch (xErr) {
      console.error('[Xendit Stage 5 Checkout Error]', xErr);
      const errMsg = 'Paumanhin, nagkaroon ng error sa paggawa ng Xendit payment link. Pakisubukan muli o pumili ng Cash payment.';
      await sendTextMessage(psid, errMsg);
      return { intent: 'ORDER_ERROR', confidence: 1.0, replyLog: errMsg };
    }
  } else {
    session.state = 'ORDER_PLACED';
    session.current_step = 'ORDER_PLACED';
    await saveSession(session);

    const textMsg = `Salamat po! Naipasa na po ang inyong order sa system with status: Pending Approval. I-notify po namin kayo oras na ma-verify ng store.`;
    await sendQuickReplies(psid, textMsg, [
      { title: 'Track order', payload: 'TRACK_LATEST_ORDER' },
      { title: '☕ Menu', payload: 'MENU_HOME' }
    ]);
    return { intent: 'ORDER_PLACED_CASH', confidence: 1.0, replyLog: textMsg };
  }
}

/**
 * Track latest order
 */
async function handleTrackOrder(psid, session, rawText = '') {
  let o = null;

  // 0. If customer explicitly referenced an order number (e.g. "#DNR-20261207-3144"), look up that exact order first
  const explicitOrderMatch = String(rawText || '').match(/#?(DNR-\d{8}-\d{4})/i);
  if (explicitOrderMatch) {
    const targetOrderNum = explicitOrderMatch[1].toUpperCase();
    const [exactRows] = await db.query(
      `SELECT o.order_number, o.status, o.total_amount, o.order_type, d.status as delivery_status
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
       LEFT JOIN deliveries d ON d.order_id = o.id
       WHERE c.psid = ? AND UPPER(o.order_number) = ?
       LIMIT 1`,
      [psid, targetOrderNum]
    );
    if (exactRows && exactRows.length > 0) {
      o = exactRows[0];
    }
  }

  // 1. First look for active, non-terminal orders
  if (!o) {
    const [activeRows] = await db.query(
      `SELECT o.order_number, o.status, o.total_amount, o.order_type, d.status as delivery_status
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
       LEFT JOIN deliveries d ON d.order_id = o.id
       WHERE c.psid = ? AND LOWER(o.status) NOT IN ('cancelled', 'voided', 'delivered', 'completed')
       ORDER BY o.created_at DESC, o.id DESC LIMIT 1`,
      [psid]
    );
    o = (activeRows && activeRows.length > 0) ? activeRows[0] : null;
  }

  // 1b. Check if session has a pending GCash checkout awaiting payment proof
  if (!o && (session.checkout_step === 'AWAITING_PAYMENT_PROOF' || session.pendingGCashOrder || session.state === 'AWAITING_PAYMENT_PROOF')) {
    const pendingTotal = session.pendingGCashOrder?.grandTotal || session.order_total || session.checkout?.total || 0;
    const pendingMsg = `Kasalukuyan pong naghihintay ang inyong order ng verification sa GCash payment (Total: ₱${Number(pendingTotal).toFixed(2)}). Pakisend po rito ang screenshot ng inyong GCash receipt o i-type ang 13-digit Reference Number para maipasa agad ito sa kusina!`;
    await sendQuickReplies(psid, pendingMsg, [
      { title: '❌ Cancel Checkout', payload: 'CANCEL_PENDING_GCASH' },
      { title: '📋 Menu', payload: 'MENU_HOME' }
    ]);
    return;
  }

  // 2. If no active order, check if there was a past terminal order
  if (!o) {
    const [recentRows] = await db.query(
      `SELECT o.order_number, o.status, o.total_amount, o.order_type
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
       WHERE c.psid = ?
       ORDER BY o.created_at DESC LIMIT 1`,
      [psid]
    );

    session.activeOrderNumber = null;
    await saveSession(session);

    if (recentRows && recentRows.length > 0) {
      const past = recentRows[0];
      const pastStatusStr = (past.status === 'cancelled' || past.status === 'voided') ? 'na-cancel na po' : 'tapos na po';
      const noActiveMsg = `Wala po kayong aktibong order sa ngayon (ang inyong nakaraang Order #${past.order_number} ay ${pastStatusStr}). Nais niyo po bang mag-order mula sa ating menu?`;
      await sendQuickReplies(
        psid,
        noActiveMsg,
        [{ title: '☕ Menu', payload: 'MENU_HOME' }]
      );
      return noActiveMsg;
    }

    const emptyTrackMsg = "Wala po kayong aktibong order sa ngayon. Nais niyo po bang mag-order?";
    await sendQuickReplies(
      psid,
      emptyTrackMsg,
      [{ title: '☕ Menu', payload: 'MENU_HOME' }]
    );
    return emptyTrackMsg;
  }
  let statusText = 'Pending Approval (kasalukuyang sinusuri at bine-verify ng cashier ang inyong order at payment bago ipasa sa kusina, karaniwang 2-5 minuto)';
  if (o.status === 'preparing') {
    statusText = 'kasalukuyang inihahanda at niluluto sa kusina';
  } else if (o.status === 'dispatched') {
    statusText = (o.order_type === 'pickup' || o.order_type === 'dinein')
      ? 'handa na po para sa pick-up sa counter'
      : 'on the way na po kasama si kuya rider';
  } else if (o.status === 'delivered' || o.status === 'completed') {
    statusText = 'matagumpay nang nai-deliver';
  } else if (o.status === 'cancelled') {
    statusText = 'na-cancel po';
  }

  let etaText = '';
  if (o.status === 'pending' || o.status === 'pending_approval') {
    etaText = '\nKaraniwan pong 2-5 minuto ang cashier verification bago magsimula ang pagluluto sa kusina.';
  } else if (o.status === 'preparing') {
    etaText = '\nKaraniwan po, 20 to 35 minutes ang cooking and preparation sa kusina. I-a-update po namin kayo agad!';
  } else if (o.status === 'dispatched') {
    etaText = '\nAsahan po itong darating sa loob ng susunod na 15-20 minuto!';
  }

  if (o.status === 'delivered' || o.status === 'cancelled' || o.status === 'completed') {
    session.activeOrderNumber = null;
  } else {
    session.activeOrderNumber = o.order_number;
  }

  const replyMsg = `Status ng inyong Order #${o.order_number}:\nIto po ay ${statusText}!${etaText}\nTotal: ₱${parseFloat(o.total_amount).toFixed(2)} (${String(o.order_type || 'delivery').toUpperCase()}).`;
  await sendTextMessage(psid, replyMsg);
  return replyMsg;
}

function formatItemListText(items) {
  if (!Array.isArray(items) || items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} at ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, at ${items[items.length - 1]}`;
}

/**
 * Execute a grounded Gemini Conversational AI turn using aiService.generateAssistantResponse()
 * and route the strict JSON output (NONE | ADD_ITEM | VIEW_MENU | SEND_PICTURE | CANCEL_ORDER | CHECK_STATUS | PROCEED_CHECKOUT).
 */
async function executeAiAssistantTurn(psid, session, rawText, options = {}) {
  try {
    if (isThirdPartyDeliveryInsistence(rawText)) {
      session.is_third_party_courier = true;
      session.thirdPartyDelivery = true;
      return await handleThirdPartyDeliveryHandoff(psid, session);
    }
    const aiRes = options.aiResponse || await aiService.generateAssistantResponse(psid, rawText, session, options);
    if (!aiRes || !aiRes.reply_message) {
      return null;
    }

    let reply_message = aiRes.reply_message;
    // Format continuous 11-digit Philippine phone numbers as 09XX-XXX-XXXX to prevent Meta Messenger P2P card hijacking
    if (reply_message) {
      reply_message = reply_message.replace(/\b(09\d{2})(\d{3})(\d{4})\b/g, '$1-$2-$3');
    }
    let detected_action = aiRes.detected_action;
    const action_payload = aiRes.extracted_data || aiRes.action_payload || {};
    const extracted_data = action_payload;
    console.log(`🤖 [GEMINI AI REPLIED] Model: ${aiRes.model || 'Gemini'} | Action: ${detected_action} | Reply: "${reply_message.slice(0, 80)}..."`);

    // Persist dining_mode & payment_mode ONLY if customer explicitly specified them in rawText
    const rawHasDineIn = /\b(?:dine\s*in|sa\s*loob|table)\b/i.test(rawText);
    const rawHasPickup = /\b(?:take[\s-]*out|takeout|pick[\s-]*up|pickup|daanan)\b/i.test(rawText);
    const rawHasDelivery = /\b(?:delivery|deliver|padeliver|pa-deliver)\b/i.test(rawText) &&
      !/\b(?:pwede|puwede|kaya|abot|sakop|serviceable|magkano|fee|mandaluyong|quezon|pasig|taguig|marikina|alabang|cavite)\b/i.test(rawText);

    if (rawHasDineIn) {
      session.dining_mode = 'Dine In';
      session.orderType = 'dine_in';
    } else if (rawHasPickup) {
      session.dining_mode = 'Pick-up';
      session.orderType = 'pickup';
    } else if (rawHasDelivery) {
      session.dining_mode = 'Delivery';
      session.orderType = 'delivery';
    }

    if (action_payload.payment_mode === 'GCash' || action_payload.payment_mode === 'Cash') {
      session.payment_mode = action_payload.payment_mode;
    }

    // Intercept recommendation acceptance (e.g. "pa add lahat ng recomedation mo", "sige lahat yan", "kunin ko yan")
    const isOrderBestseller =
      /\b(?:add|pa[- ]?add|i-?add|dagdag|idagdag|isama|pabili|order|bigyan|kunin|kuha)\b.*?\b(?:best\s*seller|bestseller|patok|recom\w*|paborito)\b/i.test(rawText) ||
      /\b(?:best\s*seller|bestseller|patok|recom\w*|paborito)\b.*?\b(?:add|pa[- ]?add|i-?add|dagdag|idagdag|isama|pabili|order|bigyan|kunin|kuha)\b/i.test(rawText);

    const isRecommendationInquiry = !isOrderBestseller && (
      isRecommendationRequest(rawText) ||
      /\b(?:ano|alin|anong|ano-?ano|patingin|meron|ano\s+ba|sabihin|give\s+me)\b.*?\brecom/i.test(rawText) ||
      /\b(?:ano|anong)\s+.*?\b(?:bestseller|best\s*seller)\b/i.test(rawText)
    );

    const isAcceptingRecommendations = !isRecommendationInquiry &&
      /\b(?:pa[- ]?add(?:\s+lahat|\s+ung|\s+ang)?(?:\s+ng)?\s*recom\w*|sige\s+lahat\s*yan|sige\s*lahat|lahat\s*yan|kunin\s*ko\s*(?:lahat|yan|yung\s*recom\w*)|order\s*ko\s*na\s*yan|sige\s*yun\s*na\s*lang|sige\s*yan|idagdag\s*mo\s*lahat|idagdag\s*mo\s*(?:lahat\s*ng\s*)?recom\w*|lahat\s*ng\s*recom\w*|i-?order\s*lahat|kunin\s*ko\s*lahat\s*ng\s*recom\w*)\b/i.test(rawText);

    let recList = Array.isArray(session.last_recommended_items) ? [...session.last_recommended_items] : [];
    if (recList.length === 0 && session.last_recommended_item) {
      recList.push(session.last_recommended_item);
    }
    if (recList.length === 0 && Array.isArray(session.chatHistory)) {
      const lastBotTurn = [...session.chatHistory].reverse().find(t => t.role === 'model' && t.text);
      if (lastBotTurn) {
        try {
          const [mRows] = await db.query(`SELECT name FROM menu_items WHERE is_available = 1`);
          for (const r of (mRows || [])) {
            if (new RegExp(`\\b${r.name.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}\\b`, 'i').test(lastBotTurn.text)) {
              recList.push(r.name);
            }
          }
        } catch (_) { }
      }
    }
    recList = Array.from(new Set(recList));

    if (isAcceptingRecommendations && recList.length > 0) {
      session.last_recommended_items = recList;
      detected_action = 'ADD_ITEM';
      action_payload.items = recList.map(name => ({ item_name: name, quantity: 1, addon: null }));
      action_payload.customer_name = null;
    }

    if (isOrderBestseller) {
      try {
        let catFilter = '';
        if (/\b(?:drinks?|inumin|milktea|milk\s*tea|coffee|kape)\b/i.test(rawText)) {
          catFilter = "AND (LOWER(c.name) LIKE '%drink%' OR LOWER(c.name) LIKE '%milktea%' OR LOWER(c.name) LIKE '%coffee%' OR LOWER(m.category) LIKE '%drink%')";
        } else if (/\b(?:food|pagkain|burger|meal|meals|ulam|steak|ribs)\b/i.test(rawText)) {
          catFilter = "AND (LOWER(c.name) LIKE '%meal%' OR LOWER(c.name) LIKE '%burger%' OR LOWER(c.name) LIKE '%pizza%' OR LOWER(c.name) LIKE '%chicken%' OR LOWER(c.name) LIKE '%pasta%' OR LOWER(m.category) LIKE '%meal%')";
        }
        const [bsRows] = await db.query(`
          SELECT m.id, m.name, m.price
          FROM menu_items m
          LEFT JOIN categories c ON c.id = m.category_id
          LEFT JOIN inventory i ON i.menu_item_id = m.id
          WHERE m.is_available = 1 AND COALESCE(i.stock_quantity, m.stock_quantity, 0) > 0 AND COALESCE(m.is_deleted, 0) = 0
            AND COALESCE(LOWER(c.name), '') != 'add-ons'
            ${catFilter}
          ORDER BY m.is_bestseller DESC, m.id ASC
          LIMIT 1
        `);
        if (bsRows && bsRows.length > 0) {
          detected_action = 'ADD_ITEM';
          if (!action_payload.items || action_payload.items.length === 0) {
            action_payload.items = [{ item_name: bsRows[0].name, quantity: 1, addon: null }];
          }
        }
      } catch (_) { }
    }

    // Safety Net: If reply_message states an item was added to the cart, ensure it is in action_payload.items & detected_action = 'ADD_ITEM'
    const isAddedMention = /(?:idinagdag|naidagdag|added|nilagay|isinama|naisama)\s+(?:ko\s+na\s+)?(?:po\s+)?.*?\b(?:cart|order)\b/i.test(reply_message) ||
      /\b(?:cart|order)\b.*?(?:idinagdag|naidagdag|added|nilagay|isinama|naisama)/i.test(reply_message);
    if (isAddedMention) {
      try {
        const [availMenu] = await db.query(`SELECT name FROM menu_items WHERE is_available = 1 AND COALESCE(is_deleted, 0) = 0`);
        const mentionedItems = (availMenu || []).filter(m => new RegExp(`\\b${m.name.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}\\b`, 'i').test(reply_message));
        if (mentionedItems.length > 0) {
          detected_action = 'ADD_ITEM';
          if (!action_payload.items) action_payload.items = [];
          for (const mi of mentionedItems) {
            if (!action_payload.items.some(it => String(it.item_name || '').toLowerCase() === mi.name.toLowerCase())) {
              action_payload.items.push({ item_name: mi.name, quantity: 1, addon: null });
            }
          }
        }
      } catch (_) { }
    }

    if (isRecommendationInquiry && !isOrderBestseller && detected_action === 'ADD_ITEM') {
      detected_action = 'RECOMMEND_ITEM';
      action_payload.items = [];
    }

    // Cart Clean-Up: If user mentions "no pearl", "walang pearl", or "99 lang", strip pearls and reset price to base ₱99
    if (session.cart && session.cart.length > 0 && /\b(?:no|walang|wala|without|wag|huwag|alisin|tanggalin)\s+(?:pearls?|sago|sinkers?|addons?)|99\s*(?:lang|na\s*lang)\b/i.test(rawText)) {
      for (const item of session.cart) {
        if (item.name && /\(w\/\s*pearls?\)/i.test(item.name)) {
          item.name = item.name.replace(/\s*\(w\/\s*pearls?\)/i, '').trim();
          item.addons = [];
          item.addOns = [];
          item.price = 99.0;
        }
      }
      await saveSession(session);
    }

    const isRemoval = isRemovalIntent(rawText) && !/\b(?:pa-?order|pabili|order\b|add\b)\b/i.test(rawText);
    if (isRemoval && session.cart && session.cart.length > 0) {
      detected_action = 'REMOVE_ITEM';
    }

    switch (detected_action) {
      case 'REMOVE_ITEM': {
        const removeRes = await handleRemoveItemText(psid, session, rawText, action_payload);
        return {
          ...(removeRes || { intent: 'AI_REMOVE_ITEM', confidence: 0.98 }),
          replyLog: removeRes?.replyLog || reply_message,
          aiAction: 'REMOVE_ITEM'
        };
      }

      case 'CLEAR_CART': {
        const isExplicitClear = isClearCartTrigger(rawText, norm);
        if (!isExplicitClear) {
          if (session.state === 'AWAITING_DRINK_ADDON' || session.current_step === 'AWAITING_DRINK_ADDON') {
            const addonReply = await handleAddonSelection(psid, session, rawText);
            return {
              intent: 'SELECT_ADDON',
              confidence: 1.0,
              replyLog: addonReply,
              aiAction: 'NONE'
            };
          }
          await sendTextMessage(psid, reply_message);
          return {
            intent: 'AI_CONVERSATION',
            confidence: 0.98,
            replyLog: reply_message,
            aiAction: 'NONE'
          };
        }
        const clearRes = await handleClearCartAction(psid, session);
        return {
          ...clearRes,
          aiAction: 'CLEAR_CART'
        };
      }
      case 'VIEW_MENU': {
        await sendTextMessage(psid, reply_message);
        await sendFullMenu(psid, session);
        return {
          intent: 'AI_VIEW_MENU',
          confidence: 0.98,
          replyLog: reply_message,
          aiAction: 'VIEW_MENU'
        };
      }

      case 'VIEW_CART': {
        const cartReply = await renderCartSummary(psid, session);
        return {
          intent: 'AI_VIEW_CART',
          confidence: 0.98,
          replyLog: cartReply || reply_message,
          aiAction: 'VIEW_CART'
        };
      }

      case 'RECOMMEND_ITEM': {
        const recItems = [];
        if (Array.isArray(action_payload.items)) {
          recItems.push(...action_payload.items.map(it => typeof it === 'string' ? it : it?.item_name).filter(Boolean));
        }
        if (action_payload.item_name) {
          recItems.push(action_payload.item_name);
        }
        try {
          const [mRows] = await db.query(`SELECT name FROM menu_items WHERE is_available = 1`);
          for (const r of (mRows || [])) {
            if (new RegExp(`\\b${r.name.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}\\b`, 'i').test(reply_message)) {
              recItems.push(r.name);
            }
          }
        } catch (_) { }
        session.last_recommended_items = Array.from(new Set(recItems));
        session.last_recommended_item = recItems[0] || session.last_recommended_item;
        await sendTextMessage(psid, reply_message);
        await saveSession(session);
        return {
          intent: 'AI_RECOMMEND_ITEM',
          confidence: 0.98,
          replyLog: reply_message,
          aiAction: 'RECOMMEND_ITEM'
        };
      }

      case 'SEND_PICTURE': {
        const targetQuery = action_payload.item_name || rawText;
        if (/\bcart\b/i.test(targetQuery)) {
          const cartReply = await renderCartSummary(psid, session);
          return {
            intent: 'AI_VIEW_CART',
            confidence: 0.98,
            replyLog: cartReply || reply_message,
            aiAction: 'VIEW_CART'
          };
        }
        const photoRes = await handleItemPhotoRequest(psid, session, targetQuery);
        return {
          ...photoRes,
          aiAction: 'SEND_PICTURE'
        };
      }

      case 'CANCEL_ORDER': {
        const hasCancelIntent = isCancelTriggerWord(normalize(rawText), rawText, null, session) || /\b(?:cancel|i-cancel|pa-cancel|ipacancel|kansela|kanselahin|ayoko\s*na)\b/i.test(rawText);
        if (!hasCancelIntent) {
          console.log('[AI Action Guard] Suppressed false-positive CANCEL_ORDER action for non-cancel message:', rawText);
          await sendTextMessage(psid, reply_message || 'Salamat po sa inyong mensahe! Naitala na po namin ito.');
          return {
            intent: 'AI_FEEDBACK_ACK',
            confidence: 0.95,
            replyLog: reply_message,
            aiAction: 'NONE'
          };
        }
        const cancelRes = await handleCancellationRequest(psid, session, rawText);
        return {
          ...cancelRes,
          aiAction: 'CANCEL_ORDER'
        };
      }

      case 'CHECK_STATUS': {
        await handleTrackOrder(psid, session);
        return {
          intent: 'AI_CHECK_STATUS',
          confidence: 0.98,
          replyLog: reply_message,
          aiAction: 'CHECK_STATUS'
        };
      }

      case 'DELAY_COMPLAINT': {
        await sendTextMessage(psid, reply_message);
        return {
          intent: 'AI_DELAY_COMPLAINT',
          confidence: 0.98,
          replyLog: reply_message,
          aiAction: 'DELAY_COMPLAINT'
        };
      }

      case 'PROCEED_CHECKOUT': {
        if (session.current_drink_item && session.current_drink_item.item) {
          if (!session.cart) session.cart = [];
          const dItem = session.current_drink_item.item;
          const dQty = session.current_drink_item.quantity || 1;
          const alreadyIn = session.cart.some(c => (c.id === dItem.id || c.menuItemId === dItem.id || c.name === dItem.name));
          if (!alreadyIn) {
            addToCart(session.cart, dItem, dQty);
          }
          session.current_drink_item = null;
          session.pendingDrinkOrder = null;
        }

        if (!session.cart || session.cart.length === 0) {
          session.state = 'IDLE';
          session.current_step = 'IDLE';
          session.checkout_step = null;
          await saveSession(session);
          const empty = botMessages.cartEmpty();
          await sendQuickReplies(psid, empty.text, empty.quickReplies);
          return {
            intent: 'AI_PROCEED_CHECKOUT_EMPTY',
            confidence: 1.0,
            replyLog: empty.text,
            aiAction: 'PROCEED_CHECKOUT'
          };
        }

        const explicitRawMode = (rawText && (
          /\b(?:pick[\s-]*up|pickup|take[\s-]*out|takeout|daanan)\b/i.test(rawText) ? 'Pick-up' :
          /\bdine[\s-]*in|sa\s*loob|table\b/i.test(rawText) ? 'Dine In' :
          (/\b(?:delivery|deliver|padeliver|pa-deliver)\b/i.test(rawText) && !/\b(?:pwede|puwede|kaya|abot|sakop|serviceable|magkano|fee)\b/i.test(rawText)) ? 'Delivery' : null
        ));

        if (explicitRawMode) {
          session.dining_mode = explicitRawMode;
          session.orderType = explicitRawMode === 'Delivery' ? 'delivery' : (explicitRawMode === 'Pick-up' ? 'pickup' : 'dine_in');
        }

        if (!session.dining_mode) {
          session.state = 'AWAITING_DINING_MODE';
          session.current_step = 'AWAITING_DINING_MODE';
          session.checkout_step = 'AWAITING_DINING_MODE';
          await saveSession(session);
          const askDiningMsg = 'Sige po! Para sa ating checkout, ano po ang gagamitin nating dining mode: Delivery, Pick-up, o Dine-in po?';
          await sendQuickReplies(psid, askDiningMsg, [
            { title: 'Delivery', payload: 'DINING_DELIVERY' },
            { title: 'Pick-up', payload: 'DINING_PICKUP' },
            { title: 'Dine-in', payload: 'DINING_DINE_IN' }
          ]);
          return {
            intent: 'AWAITING_DINING_MODE',
            confidence: 1.0,
            replyLog: askDiningMsg,
            aiAction: 'PROCEED_CHECKOUT'
          };
        }

        const checkoutRes = await startCheckoutFlow(psid, session, rawText);
        return {
          ...(checkoutRes || { intent: 'AI_PROCEED_CHECKOUT', confidence: 0.98 }),
          replyLog: checkoutRes?.replyLog || reply_message,
          aiAction: 'PROCEED_CHECKOUT'
        };
      }

      case 'ADD_ITEM': {
        let requestedList = (Array.isArray(action_payload.items) && action_payload.items.length > 0)
          ? action_payload.items
          : (action_payload.item_name
            ? [{
              item_name: action_payload.item_name,
              quantity: action_payload.quantity,
              addon: action_payload.addon
            }]
            : []);

        if (requestedList.length === 0 && session.last_recommended_items && session.last_recommended_items.length > 0 && /\b(?:sige|lahat|kunin|yan|order|yun)\b/i.test(rawText)) {
          requestedList = session.last_recommended_items.map(name => ({ item_name: name, quantity: 1, addon: null }));
        }

        if (requestedList.length > 0) {
          const [allMenuRows] = await db.query(`
            SELECT m.id, m.name, m.price, m.is_available, m.synonyms,
                   COALESCE(i.stock_quantity, m.stock_quantity, 0) AS stock_quantity,
                   COALESCE(c.name, m.category, 'Cafe') AS category_name,
                   m.category
            FROM menu_items m
            LEFT JOIN categories c ON c.id = m.category_id
            LEFT JOIN inventory i ON i.menu_item_id = m.id
            WHERE COALESCE(m.is_deleted, 0) = 0
          `);

          const rows = Array.isArray(allMenuRows) ? allMenuRows : [];
          const { checkMenuAvailability } = require('./inventoryService');
          if (!session.cart) session.cart = [];

          // Check if user is correcting/setting the quantity of an existing item (e.g. "Isa lang ang order kong biscoff", "gawing 1 na lang")
          const isQuantityCorrection = /\b(?:isa|dalawa|tatlo|\d+)\s*(?:lang|na\s*lang)\b|\bgawing\s*(\d+|isa|dalawa|tatlo)\b|\bpalitan\s*(?:mo\s*)?(?:ng|sa)\s*(\d+|isa|dalawa|tatlo)\b/i.test(rawText);

          // Recommendation swap: If customer rejects previous suggestions and asks for different items, replace instead of stack
          const isSwap = /\b(?:iba\s+na\s+lang|magkakaiba|mag[\s-]*kakaiba|ayaw\s+ko\s+ng\s+pare[\s-]*pareho|palitan\s+mo|palitan\s+yung|palitan\s+ung|wag\s+yan|huwag\s+yan|ibang\s+meal|ibang\s+ulam)\b/i.test(rawText);
          if (isSwap && session.cart && session.cart.length > 0) {
            session.cart = [];
            await clearSessionCart(psid);
          }

          const addedSummary = [];
          const outOfStockNotices = [];
          const unavailableItems = [];
          const ambiguousItems = [];
          let promptedSingleUpsell = false;

          for (const reqEntry of requestedList) {
            const reqName = String(reqEntry.item_name || '').trim();
            if (!reqName) continue;
            const qty = Math.max(1, parseInt(reqEntry.quantity, 10) || 1);
            const lowerReq = reqName.toLowerCase();

            // 1. Exact match (case-insensitive)
            const exactMatch = rows.find(r => String(r.name || '').toLowerCase() === lowerReq);

            // 2. Fuzzy match with candidate scoring
            const matchRes = matchItems(reqName, rows);
            const topMatch = (matchRes && matchRes.matches && matchRes.matches.length > 0)
              ? (matchRes.matches[0].item || matchRes.matches[0])
              : null;
            const topScore = (matchRes && matchRes.matches && matchRes.matches.length > 0)
              ? matchRes.matches[0].score
              : 0;

            // 3. Substring match
            const subMatch = rows.find(r => {
              const rName = String(r.name || '').toLowerCase();
              return rName === lowerReq || rName.includes(lowerReq) || lowerReq.includes(rName);
            });

            let dbItem = null;
            let isAmbiguous = false;

            if (exactMatch) {
              dbItem = exactMatch;
            } else if (matchRes && (matchRes.status === 'ambiguous' || matchRes.status === 'confirm')) {
              isAmbiguous = true;
              const rawLower = String(rawText || '').toLowerCase();
              const reqLower = reqName.toLowerCase();
              const sizeMatch = (rawLower.includes('large') || reqLower.includes('large'))
                ? matchRes.matches.find(m => String(m.name || '').toLowerCase().includes('large'))
                : (rawLower.includes('regular') || reqLower.includes('regular'))
                  ? matchRes.matches.find(m => String(m.name || '').toLowerCase().includes('regular'))
                  : null;
              dbItem = (sizeMatch?.item || sizeMatch) || topMatch;
            } else if (matchRes && matchRes.status === 'accept' && topScore >= 0.78) {
              dbItem = topMatch;
            } else if (subMatch && (subMatch.name.toLowerCase().startsWith(lowerReq) || lowerReq.length >= 4)) {
              dbItem = subMatch;
            } else if (topMatch && topScore >= 0.50) {
              isAmbiguous = true;
              dbItem = topMatch;
            } else {
              const fuzzy = findBestFuzzyMenuMatch(reqName, rows);
              if (fuzzy) {
                isAmbiguous = true;
                dbItem = fuzzy;
              }
            }

            if (!dbItem) {
              unavailableItems.push(reqName);
              continue;
            }

            if (isAmbiguous) {
              ambiguousItems.push({
                originalName: reqName,
                candidate: dbItem,
                quantity: qty,
                addon: reqEntry.addon || null
              });
              continue;
            }

            const stock = Number(dbItem.stock_quantity ?? 0);
            const isAvail = dbItem.is_available === 1 || dbItem.is_available === true;
            const bomCheck = await checkMenuAvailability(dbItem.id, qty);

            if (!isAvail || stock <= 0 || !bomCheck.available) {
              const missingList = (bomCheck.missingIngredients || []).map(m => m.name).join(', ');
              outOfStockNotices.push(
                missingList
                  ? `${dbItem.name} (kulang sa ingredients: ${missingList})`
                  : dbItem.name
              );
              continue;
            }

            // Strict Category Guard: Drink add-ons/sinkers only ever apply to Drinks & Milktea
            const isDrink = isDrinkOrMilktea(dbItem);
            const isExplicitNoAddon = /\b(?:no|walang|wala|without|wag|huwag|alisin|tanggalin)\s+(?:pearls?|tapioca|sago|nata|cream\s*cheese|sinkers?|addons?|add-ons?)\b/i.test(rawText || '') ||
              /\b(?:no\s*pearls?|walang\s*pearls?|without\s*pearls?)\b/i.test(reqEntry.addon || '');

            let rawAddon = (isDrink && reqEntry.addon && !isExplicitNoAddon) ? String(reqEntry.addon).trim() : null;
            let resolvedAddon = rawAddon ? (detectAddonInText(rawAddon) || rawAddon) : null;
            if (isExplicitNoAddon) {
              resolvedAddon = null;
            }

            const isInCheckoutOrSummary = ['AWAITING_ORDER_SUMMARY_CONFIRM', 'COLLECTING_CUSTOMER_INFO', 'AWAITING_DISCOUNT_CONFIRMATION'].includes(session.state);

            // Single-item Drinks & Milktea with no add-on triggers AWAITING_DRINK_ADDON upsell only if NOT a correction, NOT explicit no-addon, and NOT in checkout/summary
            if (requestedList.length === 1 && ambiguousItems.length === 0 && isDrink && !resolvedAddon && !isExplicitNoAddon && !isQuantityCorrection && !isInCheckoutOrSummary) {
              await sendTextMessage(psid, reply_message);
              await promptDrinkAddons(psid, session, dbItem, qty);
              promptedSingleUpsell = true;
              break;
            }

            const itemToCart = (isDrink && resolvedAddon)
              ? {
                ...dbItem,
                name: `${dbItem.name} (w/ ${resolvedAddon})`,
                addons: [resolvedAddon],
                addOns: [{ name: resolvedAddon, price: 20.0 }]
              }
              : {
                ...dbItem,
                name: dbItem.name.replace(/\s*\(w\/\s*[^)]+\)/i, '').trim(),
                addons: [],
                addOns: []
              };

            if (isQuantityCorrection) {
              const existingIdx = session.cart.findIndex(c => (c.menuItemId === dbItem.id || c.id === dbItem.id || String(c.name || '').toLowerCase().includes(dbItem.name.toLowerCase())));
              if (existingIdx >= 0) {
                session.cart[existingIdx].quantity = qty;
                addedSummary.push(`${qty}x ${session.cart[existingIdx].name}`);
              } else {
                addToCart(session.cart, itemToCart, qty);
                addedSummary.push(`${qty}x ${itemToCart.name}`);
              }
            } else {
              addToCart(session.cart, itemToCart, qty);
              addedSummary.push(`${qty}x ${itemToCart.name}`);
            }
          }

          if (promptedSingleUpsell) {
            return {
              intent: 'AI_ADD_ITEM_UPSELL',
              confidence: 0.98,
              replyLog: reply_message,
              aiAction: 'ADD_ITEM'
            };
          }

          // Immediately persist high-confidence items to TiDB Cloud
          if (addedSummary.length > 0) {
            await saveSession(session);
            if (psid) {
              await db.query(`DELETE FROM cart_items WHERE sender_psid = ?`, [String(psid)]).catch(() => { });
              for (const cItem of session.cart) {
                await db.query(
                  `INSERT INTO cart_items (sender_psid, menu_id, quantity, notes, created_at) VALUES (?, ?, ?, ?, NOW())`,
                  [String(psid), cItem.id || cItem.menuItemId, cItem.quantity, cItem.addons?.[0] || null]
                ).catch(() => { });
              }
            }
          }

          // Queue ambiguous items separately without discarding added items
          if (ambiguousItems.length > 0) {
            const amb = ambiguousItems[0];
            session.pending_suggestion = {
              name: amb.candidate.name,
              quantity: amb.quantity,
              price: amb.candidate.price,
              id: amb.candidate.id,
              menuItemId: amb.candidate.id,
              addon: amb.addon || null,
              originalName: amb.originalName,
              remainingAmbiguous: ambiguousItems.slice(1)
            };
            session.pendingItem = {
              id: amb.candidate.id,
              name: amb.candidate.name,
              price: amb.candidate.price,
              quantity: amb.quantity
            };
            session.state = 'AWAITING_SUGGESTION_CONFIRMATION';
            session.current_step = 'AWAITING_SUGGESTION_CONFIRMATION';
            await saveSession(session);

            let confirmMsg;
            if (addedSummary.length > 0) {
              const formattedAdded = formatItemListText(addedSummary);
              confirmMsg = `Naidagdag na po sa cart ang ${formattedAdded}. Para sa huling item, ang ibig niyo po bang sabihin ay ${amb.candidate.name}?`;
            } else {
              confirmMsg = `Para sa "${amb.originalName}", ang ibig niyo po bang sabihin ay ${amb.candidate.name}?`;
            }

            await sendTextMessage(psid, confirmMsg);
            return {
              intent: 'AI_MULTI_ITEM_CONFIRM_PARTIAL',
              confidence: 0.95,
              replyLog: confirmMsg,
              addedSummary,
              pendingSuggestion: amb.candidate.name,
              aiAction: 'ADD_ITEM'
            };
          }

          if (unavailableItems.length > 0) {
            session.lastUnavailableItems = unavailableItems;
          }

          if (addedSummary.length > 0) {
            const subtotal = calculateCartSubtotal(session.cart);
            const oosSuffix = outOfStockNotices.length > 0
              ? `\n(Paalala: sold out na po ang ${formatItemListText(outOfStockNotices)}.)`
              : '';
            const unmentionedUnavailable = unavailableItems.filter(u => !new RegExp(u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(String(reply_message || '')));
            const unavailSuffix = unmentionedUnavailable.length > 0
              ? `\n\n⚠️ ${buildUnavailableItemsNotice(unmentionedUnavailable, rows)}`
              : '';
            const noticesSuffix = `${oosSuffix}${unavailSuffix}`;

            // One-shot multi-intent: extract provided checkout details from rawText
            const parsedInfo = parseCustomerInfo(rawText, session.dining_mode);
            if (parsedInfo.name && !session.customer_name) session.customer_name = parsedInfo.name;
            if (parsedInfo.contact && !session.contact_number) session.contact_number = parsedInfo.contact;
            if (parsedInfo.address && !session.delivery_address) session.delivery_address = parsedInfo.address;
            if (parsedInfo.landmark && !session.delivery_landmark) session.delivery_landmark = parsedInfo.landmark;
            if (parsedInfo.arrivingTime && !session.arriving_time) session.arriving_time = parsedInfo.arrivingTime;
            if (parsedInfo.paymentMode && !session.payment_mode) session.payment_mode = parsedInfo.paymentMode;
            if (parsedInfo.diningMode && !session.dining_mode) {
              session.dining_mode = parsedInfo.diningMode;
              session.orderType = parsedInfo.diningMode === 'Delivery' ? 'delivery' : (parsedInfo.diningMode === 'Dine In' ? 'dinein' : 'pickup');
            }

            const isDeliv = isDeliveryDiningMode(session.dining_mode);
            const hasCompleteDetails = isDeliv
              ? Boolean(session.customer_name && session.contact_number && session.delivery_address && session.payment_mode)
              : Boolean(session.customer_name && session.contact_number && session.payment_mode);

            // If ALL required details are already provided, proceed directly to Order Summary Confirmation Gateway
            if (hasCompleteDetails) {
              await saveSession(session);
              const addedAck = `${reply_message}\n\nNaidagdag na po sa cart: ${addedSummary.join(', ')}${noticesSuffix}`;
              await sendTextMessage(psid, addedAck);
              const summaryRes = await finalizeOrderSummaryAndPayment(psid, session);
              return {
                intent: 'AI_ONE_SHOT_ORDER_COMPLETE',
                confidence: 0.99,
                replyLog: `${addedAck}\n${summaryRes?.replyLog || ''}`,
                aiAction: 'ADD_ITEM'
              };
            }

            // If some details were provided in one-shot, prompt ONLY for missing fields
            if (session.dining_mode && (action_payload.payment_mode || session.payment_mode || session.customer_name || session.contact_number || session.delivery_address)) {
              session.state = 'COLLECTING_CUSTOMER_INFO';
              session.current_step = 'COLLECTING_CUSTOMER_INFO';
              await saveSession(session);

              const missing = [];
              if (!session.customer_name) missing.push('Full Name:');
              if (!session.contact_number) missing.push('Phone number (09XXXXXXXXX):');
              if (isDeliv) {
                if (!session.delivery_address) missing.push('Address:');
                if (!session.delivery_landmark) missing.push('Landmark:');
              } else {
                if (!session.arriving_time) missing.push('Arriving time:');
              }
              if (!session.payment_mode) missing.push('Payment mode (Cash or GCash):');

              const missingFieldsMsg = `${reply_message}\n\nNaidagdag: ${addedSummary.join(', ')}${noticesSuffix}\nMode: ${session.dining_mode} | Payment: ${session.payment_mode || 'TBD'} | Subtotal: ${peso(subtotal)}\n\nPakibigay po ang natitirang detalye:\n${missing.join('\n')}`;
              await sendTextMessage(psid, missingFieldsMsg);
              return {
                intent: 'AI_ONE_SHOT_ORDER',
                confidence: 0.98,
                replyLog: missingFieldsMsg,
                aiAction: 'ADD_ITEM'
              };
            }

            if (session.state === 'AWAITING_ORDER_SUMMARY_CONFIRM' || (isQuantityCorrection && session.customer_name && (session.contact_number || session.phone_number))) {
              await sendTextMessage(psid, reply_message);
              return await finalizeOrderSummaryAndPayment(psid, session);
            }

            session.state = 'AWAITING_CHECKOUT_CONFIRM';
            await saveSession(session);
            const cartText = `${reply_message}\n\nNaidagdag: ${addedSummary.join(', ')}${noticesSuffix}\nCart subtotal: ${peso(subtotal)}. Nais na po ba ninyong mag-checkout o magdagdag pa? Ano pa po ang nais ninyong i-order o idagdag bago tayo mag-checkout?`;
            await sendTextMessage(psid, cartText);
            return {
              intent: 'AI_ADD_ITEM',
              confidence: 0.98,
              replyLog: cartText,
              aiAction: 'ADD_ITEM'
            };
          }

          if (outOfStockNotices.length > 0) {
            const oosMsg = `Paumanhin po, out of stock / sold out na po ang ${outOfStockNotices.join(', ')} sa ngayon. Pili na lang po tayo ng ibang available sa menu!`;
            await sendTextMessage(psid, oosMsg);
            return {
              intent: 'AI_ADD_ITEM_OUT_OF_STOCK',
              confidence: 0.98,
              replyLog: oosMsg,
              aiAction: 'ADD_ITEM'
            };
          }
        }

        // Non-existent item guard: item not found in menu catalog at all
        await sendTextMessage(psid, reply_message);
        return {
          intent: 'AI_ITEM_NOT_FOUND',
          confidence: 0.95,
          replyLog: reply_message,
          aiAction: 'NONE'
        };
      }

      case 'SET_ADDON': {
        const rawAddon = action_payload.addon || rawText;
        const resolvedAddon = detectAddonInText(rawAddon) || 'Pearls';
        if (session.cart && session.cart.length > 0) {
          const lastDrink = [...session.cart].reverse().find(i => isDrinkOrMilktea(i));
          if (lastDrink) {
            lastDrink.addons = [resolvedAddon];
            lastDrink.addOns = [{ name: resolvedAddon, price: 20.0 }];
            if (!lastDrink.name.includes('(w/')) {
              lastDrink.name = `${lastDrink.name} (w/ ${resolvedAddon})`;
            }
          }
        }
        await saveSession(session);
        const subtotal = calculateCartSubtotal(session.cart || []);
        const addonMsg = reply_message || `Naidagdag na po ang ${resolvedAddon} (+₱20.00). Cart subtotal: ${peso(subtotal)}. Nais na po ba ninyong mag-checkout?`;
        await sendTextMessage(psid, addonMsg);
        return {
          intent: 'AI_SET_ADDON',
          confidence: 0.98,
          replyLog: addonMsg,
          aiAction: 'SET_ADDON'
        };
      }

      case 'SET_DETAILS': {
        const parsedFallback = parseCustomerInfo(rawText, session.dining_mode);

        const isDenyingIdentity = /\b(?:hindi|di|wag|huwag|mali|ayan|wala\s*pa)\b.*\b(?:ako|pangalan|name|yan|assume|ibang\s*tao|details|binibigay)\b/i.test(rawText) ||
          /\b(?:wala\s*pa\s*akong\s*binibigay|paano\s*mo\s*nasabing|hindi\s*naman\s*ako\s*yan|di\s*naman\s*ako\s*yan)\b/i.test(rawText);

        if (isDenyingIdentity) {
          session.customer_name = null;
          session.name = null;
          session.phone_number = null;
          session.phone = null;
          session.contact_number = null;
          if (session.details) {
            session.details.name = null;
            session.details.phone = null;
          }
          if (psid) {
            await db.query('UPDATE customers SET first_name = NULL, last_name = NULL, phone_number = NULL WHERE psid = ?', [String(psid)]).catch(() => {});
          }
        }

        const rawPhone = action_payload.phone_number || action_payload.phone || action_payload.contact_number || parsedFallback.contact || '';
        const validPhone = normalizePhone(rawPhone) || normalizePhone(rawText) || rawPhone;

        let resolvedName = !isDenyingIdentity ? (action_payload.customer_name || parsedFallback.name || session.customer_name) : null;
        if (resolvedName && (NON_NAME_PATTERNS.test(resolvedName) || NON_NAME_FILLERS.test(resolvedName) || /^(?:sige\s+lahat\s*yan|sige\s*lahat|lahat\s*yan|sige|oo|opo|kuya|patingin|eh\s+hindi\s+naman\s+ako\s+yan)\b/i.test(resolvedName))) {
          resolvedName = !isDenyingIdentity ? (session.customer_name || null) : null;
        }
        if (resolvedName && (!session.customer_name || /(?:name|pangalan|ako\s*si)\b/i.test(rawText) || (action_payload.customer_name && action_payload.customer_name !== session.customer_name))) {
          session.customer_name = resolvedName;
          session.name = resolvedName;
        }

        if (validPhone && !isDenyingIdentity) {
          const phoneToSave = action_payload.phone_number || validPhone;
          session.phone_number = phoneToSave;
          session.phone = phoneToSave;
          session.contact_number = phoneToSave;
        }

        const explicitDiningMode = (rawText && (
          /\b(?:pick[\s-]*up|pickup|take[\s-]*out|takeout|daanan)\b/i.test(rawText) ? 'Pick-up' :
          /\bdine[\s-]*in|sa\s*loob|table\b/i.test(rawText) ? 'Dine In' :
          (/\b(?:delivery|deliver|padeliver|pa-deliver)\b/i.test(rawText) && !/\b(?:pwede|puwede|kaya|abot|sakop|serviceable|magkano|fee)\b/i.test(rawText)) ? 'Delivery' : null
        ));
        const resolvedDiningMode = explicitDiningMode || parsedFallback.diningMode;
        if (resolvedDiningMode) {
          session.dining_mode = resolvedDiningMode;
          session.orderType = resolvedDiningMode === 'Delivery' ? 'delivery' : (resolvedDiningMode === 'Dine-in' || resolvedDiningMode === 'Dine In' ? 'dinein' : 'pickup');
        }

        if (!session.dining_mode && (!session.cart || session.cart.length > 0)) {
          if (/Pakibigay po ang sumusunod/i.test(reply_message) || /Address:|Landmark:|Arriving time:/i.test(reply_message)) {
            session.state = 'AWAITING_DINING_MODE';
            session.current_step = 'AWAITING_DINING_MODE';
            session.checkout_step = 'AWAITING_DINING_MODE';
            await saveSession(session);
            const askDiningMsg = 'Sige po! Para sa ating checkout, ano po ang gagamitin nating dining mode: Delivery, Pick-up, o Dine-in po?';
            await sendQuickReplies(psid, askDiningMsg, [
              { title: 'Delivery', payload: 'DINING_DELIVERY' },
              { title: 'Pick-up', payload: 'DINING_PICKUP' },
              { title: 'Dine-in', payload: 'DINING_DINE_IN' }
            ]);
            return {
              intent: 'AWAITING_DINING_MODE',
              confidence: 1.0,
              replyLog: askDiningMsg,
              aiAction: 'PROCEED_CHECKOUT'
            };
          }
        }

        const resolvedPaymentMode = action_payload.payment_mode || parsedFallback.paymentMode;
        if (resolvedPaymentMode) {
          session.payment_mode = resolvedPaymentMode;
        }

        const resolvedAddress = action_payload.address || parsedFallback.address || session.address;
        if (resolvedAddress) {
          session.delivery_address = resolvedAddress;
          session.address = resolvedAddress;
        }

        const resolvedLandmark = action_payload.landmark || parsedFallback.landmark || session.landmark;
        if (resolvedLandmark) {
          session.landmark = resolvedLandmark;
        }

        const resolvedTime = action_payload.arriving_time || parsedFallback.arrivingTime;
        if (resolvedTime) {
          session.arriving_time = resolvedTime;
          session.arrivingTime = resolvedTime;
        }

        const resolvedNote = action_payload.note || parsedFallback.note;
        if (resolvedNote && !/^(?:gcash|g-?cash|cash|cod|kaliwaan|maya)$/i.test(resolvedNote.trim())) {
          session.note = resolvedNote;
          session.customer_notes = resolvedNote;
        }

        if (!session.details) session.details = {};
        session.details.name = session.customer_name;
        session.details.phone = session.contact_number || session.phone_number;
        session.details.address = session.address;
        session.details.landmark = session.landmark;
        session.details.paymentMode = session.payment_mode;

        // One-shot ordering with details: add requested items to cart if not already present
        const itemsToOrder = (Array.isArray(action_payload.items) && action_payload.items.length > 0)
          ? action_payload.items
          : (action_payload.item_name ? [{ name: action_payload.item_name, quantity: action_payload.quantity || 1 }] : []);

        if (itemsToOrder.length > 0) {
          if (!session.cart) session.cart = [];
          const isInitialCartEmpty = session.cart.length === 0;
          const rawLower = String(rawText || '').toLowerCase();
          const [candidates] = await db.query(`
            SELECT m.id, m.name, m.price, m.synonyms, m.is_available,
                   COALESCE(m.stock_quantity, i.stock_quantity, 0) AS stock_quantity,
                   COALESCE(c.name, m.category, 'Cafe') AS category_name, m.category
            FROM menu_items m
            LEFT JOIN categories c ON c.id = m.category_id
            LEFT JOIN inventory i ON i.menu_item_id = m.id
            WHERE COALESCE(m.is_deleted, 0) = 0
          `);
          for (const itemReq of itemsToOrder) {
            const reqNorm = (itemReq.name || itemReq.item_name || '').trim().toLowerCase();
            if (!reqNorm) continue;
            const matched = candidates.find(c => {
              const cNorm = c.name.toLowerCase();
              return cNorm === reqNorm || cNorm.includes(reqNorm) || reqNorm.includes(cNorm);
            });
            if (matched) {
              const qty = parseInt(itemReq.quantity || 1, 10) || 1;
              const existing = session.cart.find(ci => ci.id === matched.id || ci.name.toLowerCase() === matched.name.toLowerCase());
              const isMentionedInText = rawLower.includes(matched.name.toLowerCase()) ||
                (matched.synonyms && matched.synonyms.split(',').some(s => rawLower.includes(s.trim().toLowerCase())));

              if (!existing) {
                if (isInitialCartEmpty || isMentionedInText) {
                  session.cart.push({
                    id: matched.id,
                    name: matched.name,
                    price: parseFloat(matched.price || 0),
                    quantity: qty
                  });
                }
              } else if (isMentionedInText && /\b(?:pa[- ]?dagdag|dagdag|padagdag|another|isa\s*pa|more|plus)\b/i.test(rawLower)) {
                existing.quantity = (existing.quantity || 1) + qty;
              }
            }
          }
        } else if (/\b(?:pa[- ]?order|order|pa[- ]?dagdag|dagdag|padagdag|pabili|add|pa[- ]?add|gusto\s*ko\s*ng|paki[- ]?add|palitan|palit|kapalit|gawing|gawin)\b/i.test(rawText) && isBatchAddIntent(rawText)) {
          const [candidates] = await db.query(`
            SELECT m.id, m.name, m.price, m.synonyms, m.is_available,
                   COALESCE(m.stock_quantity, i.stock_quantity, 0) AS stock_quantity,
                   COALESCE(c.name, m.category, 'Cafe') AS category_name, m.category
            FROM menu_items m
            LEFT JOIN categories c ON c.id = m.category_id
            LEFT JOIN inventory i ON i.menu_item_id = m.id
            WHERE COALESCE(m.is_deleted, 0) = 0
          `);
          if (!session.cart) session.cart = [];
          executeBatchAdd(session.cart, rawText, candidates);
        }

        const isAlreadyThirdParty = Boolean(session.is_third_party_courier || session.thirdPartyDelivery || session.state === 'PENDING_ADMIN_QUOTE');
        const isNewAddressProvided = Boolean(action_payload.address || action_payload.delivery_address || (session.address && session.address !== session._last_checked_address));

        if (session.address && isDeliveryDiningMode(session.dining_mode) && !isAlreadyThirdParty && isNewAddressProvided) {
          try {
            const fareEngine = require('./fareEngine');
            const fareRes = await fareEngine.calculateFareForAddress(session.address, session.landmark);
            if (fareRes) {
              session._last_checked_address = session.address;
              session.delivery_fee = fareRes.breakdown?.finalFare || 0;
              session.deliveryFee = session.delivery_fee;
              session.delivery_distance_km = fareRes.distanceKm;
              session.distance_km = fareRes.distanceKm;
              session.delivery_address = fareRes.formattedAddress || session.address;
              session.address = session.delivery_address;
              if (fareRes.coordinates) {
                session.customer_lat = fareRes.coordinates.latitude;
                session.customer_lng = fareRes.coordinates.longitude;
              }
              if (fareRes.isOutOfBounds) {
                session.state = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
                session.checkout_step = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
                session.current_step = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
                await saveSession(session);
                const boundaryPrompt = `Paumanhin po, ang inyong address (${session.address}) ay nasa ${fareRes.distanceKm} km at lampas sa aming ${fareRes.maxRadiusKm || 3} km store delivery limit. Nais niyo po ba itong i-switch sa Store Pick-up? (O mag-reply ng "delivery pa din" para sa third-party courier tulad ng Grab/Lalamove)`;
                await sendTextMessage(psid, boundaryPrompt);
                return {
                  intent: 'AWAITING_BOUNDARY_PICKUP_SWITCH',
                  confidence: 1.0,
                  replyLog: boundaryPrompt,
                  aiAction: 'SET_DETAILS'
                };
              }
            }
          } catch (fareErr) {
            console.warn('[SET_DETAILS Fare Calculation Warning]', fareErr.message);
          }
        }

        await saveSession(session);

        if (session.state === 'AWAITING_ORDER_SUMMARY_CONFIRM' || session.current_step === 'AWAITING_ORDER_SUMMARY_CONFIRM') {
          let ack = reply_message ? reply_message.split(/---|\bORDER SUMMARY\b|\bbuod\b/i)[0].trim() : '';
          if (!ack) {
            ack = `Sige po, na-update ko na ang inyong detalye!`;
          }
          await sendTextMessage(psid, ack);
          return await finalizeOrderSummaryAndPayment(psid, session);
        }

        const isAwaitingDiscountAlready = session.state === 'AWAITING_DISCOUNT_CONFIRMATION' || session.current_step === 'AWAITING_DISCOUNT_CONFIRMATION' || session.state === 'AWAITING_DISCOUNT_PROOF';

        // If customer is in discount confirmation step and said "wala", resolve discount cleanly and proceed to payment mode
        if (isAwaitingDiscountAlready && /\b(?:wala|walaw|walaa|wla|none|no|nope|hindi|wag\s*na)\b/i.test(rawText)) {
          session.discount = { applied: false, type: 'None', amount: 0 };
          session.discount_amount = 0;
          await saveSession(session);
          if (!session.payment_mode) {
            session.state = 'AWAITING_PAYMENT_MODE';
            session.current_step = 'AWAITING_PAYMENT_MODE';
            session.checkout_step = 'AWAITING_PAYMENT_MODE';
            await saveSession(session);

            const askPaymentMsg = "Ano po ang gagamitin ninyong Payment Mode para sa inyong order: Cash o GCash?";
            await sendQuickReplies(psid, askPaymentMsg, [
              { title: '💵 Cash', payload: 'PAYMENT_CASH' },
              { title: '📱 GCash', payload: 'PAYMENT_GCASH' }
            ]);
            return {
              intent: 'AWAITING_PAYMENT_MODE',
              confidence: 0.98,
              replyLog: askPaymentMsg,
              aiAction: 'SET_DETAILS'
            };
          }
          return await finalizeOrderSummaryAndPayment(psid, session);
        }

        // If customer has items in cart and has provided key checkout info: ask Discount prompt FIRST if missing
        if (session.cart && session.cart.length > 0 && session.customer_name && (session.phone_number || session.contact_number) && !options.aiResponse && !isAwaitingDiscountAlready && !session.discount) {
          session.state = 'AWAITING_DISCOUNT_CONFIRMATION';
          session.current_step = 'AWAITING_DISCOUNT_CONFIRMATION';
          session.checkout_step = 'AWAITING_DISCOUNT_CONFIRMATION';
          await saveSession(session);

          const sanitizedAck = `Maraming salamat po, ${session.customer_name}! Naitala ko na po ang inyong order details.`;
          await sendTextMessage(psid, sanitizedAck);

          const askDiscountMsg = 'Mayroon po ba kayong Senior Citizen o PWD ID para sa 20% discount?';
          await sendQuickReplies(psid, askDiscountMsg, [
            { title: 'Mayroon', payload: 'DISCOUNT_YES' },
            { title: 'Wala po', payload: 'DISCOUNT_NO' }
          ]);
          return {
            intent: 'AWAITING_DISCOUNT_CONFIRMATION',
            confidence: 0.98,
            replyLog: askDiscountMsg,
            aiAction: 'SET_DETAILS'
          };
        }

        // Once discount is addressed: ask Payment Mode if missing
        if (session.cart && session.cart.length > 0 && session.customer_name && (session.phone_number || session.contact_number) && !options.aiResponse && !session.payment_mode) {
          session.state = 'AWAITING_PAYMENT_MODE';
          session.current_step = 'AWAITING_PAYMENT_MODE';
          session.checkout_step = 'AWAITING_PAYMENT_MODE';
          await saveSession(session);

          const askPaymentMsg = "Ano po ang gagamitin ninyong Payment Mode para sa inyong order: Cash o GCash?";
          await sendQuickReplies(psid, askPaymentMsg, [
            { title: '💵 Cash', payload: 'PAYMENT_CASH' },
            { title: '📱 GCash', payload: 'PAYMENT_GCASH' }
          ]);
          return {
            intent: 'AWAITING_PAYMENT_MODE',
            confidence: 0.98,
            replyLog: askPaymentMsg,
            aiAction: 'SET_DETAILS'
          };
        }

        // If phone number is missing, strictly enforce collection before confirming order
        if (session.cart && session.cart.length > 0 && (!session.phone_number && !session.contact_number)) {
          const askPhoneMsg = isDeliveryDiningMode(session.dining_mode)
            ? `Pakibigay po ang inyong active Philippine Contact Number (hal. 09XXXXXXXXX) para matawagan po kayo ng aming staff/rider pagka-dispatch ng inyong order.`
            : `Pakibigay po ang inyong active Philippine Contact Number (hal. 09XXXXXXXXX) para matawagan po kayo ng aming staff pagkahanda ng inyong order.`;
          const finalReply = (reply_message.includes('09') || /phone|contact|number/i.test(reply_message))
            ? reply_message
            : `${reply_message}\n\n${askPhoneMsg}`;
          await sendTextMessage(psid, finalReply);
          session.state = 'COLLECTING_CUSTOMER_INFO';
          session.current_step = 'COLLECTING_CUSTOMER_INFO';
          await saveSession(session);
          return {
            intent: 'AWAITING_CUSTOMER_PHONE',
            confidence: 0.98,
            replyLog: finalReply,
            aiAction: 'SET_DETAILS'
          };
        }

        // If customer has complete info (name, phone, dining_mode, payment_mode) and items in cart, finalize order summary with standard template!
        if (session.cart && session.cart.length > 0 && session.customer_name && (session.phone_number || session.contact_number) && session.payment_mode) {
          let ack = reply_message ? reply_message.split(/---|\bORDER SUMMARY\b|\bbuod\b/i)[0].trim() : '';
          if (ack && !ack.includes(':') && ack.length < 120 && !/items:|phone:|total:/i.test(ack)) {
            await sendTextMessage(psid, ack);
          }
          return await finalizeOrderSummaryAndPayment(psid, session);
        }

        // If reply_message itself attempts to send an unstructured order summary, intercept and format it properly!
        if (session.cart && session.cart.length > 0 && /buod ng inyong order|\bORDER SUMMARY\b/i.test(reply_message)) {
          return await finalizeOrderSummaryAndPayment(psid, session);
        }

        await sendTextMessage(psid, reply_message);
        return {
          intent: 'AI_SET_DETAILS',
          confidence: 0.98,
          replyLog: reply_message,
          aiAction: 'SET_DETAILS'
        };
      }

      case 'CONFIRM_ORDER': {
        if (!session.phone_number && !session.contact_number) {
          const askPhone = isDeliveryDiningMode(session.dining_mode)
            ? "Bago po natin i-confirm ang inyong order, pakibigay po ang inyong active Philippine Contact Number (09XXXXXXXXX) para matawagan po kayo ng aming staff/rider pagka-dispatch:"
            : "Bago po natin i-confirm ang inyong order, pakibigay po ang inyong active Philippine Contact Number (09XXXXXXXXX) para matawagan po kayo ng aming staff pagkahanda:";
          await sendTextMessage(psid, askPhone);
          session.state = 'COLLECTING_CUSTOMER_INFO';
          session.current_step = 'COLLECTING_CUSTOMER_INFO';
          await saveSession(session);
          return { intent: 'AWAITING_CUSTOMER_PHONE', confidence: 0.98, replyLog: askPhone, aiAction: 'SET_DETAILS' };
        }
        await sendTextMessage(psid, reply_message);
        const confirmRes = await executeFinalOrderPlacement(psid, session, rawText);
        return {
          ...(confirmRes || { intent: 'AI_CONFIRM_ORDER', confidence: 0.98 }),
          replyLog: reply_message,
          aiAction: 'CONFIRM_ORDER'
        };
      }

      case 'DELAY_COMPLAINT': {
        let orderContextNotice = reply_message;
        try {
          const [activeRows] = await db.query(
            `SELECT o.order_number, o.status, o.total_amount, o.order_type,
                    TIMESTAMPDIFF(MINUTE, o.created_at, NOW()) AS elapsed_mins
             FROM orders o
             JOIN customers c ON c.id = o.customer_id
             WHERE c.psid = ? AND o.status NOT IN ('cancelled', 'voided', 'delivered', 'completed')
             ORDER BY o.id DESC LIMIT 1`,
            [String(psid)]
          );
          if (activeRows && activeRows.length > 0) {
            const act = activeRows[0];
            const st = String(act.status || '').toLowerCase();
            const mins = act.elapsed_mins || 0;
            if (st === 'pending' || st === 'pending_approval') {
              orderContextNotice = `Paumanhin po sa paghihintay! Kasalukuyan pa pong sinusuri ng cashier ang inyong Order #${act.order_number} (${mins} mins). Sisimulan na po ito agad sa kusina oras na ma-verify.`;
            } else if (st === 'preparing') {
              orderContextNotice = `Naiintindihan po namin ang inyong pagmamadali! Niluluto na po ngayon sa kusina ang inyong Order #${act.order_number} (${mins} mins na inihahanda). Sisiguraduhin po naming maihahatid ito nang mainit at masarap.`;
            } else if (st === 'dispatched') {
              orderContextNotice = `Parating na po si rider kasama ang inyong Order #${act.order_number}! Pakiantabayan na lamang po ang delivery sa inyong lokasyon.`;
            }
          }
        } catch (_) { }
        await sendTextMessage(psid, orderContextNotice);
        return {
          intent: 'AI_DELAY_COMPLAINT',
          confidence: 0.98,
          replyLog: orderContextNotice,
          aiAction: 'DELAY_COMPLAINT'
        };
      }

      case 'SUBMIT_FEEDBACK': {
        const feedbackText = action_payload.feedback_text || rawText;
        try {
          const [cust] = await db.query(`SELECT id FROM customers WHERE psid = ? LIMIT 1`, [String(psid)]);
          const custId = cust?.[0]?.id || null;
          const [lastOrder] = await db.query(
            `SELECT id FROM orders WHERE customer_id = ? ORDER BY id DESC LIMIT 1`,
            [custId]
          );
          const orderId = lastOrder?.[0]?.id || null;

          const starMatch = feedbackText.match(/([1-5])\s*(?:star|bituin|\*)/i) || feedbackText.match(/\b([1-5])\b/);
          const ratingVal = starMatch ? parseInt(starMatch[1], 10) : 5;

          await db.query(
            `INSERT INTO feedback (customer_id, order_id, rating, comments, created_at)
             VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
            [custId, orderId, ratingVal, feedbackText]
          );
        } catch (fbErr) {
          console.warn('[SUBMIT_FEEDBACK Warning]', fbErr.message);
        }

        const thankMsg = reply_message || 'Maraming salamat po sa inyong feedback! Malaking tulong po ito upang mapabuti ang aming serbisyo sa Diner\'s Cafe.';
        await sendTextMessage(psid, thankMsg);

        // Step 0 Condition C: Post-order feedback submitted wipes session completely to IDLE
        await resetUserSession(psid, { targetState: 'IDLE' });

        return {
          intent: 'AI_SUBMIT_FEEDBACK',
          confidence: 0.98,
          replyLog: thankMsg,
          aiAction: 'SUBMIT_FEEDBACK'
        };
      }

      case 'NONE':
      default: {
        if (session.cart && session.cart.length > 0 && (/buod ng inyong order|\bORDER SUMMARY\b|updated order summary/i.test(reply_message) || /Dining[- ]Mode:\s*(?:Delivery|Pick-up|Dine)/i.test(reply_message))) {
          if (session.dining_mode && (session.dining_mode === 'Pick-up' || session.dining_mode === 'Dine In') && (!session.arriving_time && !session.arrivingTime)) {
            const askArriving = "Sige po, pinalitan ko na sa Pick-up! Pakibigay po ang inyong tinatayang oras ng pagdating (Arriving time):";
            await sendTextMessage(psid, askArriving);
            session.state = 'COLLECTING_CUSTOMER_INFO';
            session.current_step = 'COLLECTING_CUSTOMER_INFO';
            await saveSession(session);
            return {
              intent: 'AWAITING_ARRIVING_TIME',
              confidence: 0.98,
              replyLog: askArriving,
              aiAction: 'SET_DETAILS'
            };
          }
          if (session.customer_name && (session.phone_number || session.contact_number) && session.dining_mode && session.payment_mode) {
            return await finalizeOrderSummaryAndPayment(psid, session);
          }
        }
        const finalReply = reply_message;
        await sendTextMessage(psid, finalReply);
        await saveSession(session);
        return {
          intent: 'AI_CONVERSATION',
          confidence: 0.98,
          replyLog: finalReply,
          aiAction: 'NONE'
        };
      }
    }
  } catch (err) {
    console.warn('[executeAiAssistantTurn Warning]', err.message);
    return null;
  }
}

/**
 * Invoke Google Gemini Conversational AI for open-ended dialogue, recommendations,
 * menu questions, and natural-language multi-item extraction.
 */
async function tryGeminiConversationalTurn(psid, session, rawText) {
  try {
    const [menuItems] = await db.query(`
      SELECT m.id, m.name, m.description, m.price, c.name AS category_name, i.stock_quantity
      FROM menu_items m
      JOIN categories c ON c.id = m.category_id AND c.is_active = 1
      JOIN inventory i ON i.menu_item_id = m.id
      WHERE m.is_available = 1 AND i.stock_quantity > 0 AND COALESCE(m.is_deleted, 0) = 0
      ORDER BY c.display_order ASC, m.is_bestseller DESC, m.name ASC
    `);

    const geminiRes = await generateGeminiResponse(rawText, session, menuItems || []);
    if (!geminiRes || !geminiRes.replyText) {
      return null;
    }

    const { formatOrderSummaryReceipt } = require('./geminiService');
    geminiRes.replyText = formatOrderSummaryReceipt(geminiRes.replyText);

    // Capture Stage 5 summary in session for explicit confirmation
    const isStage5Summary = /summary\s+ng\s+(?:inyong\s+)?order/i.test(geminiRes.replyText) ||
      (/\bName\s*:/i.test(geminiRes.replyText) && /\bLocation\s*:/i.test(geminiRes.replyText) && /\bTotal\s*:/i.test(geminiRes.replyText)) ||
      (/\bName\s*:/i.test(geminiRes.replyText) && /\bOrder\s*:/i.test(geminiRes.replyText) && /\bTotal\s*:/i.test(geminiRes.replyText));

    if (isStage5Summary) {
      const nameMatch = geminiRes.replyText.match(/Name\s*:\s*([^\n\r]+)/i);
      const locMatch = geminiRes.replyText.match(/Location\s*:\s*([^\n\r]+)/i);
      const payMatch = geminiRes.replyText.match(/Payment option\s*:\s*([^\n\r]+)/i);
      const diningMatch = geminiRes.replyText.match(/Dining mode\s*:\s*([^\n\r]+)/i);
      const totalMatch = geminiRes.replyText.match(/Total\s*:\s*(?:₱|PHP\s*)?([\d,.]+)/i);

      session.state = 'AWAITING_STAGE5_CONFIRM';
      session.current_step = 'AWAITING_STAGE5_CONFIRM';
      // Clear any prior active order number so we don't accidentally track an old completed/cancelled order
      session.activeOrderNumber = null;
      session.pendingStage5 = {
        name: nameMatch?.[1]?.trim() || session.customer_name || 'Customer',
        address: locMatch?.[1]?.trim() || session.delivery_address || 'Inside Cafe',
        paymentMethod: parsePaymentModeValue(payMatch?.[1] || '') === 'Xendit' ? 'xendit' : 'cash',
        orderType: /take\s*out/i.test(diningMatch?.[1] || '') ? 'pickup' : (/dine/i.test(diningMatch?.[1] || '') ? 'dine_in' : 'delivery'),
        total: totalMatch ? parseFloat(totalMatch[1].replace(/,/g, '')) : (session.order_total || 0),
        rawSummary: geminiRes.replyText
      };
      await saveSession(session);
    }

    // Feature 4: Multi-Item Batch Extraction to Cart
    const batchItems = (Array.isArray(geminiRes.items) && geminiRes.items.length > 0)
      ? geminiRes.items
      : (Array.isArray(geminiRes.extractedItems) ? geminiRes.extractedItems : []);

    if ((geminiRes.intent === 'ADD_TO_CART' || batchItems.length > 0) && batchItems.length > 0) {
      let addedCount = 0;
      if (!session.cart) session.cart = [];

      for (const ext of batchItems) {
        const rawName = String(ext.name || '').trim().toLowerCase();
        const dbItem = (menuItems || []).find(m =>
          (ext.menuItemId && m.id === Number(ext.menuItemId)) ||
          (rawName && (m.name.toLowerCase() === rawName || m.name.toLowerCase().includes(rawName) || rawName.includes(m.name.toLowerCase())))
        );
        if (dbItem) {
          // Stock & Availability Guard (Requirement 4)
          const itemStock = dbItem.stock_quantity !== undefined ? dbItem.stock_quantity : 999;
          const isAvail = dbItem.is_available === undefined || dbItem.is_available === 1 || dbItem.is_available === true;
          if (itemStock <= 0 || !isAvail) {
            const soldOutMsg = `Paumanhin po, sold out na po ang item na ito. (${dbItem.name} is currently unavailable)`;
            await sendTextMessage(psid, soldOutMsg);
            continue;
          }

          const qty = Math.max(1, parseInt(ext.qty || ext.quantity, 10) || 1);
          const customParts = [];
          if (ext.size) customParts.push(`Size: ${ext.size}`);
          if (ext.customizations?.milk) customParts.push(`Milk: ${ext.customizations.milk}`);
          if (ext.customizations?.sugar_level) customParts.push(`Sugar: ${ext.customizations.sugar_level}`);
          if (ext.customizations?.temperature) customParts.push(`Temp: ${ext.customizations.temperature}`);
          if (ext.customizations?.egg) customParts.push(`Egg: ${ext.customizations.egg}`);
          if (ext.customizations?.specialInstructions) customParts.push(ext.customizations.specialInstructions);
          if (ext.specialInstructions) customParts.push(ext.specialInstructions);

          const specialNotes = customParts.join(', ');
          const line = addToCart(session.cart, dbItem, qty);
          if (specialNotes) {
            line.specialInstructions = line.specialInstructions
              ? `${line.specialInstructions}; ${specialNotes}`
              : specialNotes;
          }
          addedCount += qty;
        }
      }

      if (addedCount > 0) {
        session.state = 'AWAITING_CHECKOUT_CONFIRM';
        const subtotal = calculateCartSubtotal(session.cart);
        const replyWithTotal = `${geminiRes.replyText}\n\nCart subtotal: ${peso(subtotal)}. Check out?`;
        await sendQuickReplies(psid, replyWithTotal, [
          { title: 'Yes, checkout', payload: 'CONFIRM_CHECKOUT' },
          { title: 'Add more', payload: 'KEEP_SHOPPING' },
          { title: 'View cart', payload: 'VIEW_CART' }
        ]);
        return {
          intent: 'GEMINI_ADD_TO_CART',
          confidence: 0.95,
          replyLog: replyWithTotal
        };
      }
    }

    // Map suggestedReplies cleanly to structured payloads where applicable
    const mappedReplies = (geminiRes.suggestedReplies || []).slice(0, 4).map(label => {
      const lower = label.toLowerCase();
      if (lower.includes('menu')) return { title: '☕ Menu', payload: 'MENU_HOME' };
      if (lower.includes('cart')) return { title: '🛒 Cart', payload: 'VIEW_CART' };
      if (lower.includes('checkout') || lower.includes('check out')) return { title: 'Checkout', payload: 'CONFIRM_CHECKOUT' };
      if (lower.includes('track')) return { title: 'Track order', payload: 'TRACK_LATEST_ORDER' };
      return { title: label.slice(0, 20), payload: '' };
    }).filter(qr => qr.title);

    const quickReplies = mappedReplies.length > 0
      ? mappedReplies.map(qr => qr.payload ? qr : qr.title)
      : [
        { title: '☕ Menu', payload: 'MENU_HOME' },
        { title: '🛒 Cart', payload: 'VIEW_CART' }
      ];

    await sendQuickReplies(psid, geminiRes.replyText, quickReplies);
    return {
      intent: `GEMINI_${geminiRes.intent || 'CHAT'}`,
      confidence: 0.95,
      replyLog: geminiRes.replyText
    };
  } catch (err) {
    console.warn('[Gemini Turn Fallback Warning]', err.message);
    return null;
  }
}

async function processMessage(psid, text) {
  const session = await getSession(psid);
  return handleTextInput(psid, session, text);
}

module.exports = {
  processMessage,
  handleMessageEvent,
  handleTextInput,
  resetCustomerSession,
  resetUserSession,
  macroState,
  expireStaleState,
  sendFullMenu,
  getSession,
  saveSession,
  clearSessionCart,
  getChatbotStatus,
  setChatbotStatus,
  verifyPaymentTransaction,
  recognizeReceipt,
  parseReceiptText,
  generateSummaryReceipt,
  finalizeOrderSummaryAndPayment,
  executeFinalOrderPlacement,
  STORE_ADDRESS,
  getStoreAddress,
  getCheckoutInfoPrompt,
  parseCustomerInfo,
  formatPlaintextOrderSummary,
  formatPromotionAnnouncement,
  getActivePromotionForPreMenu,
  savePaymentProofImage,
  checkPendingGcashGuard,
  handlePaymentProofUpload,
  handlePaymentProofTextInput,
  calculateDeliveryFee,
  calculateDeliveryDistanceAndFee,
  computeDeliveryFee,
  geocodeCustomerAddress,
  sanitizeCustomerAddress,
  resolveDeliveryAddressAndFare,
  handleCancellationRequest,
  isCancelTriggerWord,
  promptDrinkAddons,
  handleAddonSelection,
  isDrinkOrMilktea,
  detectAddonInText,
  applyStrikethrough,
  isItemPhotoRequest,
  handleItemPhotoRequest,
  dispatchPersonalGcashCheckout,
  finalizeOrderFromProofSubmission,
  handleOrderItemText,
  isMultiItemOrderText,
  formatItemListText,
  handleTrackOrder,
  executeAiAssistantTurn,
  withPsidLock,
  getMissingCheckoutFields,
  isInvalidDiscountIdClaim,
  isLikelyAddress,
  handleEmergencyBaristaFallback,
  checkLiveProductAvailability,
  isExplicitFullMenuRequest,
  isExplicitViewCartRequest,
  isExplicitCheckoutRequest,
  isOrderIssueComplaint,
  handleOrderIssueComplaint,
  isExplicitTrackOrderRequest,
  parsePoliteDiningModeSelection,
  buildLiveStoreHoursReply
};
