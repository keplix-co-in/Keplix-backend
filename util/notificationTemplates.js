/**
 * notificationTemplates.js
 *
 * One entry per notification event. Every entry is keyed by a stable type
 * constant and renders `{ type, title, body, data }` from a plain variables
 * object.
 *
 * Why this file exists:
 *  - The copy used to live inline at ~25 call sites, so the same event could be
 *    worded three different ways and nobody could read the whole set.
 *  - Three separate events all rendered the title "Booking Cancelled", so a
 *    customer whose booking a vendor cancelled and a vendor whose customer
 *    cancelled saw identical notifications.
 *  - Interpolations were unguarded: `₹${payment.vendorAmount}` rendered
 *    "₹undefined" whenever the column was null, and
 *    `is now ${status}` leaked the raw enum ("is now service_completed").
 *
 * Rules every template here follows:
 *  - Sentence case titles, no emoji, no exclamation marks, one consistent voice.
 *  - No interpolation can ever produce the literal text "undefined", "null" or
 *    "NaN". Missing values either fall back to neutral wording or the clause
 *    containing them is dropped entirely.
 *  - No raw enum value is ever shown to a human.
 *  - `data` always carries enough for tap-to-navigate (type + bookingId /
 *    conversationId), because both apps route the tap off `data`.
 */

// ---------------------------------------------------------------------------
// Type constants
// ---------------------------------------------------------------------------

export const NOTIFICATION_TYPES = {
  // Booking lifecycle -- customer facing
  BOOKING_REQUEST_ACCEPTED: 'BOOKING_REQUEST_ACCEPTED',
  BOOKING_REQUEST_DECLINED: 'BOOKING_REQUEST_DECLINED',
  BOOKING_STATUS_UPDATED: 'BOOKING_STATUS_UPDATED',
  BOOKING_CONFIRMED: 'BOOKING_CONFIRMED',
  SERVICE_COMPLETED: 'SERVICE_COMPLETED',
  BOOKING_CANCELLED_BY_VENDOR: 'BOOKING_CANCELLED_BY_VENDOR',
  BOOKING_AUTO_DECLINED: 'BOOKING_AUTO_DECLINED',
  SERVICE_STARTED: 'SERVICE_STARTED',
  BOOKING_EXPIRED: 'BOOKING_EXPIRED',
  BOOKING_NO_SHOW_REFUNDED: 'BOOKING_NO_SHOW_REFUNDED',
  SERVICE_AUTO_CONFIRMED: 'SERVICE_AUTO_CONFIRMED',

  // Booking lifecycle -- vendor facing
  NEW_BOOKING_ALERT: 'NEW_BOOKING_ALERT',
  BOOKING_CANCELLED_BY_CUSTOMER: 'BOOKING_CANCELLED_BY_CUSTOMER',
  BOOKING_REQUEST_EXPIRED: 'BOOKING_REQUEST_EXPIRED',
  SERVICE_TIME_ARRIVED: 'SERVICE_TIME_ARRIVED',
  BOOKING_MISSED_EXPIRED: 'BOOKING_MISSED_EXPIRED',
  // Sent to the vendor once a booking is paid and ready to work on. It says
  // nothing about payment or amount on purpose: owner decision 2026-11-03 --
  // only Keplix needs to know the customer paid, the vendor just needs to
  // know the job is on. Replaces PAYMENT_RECEIVED for vendors.
  BOOKING_READY: 'BOOKING_READY',

  // Money
  // No longer sent (see BOOKING_READY). Kept so old rows still render and so
  // the vendor notification list can filter them out by name.
  PAYMENT_RECEIVED: 'PAYMENT_RECEIVED',
  PAYOUT_SETTLED: 'PAYOUT_SETTLED',
  // Security A-023: sent when a vendor's payout bank/UPI details change.
  PAYOUT_ACCOUNT_CHANGED: 'PAYOUT_ACCOUNT_CHANGED',
  REFUND_ISSUED: 'REFUND_ISSUED',
  REFUND_UNDER_REVIEW: 'REFUND_UNDER_REVIEW',
  REFUND_FAILED: 'REFUND_FAILED',
  PAYMENT_REFUNDED_BOOKING_INACTIVE: 'PAYMENT_REFUNDED_BOOKING_INACTIVE',

  // Early start
  EARLY_START_REQUEST: 'EARLY_START_REQUEST',
  EARLY_START_DECLINED: 'EARLY_START_DECLINED',
  EARLY_START_ACCEPTED: 'EARLY_START_ACCEPTED',

  // Chat
  NEW_MESSAGE: 'NEW_MESSAGE',

  // Dispute
  SERVICE_DISPUTED: 'SERVICE_DISPUTED',
  DISPUTE_RESOLVED_CUSTOMER: 'DISPUTE_RESOLVED_CUSTOMER',
  DISPUTE_RESOLVED_VENDOR_NOTICE: 'DISPUTE_RESOLVED_VENDOR_NOTICE',

  // Pricing v2 (docs/PRICING_V2_API.md section 7). Lowercase values because
  // the contract fixes them and the mobile apps route on data.type.
  // Lower snake case ON PURPOSE (docs/PRICING_V2_API.md section 7), unlike
  // the UPPERCASE types above: the contract names them this way and both
  // apps match push types case-insensitively. Do not "normalise" one set.
  JOB_CHECKED_IN: 'job_checked_in',
  JOB_STARTED_EARLY: 'job_started_early',
  EXTRA_WORK_REQUESTED: 'extra_work_requested',
  EXTRA_WORK_DECIDED: 'extra_work_decided',
  EXTRA_WORK_CALL_REQUESTED: 'extra_work_call_requested',
  FINAL_BILL_ISSUED: 'final_bill_issued',
  FINAL_BILL_VOIDED: 'final_bill_voided',
  WORK_COMPLETED: 'work_completed',
  FINAL_BILL_REMINDER: 'final_bill_reminder',
  // Owner decision 2026-11-21: a ₹0 final bill is auto-closed as paid
  // (Razorpay cannot charge ₹0), so the customer gets "nothing to pay".
  FINAL_BILL_NO_CHARGE: 'final_bill_no_charge',
  // Pay-the-garage decision 2026-11-22: the garage confirms it was paid directly.
  FINAL_BILL_MARKED_PAID: 'final_bill_marked_paid',
  // Garage subscription reminders (docs/SUBSCRIPTIONS_API.md); sent to the vendor.
  SUBSCRIPTION_REMINDER: 'subscription_reminder',
};

