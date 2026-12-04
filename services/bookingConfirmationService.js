import prisma from "../util/prisma.js";
import { addPayoutJob } from "../queues/payoutQueue.js";
import { updateVendorRatingStats } from "../util/ratingHelper.js";
import { PAYOUT_BLOCKING_STATUSES } from "../util/payoutRules.js";

/**
 * Thrown by service functions to carry an intended HTTP status code, so the
 * controller can map it to a response without the service layer knowing
 * anything about Express.
 */
export class BookingConfirmationError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.name = 'BookingConfirmationError';
    this.statusCode = statusCode;
  }
}

// Errors from inside the transaction that should map to 400 (client-fixable)
// rather than 500 (server fault).
const CLIENT_ERROR_MESSAGES = [
  "Booking status has changed",
  "No payment found",
  "Payment not successful",
  "Vendor payout already processed",
];

/**
 * Optional review on confirmation (shared by the paid and the ₹0-bill paths).
 * Skipped when no rating is given or a review already exists.
 */
const recordReview = async (tx, { bookingId, userId, vendorId, rating, comment }) => {
  if (rating === undefined || rating === null) return;
  const ratingValue = Math.round(parseFloat(rating));
  if (isNaN(ratingValue)) return;
  const existingReview = await tx.review.findUnique({ where: { bookingId } });
  if (existingReview) return;
  await tx.review.create({
    data: { bookingId, userId, vendorId, rating: ratingValue, comment: comment || null }
  });
  if (vendorId) {
    await updateVendorRatingStats(tx, vendorId);
  }
};

/**
 * Confirms a user's booking as satisfactorily completed: updates the
 * booking status, optionally records a review (and updates the vendor's
 * incremental rating), then claims the payment for payout by marking it
 * "processing" and queuing the gateway call via BullMQ — all inside a
 * single transaction so the booking/review/payout-claim state can't
 * diverge if one step fails.
 *
 * @param {object} params
 * @param {number} params.userId
 * @param {number} params.bookingId
 * @param {number} [params.rating] - 1-5 star rating; review is skipped if omitted
 * @param {string} [params.comment]
 * @returns {Promise<void>}
 * @throws {BookingConfirmationError} 400/403/404 depending on the failure
 */
