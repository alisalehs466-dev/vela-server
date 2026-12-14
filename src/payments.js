'use strict';
// Payment gateway. Every money movement is a row in `transactions` keyed by an
// idempotency key, so a retried request can never charge twice.
//
// PAYMENTS_PROVIDER=sandbox (the only built-in provider) behaves like a real
// card processor — authorize, capture, void, refund, declines — but moves no
// money. Sandbox test cards:
//   4242 4242 4242 4242  always succeeds
//   4000 0000 0000 0002  declined when the ride is requested
//   4000 0000 0000 9995  insufficient funds when the ride is requested
//   4000 0000 0000 0341  authorizes, but the final capture fails
// For live payments, implement the same five functions against your processor
// (e.g. Stripe PaymentIntents with capture_method=manual) and collect cards
// with the processor's iOS SDK so card numbers never reach this server.

const crypto = require('crypto');
const db = require('./db');

const PROVIDER = process.env.PAYMENTS_PROVIDER || 'sandbox';
if (PROVIDER !== 'sandbox') {
  throw new Error(`PAYMENTS_PROVIDER=${PROVIDER} is not implemented. See src/payments.js.`);
}

// Which payment types riders may use (PAYMENT_METHODS, comma separated: card,apple_pay,paypal,cash).
// Production defaults to cash only: the sandbox moves no money, so a sandbox card on a real trip
// would leave the driver unpaid. Turn the others back on once a real processor is connected.
const ALL_TYPES = ['card', 'apple_pay', 'paypal', 'cash'];
const ALLOWED_TYPES = (process.env.PAYMENT_METHODS || (process.env.NODE_ENV === 'production' ? 'cash' : ALL_TYPES.join(',')))
  .split(',').map((t) => t.trim()).filter((t) => ALL_TYPES.includes(t));
if (!ALLOWED_TYPES.length) throw new Error('PAYMENT_METHODS must list at least one of: card, apple_pay, paypal, cash.');
const allows = (type) => ALLOWED_TYPES.includes(type || 'card');
/** True when riders can only pay cash, so nothing can be charged after a trip. */
const CASH_ONLY = ALLOWED_TYPES.every((t) => t === 'cash');

