import { clampLimit } from "../../util/parsePagination.js"; // Security A-026: list limits capped at 100
export const VENDOR_OWN_BOOKINGS_MAX = 1000;
import { SAFE_CUSTOMER_SELECT } from "../../util/publicVendor.js";
import prisma from "../../util/prisma.js";
import { initiateVendorPayout } from "../../util/payoutHelper.js";
import { sendPushNotification } from "../../util/communication.js";
import { createNotification } from "../../util/notificationHelper.js";
import { renderNotification, NOTIFICATION_TYPES } from "../../util/notificationTemplates.js";
import { assertHealthSheetPresent } from "../../services/healthSheetService.js";
import { resolvePayoutHoldUntil } from "../../util/platformSettings.js";
import { addNotificationJob } from "../../queues/notificationQueue.js";
import { toCanonicalTime, minutesToLabel, SLOT_MINUTES, bookingDayKey, bookingDayRange } from "../../util/slots.js";
import { getISTDate } from "../../util/time.js";
import { isValidBookingStatus, isValidVendorStatus } from "../../util/bookingStatus.js";
import { parseIdParam } from "../../util/parseIdParam.js";
import { PRICING_FLOW_INCLUDE, withPricingFlow } from "../../util/pricingV2.js";

// The ONLY status changes a vendor makes through updateBookingStatus, and the
// states each may start from. Owner-approved booking-flow plan (2026-10-20).
//
// Everything else is refused (400). Accept/reject is respondToServiceRequest's
// job; cancellation, confirmation, dispute and rejection belong to the
// customer, the crons or an admin. This used to be a per-status if-chain where
// any status WITHOUT a branch (pending, confirmed, cancelled, user_confirmed,
// disputed ...) had no precondition at all -- a vendor could roll a booking
// back to pending, cancel a paid booking without any refund running, or mark
// it user_confirmed and skip the customer's confirmation entirely.
//
// 'completed' is not a key: it is mapped to service_completed before lookup
// (see LEGACY_VENDOR_STATUS_ALIASES).
const VENDOR_STATUS_TRANSITIONS = {
  in_progress: ['confirmed', 'scheduled'],
  // B-01 (audit 2026-12-03): completion only from in_progress, so check-in /
  // inspection / start-work can't be skipped by jumping from confirmed.
  service_completed: ['in_progress'],
};

// Shipped partner-app versions (ServiceCompletion.jsx, Bookings.jsx) send
// status 'completed' to finish a job. Stored as service_completed instead:
// 'completed' skipped the customer's confirm-or-dispute step, and the
// customer's confirmation (or the auto-confirm cron after the window) is what
// releases the vendor payout. Mapping here keeps those app versions working.
const LEGACY_VENDOR_STATUS_ALIASES = { completed: 'service_completed' };