// ---------------------------------------------------------------------------
// Guarded interpolation helpers
//
// Every one of these is total: given anything at all (including undefined,
// null, NaN, {} or []) it returns a string that is safe to show a human.
// ---------------------------------------------------------------------------

/** Trimmed string, or '' for anything that is not usable text. */
const text = (value) => {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
};

/**
 * Service name for a standalone position ("your booking for X"), with a neutral
 * fallback -- never "undefined".
 */
export const serviceName = (value) => text(value) || 'your service';

/**
 * Service name for a position that already has an article or possessive in
 * front of it ("Your X booking", "the X booking"). The fallback is the bare
 * noun so the sentence does not read "Your your service booking".
 */
export const serviceNoun = (value) => text(value) || 'service';

/** Customer name with a neutral fallback. */
const customerName = (value) => text(value) || 'A customer';

/**
 * "₹1,20,000" for a finite, non-negative number; '' for anything else.
 *
 * Returning '' rather than a placeholder is deliberate: callers drop the whole
 * clause when there is no amount, because inventing "₹0" would be a lie about
 * money.
 */
export const formatAmount = (value) => {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return '';
  return `₹${n.toLocaleString('en-IN')}`;
};

/** Locale date string, or '' if the input is not a real date. */
const formatDate = (value) => {
  if (value === null || value === undefined || value === '') return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-IN');
};

/**
 * Human phrase for a booking status enum. Never leaks the raw value: an
 * unrecognised or missing status returns '' and the caller words the sentence
 * without it.
 */
const STATUS_PHRASES = {
  pending: 'awaiting confirmation',
  confirmed: 'confirmed',
  accepted: 'confirmed',
  in_progress: 'in progress',
  service_completed: 'completed by the workshop, awaiting your confirmation',
  completed: 'completed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  rejected: 'declined',
  expired: 'expired',
  disputed: 'under review',
};