function luhn(num) {
  let sum = 0;
  let dbl = false;
  for (let i = num.length - 1; i >= 0; i--) {
    let d = Number(num[i]);
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function brandOf(num) {
  if (/^4/.test(num)) return 'Visa';
  if (/^(5[1-5]|2[2-7])/.test(num)) return 'Mastercard';
  if (/^3[47]/.test(num)) return 'Amex';
  if (/^(6011|65)/.test(num)) return 'Discover';
  return 'Card';
}

/** Validates a card and returns a token + display details. The number is not kept. */
function tokenizeCard({ number, expMonth, expYear, cvc }) {
  const num = String(number || '').replace(/\D/g, '');
  if (num.length < 13 || num.length > 19 || !luhn(num)) return { error: 'That card number isn’t valid.' };
  const m = Number(expMonth);
  let y = Number(expYear);
  if (y < 100) y += 2000;
  if (!(m >= 1 && m <= 12) || !y) return { error: 'Check the expiry date.' };
  const end = new Date(Date.UTC(y, m, 1));
  if (end <= new Date()) return { error: 'This card has expired.' };
  if (!/^\d{3,4}$/.test(String(cvc || ''))) return { error: 'Check the security code.' };
  const behavior = {
    '4000000000000002': 'decline',
    '4000000000009995': 'insufficient_funds',
    '4000000000000341': 'capture_fails',
  }[num] || 'ok';
  return {
    token: `pm_${crypto.randomBytes(10).toString('hex')}`,
    brand: brandOf(num),
    last4: num.slice(-4),
    expMonth: m,
    expYear: y,
    sandboxBehavior: behavior,
  };
}

/** How a payment method is shown to people. */
function label(m) {
  if (!m) return null;
  if (m.type === 'cash') return 'Cash';
  if (m.type === 'apple_pay') return 'Apple Pay';
  if (m.type === 'paypal') return `PayPal (${m.email})`;
  return `${m.brand} •••• ${m.last4}`;
}

/**
 * Wallets and cash. In sandbox mode Apple Pay and PayPal are linked without a
 * real account and always succeed; live mode needs an Apple Pay merchant id
 * and a PayPal business account (see DEPLOY.md). Cash never touches a processor.
 */
function linkWallet({ type, email }) {
  if (type === 'cash') return { type, brand: 'Cash' };
  if (type === 'apple_pay') return { type, brand: 'Apple Pay', sandboxBehavior: 'ok' };
  if (type === 'paypal') {
    const e = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return { error: 'Enter the email of your PayPal account.' };
    return { type, brand: 'PayPal', email: e, sandboxBehavior: 'ok' };
  }
  return { error: 'Unknown payment method.' };
}

function existing(key) {
  return key ? db.find('transactions', (t) => t.idempotencyKey === key) : null;
}

function record(fields) {
  return db.insert('transactions', {
    id: db.id('txn'),
    createdAt: db.now(),
    provider: PROVIDER,
    gatewayRef: `sb_${crypto.randomBytes(8).toString('hex')}`,
    ...fields,
  });
}

/** Places a hold for the quoted fare. */
function authorize({ method, amountCents, currency, rideId, userId, key }) {
  const prior = existing(key);
  if (prior) return prior;
  let status = 'succeeded';
  let failureReason = null;
  if (!method) { status = 'failed'; failureReason = 'No payment method'; }
  else if (method.sandboxBehavior === 'decline') { status = 'failed'; failureReason = 'Your card was declined.'; }
  else if (method.sandboxBehavior === 'insufficient_funds') { status = 'failed'; failureReason = 'Your card has insufficient funds.'; }
  return record({ type: 'authorization', status, failureReason, amountCents, currency, rideId, userId,
    methodId: method && method.id, methodLabel: method && label(method), idempotencyKey: key });
}

/** Takes the final fare from a hold. */
function capture({ auth, amountCents, key }) {
  const prior = existing(key);
  if (prior) return prior;
  const method = db.byId('paymentMethods', auth.methodId);
  let status = 'succeeded';
  let failureReason = null;
  if (!method || method.sandboxBehavior === 'capture_fails') { status = 'failed'; failureReason = 'The card issuer refused the final charge.'; }
  // Card networks allow capturing a little over the hold (tips, small detours); beyond that it needs a new charge.
  else if (amountCents > Math.round(auth.amountCents * 1.25)) { status = 'failed'; failureReason = 'Final fare is higher than the authorized amount.'; }
  return record({ type: 'capture', status, failureReason, amountCents, currency: auth.currency,
    rideId: auth.rideId, userId: auth.userId, methodId: auth.methodId, methodLabel: auth.methodLabel,
    parentId: auth.id, idempotencyKey: key });
}

/** Releases a hold without charging. */
function voidHold({ auth, key }) {
  const prior = existing(key);
  if (prior) return prior;
  return record({ type: 'void', status: 'succeeded', amountCents: auth.amountCents, currency: auth.currency,
    rideId: auth.rideId, userId: auth.userId, methodId: auth.methodId, methodLabel: auth.methodLabel,
    parentId: auth.id, idempotencyKey: key });
}

/** One-off charge (cancellation fee, paying an outstanding balance). */
function charge({ method, amountCents, currency, rideId, userId, key, reason }) {
  const prior = existing(key);
  if (prior) return prior;
  let status = 'succeeded';
  let failureReason = null;
  if (!method) { status = 'failed'; failureReason = 'No payment method'; }
  else if (['decline', 'insufficient_funds', 'capture_fails'].includes(method.sandboxBehavior)) {
    status = 'failed'; failureReason = 'Your card was declined.';
  }
  return record({ type: 'charge', status, failureReason, amountCents, currency, rideId, userId, reason,
    methodId: method && method.id, methodLabel: method && label(method), idempotencyKey: key });
}

function refund({ captureTx, amountCents, reason, key, adminId }) {
  const prior = existing(key);
  if (prior) return prior;
  return record({ type: 'refund', status: 'succeeded', amountCents, currency: captureTx.currency, reason, adminId,
    rideId: captureTx.rideId, userId: captureTx.userId, methodId: captureTx.methodId, methodLabel: captureTx.methodLabel,
    parentId: captureTx.id, idempotencyKey: key });
}

module.exports = { PROVIDER, ALLOWED_TYPES, CASH_ONLY, allows, label, linkWallet, tokenizeCard, authorize, capture, voidHold, charge, refund };