// @desc    Get bookings for logged in vendor
// @route   GET /service_api/vendor/bookings/
export const getVendorBookings = async (req, res) => {
  try {
    const { status, date, date_from, date_to, serviceName, token, page = 1, limit = 50 } = req.query;
    // Review fix: this list was uncapped before A-026 and is scoped to the
    // vendor's own bookings. Live clients ask for more than 100 in one call:
    // keplix-frontend Earnings.jsx (limit 1000, sums earnings client-side) and
    // HomePage.jsx (limit 200, upcoming queue). A 100 cap silently dropped
    // bookings from both. 1000 keeps the DoS bound while matching the clients.
    // skip uses the same clamped value so page 2+ lines up with take.
    const pageSize = clampLimit(limit, 50, VENDOR_OWN_BOOKINGS_MAX);
    const skip = (Math.max(1, parseInt(page, 10) || 1) - 1) * pageSize;

    // Find all services by this vendor first
    const vendorServices = await prisma.service.findMany({
      where: { vendorId: req.user.id },
      select: { id: true },
    });
    const serviceIds = vendorServices.map((s) => s.id);

    let query = {
      serviceId: { in: serviceIds },
    };

    // Apply filters
    if (status) query.status = { in: status.split(",") };
    if (date) query.booking_date = new Date(date);
    if (date_from || date_to) {
      query.booking_date = {};
      if (date_from) query.booking_date.gte = new Date(date_from);
      if (date_to) query.booking_date.lte = new Date(date_to);
    }
    if (serviceName) query.service = { name: { contains: serviceName } };
    // token is the booking id typed into the vendor app's search box.
    // parseInt let "12abc" through as 12 and sent NaN / an out-of-range int
    // to Prisma as a 500.
    if (token) {
      const tokenId = parseIdParam(String(token));
      if (tokenId === null) {
        return res.status(400).json({ message: "Invalid booking token" });
      }
      query.id = tokenId;
    }

    // The "today onwards" default only makes sense for bookings that are
    // still ABOUT a future date — pending/confirmed/scheduled. Once a
    // booking is in_progress, service_completed, completed, cancelled,
    // disputed, or refunded, its original booking_date is no longer the
    // point; the vendor needs to see and act on it regardless of how old
    // that date is. This previously exempted only completed/cancelled, so a
    // booking stuck in in_progress from months ago (its scheduled date long
    // past) silently vanished from the vendor's default list — an ACTIVE job
    // the vendor could no longer find or close out.
    const now = new Date();
    const hasDateFilter = date || date_from || date_to;
    const FORWARD_LOOKING_STATUSES = ['pending', 'confirmed', 'scheduled'];
    const requestedStatuses = status ? status.split(',') : null;
    const isForwardLookingOnly =
      !requestedStatuses || requestedStatuses.every((s) => FORWARD_LOOKING_STATUSES.includes(s));

    if (!hasDateFilter && isForwardLookingOnly) {
      query.booking_date = {
        gte: new Date(now.getFullYear(), now.getMonth(), now.getDate()) // Today and future
      };
    }

    const bookings = await prisma.booking.findMany({
      where: query,
      include: {
        // Security A-022: customer fields only -- never the password hash, push tokens or ID-proof images.
        user: { select: SAFE_CUSTOMER_SELECT },
        service: true,
        conversation: true, // Include conversation to get conversationId for chat
        payment: true, // Include payment status (id, status, amount ...)
        // The price this booking was actually quoted at (segment price
        // snapshotted at createBooking). Without it the vendor app could only
        // show service.price for an unpaid booking -- wrong whenever the
        // customer's vehicle segment priced differently, or the vendor has
        // edited the price since. Scalar row only (no vehicle relation), so no
        // customer vehicle details are added to this response.
        // The linked Vehicle (make/model/reg/fuel) is joined in the same query
        // and surfaced as top-level `vehicle`; it is stripped from
        // bookingVehicle below so that object keeps its scalar shape.
        bookingVehicle: {
          include: { vehicle: { select: { registration: true, make: true, model: true, fuel_type: true, segment: true } } },
        },
        // Pricing v2: pricing_flow on every row (see withPricingFlow).
        ...PRICING_FLOW_INCLUDE,
      },
      orderBy: { booking_date: "desc" },
      skip: Number(skip),
      take: pageSize,
    });

    res.json(bookings.map((b) => {
      const { vehicle: v, ...bv } = b.bookingVehicle || {};
      const row = withPricingFlow({ ...b, bookingVehicle: b.bookingVehicle ? bv : b.bookingVehicle });
      return {
        ...row,
        // Booked car. Registration/segment come from the linked Vehicle, or
        // BookingVehicle.segment (snapshot at booking time) if it was deleted.
        vehicle: b.bookingVehicle
          ? {
              make: v?.make ?? null,
              model: v?.model ?? null,
              registration: v?.registration ?? null,
              segment: bv.segment ?? v?.segment ?? null,
              fuel_type: v?.fuel_type ?? null,
            }
          : null,
        // Customer's booking note (Booking.notes); null when empty.
        notes: b.notes && String(b.notes).trim() ? b.notes : null,
      };
    }));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server Error" });
  }
};