export const statusPhrase = (status) => STATUS_PHRASES[text(status).toLowerCase()] || '';

/**
 * Truncate a chat message for a push preview on a word boundary.
 *
 * `message_text.slice(0, 50)` used to cut mid-word ("Can you check the brake
 * pads on the fro"). This backs up to the last space instead and appends an
 * ellipsis, and collapses newlines so a multi-line message stays one line.
 */
export const previewText = (value, maxLength = 50) => {
  const raw = text(value).replace(/\s+/g, ' ');
  if (!raw) return '';
  if (raw.length <= maxLength) return raw;
  const clipped = raw.slice(0, maxLength);
  const lastSpace = clipped.lastIndexOf(' ');
  // Only honour the word boundary if it leaves a sensible amount of text --
  // a single very long word would otherwise truncate to nothing.
  const base = lastSpace > maxLength * 0.5 ? clipped.slice(0, lastSpace) : clipped;
  return `${base.replace(/[\s.,;:!?-]+$/, '')}...`;
};

/** Join sentence fragments, dropping empty ones, into one clean string. */
const join = (...parts) => parts.filter((p) => text(p) !== '').join(' ');

/** Strip undefined/null entries so they never reach the push payload. */
const payload = (obj) => {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined && v !== null && v !== '') out[k] = v;
  }
  return out;
};

const bookingData = (type, vars = {}, extra = {}) =>
  payload({
    type,
    bookingId: vars.bookingId ?? null,
    ...extra,
  });

const T = NOTIFICATION_TYPES;

