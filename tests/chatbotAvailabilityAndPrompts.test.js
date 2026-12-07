const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const testDbPath = path.join(__dirname, 'test_chatbot_availability.sqlite');
if (fs.existsSync(testDbPath)) {
  try { fs.unlinkSync(testDbPath); } catch (_) {}
}
process.env.DB_FORCE_SQLITE = '1';
process.env.SQLITE_PATH = testDbPath;
process.env.NODE_ENV = 'test';

const db = require('../database/db');
const nlpEngine = require('../src/services/nlpEngine');
const messengerService = require('../src/services/messengerService');
const { getSession } = require('../src/services/sessionManager');
const systemSettingsService = require('../src/services/systemSettingsService');
const storeSettingsService = require('../src/services/storeSettingsService');

const sentMessages = [];
messengerService.callSendAPI = async (psid, messagePayload) => {
  sentMessages.push({ psid: String(psid), messagePayload });
  return { recipient_id: String(psid), message_id: `mid.avail.${Date.now()}` };
};

function clearSent() {
  sentMessages.length = 0;
}

test('Chatbot Product Availability Prompts, Live Menu Dispatch & Client-Side Store Config Suite', async (t) => {
  await db.initDatabase();

  await t.test('1. Non-cafe & non-menu items ("May hollowblocks po kayo?", "May chicken feet po kayo?") explicitly inform customer item is unavailable', async () => {
    const psid = 'TEST_AVAIL_NONMENU_1';
    const session = await getSession(psid);

    const hollow = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'May hollowblocks po kayo?');
    assert.strictEqual(hollow.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(hollow.replyLog, /wala po kaming hollowblocks/i);
    assert.doesNotMatch(hollow.replyLog, /Nandito po ako upang tulungan/i);

    const hallow = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'May hallow blocks po kayo?');
    assert.strictEqual(hallow.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(hallow.replyLog, /wala po kaming hallow blocks/i);

    const feet = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'May chicken feet po kayo?');
    assert.strictEqual(feet.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(feet.replyLog, /wala po kaming chicken feet/i);
    assert.doesNotMatch(feet.replyLog, /\*/, 'Must not leak raw markdown asterisks in Messenger plain text');

    // Whole-word check: "latte" MUST NOT falsely match "Platter A" ("p-latte-r")
    const latte = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'Meron ba kayong latte?');
    assert.strictEqual(latte.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(latte.replyLog, /wala po kaming latte/i);
    assert.doesNotMatch(latte.replyLog, /Platter A/i, 'Must NEVER falsely match "latte" inside "Platter A"');
    assert.match(latte.replyLog, /Caramel Macchiato|Drinks & Milktea/i, 'Should recommend coffee/drink alternatives');

    // Follow-up correction: "latte hindi platter A"
    const latteFix = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'latte hindi platter A');
    assert.strictEqual(latteFix.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(latteFix.replyLog, /wala po kaming latte/i);
    assert.doesNotMatch(latteFix.replyLog, /Nandito po ako upang tulungan/i);

    // Direct order phrases for non-existent item MUST explicitly inform customer item is unavailable
    for (const phrase of [
      'pa add nga ako ng latte',
      'Hello pa order po ng isang latte',
      'isang latte',
      'Gusto ko lang mag order ng isang latte'
    ]) {
      const r = await nlpEngine.handleEmergencyBaristaFallback(psid, session, phrase);
      assert.strictEqual(r.intent, 'PRODUCT_AVAILABILITY_INQUIRY', `Failed for "${phrase}"`);
      assert.match(r.replyLog, /wala po kaming latte/i, `Must clearly state latte is unavailable for "${phrase}"`);
      assert.match(r.replyLog, /Caramel Macchiato|Drinks & Milktea/i, `Must suggest drink alternatives for "${phrase}"`);
    }

    // Generic order phrase without a specific item must still ask for item name & qty
    const genericOrder = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'gusto ko mag order');
    assert.match(genericOrder.replyLog, /Pakisabi lamang po ang pangalan ng item at dami/i);

    // Direct order phrase for a REAL available menu item must route to cart ordering (not just "Opo! Available po")
    const realOrderSession = await getSession('TEST_REAL_ORDER_1');
    realOrderSession.cart = [];
    const realOrderRes = await nlpEngine.handleEmergencyBaristaFallback('TEST_REAL_ORDER_1', realOrderSession, 'pa order po ng 1 Classic Burger');
    assert.ok(realOrderSession.cart.length > 0, 'Real available item in direct order phrase must be added to cart');
    assert.notStrictEqual(realOrderRes.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
  });

  await t.test('2. Out-of-stock real menu item explicitly states out of stock & offers real available alternatives; available item confirms price', async () => {
    const [items] = await db.query(`SELECT id, name, price FROM menu_items WHERE is_available = 1 LIMIT 2`);
    assert.ok(items.length >= 2);
    const oosItem = items[0];
    const availItem = items[1];

    // Mark first item out of stock
    await db.query(`UPDATE menu_items SET is_available = 0, stock_quantity = 0 WHERE id = ?`, [oosItem.id]);

    const psid = 'TEST_AVAIL_OOS_1';
    const session = await getSession(psid);

    const oosRes = await nlpEngine.handleEmergencyBaristaFallback(psid, session, `Available pa ba ang ${oosItem.name}?`);
    assert.strictEqual(oosRes.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(oosRes.replyLog, /hindi po available \/ out of stock/i);
    assert.ok(oosRes.replyLog.includes(oosItem.name));

    const availRes = await nlpEngine.handleEmergencyBaristaFallback(psid, session, `Available pa ba ang ${availItem.name}?`);
    assert.strictEqual(availRes.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(availRes.replyLog, /Opo! Available po/i);
    assert.ok(availRes.replyLog.includes(availItem.name));

    // Restore item
    await db.query(`UPDATE menu_items SET is_available = 1, stock_quantity = 50 WHERE id = ?`, [oosItem.id]);
  });

  await t.test('3. "Patingin ako ng menu nyo" and "patingin nga ng menu nyo" dispatch REAL live menu instead of fake hardcoded bestsellers', async () => {
    clearSent();
    const psid = 'TEST_MENU_REAL_1';
    const session = await getSession(psid);

    const res1 = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'Patingin ako ng menu nyo');
    assert.strictEqual(res1.intent, 'BROWSE_MENU');
    const allTexts = sentMessages.map(m => m.messagePayload?.text || '').join('\n');
    assert.doesNotMatch(allTexts, /Beef Tapa|Crispy Chicken/i, 'Must NEVER send stale hardcoded bestseller blurb');
    assert.match(allTexts, /₱/, 'Must send actual live menu with PHP prices');

    clearSent();
    const res2 = await nlpEngine.handleTextInput(psid, session, 'patingin nga ng menu nyo');
    assert.strictEqual(res2.intent, 'BROWSE_MENU');
  });

  await t.test('4. "Dine in po" sets dining_mode to Dine In cleanly instead of generic greeting', async () => {
    clearSent();
    const psid = 'TEST_DINEIN_PO_1';
    const session = await getSession(psid);
    session.cart = [];

    const res = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'Dine in po');
    assert.strictEqual(session.dining_mode, 'Dine In');
    assert.strictEqual(res.intent, 'DINING_MODE_DINE_IN');
    assert.match(res.replyLog, /Dine In/i);
  });

  await t.test('5. "Hindi kayo open?" uses LIVE client-configured operating hours & address (never hardcoded 8:00 AM or Bulacan)', async () => {
    await storeSettingsService.updateStoreSettings({
      store_name: "Diner's Cafe Tondo",
      store_address: "Diner's Cafe, Tondo, Manila",
      max_delivery_radius_km: 3.0
    });
    await systemSettingsService.updateSystemSettings({
      store_status: 'CLOSED',
      store_open_time: '09:00:00',
      store_close_time: '21:00:00',
      is_manual_override: 1
    });

    const psid = 'TEST_LIVE_HOURS_1';
    const session = await getSession(psid);

    const closedReply = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'Hindi kayo open?');
    assert.match(closedReply.replyLog, /sarado/i);
    assert.match(closedReply.replyLog, /9:00 AM/i);
    assert.match(closedReply.replyLog, /9:00 PM/i);
    assert.match(closedReply.replyLog, /Tondo, Manila/i);
    assert.doesNotMatch(closedReply.replyLog, /8:00 AM|San Jose Del Monte|Bulacan/i);

    // Now test off-hours store-closed guard via full handleMessageEvent
    const offHoursHollow = await nlpEngine.handleMessageEvent(psid, 'Meron kayong hallowblocks', null);
    assert.strictEqual(offHoursHollow.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(offHoursHollow.replyLog, /wala po kaming hallowblocks/i);
    assert.match(offHoursHollow.replyLog, /9:00 AM/i);

    const offHoursDirectLatte = await nlpEngine.handleMessageEvent(psid, 'pa add nga ako ng latte', null);
    assert.strictEqual(offHoursDirectLatte.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(offHoursDirectLatte.replyLog, /wala po kaming latte/i);
    assert.match(offHoursDirectLatte.replyLog, /9:00 AM/i);

    // Flip live client config to OPEN and verify instant reflection
    await systemSettingsService.updateSystemSettings({
      store_status: 'OPEN',
      store_open_time: '10:00:00',
      store_close_time: '22:00:00',
      is_manual_override: 1
    });
    const openReply = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'Open po ba kayo?');
    assert.match(openReply.replyLog, /bukas po/i);
    assert.match(openReply.replyLog, /10:00 AM/i);
    assert.match(openReply.replyLog, /10:00 PM/i);
  });

  await t.test('6. Drink ordering confirms added item before add-ons prompt, and "Patingin po ng cart" / "patingin po ako ng cart" show cart instead of generic greeting', async () => {
    clearSent();
    const psid = 'TEST_CART_VIEW_FIX_1';
    const session = await getSession(psid);
    session.cart = [];
    session.dining_mode = null;
    session.orderType = null;
    session.state = 'ORDERING';

    // Step 1: Order Biscoff Cheesecake -> must confirm item name & price before add-ons prompt
    const [biscoffRows] = await db.query(`SELECT * FROM menu_items WHERE LOWER(name) LIKE '%biscoff%' LIMIT 1`);
    assert.ok(biscoffRows.length > 0, 'Biscoff item must exist in seeded menu');
    const addonPrompt = await nlpEngine.promptDrinkAddons(psid, session, biscoffRows[0], 1);
    assert.match(addonPrompt, /Naidagdag na po ang 1x Biscoff Cheesecake/i);
    assert.match(addonPrompt, /₱169\.00/);
    assert.match(addonPrompt, /Nais niyo po ba itong lagyan ng Add-ons/i);

    // Step 2: Decline add-ons with "Wala po" -> enters AWAITING_DINING_MODE
    await nlpEngine.handleAddonSelection(psid, session, 'Wala po');
    assert.strictEqual(session.state, 'AWAITING_DINING_MODE');
    assert.strictEqual(session.cart.length, 1);

    // Step 3: Ask "Patingin po ng cart" while in AWAITING_DINING_MODE -> MUST show cart, NEVER generic greeting
    clearSent();
    const viewRes1 = await nlpEngine.handleTextInput(psid, session, 'Patingin po ng cart');
    assert.strictEqual(viewRes1.intent, 'VIEW_CART');
    assert.match(viewRes1.replyLog, /Biscoff Cheesecake/i);
    assert.doesNotMatch(viewRes1.replyLog, /Nandito po ako upang tulungan/i);

    // Step 4: Ask "patingin po ako ng cart" via emergency fallback -> MUST also show cart
    clearSent();
    const viewRes2 = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'patingin po ako ng cart');
    assert.strictEqual(viewRes2.intent, 'VIEW_CART');
    assert.match(viewRes2.replyLog, /Biscoff Cheesecake/i);
    assert.doesNotMatch(viewRes2.replyLog, /Nandito po ako upang tulungan/i);
  });

  await t.test('7. Filler-word order phrase ("Sige nga pa order ako") does not treat "Sige" as a product, and checkout form ("Name / Phone number / Arriving time / note") never triggers Store Hours', async () => {
    clearSent();
    const psid = 'TEST_CHECKOUT_FORM_FIX_1';
    const session = await getSession(psid);

    // 7a. "Sige nga pa order ako" -> asks what item to order, NEVER "wala po kaming Sige"
    for (const fillerPhrase of ['Sige nga pa order ako', 'oo pa order po', 'ok pa add ako']) {
      const r = await nlpEngine.handleEmergencyBaristaFallback(psid, session, fillerPhrase);
      assert.doesNotMatch(r.replyLog, /wala po kaming/i, `Must not treat filler phrase "${fillerPhrase}" as an unavailable product`);
      assert.match(r.replyLog, /Pakisabi lamang po ang pangalan ng item at dami/i);
    }

    // 7b. Pick up selection with item in cart sets COLLECTING_CUSTOMER_INFO
    const [biscoffRows] = await db.query(`SELECT * FROM menu_items WHERE LOWER(name) LIKE '%biscoff%' LIMIT 1`);
    session.cart = [{ menuItemId: biscoffRows[0].id, id: biscoffRows[0].id, name: biscoffRows[0].name, price: Number(biscoffRows[0].price), quantity: 1 }];
    session.dining_mode = null;
    session.orderType = null;
    session.customer_name = null;
    session.contact_number = null;
    session.phone_number = null;
    session.arriving_time = null;
    session.notes = null;
    session.state = 'AWAITING_CHECKOUT_CONFIRM';

    clearSent();
    const pickupRes = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'Pick up');
    assert.strictEqual(session.dining_mode, 'Pick-up');
    assert.strictEqual(session.state, 'COLLECTING_CUSTOMER_INFO');
    assert.match(pickupRes.replyLog, /Phone number:/i);

    // 7c. Sending structured checkout form via fallback MUST parse customer info and NEVER reply with Store Hours!
    clearSent();
    const checkoutForm = `Name: Dave\nPhone number: 09281762895\nArriving time: 6 PM\nnote: Less ice`;
    const formRes = await nlpEngine.handleEmergencyBaristaFallback(psid, session, checkoutForm);
    assert.strictEqual(session.customer_name, 'Dave');
    assert.match(String(session.contact_number || session.phone_number || ''), /^(?:\+63|0)9281762895$/);
    assert.doesNotMatch(formRes.replyLog || '', /operating hours|bukas po ang/i, 'Checkout form must NEVER trigger Store Hours reply');
  });

  await t.test('8. "Check out na" and "Check out na kao" proceed cleanly to Dining Mode / Checkout (never generic greeting)', async () => {
    const [biscoffRows] = await db.query(`SELECT * FROM menu_items WHERE LOWER(name) LIKE '%biscoff%' LIMIT 1`);
    assert.ok(biscoffRows.length > 0);

    for (const phrase of ['Check out na', 'Check out na kao', 'checkout po', 'mag-checkout na ako']) {
      clearSent();
      const psid = `TEST_CHECKOUT_PHRASE_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const session = await getSession(psid);
      session.cart = [{ menuItemId: biscoffRows[0].id, id: biscoffRows[0].id, name: biscoffRows[0].name, price: Number(biscoffRows[0].price), quantity: 1 }];
      session.dining_mode = null;
      session.orderType = null;
      session.state = 'ordering';
      session.current_step = 'ordering';

      // Test both via handleTextInput and via emergency fallback
      const r1 = await nlpEngine.handleTextInput(psid, session, phrase);
      assert.match(r1.replyLog || '', /dining mode: Delivery, Pick-up, o Dine-in/i, `handleTextInput failed for "${phrase}"`);
      assert.doesNotMatch(r1.replyLog || '', /Nandito po ako upang tulungan/i);

      session.state = 'ordering';
      session.current_step = 'ordering';
      session.dining_mode = null;
      const r2 = await nlpEngine.handleEmergencyBaristaFallback(psid, session, phrase);
      assert.match(r2.replyLog || '', /dining mode: Delivery, Pick-up, o Dine-in/i, `fallback failed for "${phrase}"`);
      assert.doesNotMatch(r2.replyLog || '', /Nandito po ako upang tulungan/i);
    }

    // Ensure negation is NOT treated as checkout
    assert.strictEqual(nlpEngine.isExplicitCheckoutRequest('hindi pa checkout'), false);
    assert.strictEqual(nlpEngine.isExplicitCheckoutRequest('wag muna checkout'), false);
  });

  await t.test('9. 1-letter typo ("pa order nga ako ng isang biscoff chessecake") adds Biscoff Cheesecake, and "Cash po" / "Gcash po" in AWAITING_PAYMENT_MODE show Order Summary (never Payment FAQ)', async () => {
    // 9a. 1-letter typo order -> matches Biscoff Cheesecake and adds to cart!
    clearSent();
    const typoPsid = 'TEST_TYPO_BISCOFF_1';
    const typoSession = await getSession(typoPsid);
    typoSession.cart = [];
    const typoRes = await nlpEngine.handleEmergencyBaristaFallback(typoPsid, typoSession, 'pa order nga ako ng isang biscoff chessecake');
    assert.ok(typoSession.cart.length > 0, 'Biscoff Cheesecake must be added to cart despite 1-letter typo');
    assert.match(typoSession.cart[0].name, /Biscoff Cheesecake/i);
    assert.doesNotMatch(typoRes.replyLog || '', /wala po kaming/i, 'Must NOT say wala po kaming biscoff chessecake');

    // Verify "latte" STILL never falsely matches "Platter A"
    const latteStillBlocked = await nlpEngine.checkLiveProductAvailability('Meron ba kayong latte?');
    assert.strictEqual(latteStillBlocked.found, false);

    // 9b. "Cash po" in AWAITING_PAYMENT_MODE -> sets Cash & advances to Order Summary (never Payment FAQ!)
    const [biscoffRows] = await db.query(`SELECT * FROM menu_items WHERE LOWER(name) LIKE '%biscoff%' LIMIT 1`);
    for (const [replyPhrase, expectedMode] of [['Cash po', 'Cash'], ['Gcash po', 'GCash']]) {
      clearSent();
      const payPsid = `TEST_PAYMODE_${expectedMode}_${Date.now()}`;
      const paySession = await getSession(payPsid);
      paySession.cart = [{ menuItemId: biscoffRows[0].id, id: biscoffRows[0].id, name: biscoffRows[0].name, price: Number(biscoffRows[0].price), quantity: 1 }];
      paySession.dining_mode = 'Pick-up';
      paySession.orderType = 'pickup';
      paySession.customer_name = 'Francis';
      paySession.contact_number = '09281762895';
      paySession.phone_number = '09281762895';
      paySession.arriving_time = '9:30 PM';
      paySession.payment_mode = null;
      paySession.state = 'AWAITING_PAYMENT_MODE';
      paySession.current_step = 'AWAITING_PAYMENT_MODE';
      paySession.checkout_step = 'AWAITING_PAYMENT_MODE';

      const payRes = await nlpEngine.handleEmergencyBaristaFallback(payPsid, paySession, replyPhrase);
      assert.strictEqual(paySession.payment_mode, expectedMode, `Must set payment_mode=${expectedMode} for "${replyPhrase}"`);
      assert.doesNotMatch(payRes.replyLog || '', /Tumatanggap po kami ng Cash/i, `Must NEVER reply with Payment FAQ for "${replyPhrase}"`);
      assert.match(payRes.replyLog || '', /Order Summary|Biscoff Cheesecake|Francis/i, `Must advance to Order Summary for "${replyPhrase}"`);
    }
  });

  await t.test('10. NCR geocoding rejects out-of-NCR Visayas coordinates for "79 quezon st, Tondo manila, metromanila" + "angels burger", and retrying "Address: ..." in AWAITING_BOUNDARY_PICKUP_SWITCH never replies with Store Hours', async () => {
    const fareEngine = require('../src/services/fareEngine');

    // 10a. Mock Nominatim returning a bogus Cebu/Visayas result (~576 km away) for "angels burger"
    const seenQueries = [];
    const mockHttp = {
      async get(url, cfg) {
        seenQueries.push(cfg.params.q);
        // Simulate bogus Visayas match for generic chain landmark
        if (/angels burger/i.test(cfg.params.q)) {
          return {
            data: [{
              lat: '10.3157',
              lon: '123.8854',
              display_name: "Angel's Burger, Cebu City, Philippines"
            }]
          };
        }
        return { data: [] };
      }
    };

    const geo = await fareEngine.geocodeAddressWithLandmark(
      '79 quezon st, Tondo manila, metromanila',
      'angels burger',
      { httpClient: mockHttp }
    );
    assert.ok(seenQueries.some(q => /Metro Manila/i.test(q)), 'Must normalize "metromanila" to "Metro Manila"');
    assert.ok(seenQueries.some(q => /Tondo, Manila/i.test(q)), 'Must anchor landmark/address to Tondo, Manila');
    assert.ok(geo.latitude >= 14.30 && geo.latitude <= 14.88, `Resolved latitude ${geo.latitude} must stay inside Greater NCR (never Visayas 10.31)`);
    assert.ok(geo.longitude >= 120.85 && geo.longitude <= 121.25, `Resolved longitude ${geo.longitude} must stay inside Greater NCR`);

    // 10b. Submitting a revised "Address: 79 Quezon St, Tondo, Manila, Metro Manila" in AWAITING_BOUNDARY_PICKUP_SWITCH via fallback must NEVER trigger Store Hours
    const [biscoffRows] = await db.query(`SELECT * FROM menu_items WHERE LOWER(name) LIKE '%biscoff%' LIMIT 1`);
    clearSent();
    const psid = 'TEST_BOUNDARY_RETRY_1';
    const session = await getSession(psid);
    session.cart = [{ menuItemId: biscoffRows[0].id, id: biscoffRows[0].id, name: biscoffRows[0].name, price: Number(biscoffRows[0].price), quantity: 1 }];
    session.dining_mode = 'Delivery';
    session.orderType = 'delivery';
    session.customer_name = 'James';
    session.contact_number = '09929049723';
    session.phone_number = '09929049723';
    session.state = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
    session.current_step = 'AWAITING_BOUNDARY_PICKUP_SWITCH';
    session.checkout_step = 'AWAITING_BOUNDARY_PICKUP_SWITCH';

    const retryText = 'Address: 79 Quezon St, Tondo, Manila, Metro Manila\nlandmark ay sa angels burger';
    const retryRes = await nlpEngine.handleEmergencyBaristaFallback(psid, session, retryText);
    assert.doesNotMatch(retryRes.replyLog || '', /operating hours|bukas po ang/i, 'Revised delivery address must NEVER trigger Store Hours reply');
  });

  await t.test('11. "Tama po", "Oo, tama ito", and "Hindi po tama" in AWAITING_ADDRESS_CONFIRMATION work deterministically (never generic greeting)', async () => {
    const [biscoffRows] = await db.query(`SELECT * FROM menu_items WHERE LOWER(name) LIKE '%biscoff%' LIMIT 1`);

    for (const confirmPhrase of ['Tama po', 'Oo, tama ito', 'Yes po', 'Correct']) {
      clearSent();
      const psid = `TEST_ADDR_CONFIRM_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
      const session = await getSession(psid);
      session.cart = [{ menuItemId: biscoffRows[0].id, id: biscoffRows[0].id, name: biscoffRows[0].name, price: Number(biscoffRows[0].price), quantity: 1 }];
      session.dining_mode = 'Delivery';
      session.orderType = 'delivery';
      session.customer_name = 'James';
      session.contact_number = '09929049723';
      session.delivery_address = 'Quezon Street, Barangay 111, Tondo, Manila';
      session.delivery_fee = 57.21;
      session.state = 'AWAITING_ADDRESS_CONFIRMATION';
      session.current_step = 'AWAITING_ADDRESS_CONFIRMATION';
      session.checkout_step = 'AWAITING_ADDRESS_CONFIRMATION';

      const res = await nlpEngine.handleEmergencyBaristaFallback(psid, session, confirmPhrase);
      assert.strictEqual(session.state, 'AWAITING_DISCOUNT_CONFIRMATION', `Failed for "${confirmPhrase}"`);
      assert.match(res.replyLog || '', /Senior Citizen o PWD ID/i);
      assert.doesNotMatch(res.replyLog || '', /Nandito po ako upang tulungan/i);
    }

    // "Hindi po tama" must trigger address change (AWAITING_ADDRESS_RETRY), NOT confirm!
    clearSent();
    const negPsid = 'TEST_ADDR_NEG_1';
    const negSession = await getSession(negPsid);
    negSession.cart = [{ menuItemId: biscoffRows[0].id, id: biscoffRows[0].id, name: biscoffRows[0].name, price: Number(biscoffRows[0].price), quantity: 1 }];
    negSession.state = 'AWAITING_ADDRESS_CONFIRMATION';
    negSession.current_step = 'AWAITING_ADDRESS_CONFIRMATION';
    negSession.checkout_step = 'AWAITING_ADDRESS_CONFIRMATION';
    const negRes = await nlpEngine.handleEmergencyBaristaFallback(negPsid, negSession, 'Hindi po tama');
    assert.strictEqual(negSession.state, 'AWAITING_ADDRESS_RETRY');
    assert.doesNotMatch(negRes.replyLog || '', /Senior Citizen o PWD ID/i);
  });

  await t.test('12. Unreceived order complaint ("Hindi ko po na receive ung order ko po") and follow-up ("Anong pwedeng gawin?") escalate to Admin instead of prompting new order or generic greeting', async () => {
    clearSent();
    const psid = 'TEST_UNRECEIVED_ORDER_1';
    const session = await getSession(psid);
    session.activeOrderNumber = 'DNR-20261207-7946';
    session.customer_name = 'James';

    // 12a. Unreceived order complaint -> empathetic escalation referencing order #, NEVER "Pakisabi lamang po ang pangalan ng item at dami"
    const res1 = await nlpEngine.handleTextInput(psid, session, 'Hindi ko po na receive ung order ko po');
    assert.strictEqual(res1.intent, 'ORDER_ISSUE_COMPLAINT');
    assert.match(res1.replyLog || '', /Paumanhin po|escalate|Store Admin/i);
    assert.match(res1.replyLog || '', /DNR-20261207-7946/);
    assert.doesNotMatch(res1.replyLog || '', /Pakisabi lamang po ang pangalan ng item at dami/i);

    // 12b. Follow-up "Anong pwedeng gawin?" -> clear resolution steps, NEVER generic greeting
    clearSent();
    const res2 = await nlpEngine.handleTextInput(psid, session, 'Anong pwedeng gawin?');
    assert.strictEqual(res2.intent, 'ORDER_ISSUE_COMPLAINT');
    assert.match(res2.replyLog || '', /re-delivery|refund|Store Admin/i);
    assert.doesNotMatch(res2.replyLog || '', /Nandito po ako upang tulungan/i);

    // 12c. Persistent order issue record exists, deduplicates follow-up, and resolves cleanly
    const orderIssueService = require('../src/services/orderIssueService');
    const openIssues = await orderIssueService.getOpenOrderIssues();
    const matchedIssue = openIssues.find(i => i.order_number === 'DNR-20261207-7946');
    assert.ok(matchedIssue, 'Order issue must be persisted in order_issues table');
    assert.match(matchedIssue.message, /Hindi ko po na receive/i);
    assert.match(matchedIssue.message, /Anong pwedeng gawin/i);
    const resolved = await orderIssueService.resolveOrderIssue(matchedIssue.id, 'Admin');
    assert.strictEqual(resolved.updated, true);
    const afterResolve = await orderIssueService.getOpenOrderIssues();
    assert.ok(!afterResolve.some(i => i.id === matchedIssue.id), 'Resolved issue must leave open issues list');

    // 12d. Frontend SSE registration and Dashboard alert banner exist
    const apiJs = fs.readFileSync(path.join(__dirname, '../public/js/api.js'), 'utf8');
    const dashHtml = fs.readFileSync(path.join(__dirname, '../public/dashboard.html'), 'utf8');
    assert.ok(apiJs.includes("'ORDER_ISSUE_REPORTED'"));
    assert.ok(apiJs.includes("'ORDER_ISSUE_RESOLVED'"));
    assert.ok(apiJs.includes("'SHARED_ADDRESS_ALERT'"));
    assert.ok(dashHtml.includes('id="dashboard-order-issues-banner"'));

    // 12e. Positive receipt or normal order must NOT trigger complaint handler
    assert.strictEqual(nlpEngine.isOrderIssueComplaint('Natanggap ko na po ang order ko', '', session), false);
    assert.strictEqual(nlpEngine.isOrderIssueComplaint('pa order ako ng 1 Classic Burger', '', session), false);
  });

  await t.test('13. Multi-item direct order ("1 biscoff cheesecake, 1 oreo milktea") adds items in fallback, and Order Status updates ("Update sa order ko", "#DNR-...") return live order status', async () => {
    // 13a. Multi-item direct order via emergency fallback -> BATCH_CART_ADD, never generic greeting
    clearSent();
    const multiPsid = 'TEST_MULTI_ITEM_FALLBACK_1';
    const multiSession = await getSession(multiPsid);
    multiSession.cart = [];
    const multiRes = await nlpEngine.handleEmergencyBaristaFallback(multiPsid, multiSession, '1 biscoff cheesecake, 1 oreo milktea');
    assert.strictEqual(multiRes.intent, 'BATCH_CART_ADD');
    assert.ok(multiSession.cart.length >= 1, 'At least Biscoff Cheesecake / Oreo item must be added to cart');
    assert.doesNotMatch(multiRes.replyLog || '', /Nandito po ako upang tulungan/i);

    // 13b. Seed an active order #DNR-20261207-3144 for customer and test all 3 status inquiries from screenshot
    const trackPsid = 'TEST_TRACK_ORDER_LIVE_1';
    const [custIns] = await db.query(
      `INSERT INTO customers (psid, first_name, last_name) VALUES (?, 'Sam', 'Tester')`,
      [trackPsid]
    );
    const custId = custIns.insertId;
    await db.query(
      `INSERT INTO orders (order_number, customer_id, order_type, dining_mode, status, subtotal, delivery_fee, total_amount, payment_status)
       VALUES ('DNR-20261207-3144', ?, 'delivery', 'Delivery', 'pending', 169.00, 57.21, 226.21, 'pending')`,
      [custId]
    );
    const trackSession = await getSession(trackPsid);

    for (const trackPhrase of [
      'Update sa order ko',
      'Ano na update sa order ko, nag order na ako diba',
      'Ano update sa order #DNR-20261207-3144',
      'naka order na ko ah'
    ]) {
      clearSent();
      const tr = await nlpEngine.handleEmergencyBaristaFallback(trackPsid, trackSession, trackPhrase);
      assert.strictEqual(tr.intent, 'TRACK_ORDER', `Failed for "${trackPhrase}"`);
      assert.match(tr.replyLog || '', /DNR-20261207-3144/, `Must return live order number for "${trackPhrase}"`);
      assert.match(tr.replyLog || '', /Pending Approval/i, `Must show live Pending Approval status for "${trackPhrase}"`);
      assert.doesNotMatch(tr.replyLog || '', /Pakisabi lamang po ang pangalan ng item at dami/i);
    }
  });

  await t.test('14. Bare & newline-separated menu item names ("Garlic shrimp pizza\\nHungarian pizza") add items to cart cleanly (never generic greeting)', async () => {
    clearSent();
    const psid = 'TEST_NEWLINE_PIZZA_1';
    const session = await getSession(psid);
    session.cart = [];

    const res = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'Garlic shrimp pizza\nHungarian pizza');
    assert.strictEqual(res.intent, 'BATCH_CART_ADD');
    assert.strictEqual(session.cart.length, 2, 'Both Garlic Shrimp Pizza and Hungarian Pizza must be added to cart');
    assert.ok(session.cart.some(c => /Garlic Shrimp Pizza/i.test(c.name)));
    assert.ok(session.cart.some(c => /Hungarian Pizza/i.test(c.name)));
    assert.doesNotMatch(res.replyLog || '', /Nandito po ako upang tulungan/i);

    // Single bare drink name ("Biscoff Cheesecake") adds to cart & prompts add-ons
    clearSent();
    const psid2 = 'TEST_BARE_DRINK_1';
    const session2 = await getSession(psid2);
    session2.cart = [];
    const res2 = await nlpEngine.handleEmergencyBaristaFallback(psid2, session2, 'Biscoff Cheesecake');
    assert.strictEqual(res2.intent, 'ORDER_ITEM');
    assert.strictEqual(session2.cart.length, 1);
    assert.match(res2.replyLog || '', /Naidagdag na po ang 1x Biscoff Cheesecake/i);
  });

  await t.test('15. Newline 1-letter typo ("Garlic shrimp pizza\\nHugarian pizza") adds both pizzas cleanly without ** asterisks, and "Yes" in AWAITING_CHECKOUT_CONFIRM proceeds to Dining Mode', async () => {
    clearSent();
    const psid = 'TEST_TYPO_PIZZA_YES_1';
    const session = await getSession(psid);
    session.cart = [];
    session.dining_mode = null;
    session.orderType = null;

    // 15a. "Hugarian pizza" (missing 'n') still matches Hungarian Pizza & adds both without raw ** markdown
    const res = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'Garlic shrimp pizza\nHugarian pizza');
    assert.strictEqual(res.intent, 'BATCH_CART_ADD');
    assert.strictEqual(session.cart.length, 2);
    assert.ok(session.cart.some(c => /Garlic Shrimp Pizza/i.test(c.name)));
    assert.ok(session.cart.some(c => /Hungarian Pizza/i.test(c.name)));
    assert.doesNotMatch(res.replyLog || '', /\*\*/, 'Cart update reply must not contain raw markdown ** asterisks');
    assert.strictEqual(session.state, 'AWAITING_CHECKOUT_CONFIRM');

    // 15b. Replying "Yes" in AWAITING_CHECKOUT_CONFIRM proceeds directly to Dining Mode (never generic greeting)
    clearSent();
    const yesRes = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'Yes');
    assert.match(yesRes.replyLog || '', /dining mode: Delivery, Pick-up, o Dine-in/i);
    assert.doesNotMatch(yesRes.replyLog || '', /Nandito po ako upang tulungan/i);
  });

  await t.test('16. Multi-item order with unavailable item ("pa order nga ng biscoff cheesecake  and isang americano") reports missing item, "Asan ang americano?" explains instead of generic greeting, and unavailable coffee list uses proper grammar & coffee-first order', async () => {
    clearSent();
    const psid = 'TEST_MULTI_UNAVAIL_AMERICANO_1';
    const session = await getSession(psid);
    session.cart = [];

    // 16a. "May latte po kayo?" -> coffee-first suggestions, natural Tagalog "at" grammar, no contradictory cafe spiel
    const latteRes = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'May latte po kayo?');
    assert.strictEqual(latteRes.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(latteRes.replyLog, /wala po kaming latte sa menu ng Diner's Cafe/i);
    assert.doesNotMatch(latteRes.replyLog, /nagse-serve po kami ng freshly prepared drinks/i);
    assert.match(latteRes.replyLog, /Caramel Macchiato \(₱149\.00\).*, at /i);

    // 16b. "pa order nga ng biscoff cheesecake  and isang americano" -> adds Biscoff Cheesecake AND explicitly reports americano is unavailable
    clearSent();
    const mixedOrderRes = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'pa order nga ng biscoff cheesecake  and isang americano');
    assert.strictEqual(mixedOrderRes.intent, 'BATCH_CART_ADD');
    assert.strictEqual(session.cart.length, 1);
    assert.match(session.cart[0].name, /Biscoff Cheesecake/i);
    assert.match(mixedOrderRes.replyLog || '', /Biscoff Cheesecake/i);
    assert.match(mixedOrderRes.replyLog || '', /wala po kaming americano/i);
    assert.match(mixedOrderRes.replyLog || '', /Caramel Macchiato/i);

    // 16c. Follow-up "Asan ang americano?" -> explains why it wasn't added instead of generic greeting
    clearSent();
    const whereRes = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'Asan ang americano?');
    assert.strictEqual(whereRes.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(whereRes.replyLog || '', /wala po kaming americano/i);
    assert.match(whereRes.replyLog || '', /hindi po ito naidagdag/i);
    assert.doesNotMatch(whereRes.replyLog || '', /Magandang araw po! Nandito po ako upang tulungan/i);

    // 16d. Follow-up "Asan ang biscoff cheesecake?" -> confirms it is already in cart
    clearSent();
    const whereInCartRes = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'Asan ang biscoff cheesecake?');
    assert.match(whereInCartRes.replyLog || '', /Nasa inyong cart na po ang 1x Biscoff Cheesecake/i);

    // 16e. "Asan ang americano?" even while in AWAITING_DRINK_ADDON state -> still answers cleanly
    clearSent();
    session.state = 'AWAITING_DRINK_ADDON';
    session.current_step = 'AWAITING_DRINK_ADDON';
    const addonWhereRes = await nlpEngine.handleTextInput(psid, session, 'Asan ang americano?');
    assert.strictEqual(addonWhereRes.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(addonWhereRes.replyLog || '', /wala po kaming americano/i);
    assert.doesNotMatch(addonWhereRes.replyLog || '', /Nandito po ako upang tulungan/i);
  });

  await t.test('17. "Padagdag ako ng shirmp pizza at isang platter A" adds both Shrimp Pizza & Platter A instead of generic greeting', async () => {
    clearSent();
    const psid = 'TEST_PADAGDAG_SHRIMP_PLATTER_1';
    const session = await getSession(psid);
    session.cart = [];

    const res = await nlpEngine.handleEmergencyBaristaFallback(psid, session, 'Padagdag ako ng shirmp pizza at isang platter A');
    assert.strictEqual(res.intent, 'BATCH_CART_ADD');
    assert.strictEqual(session.cart.length, 2, 'Both Shrimp Pizza and Platter A must be added to cart');
    assert.ok(session.cart.some(c => /Shrimp Pizza/i.test(c.name)), 'Must match Shrimp Pizza despite typo "shirmp"');
    assert.ok(session.cart.some(c => /^Platter A$/i.test(c.name)), 'Must match Platter A');
    assert.doesNotMatch(res.replyLog || '', /Magandang araw po! Nandito po ako upang tulungan/i);

    // Single-item "Padagdag ako ng platter A" also routes cleanly to cart add
    clearSent();
    const psid2 = 'TEST_PADAGDAG_SINGLE_1';
    const session2 = await getSession(psid2);
    session2.cart = [];
    const singleRes = await nlpEngine.handleEmergencyBaristaFallback(psid2, session2, 'Padagdag ako ng platter A');
    assert.ok(session2.cart.some(c => /^Platter A$/i.test(c.name)), 'Single padagdag order must add Platter A');
    assert.doesNotMatch(singleRes.replyLog || '', /Magandang araw po! Nandito po ako upang tulungan/i);
  });

  await t.test('18. Trailing quantity orders ("choco java chips isa", "classic burger dalawa", "latte isa") work cleanly without breaking "Two Two"', async () => {
    // 18a. "choco java chips isa" -> adds 1x Choco Java Chips and prompts drink add-ons
    clearSent();
    const psid1 = 'TEST_TRAILING_QTY_DRINK_1';
    const session1 = await getSession(psid1);
    session1.cart = [];
    const drinkRes = await nlpEngine.handleEmergencyBaristaFallback(psid1, session1, 'choco java chips isa');
    assert.strictEqual(drinkRes.intent, 'ORDER_ITEM');
    assert.strictEqual(session1.cart.length, 1);
    assert.match(session1.cart[0].name, /Choco Java Chips/i);
    assert.strictEqual(session1.cart[0].quantity, 1);
    assert.match(drinkRes.replyLog || '', /Naidagdag na po ang 1x Choco Java Chips/i);
    assert.doesNotMatch(drinkRes.replyLog || '', /Magandang araw po! Nandito po ako upang tulungan/i);

    // 18b. "classic burger dalawa" -> adds 2x Classic Burger
    clearSent();
    const psid2 = 'TEST_TRAILING_QTY_FOOD_1';
    const session2 = await getSession(psid2);
    session2.cart = [];
    const foodRes = await nlpEngine.handleEmergencyBaristaFallback(psid2, session2, 'classic burger dalawa');
    assert.strictEqual(foodRes.intent, 'BATCH_CART_ADD');
    assert.strictEqual(session2.cart.length, 1);
    assert.match(session2.cart[0].name, /Classic Burger/i);
    assert.strictEqual(session2.cart[0].quantity, 2);

    // 18c. "latte isa" -> reports latte is unavailable instead of generic greeting
    clearSent();
    const unavailRes = await nlpEngine.handleEmergencyBaristaFallback(psid2, session2, 'latte isa');
    assert.strictEqual(unavailRes.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(unavailRes.replyLog || '', /wala po kaming latte/i);
    assert.doesNotMatch(unavailRes.replyLog || '', /Magandang araw po! Nandito po ako upang tulungan/i);

    // 18d. Exact menu item "Two Two" must NOT lose its second word
    clearSent();
    const psid3 = 'TEST_TRAILING_QTY_TWOTWO_1';
    const session3 = await getSession(psid3);
    session3.cart = [];
    const twoRes = await nlpEngine.handleEmergencyBaristaFallback(psid3, session3, 'Two Two');
    assert.strictEqual(session3.cart.length, 1);
    assert.match(session3.cart[0].name, /^Two Two$/i);
    assert.strictEqual(session3.cart[0].quantity, 1);
  });

  await t.test('19. Bare parenthetical base names ("Burger steak") and glued unit counts ("1 burger steak 2pcs", "burger steak 2pcs") match Burger Steak (2 pcs) cleanly', async () => {
    // 19a. Bare "Burger steak" -> adds 1x Burger Steak (2 pcs) instead of generic greeting
    clearSent();
    const psid1 = 'TEST_BURGER_STEAK_BARE_1';
    const session1 = await getSession(psid1);
    session1.cart = [];
    const bareRes = await nlpEngine.handleEmergencyBaristaFallback(psid1, session1, 'Burger steak');
    assert.strictEqual(bareRes.intent, 'BATCH_CART_ADD');
    assert.strictEqual(session1.cart.length, 1);
    assert.match(session1.cart[0].name, /Burger Steak \(2 pcs\)/i);
    assert.strictEqual(session1.cart[0].quantity, 1);
    assert.doesNotMatch(bareRes.replyLog || '', /Magandang araw po! Nandito po ako upang tulungan/i);

    // 19b. "1 burger steak 2pcs" -> adds 1x Burger Steak (2 pcs), NEVER "wala po kaming burger steak 2pcs"
    clearSent();
    const psid2 = 'TEST_BURGER_STEAK_2PCS_1';
    const session2 = await getSession(psid2);
    session2.cart = [];
    const gluedRes = await nlpEngine.handleEmergencyBaristaFallback(psid2, session2, '1 burger steak 2pcs');
    assert.strictEqual(gluedRes.intent, 'BATCH_CART_ADD');
    assert.strictEqual(session2.cart.length, 1);
    assert.match(session2.cart[0].name, /Burger Steak \(2 pcs\)/i);
    assert.strictEqual(session2.cart[0].quantity, 1);
    assert.doesNotMatch(gluedRes.replyLog || '', /wala po kaming/i);

    // 19c. "burger steak 2pcs" (no leading 1) -> adds 1x (NOT 2x!) Burger Steak (2 pcs)
    clearSent();
    const psid3 = 'TEST_BURGER_STEAK_2PCS_NOQTY_1';
    const session3 = await getSession(psid3);
    session3.cart = [];
    const noQtyRes = await nlpEngine.handleEmergencyBaristaFallback(psid3, session3, 'burger steak 2pcs');
    assert.strictEqual(noQtyRes.intent, 'BATCH_CART_ADD');
    assert.strictEqual(session3.cart.length, 1);
    assert.match(session3.cart[0].name, /Burger Steak \(2 pcs\)/i);
    assert.strictEqual(session3.cart[0].quantity, 1);

    // 19d. Availability question "May burger steak 2pcs po kayo?" confirms availability
    clearSent();
    const availRes = await nlpEngine.handleEmergencyBaristaFallback(psid3, session3, 'May burger steak 2pcs po kayo?');
    assert.strictEqual(availRes.intent, 'PRODUCT_AVAILABILITY_INQUIRY');
    assert.match(availRes.replyLog || '', /Opo! Available po ang aming Burger Steak \(2 pcs\)/i);
  });

  t.after(() => {
    if (fs.existsSync(testDbPath)) {
      try { fs.unlinkSync(testDbPath); } catch (_) {}
    }
  });
});