// @desc    Accept or reject a service request
// @route   PATCH /service_api/vendor/bookings/:id/respond
export const respondToServiceRequest = async (req, res) => {
  const { vendor_status, reason } = req.body; // 'accepted' or 'rejected'
  // A non-numeric id used to reach Prisma as NaN and come back as a 500.
  const bookingId = parseIdParam(req.params.id);
  if (bookingId === null) {
    return res.status(400).json({ message: "Invalid booking id" });
  }

  if (!isValidVendorStatus(vendor_status)) {
    return res.status(400).json({ message: `Invalid vendor_status: ${vendor_status}` });
  }

  try {
    // Verify booking exists and belongs to vendor's services
    const booking = await prisma.booking.findFirst({
      where: { 
        id: bookingId,
        service: {
          vendorId: req.user.id
        }
      },
      include: {
        service: true,
        // Security A-022: customer fields only -- never the password hash, push tokens or ID-proof images.
        user: { select: SAFE_CUSTOMER_SELECT },
      }
    });

    if (!booking) {
      return res.status(404).json({ message: "Booking not found or unauthorized" });
    }

    if (booking.vendor_status !== 'pending') {
      return res.status(400).json({
        message: `Request already ${booking.vendor_status}`
      });
    }

    // The check above and this write used to be a classic check-then-act: if
    // the auto-decline cron's updateMany (util/bookingStatusManager.js)
    // committed in the gap between them, this write would revert a booking
    // the system already told the customer was auto-declined back to
    // accepted/confirmed -- after the customer has already been notified of
    // a cancellation. updateMany with vendor_status/status repeated in the
    // WHERE makes the guard and the write one statement: if the cron won the
    // race, `count` is 0 and this vendor sees the same "already X" response
    // the check above would have given, instead of silently overwriting it.
    const { count } = await prisma.booking.updateMany({
      where: {
        id: bookingId,
        service: { vendorId: req.user.id },
        vendor_status: 'pending',
        status: 'pending',
      },
      data: {
        vendor_status,
        status: vendor_status === 'accepted' ? 'confirmed' : 'cancelled',
        // Stored so the customer (and support) can see WHY a request was
        // declined; before this the reason the vendor typed was discarded.
        // Only on reject -- an accept has nothing to explain.
        ...(vendor_status === 'rejected' && reason ? { vendor_reject_reason: reason } : {}),
      },
    });

    if (count === 0) {
      const current = await prisma.booking.findUnique({
        where: { id: bookingId },
        select: { vendor_status: true },
      });
      return res.status(400).json({
        message: `Request already ${current?.vendor_status ?? 'processed'}`
      });
    }

    const updatedBooking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        service: true,
        // Security A-022: customer fields only -- never the password hash, push tokens or ID-proof images.
        user: { select: SAFE_CUSTOMER_SELECT },
      }
    });

    // Get socket instance
    const io = req.app.get("io");

    // Notify user about vendor's response
    if (vendor_status === 'accepted') {
      // Send notification (DB + Push)
      const accepted = renderNotification(NOTIFICATION_TYPES.BOOKING_REQUEST_ACCEPTED, {
        serviceName: booking.service?.name,
        bookingId: booking.id,
      });
      await createNotification({
        userId: booking.userId,
        title: accepted.title,
        message: accepted.body,
        type: accepted.type,
        data: accepted.data,
      });

      // Socket notification
      if (io) {
        io.to(`user_${booking.userId}`).emit("request_accepted", {
          bookingId: booking.id,
          service: booking.service.name,
          message: "Your service request was accepted! Proceed to payment."
        });
      }
    } else {
      // Request rejected
      const declined = renderNotification(NOTIFICATION_TYPES.BOOKING_REQUEST_DECLINED, {
        serviceName: booking.service?.name,
        bookingId: booking.id,
        reason,
      });
      await createNotification(
        booking.userId,
        declined.title,
        declined.body,
        { type: declined.type, data: declined.data }
      );

      if (io) {
        io.to(`user_${booking.userId}`).emit("request_rejected", {
          bookingId: booking.id,
          service: booking.service.name,
          message: "Your service request was declined."
        });
      } else {
        // Socket not available, notification already sent via push
      }
    }

    res.json({
      ...updatedBooking,
      message: vendor_status === 'accepted' 
        ? "Service request accepted. User will be notified to proceed with payment."
        : "Service request declined."
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server Error" });
  }
};