// Pricing v2 copy helpers. "The garage" / "your booking" keep every sentence
// readable when a name or id is missing.
const garageName = (value) => text(value) || 'The garage';
const bookingRef = (id) => (text(id) ? `booking #${text(id)}` : 'your booking');
const bookingLabel = (id) => (text(id) ? `Booking #${text(id)}` : 'Your booking');
const countOrNull = (value) => (Number.isInteger(value) && value >= 0 ? value : null);
/** "₹7,800" or "₹2,800.50": bills carry paise, so show 2 decimals when present. */
const billAmount = (value) => {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '';
  const hasPaise = Math.round(n * 100) % 100 !== 0;
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: hasPaise ? 2 : 0, maximumFractionDigits: 2 })}`;
};

// ---------------------------------------------------------------------------
// The registry
//
// Each value is (vars) => { type, title, body, data }. Calling any of them with
// no arguments at all must still produce readable copy -- that is asserted in
// tests/util/notificationTemplates.test.js.
// ---------------------------------------------------------------------------

export const notificationTemplates = {
  // --- Booking lifecycle: customer facing ---------------------------------

  [T.BOOKING_REQUEST_ACCEPTED]: (v = {}) => ({
    type: T.BOOKING_REQUEST_ACCEPTED,
    title: 'Request accepted',
    body: `Your ${serviceNoun(v.serviceName)} request was accepted. You can now complete the payment.`,
    data: bookingData(T.BOOKING_REQUEST_ACCEPTED, v),
  }),

  // The vendor may now give a reason (respondToServiceRequest stores it in
  // vendor_reject_reason). It is the vendor's own free text, so it is quoted
  // as theirs, previewed to a push-sized length, and the clause is dropped
  // entirely when there is none -- a bare decline reads exactly as before.
  [T.BOOKING_REQUEST_DECLINED]: (v = {}) => {
    const reason = previewText(v.reason, 120).replace(/[.\s]+$/, '');
    return {
      type: T.BOOKING_REQUEST_DECLINED,
      title: 'Request declined',
      body: join(
        `Your ${serviceNoun(v.serviceName)} request was declined by the workshop.`,
        reason ? `Their reason: "${reason}".` : '',
        'You can book another provider.'
      ),
      data: bookingData(T.BOOKING_REQUEST_DECLINED, v),
    };
  },

  [T.BOOKING_STATUS_UPDATED]: (v = {}) => {
    const phrase = statusPhrase(v.status);
    return {
      type: T.BOOKING_STATUS_UPDATED,
      title: 'Booking updated',
      body: phrase
        ? `Your booking for ${serviceName(v.serviceName)} is now ${phrase}.`
        : `Your booking for ${serviceName(v.serviceName)} has been updated.`,
      data: bookingData(T.BOOKING_STATUS_UPDATED, v, { status: text(v.status) || null }),
    };
  },

  [T.BOOKING_CONFIRMED]: (v = {}) => ({
    type: T.BOOKING_CONFIRMED,
    title: 'Booking confirmed',
    body: `The workshop accepted your booking for ${serviceName(v.serviceName)}.`,
    data: bookingData(T.BOOKING_CONFIRMED, v),
  }),

  [T.SERVICE_COMPLETED]: (v = {}) => ({
    type: T.SERVICE_COMPLETED,
    title: 'Service completed',
    body: `The workshop marked ${serviceName(v.serviceName)} as completed. Confirm it to release the payment.`,
    data: bookingData(T.SERVICE_COMPLETED, v),
  }),

  [T.BOOKING_CANCELLED_BY_VENDOR]: (v = {}) => ({
    type: T.BOOKING_CANCELLED_BY_VENDOR,
    title: 'Booking cancelled by the workshop',
    body: `Your booking for ${serviceName(v.serviceName)} was cancelled by the workshop.`,
    data: bookingData(T.BOOKING_CANCELLED_BY_VENDOR, v),
  }),

  [T.BOOKING_AUTO_DECLINED]: (v = {}) => ({
    type: T.BOOKING_AUTO_DECLINED,
    title: 'Request timed out',
    body: `Your booking request for ${serviceName(v.serviceName)} was not accepted in time, so it has been declined automatically.`,
    data: bookingData(T.BOOKING_AUTO_DECLINED, v),
  }),

  [T.SERVICE_STARTED]: (v = {}) => ({
    type: T.SERVICE_STARTED,
    title: 'Service started',
    body: `Work has started on your ${serviceNoun(v.serviceName)} booking.`,
    data: bookingData(T.SERVICE_STARTED, v),
  }),

  [T.BOOKING_EXPIRED]: (v = {}) => ({
    type: T.BOOKING_EXPIRED,
    title: 'Booking expired',
    body: `Your ${serviceNoun(v.serviceName)} booking expired because the scheduled time passed without the service starting.`,
    data: bookingData(T.BOOKING_EXPIRED, v),
  }),

  // The workshop never started a booking the customer had PAID for, so the
  // expiry cron cancelled it and refunded the full amount
  // (util/bookingStatusManager.js). Distinct from BOOKING_EXPIRED so the
  // customer is told about their money, and from REFUND_ISSUED because this
  // was not a cancellation they made.
  [T.BOOKING_NO_SHOW_REFUNDED]: (v = {}) => {
    const amount = formatAmount(v.amount);
    return {
      type: T.BOOKING_NO_SHOW_REFUNDED,
      title: 'Booking missed by the workshop',
      body: join(
        `The workshop did not start your ${serviceNoun(v.serviceName)} booking at the scheduled time, so it has been cancelled.`,
        amount
          ? `A full refund of ${amount} is on its way to your original payment method.`
          : 'A full refund is on its way to your original payment method.'
      ),
      data: bookingData(T.BOOKING_NO_SHOW_REFUNDED, v, {
        screen: 'BookingList',
        params: { initialTab: 'cancelled' },
      }),
    };
  },

  // The customer neither confirmed nor disputed within the auto-confirm
  // window after the workshop marked the job done, so it was confirmed on
  // their behalf and the workshop's payout released.
  [T.SERVICE_AUTO_CONFIRMED]: (v = {}) => ({
    type: T.SERVICE_AUTO_CONFIRMED,
    title: 'Service confirmed automatically',
    body: `Your ${serviceNoun(v.serviceName)} booking was confirmed automatically because no issue was raised after the workshop marked it as completed.`,
    data: bookingData(T.SERVICE_AUTO_CONFIRMED, v),
  }),

  // --- Booking lifecycle: vendor facing -----------------------------------

  [T.NEW_BOOKING_ALERT]: (v = {}) => {
    const on = formatDate(v.bookingDate);
    return {
      type: T.NEW_BOOKING_ALERT,
      title: 'New service request',
      body: on
        ? `${customerName(v.customerName)} requested ${serviceName(v.serviceName)} for ${on}.`
        : `${customerName(v.customerName)} requested ${serviceName(v.serviceName)}.`,
      data: bookingData(T.NEW_BOOKING_ALERT, v),
    };
  },

  [T.BOOKING_CANCELLED_BY_CUSTOMER]: (v = {}) => ({
    type: T.BOOKING_CANCELLED_BY_CUSTOMER,
    title: 'Booking cancelled by the customer',
    body: `The ${serviceNoun(v.serviceName)} booking was cancelled by the customer.`,
    data: bookingData(T.BOOKING_CANCELLED_BY_CUSTOMER, v),
  }),

  [T.BOOKING_REQUEST_EXPIRED]: (v = {}) => ({
    type: T.BOOKING_REQUEST_EXPIRED,
    title: 'Booking request expired',
    body: `You missed a booking request for ${serviceName(v.serviceName)}. It has been declined automatically.`,
    data: bookingData(T.BOOKING_REQUEST_EXPIRED, v),
  }),

  [T.SERVICE_TIME_ARRIVED]: (v = {}) => ({
    type: T.SERVICE_TIME_ARRIVED,
    title: 'Service time arrived',
    body: `It is time to start the ${serviceNoun(v.serviceName)} booking.`,
    data: bookingData(T.SERVICE_TIME_ARRIVED, v),
  }),

  [T.BOOKING_MISSED_EXPIRED]: (v = {}) => ({
    type: T.BOOKING_MISSED_EXPIRED,
    title: 'Missed booking expired',
    body: `The ${serviceNoun(v.serviceName)} booking expired because the scheduled time was missed.`,
    data: bookingData(T.BOOKING_MISSED_EXPIRED, v),
  }),

  [T.BOOKING_READY]: (v = {}) => ({
    type: T.BOOKING_READY,
    title: 'Booking ready',
    body: `Your booking for ${serviceName(v.serviceName)} is confirmed. You can start at the scheduled time.`,
    data: bookingData(T.BOOKING_READY, v),
  }),

  // --- Money ---------------------------------------------------------------

  [T.PAYMENT_RECEIVED]: (v = {}) => ({
    type: T.PAYMENT_RECEIVED,
    title: 'Payment received',
    body: `A customer has paid for ${serviceName(v.serviceName)}. You can now start the service.`,
    data: bookingData(T.PAYMENT_RECEIVED, v),
  }),

  // Security A-023: the vendor must hear about every payout-account change,
  // so a hijacked session can't quietly redirect money. No account digits.
  [T.PAYOUT_ACCOUNT_CHANGED]: () => ({
    type: T.PAYOUT_ACCOUNT_CHANGED,
    title: 'Payout account changed',
    body: 'Your payout bank or UPI details were changed. Payouts are paused for 24 hours. If this was not you, contact Keplix support now.',
    data: { ...payload({ type: T.PAYOUT_ACCOUNT_CHANGED }), screen: 'Earnings' }, // vendor app push allowlist
  }),

  [T.PAYOUT_SETTLED]: (v = {}) => {
    const amount = formatAmount(v.amount);
    return {
      type: T.PAYOUT_SETTLED,
      title: 'Payout sent',
      body: amount
        ? `${amount} has been transferred to your account for ${serviceName(v.serviceName)}.`
        : `Your payout for ${serviceName(v.serviceName)} has been transferred to your account.`,
      data: bookingData(T.PAYOUT_SETTLED, v, { paymentId: v.paymentId ?? null }),
    };
  },

  [T.REFUND_ISSUED]: (v = {}) => {
    const amount = formatAmount(v.amount);
    const eta = text(v.etaText);
    const subject = amount
      ? `${amount} for your cancelled booking`
      : 'The refund for your cancelled booking';
    const tail = eta
      ? ` and should appear ${eta}.`
      : '.';
    return {
      type: T.REFUND_ISSUED,
      title: 'Refund on its way',
      body: `${subject} is on its way back to your original payment method${tail}`,
      data: bookingData(T.REFUND_ISSUED, v, {
        // The tap target is the cancelled tab of the booking list, not
        // BookingDetails: that screen renders null when given only an id.
        screen: 'BookingList',
        params: { initialTab: 'cancelled' },
      }),
    };
  },

  [T.REFUND_UNDER_REVIEW]: (v = {}) => ({
    type: T.REFUND_UNDER_REVIEW,
    title: 'Refund under review',
    // Deliberately quotes no amount: a late cancellation has not been approved
    // for any particular refund yet, and promising a number here would be one.
    body: 'Your booking is cancelled. Our team is reviewing your refund and will contact you shortly.',
    data: bookingData(T.REFUND_UNDER_REVIEW, v, {
      screen: 'BookingList',
      params: { initialTab: 'cancelled' },
    }),
  }),

  // The gateway rejected the refund attempt itself (audit #87) -- before
  // this, that outcome produced only a server log ("[MANUAL ACTION] ...")
  // and the customer had no idea their money hadn't moved. No amount quoted,
  // same reasoning as REFUND_UNDER_REVIEW: this isn't a promise of what
  // happens next, support has to look at it first.
  [T.REFUND_FAILED]: (v = {}) => ({
    type: T.REFUND_FAILED,
    title: "We couldn't process your refund",
    body: "There was a problem processing the refund for your cancelled booking. Our team has been notified and will follow up.",
    data: bookingData(T.REFUND_FAILED, v, {
      screen: 'BookingList',
      params: { initialTab: 'cancelled' },
    }),
  }),

  // A payment was captured for a booking that had already been cancelled
  // (services/paymentService.js recordSuccessfulPayment). The booking is NOT
  // revived; the money goes straight back. No ETA quoted unless one is given,
  // same as REFUND_ISSUED.
  [T.PAYMENT_REFUNDED_BOOKING_INACTIVE]: (v = {}) => {
    const amount = formatAmount(v.amount);
    return {
      type: T.PAYMENT_REFUNDED_BOOKING_INACTIVE,
      title: 'Payment returned for a cancelled booking',
      body: amount
        ? `Your payment of ${amount} arrived after this booking was cancelled, so it is being refunded in full to your original payment method.`
        : 'Your payment arrived after this booking was cancelled, so it is being refunded in full to your original payment method.',
      data: bookingData(T.PAYMENT_REFUNDED_BOOKING_INACTIVE, v, {
        screen: 'BookingList',
        params: { initialTab: 'cancelled' },
      }),
    };
  },

  // --- Early start ---------------------------------------------------------

  [T.EARLY_START_REQUEST]: (v = {}) => {
    const at = text(v.requestedTimeLabel);
    return {
      type: T.EARLY_START_REQUEST,
      title: 'Early start requested',
      body: join(
        `The workshop can start your ${serviceNoun(v.serviceName)} booking`,
        at ? `at ${at}.` : 'earlier than planned.',
        'Tap to accept or decline.'
      ),
      data: bookingData(T.EARLY_START_REQUEST, v, {
        requested_time: v.requestedTime ?? null,
      }),
    };
  },

  [T.EARLY_START_DECLINED]: (v = {}) => ({
    type: T.EARLY_START_DECLINED,
    title: 'Early start declined',
    body: `The customer would prefer to keep the original time for ${serviceName(v.serviceName)}.`,
    data: bookingData(T.EARLY_START_DECLINED, v),
  }),

  [T.EARLY_START_ACCEPTED]: (v = {}) => ({
    type: T.EARLY_START_ACCEPTED,
    title: 'Early start accepted',
    body: `The customer agreed to start ${serviceName(v.serviceName)} early. The job is now in progress.`,
    data: bookingData(T.EARLY_START_ACCEPTED, v),
  }),

  // --- Chat ----------------------------------------------------------------

  [T.NEW_MESSAGE]: (v = {}) => {
    const preview = previewText(v.messageText);
    const sender = text(v.senderName);
    return {
      type: T.NEW_MESSAGE,
      title: sender ? `New message from ${sender}` : 'New message',
      body: preview || 'You have a new message about your booking.',
      data: payload({
        type: T.NEW_MESSAGE,
        conversationId: v.conversationId ?? null,
        bookingId: v.bookingId ?? null,
      }),
    };
  },

  // --- Dispute -------------------------------------------------------------

  [T.SERVICE_DISPUTED]: (v = {}) => ({
    type: T.SERVICE_DISPUTED,
    title: 'Service disputed',
    body: `A customer has raised a dispute for ${serviceName(v.serviceName)}. Our team will review it.`,
    data: bookingData(T.SERVICE_DISPUTED, v),
  }),

  // A dispute could previously be resolved in the vendor's favour
  // (forceCompleteBooking) but had no equivalent path the other way (audit
  // #76) -- resolveDisputeForCustomer in Admin/bookingController.js is that
  // path. No refund amount is quoted here: the refund itself is a separate
  // admin action against the existing /admin/finance/payments/:id/refund
  // endpoint, not something this status change triggers automatically.
  [T.DISPUTE_RESOLVED_CUSTOMER]: (v = {}) => ({
    type: T.DISPUTE_RESOLVED_CUSTOMER,
    title: 'Dispute resolved in your favour',
    body: `Your dispute for ${serviceName(v.serviceName)} has been resolved. Your booking is cancelled and a refund will be processed.`,
    data: bookingData(T.DISPUTE_RESOLVED_CUSTOMER, v, {
      screen: 'BookingList',
      params: { initialTab: 'cancelled' },
    }),
  }),

  [T.DISPUTE_RESOLVED_VENDOR_NOTICE]: (v = {}) => ({
    type: T.DISPUTE_RESOLVED_VENDOR_NOTICE,
    title: 'Dispute resolved',
    body: `The dispute for ${serviceName(v.serviceName)} has been resolved in the customer's favour. The booking is cancelled.`,
    data: bookingData(T.DISPUTE_RESOLVED_VENDOR_NOTICE, v),
  }),

  // --- Pricing v2: workshop flow and final bill --------------------------

  // Job-flow redesign 2026-12-03: "Start job" is a direct tap, so the copy says
  // the service started rather than "car checked in".
  [T.JOB_CHECKED_IN]: (v = {}) => ({
    type: T.JOB_CHECKED_IN,
    title: 'Your service has started',
    body: `${garageName(v.garageName)} started work on your ${serviceName(v.serviceName)}.`,
    data: bookingData(T.JOB_CHECKED_IN, v),
  }),

  [T.JOB_STARTED_EARLY]: (v = {}) => ({
    type: T.JOB_STARTED_EARLY,
    title: 'Your service started early',
    body: `${garageName(v.garageName)} started your ${serviceName(v.serviceName)} early.`,
    data: bookingData(T.JOB_STARTED_EARLY, v),
  }),

  [T.EXTRA_WORK_REQUESTED]: (v = {}) => ({
    type: T.EXTRA_WORK_REQUESTED,
    title: 'Approval needed',
    body: `${garageName(v.garageName)} recommends extra work. Review and approve or reject each item.`,
    data: bookingData(T.EXTRA_WORK_REQUESTED, v, { requestId: v.requestId }),
  }),

  [T.EXTRA_WORK_DECIDED]: (v = {}) => {
    const approved = countOrNull(v.approvedCount);
    const rejected = countOrNull(v.rejectedCount);
    const tally = approved !== null && rejected !== null ? `${approved} approved, ${rejected} rejected.` : 'The customer has answered your extra-work request.';
    return {
      type: T.EXTRA_WORK_DECIDED,
      title: 'Customer responded',
      body: `${bookingLabel(v.bookingId)}: ${tally}`,
      data: bookingData(T.EXTRA_WORK_DECIDED, v, { requestId: v.requestId }),
    };
  },

  [T.EXTRA_WORK_CALL_REQUESTED]: (v = {}) => ({
    type: T.EXTRA_WORK_CALL_REQUESTED,
    title: 'Customer wants a call',
    body: `${bookingLabel(v.bookingId)}: call the customer about the extra work.`,
    data: bookingData(T.EXTRA_WORK_CALL_REQUESTED, v),
  }),

  [T.FINAL_BILL_ISSUED]: (v = {}) => {
    const amount = billAmount(v.amount);
    return {
      type: T.FINAL_BILL_ISSUED,
      title: 'Your final bill is ready',
      body: amount ? `${bookingLabel(v.bookingId)}: ${amount}. Review and pay.` : `${bookingLabel(v.bookingId)}: review and pay your bill.`,
      data: bookingData(T.FINAL_BILL_ISSUED, v, { requestId: v.requestId, billId: v.billId }),
    };
  },

  [T.FINAL_BILL_NO_CHARGE]: (v = {}) => ({
    type: T.FINAL_BILL_NO_CHARGE,
    title: 'No charge for this visit',
    body: `${bookingLabel(v.bookingId)}: your bill is ₹0, nothing to pay.`,
    data: bookingData(T.FINAL_BILL_NO_CHARGE, v, { billId: v.billId }),
  }),

  [T.FINAL_BILL_VOIDED]: (v = {}) => ({
    type: T.FINAL_BILL_VOIDED,
    title: 'Bill updated',
    body: `The garage corrected your bill for ${bookingRef(v.bookingId)}.`,
    data: bookingData(T.FINAL_BILL_VOIDED, v),
  }),

  [T.WORK_COMPLETED]: (v = {}) => ({
    type: T.WORK_COMPLETED,
    title: 'Work completed',
    body: `${garageName(v.garageName)} has finished the work on ${bookingRef(v.bookingId)}.`,
    data: bookingData(T.WORK_COMPLETED, v),
  }),

  [T.FINAL_BILL_MARKED_PAID]: (v = {}) => {
    const amount = billAmount(v.amount);
    return {
      type: T.FINAL_BILL_MARKED_PAID,
      title: 'Payment recorded',
      body: `${garageName(v.garageName)} marked ${bookingRef(v.bookingId)} as paid${amount ? ` (${amount})` : ''}.`,
      data: bookingData(T.FINAL_BILL_MARKED_PAID, v, { billId: v.billId }),
    };
  },

  // Vendor-facing. daysLeft > 0: before ends_at; <= 0: in the 7-day grace.
  [T.SUBSCRIPTION_REMINDER]: (v = {}) => {
    const d = Number.isFinite(v.daysLeft) ? v.daysLeft : null;
    return {
      type: T.SUBSCRIPTION_REMINDER,
      title: d !== null && d > 0 ? 'Your subscription is ending soon' : 'Your subscription has ended',
      body:
        d !== null && d > 0
          ? `Your Keplix subscription ends in ${d} day${d === 1 ? '' : 's'}. Renew to stay listed to customers.`
          : `Your Keplix subscription has ended. Renew now or your garage will be hidden from customers${
              Number.isFinite(v.graceDaysLeft) ? ` in ${v.graceDaysLeft} day${v.graceDaysLeft === 1 ? '' : 's'}` : ''
            }.`,
      data: { ...payload({ type: T.SUBSCRIPTION_REMINDER }), screen: 'Subscription' }, // vendor app screen (see SUBSCRIPTIONS_API.md notes)
    };
  },

  [T.FINAL_BILL_REMINDER]: (v = {}) => {
    const amount = billAmount(v.amount);
    return {
      type: T.FINAL_BILL_REMINDER,
      title: 'Your bill is waiting',
      body: amount
        ? `${bookingLabel(v.bookingId)}: your final bill of ${amount} is still unpaid.`
        : `${bookingLabel(v.bookingId)}: your final bill is still unpaid.`,
      data: bookingData(T.FINAL_BILL_REMINDER, v),
    };
  },
};

/**
 * Render one template by type.
 *
 * Throws on an unknown type on purpose -- a typo'd constant should fail in
 * tests rather than quietly send an empty notification in production.
 */
export const renderNotification = (type, vars = {}) => {
  const template = notificationTemplates[type];
  if (typeof template !== 'function') {
    throw new Error(`Unknown notification template type: ${String(type)}`);
  }
  return template(vars || {});
};

export default notificationTemplates;