export const confirmBookingAndQueuePayout = async ({ userId, bookingId, rating, comment }) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      service: { select: { vendorId: true, name: true } },
      payment: true,
      bookingQuote: { select: { id: true } },
      finalBills: { where: { status: { in: ['issued', 'paid'] } }, select: { status: true, total: true } },
    }
  });

  if (!booking) {
    throw new BookingConfirmationError("Booking not found", 404);
  }

  if (booking.userId !== userId) {
    throw new BookingConfirmationError("Not authorized to confirm this booking", 403);
  }

  if (booking.status !== "service_completed") {
    throw new BookingConfirmationError(
      "Cannot confirm booking. Vendor must mark service as completed first.",
      400
    );
  }

  // C-02 (audit 2026-12-03): a pricing-v2 booking can only be closed by the
  // customer once its bill is settled (paid at the garage / captured online)
  // or is Rs 0. Otherwise the booking closed with the garage unpaid.
  if (booking.bookingQuote) {
    const settled = booking.payment?.status === 'success'
      || (booking.finalBills ?? []).some((b) => b.status === 'paid' || Number(b.total?.toString?.() ?? b.total) === 0);
    if (!settled) {
      throw new BookingConfirmationError(
        "The final bill has not been paid yet. Pay the garage before confirming.",
        409
      );
    }
  }

  let result;
  try {
    result = await prisma.$transaction(async (tx) => {
      // Lock the booking's payment row before reading its payout status.
      // This is the second of two independent paths that can enqueue a payout
      // (the other is the admin settle in services/payoutService.js), so
      // without a lock a customer confirmation racing an admin settle can
      // both read a non-terminal status and both enqueue for the same payment.
      await tx.$queryRaw`SELECT p.id FROM "Payment" p WHERE p."bookingId" = ${bookingId} FOR UPDATE`;

      const currentBooking = await tx.booking.findUnique({
        where: { id: bookingId },
        include: {
          service: { select: { vendorId: true, name: true } },
          payment: true
        }
      });

      if (currentBooking.status !== "service_completed") {
        throw new Error(`Booking status has changed to ${currentBooking.status}`);
      }

      const payment = currentBooking.payment;

      // Owner decision 2026-11-21: a v2 booking whose final bill was ₹0 is
      // auto-closed as paid with NO Payment row (Razorpay cannot charge ₹0).
      // Confirming it just closes the booking: no payout, no refund check.
      // Without this it was stuck in service_completed forever.
      // Subscription decision 2026-11-22: customers pay the garage directly, so
      // a booking with NO Payment row is the normal case. Closing it moves no
      // platform money (no payout). Legacy bookings that did pay online still
      // have a Payment row and take the payout path below.
      const noChargeBill = !payment;

      if (!payment && !noChargeBill) {
        throw new Error("No payment found for this booking");
      }

      if (noChargeBill) {
        const { count } = await tx.booking.updateMany({
          where: { id: bookingId, status: "service_completed" },
          data: { status: "user_confirmed" }
        });
        if (count === 0) {
          throw new Error("Booking status has changed before it could be confirmed");
        }
        await recordReview(tx, { bookingId, userId, vendorId: currentBooking.service?.vendorId, rating, comment });
        return { paymentId: null, vendorId: currentBooking.service?.vendorId, bookingId };
      }

      if (payment.status !== "success") {
        throw new Error("Payment not successful, cannot process payout");
      }

      // "processing" and "settled" are just as disqualifying as "paid" — they
      // mean another path (admin settle) has already claimed this payout and
      // a job is in flight. Checking only "paid" let a confirmation enqueue a
      // duplicate job for a payout that was already under way.
      if (["paid", "settled", "processing"].includes(payment.vendorPayoutStatus)) {
        throw new Error("Vendor payout already processed");
      }

      // Refund guard.
      //
      // This is the SECOND path that can release a payout, and it is the one
      // customers actually use — the admin settle in payoutService.js is the
      // exception. Guarding only that one left the main route open: a refund
      // could be reserved against this payment while a confirmation released
      // the vendor's share, leaving the platform to claw it back manually.
      //
      // Runs under the row lock taken above, which is the same Payment row
      // refundService locks before reserving, so the two are mutually
      // exclusive.
      //
      // Deliberately NOT checking payoutHoldUntil here: the hold exists to
      // leave room for the customer to object, and this endpoint IS the
      // customer saying they are happy. Making them wait 24 hours after
      // explicitly confirming would punish the good path for no benefit.
      const reservedRefund = await tx.refund.findFirst({
        // Only refunds still in flight block (PAYOUT_BLOCKING_STATUSES): a finished
        // partial refund has already reduced vendorAmount to 90% of what is left.
        where: { paymentId: payment.id, status: { in: PAYOUT_BLOCKING_STATUSES } },
        select: { id: true },
      });
      if (reservedRefund) {
        throw new Error("Cannot release payout: a refund is in progress for this payment");
      }

      // Guarded. The lock above is on the PAYMENT row, which a customer
      // dispute (serviceConfirmationController) never touches -- so a dispute
      // could commit between the status read above and this write, and an
      // unconditional update then overwrote 'disputed' with 'user_confirmed'
      // and released the payout the customer was objecting to. This matters
      // more now that the auto-confirm cron (util/bookingStatusManager.js)
      // calls this without the customer present: the dispute must win.
      // Throwing rolls back the whole transaction, review and payout claim
      // included.
      const { count: confirmedCount } = await tx.booking.updateMany({
        where: { id: bookingId, status: "service_completed" },
        data: { status: "user_confirmed" }
      });
      if (confirmedCount === 0) {
        throw new Error("Booking status has changed before it could be confirmed");
      }

      await recordReview(tx, { bookingId, userId, vendorId: currentBooking.service?.vendorId, rating, comment });

      await tx.payment.update({
        where: { id: payment.id },
        data: { vendorPayoutStatus: "processing" }
      });

      // Enqueued INSIDE this transaction, using `tx` -- same fix as
      // services/payoutService.js's claimAndQueuePayout. This used to run
      // after the transaction committed with no retry; if that insert
      // failed, or the process died in the gap, the payment was left
      // permanently "processing" with no job to ever move it. BackgroundJob
      // is a Postgres table, so this now commits or rolls back atomically
      // with the status flip.
      await addPayoutJob(
        {
          paymentId: payment.id,
          vendorId: currentBooking.service.vendorId,
          bookingId: bookingId
        },
        tx
      );

      return {
        paymentId: payment.id,
        vendorId: currentBooking.service.vendorId,
        bookingId: bookingId
      };
    }, {
      timeout: 20000 // External payout APIs can be slow
    });
  } catch (error) {
    if (CLIENT_ERROR_MESSAGES.some(msg => error.message.includes(msg))) {
      throw new BookingConfirmationError(error.message, 400);
    }
    throw error;
  }
  // Callers need paymentId === null to tell a ₹0 close (no payout) from a paid one.
  return result;
};