// @desc    Update booking status
// @route   PATCH /service_api/bookings/:id/
export const updateBookingStatus = async (req, res) => {
  const { status: requestedStatus, notes } = req.body;

  if (requestedStatus && !isValidBookingStatus(requestedStatus)) {
    return res.status(400).json({ message: `Invalid status: ${requestedStatus}` });
  }

  // A non-numeric id used to reach Prisma as NaN and come back as a 500.
  const bookingId = parseIdParam(req.params.id);
  if (bookingId === null) {
    return res.status(400).json({ message: "Invalid booking id" });
  }

  // Legacy 'completed' -> 'service_completed' (see LEGACY_VENDOR_STATUS_ALIASES).
  // Everything below -- the transition table, the health-sheet gate, the
  // write, the escrow hold and the notification -- works on the mapped value.
  const status = LEGACY_VENDOR_STATUS_ALIASES[requestedStatus] ?? requestedStatus;

  // Explicit allow-list, checked before touching the database: a status with
  // no entry is not a vendor transition at all.
  const allowedFrom = VENDOR_STATUS_TRANSITIONS[status];
  if (!allowedFrom) {
    return res.status(400).json({
      message: `Vendors can only start a booking (in_progress) or mark it completed (service_completed). '${requestedStatus ?? ''}' is not a status a workshop can set.`,
    });
  }

  try {

    // Scoped to the caller's own services. This previously used findUnique on
    // the id alone, which meant any authenticated vendor could drive any
    // booking — including to service_completed, the step that puts a booking
    // on the escrow-release path. respondToServiceRequest above already
    // filters this way; this function was simply missing it.
    const currentBooking = await prisma.booking.findFirst({
      where: {
        id: bookingId,
        service: {
          vendorId: req.user.id
        }
      },
      select: {
        id: true,
        status: true,
        createdAt: true,
        // Pricing v2 completion gate (below).
        bookingQuote: { select: { id: true } },
        bookingJob: { select: { work_completed_at: true } },
        finalBills: { where: { status: { in: ['issued', 'paid'] } }, select: { id: true }, take: 1 },
      }
    });

    // Deliberately 404, not 403: a vendor should not be able to probe which
    // booking ids exist on other vendors.
    if (!currentBooking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    if (!allowedFrom.includes(currentBooking.status)) {
      return res.status(400).json({
        message: status === 'in_progress'
          ? `Cannot start service. Booking must be confirmed first. Current status: ${currentBooking.status}`
          : `Cannot mark completed. Service must be in progress. Current status: ${currentBooking.status}`,
      });
    }

    // Mandatory-inspection gate. Same rule, same rollout anchoring as
    // walk-in job completion — see services/healthSheetService.js and
    // the PlatformSettings comment in schema.prisma. 409, not 400, so the
    // app can branch on this specific code and deep-link into the
    // inspection form rather than showing a generic validation error.
    // Anchored to currentBooking.createdAt, not "now": flipping the
    // rollout flag must never strand a booking that was already in
    // flight before any garage had a way to see this form — completion
    // is what releases escrow.
    //
    // Legacy 'completed' requests reach this gate too, because `status` has
    // already been mapped to service_completed above.
    if (status === 'service_completed') {
      const gate = await assertHealthSheetPresent({
        createdAt: currentBooking.createdAt,
        bookingId: currentBooking.id,
      });
      if (!gate.ok) {
        return res.status(409).json({ code: gate.code, message: gate.message });
      }

      // Pricing v2 (docs/PRICING_V2_API.md section 4): a v2 booking is paid
      // against its final bill, so it cannot be completed before one exists.
      // Completion starts the confirm window and the payout path; without a
      // bill the customer would have nothing to pay.
      if (currentBooking.bookingQuote && (currentBooking.finalBills ?? []).length === 0) {
        return res.status(409).json({
          success: false,
          code: 'BILL_NOT_ISSUED',
          message: 'Issue the final bill before marking this booking completed.',
        });
      }
      // B-01: a v2 (BookingQuote) booking must have finished the job flow
      // (work/complete) before it can close; the bill gate above covers billing.
      if (currentBooking.bookingQuote && !currentBooking.bookingJob?.work_completed_at) {
        return res.status(409).json({
          success: false,
          code: 'WORK_NOT_COMPLETED',
          message: 'Mark the work complete before closing this booking.',
        });
      }
    }

    // Prepare update data
    const updateData = { status };
    // Starts the customer's confirm-or-dispute window: the auto-confirm cron
    // (util/bookingStatusManager.js) confirms bookings left in
    // service_completed past it. Written in the same statement as the status
    // so the two can never disagree.
    if (status === 'service_completed') {
      updateData.service_completed_at = new Date();
    }
    if (notes) {
      updateData.notes = notes;
    }

    // uploadFieldss sets req.files to an OBJECT keyed by field name, not an
    // array. The previous code did `(req.files || []).length > 0`, which is
    // `undefined > 0` — always false — so completion images were silently
    // never saved. It also read file.path, which is empty under
    // multer.memoryStorage(); the Cloudinary URL is on file.cloudinary.
    const uploadedFiles = Object.values(req.files ?? {}).flat();
    const imageUrls = uploadedFiles
      .map((file) => file?.cloudinary?.secure_url)
      .filter(Boolean);

    if (imageUrls.length > 0) {
        // The column is `String?`, so an array would be a type error. Nothing
        // reads this back yet (it has never contained data), so comma-separated
        // is a free choice — but whatever consumes it must split on ','.
        updateData.completion_images = imageUrls.join(',');
    }

    // The guards above (and assertHealthSheetPresent, an async call that
    // widens the read-to-write window by a full round trip) were validated
    // against `currentBooking.status`, read well before this write -- a
    // classic check-then-act. A customer cancellation
    // (user/bookingController.js) committing in the gap was silently
    // overwritten: the booking could end up 'completed' while
    // executeCancellationRefund had already issued a refund, and the escrow
    // hold below then puts it on the payout path -- vendor paid AND customer
    // refunded for the same booking. `allowedFrom` (computed above, per
    // target status) repeated in the WHERE makes the guard and the write one
    // statement, closing that window entirely, not just narrowing it.
    const { count } = await prisma.booking.updateMany({
      where: {
        id: bookingId,
        service: { vendorId: req.user.id },
        status: { in: allowedFrom },
        // Same check-then-act reasoning for the v2 bill gate: a bill voided
        // between the read above and this write must still block completion.
        ...(status === 'service_completed' && currentBooking.bookingQuote
          ? { finalBills: { some: { status: { in: ['issued', 'paid'] } } } }
          : {}),
      },
      data: updateData,
    });

    if (count === 0) {
      const current = await prisma.booking.findUnique({
        where: { id: bookingId },
        select: { status: true },
      });
      return res.status(400).json({
        message: `Booking status changed before this update could be applied. Current status: ${current?.status ?? 'unknown'}`
      });
    }

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      // Include service relation so we can find vendor for payout
      include: {
        service: true
      }
    });

    // === ESCROW HOLD ===
    // Completion is what puts this booking on the payout path, so it is also
    // where the hold window starts. Stored on Payment (not Booking, which must
    // not be modified) and computed once here rather than derived at payout
    // time, so later changes to payoutHoldHours can't retroactively release
    // money that was meant to be held.
    //
    // Best-effort: the booking is already committed above, and failing to set
    // a hold must not fail the vendor's completion. The payout guard treats a
    // missing hold as releasable, so the downside is a payout that isn't
    // delayed — never a booking that can't be completed.
    // (`status` is already the mapped value, so legacy 'completed' lands here.)
    if (status === 'service_completed') {
      try {
        const holdUntil = await resolvePayoutHoldUntil(new Date());
        if (holdUntil) {
          await prisma.payment.updateMany({
            where: { bookingId: booking.id },
            data: { payoutHoldUntil: holdUntil },
          });
        }
      } catch (holdError) {
        console.error('Failed to set payout hold for booking', booking.id, holdError);
      }
    }

    // === NOTIFICATIONS ===
    // Copy comes from the template registry so the generic branch can no
    // longer leak a raw enum ("is now service_completed") into a user's
    // notification tray.
    // Only in_progress and service_completed reach this point now (see
    // VENDOR_STATUS_TRANSITIONS), so the confirmed/cancelled branches that
    // used to live here are gone.
    const statusTemplateType =
        status === 'service_completed' ? NOTIFICATION_TYPES.SERVICE_COMPLETED
      : NOTIFICATION_TYPES.BOOKING_STATUS_UPDATED;

    const statusNotification = renderNotification(statusTemplateType, {
        serviceName: booking.service?.name,
        bookingId: booking.id,
        status,
    });
    const title = statusNotification.title;
    const body = statusNotification.body;

    // Store in DB & Send Push via Expo
    await createNotification(booking.userId, title, body, {
        type: statusNotification.type,
        data: statusNotification.data,
    });

    // Socket notification
    const io = req.app.get("io");   
    if (io) {
      try {
        io.to(`user_${booking.userId}`).emit("booking_updated", {
          bookingId: booking.id,
          status: booking.status,
          message: body,
        });
      } catch (socketError) {
        console.error("Socket emit error:", socketError);
      }
    }

    res.json(booking);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server Error" });
  }
};


// Statuses a booking must be in for an early start to make any sense: the
// vendor has accepted it and it has not started, finished or been cancelled.
const EARLY_START_ELIGIBLE_STATUSES = ['confirmed', 'scheduled'];

// Local helper: booking_time is free text, so both the canonical "14:00" rows
// and legacy "2:00 PM" rows have to resolve to comparable minutes.
const timeToMinutes = (value) => {
  const canonical = toCanonicalTime(value);
  if (!canonical) return null;
  const [h, m] = canonical.split(":").map(Number);
  return h * 60 + m;
};

// @desc    Vendor asks the customer if the job can start earlier
// @route   POST /service_api/vendor/:vendorId/bookings/:id/early-start
//
// Deliberately does NOT change the booking's status. The customer's time is
// theirs; the vendor is only making a request, and only the customer's answer
// (respondToEarlyStart, controllers/user/bookingController.js) moves the
// booking to in_progress.
export const requestEarlyStart = async (req, res) => {
  try {
    // parseIdParam, not parseInt: parseInt("12abc") is 12 and an id past
    // INT4 reached Prisma as a 500 (see util/parseIdParam.js).
    const bookingId = parseIdParam(req.params.id);
    if (bookingId === null) {
      return res.status(400).json({ success: false, message: "Invalid booking id" });
    }

    // Scoped to the caller's own services — same rule as updateBookingStatus.
    // 404 rather than 403 so one vendor cannot probe another's booking ids.
    const booking = await prisma.booking.findFirst({
      where: { id: bookingId, service: { vendorId: req.user.id } },
      include: { service: true, earlyStart: true },
    });

    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }

    if (
      booking.vendor_status !== 'accepted' ||
      !EARLY_START_ELIGIBLE_STATUSES.includes(booking.status)
    ) {
      return res.status(400).json({
        success: false,
        message: `Cannot request an early start for a booking that is ${booking.status}.`,
      });
    }

    const bookedMinutes = timeToMinutes(booking.booking_time);

    // The vendor may name a slot; if they don't, "now" — rounded down to the
    // current half-hour, the same grid util/slots.js generates — is what they
    // mean.
    let requestedTime = req.body?.booking_time ? toCanonicalTime(req.body.booking_time) : null;
    if (req.body?.booking_time && !requestedTime) {
      return res.status(400).json({ success: false, message: "Invalid time" });
    }
    if (!requestedTime) {
      const nowIST = getISTDate();
      const rounded = Math.floor((nowIST.getHours() * 60 + nowIST.getMinutes()) / 30) * 30;
      requestedTime =
        `${String(Math.floor(rounded / 60)).padStart(2, "0")}:${String(rounded % 60).padStart(2, "0")}`;
    }

    const requestedMinutes = timeToMinutes(requestedTime);
    if (requestedMinutes === null || bookedMinutes === null || requestedMinutes >= bookedMinutes) {
      return res.status(400).json({
        success: false,
        message: "An early start must be earlier than the booked time.",
      });
    }

    // The earlier window has to actually be free — otherwise accepting would
    // hand the vendor two jobs at once, which is the exact problem the booking
    // conflict check exists to prevent. This used to match `booking_time`
    // exactly, but each booking occupies a SLOT_MINUTES-wide window, not a
    // single instant: a 14:00 booking occupies 14:00-14:30, so an early-start
    // request for 14:15 doesn't equal "14:00" (or its label form) and slipped
    // through uncaught. Instead, pull the vendor's other same-day live
    // bookings and check whether the requested minute actually falls inside
    // any of their occupied ranges.
    const sameDayBookings = await prisma.booking.findMany({
      where: {
        id: { not: bookingId },
        service: { vendorId: req.user.id },
        // Whole calendar day rather than the exact timestamp, same window as
        // the customer-side clash checks: a same-day booking stored with a
        // different time-of-day component used to be invisible here.
        booking_date: bookingDayRange(bookingDayKey(booking.booking_date)),
        NOT: { status: { in: ['cancelled', 'rejected'] } },
      },
      select: { booking_time: true },
    });

    const clash = sameDayBookings.some((b) => {
      const otherStart = timeToMinutes(b.booking_time);
      if (otherStart === null) return false;
      return requestedMinutes >= otherStart && requestedMinutes < otherStart + SLOT_MINUTES;
    });

    if (clash) {
      return res.status(409).json({
        success: false,
        message: "You already have another booking in that earlier slot.",
      });
    }

    // Upsert, not create: one live offer per booking, so a re-request replaces
    // the old one instead of leaving a stale offer the customer could accept.
    await prisma.bookingEarlyStart.upsert({
      where: { bookingId },
      create: {
        bookingId,
        requested_time: requestedTime,
        requestedById: req.user.id,
        note: req.body?.note ?? null,
        status: 'pending',
      },
      update: {
        requested_time: requestedTime,
        requestedById: req.user.id,
        note: req.body?.note ?? null,
        status: 'pending',
        requested_at: new Date(),
        responded_at: null,
        started_at: null,
      },
    });

    // Best-effort, like every other notification in this file: the request row
    // is already committed and a queue outage must not turn a successful
    // request into a 500.
    try {
      const earlyStart = renderNotification(NOTIFICATION_TYPES.EARLY_START_REQUEST, {
        serviceName: booking.service?.name,
        bookingId,
        requestedTime,
        requestedTimeLabel: minutesToLabel(requestedMinutes),
      });
      await addNotificationJob({
        type: earlyStart.type,
        recipientId: booking.userId,
        title: earlyStart.title,
        body: earlyStart.body,
        metadata: { type: earlyStart.type, data: earlyStart.data, bookingId, requested_time: requestedTime },
        socketEvent: "early_start_requested",
        socketData: { bookingId, requested_time: requestedTime },
      });
    } catch (notifyError) {
      console.error('Failed to queue EARLY_START_REQUEST for booking', bookingId, notifyError);
    }

    res.json({
      success: true,
      message: "Early start requested. The customer has been notified.",
    });
  } catch (error) {
    console.error("requestEarlyStart error:", error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
};
