
import { notifyAdminsMaterialProfileChange } from "../../services/vendorProfileChangeService.js";
import prisma from "../../util/prisma.js";
import { setupVendorPayoutAccount, updateVendorPayoutAccount } from "../../util/payoutHelper.js";
import Logger from "../../util/logger.js";
import { SAFE_OWN_USER_SELECT } from "../../util/publicVendor.js";
import { checkPayoutChange, notifyPayoutAccountChanged, PAYOUT_FIELDS } from "../../services/payoutChangeService.js";

// Security A-020 / SYS-003: KYC documents that must exist before a vendor is
// "onboarded". Matches the vendor app (OnboardingStart.jsx only requires the
// PAN card). onboarding_completed is derived from this server-side; a client
// value is ignored.
export const REQUIRED_KYC_DOCUMENTS = ["pan_card"];

// Review fix: the vendor web portal's Documents page (keplix-webpage-vendors
// app/(portal)/documents/page.jsx) uploads the PAN as document_type "pan",
// while both onboarding flows use "pan_card". Older rows may differ in case.
// All spellings count, otherwise a vendor whose PAN is on file would be
// treated as not onboarded.
export const KYC_DOCUMENT_ALIASES = { pan_card: ["pan_card", "pan"] };

export const isRequiredKycDocumentType = (type) => {
    const t = String(type || "").trim().toLowerCase();
    return REQUIRED_KYC_DOCUMENTS.some((req) => (KYC_DOCUMENT_ALIASES[req] || [req]).includes(t));
};

export const hasRequiredKycDocuments = async (userId) => {
    const docs = await prisma.document.findMany({
        where: { vendorId: userId },
        select: { document_type: true },
    });
    const have = new Set((docs || []).map((d) => String(d.document_type || "").trim().toLowerCase()));
    return REQUIRED_KYC_DOCUMENTS.every((req) =>
        (KYC_DOCUMENT_ALIASES[req] || [req]).some((alias) => have.has(alias))
    );
};

// Security A-008 / A-023: gateway error text is logged, never returned.
const PAYOUT_SETUP_FAILED = 'Payout account setup failed. Please check your bank details or contact support.';

/**
 * Reports whether a vendor can actually be paid out.
 *
 * Payouts hard-fail without an active VendorPayoutAccount
 * (util/payoutHelper.js throws "Vendor payout account not found or inactive"),
 * and nothing in the apps or the admin panel used to show that state — so the
 * first symptom was a failed settlement long after onboarding. Exposing it on
 * the profile lets the vendor app prompt for bank details instead.
 */
export const describePayoutAccount = async (vendorId) => {
    const account = await prisma.vendorPayoutAccount.findUnique({ where: { vendorId } });
    if (!account) return { ok: false, configured: false, reason: 'no_payout_account' };
    if (!account.isActive) return { ok: false, configured: false, reason: 'payout_account_inactive' };
    return { ok: true, configured: true };
};



/**
 * Get vendor profile with aggregated stats (total orders, earnings, avg rating).
 * Stats are computed via DB-level COUNT/SUM/AVG instead of loading all rows into memory.
 *
 * @param {Object} req - Express request object
 * @param {string} req.user.id - Authenticated vendor's user ID
 * @param {Object} res - Express response object
 * @returns {Object} Vendor profile merged with { rating, total_orders, total_earnings }
 */
export const getVendorProfile = async (req, res) => {
    try {
        const vendorProfile = await prisma.vendorProfile.findUnique({
            where: { userId: req.user.id },
            // Security A-022: the vendor's own User row minus password hash and push tokens.
            include: { user: { select: SAFE_OWN_USER_SELECT } }
        });

        if (!vendorProfile) {
            return res.status(404).json({ message: 'Vendor profile not found' });
        }

        const vendorId = req.user.id;

        // total_orders / total_earnings still require scanning bookings+payments
        // (no running counters exist for those yet). rating/numReviews are
        // maintained incrementally on VendorProfile (see util/ratingHelper.js),
        // so they're read directly instead of re-aggregated on every request.
        const [orderCount, earningsResult] = await Promise.all([
            // COUNT bookings with active statuses for this vendor's services
            prisma.booking.count({
                where: {
                    service: { vendorId },
                    status: { in: ['completed', 'confirmed', 'ongoing'] }
                }
            }),

            // SUM vendorAmount from successful payments on this vendor's bookings
            prisma.payment.aggregate({
                where: {
                    status: 'success',
                    booking: {
                        service: { vendorId },
                        status: { in: ['completed', 'confirmed', 'ongoing'] }
                    }
                },
                _sum: { vendorAmount: true, amount: true }
            })
        ]);

        const total_orders = orderCount;
        const total_earnings = parseFloat(earningsResult._sum.vendorAmount ?? earningsResult._sum.amount ?? 0);

        // Surfaced so the vendor app can prompt for bank details when payouts
        // aren't set up, instead of the vendor discovering it when a
        // settlement fails weeks later.
        const payoutSetup = await describePayoutAccount(vendorId);

        res.json({
            ...vendorProfile,
            rating: Number(vendorProfile.rating ?? 0).toFixed(1),
            total_orders,
            total_earnings: total_earnings.toFixed(2),
            payoutSetup
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
};

/**
 * Update an existing vendor profile with partial fields, image uploads, and address auto-combination.
 * Falls back to createVendorProfile if the profile doesn't exist yet (P2025 error).
 * Also triggers payout account update if bank/UPI details change.
 *
 * @param {Object} req - Express request object
 * @param {string} req.user.id - Authenticated vendor's user ID
 * @param {Object} req.body - Partial vendor profile fields to update (business_name, phone, address components, bank details, etc.)
 * @param {Object} [req.files] - Multer file uploads ({ image: [...], cover_image: [...] })
 * @param {Object} res - Express response object
 * @returns {Object} Updated vendor profile with userId mapped to .user for frontend compatibility
 */
export const updateVendorProfile = async (req, res) => {
    // Destructure all possible fields from the validated body
    let { 
        business_name, business_type, description,
        phone, alternate_phone, email,
        owner_name, date_of_birth,
        address, street, area, city, state, pincode, landmark,
        latitude, longitude,
        gst_number, has_gst, tax_type,
        operating_hours, breaks, holidays,
        bank_account_number, ifsc_code, upi_id, bank_account_holder_name,
        payout_otp
    } = req.body;
    // Security A-020 / SYS-003: req.body.onboarding_completed is ignored on
    // purpose; it is derived below from the uploaded KYC documents.

    // Validate JSON strings for breaks/holidays but keep them as strings for Prisma
    if (typeof breaks === 'string' && breaks) {
        try {
            JSON.parse(breaks); // Validate it's valid JSON
            // Keep as string - Prisma schema expects String type
        } catch (e) {
            console.warn('[VendorProfile] Invalid JSON for breaks:', breaks);
            breaks = null;
        }
    }
    
    if (typeof holidays === 'string' && holidays) {
        try {
            JSON.parse(holidays); // Validate it's valid JSON
            // Keep as string - Prisma schema expects String type
        } catch (e) {
            console.warn('[VendorProfile] Invalid JSON for holidays:', holidays);
            holidays = null;
        }
    }

    // Build updates object - only include defined values
    const updates = {};
    
    if (business_name !== undefined) updates.business_name = business_name;
    if (business_type !== undefined) updates.business_type = business_type;
    if (description !== undefined) updates.description = description;
    if (phone !== undefined) updates.phone = phone;
    if (alternate_phone !== undefined) updates.alternate_phone = alternate_phone;
    if (email !== undefined) updates.email = email;
    if (owner_name !== undefined) updates.owner_name = owner_name;
    if (date_of_birth !== undefined) updates.date_of_birth = date_of_birth;
    if (address !== undefined) updates.address = address;
    if (street !== undefined) updates.street = street;
    if (area !== undefined) updates.area = area;
    if (city !== undefined) updates.city = city;
    if (state !== undefined) updates.state = state;
    if (pincode !== undefined) updates.pincode = pincode;
    if (landmark !== undefined) updates.landmark = landmark;
    if (latitude !== undefined) updates.latitude = latitude;
    if (longitude !== undefined) updates.longitude = longitude;
    if (gst_number !== undefined) updates.gst_number = gst_number;
    if (has_gst !== undefined) updates.has_gst = has_gst;
    if (tax_type !== undefined) updates.tax_type = tax_type;
    if (operating_hours !== undefined) updates.operating_hours = operating_hours;
    if (breaks !== undefined && breaks !== null) updates.breaks = breaks;
    if (holidays !== undefined && holidays !== null) updates.holidays = holidays;
    if (bank_account_number !== undefined) updates.bank_account_number = bank_account_number;
    if (ifsc_code !== undefined) updates.ifsc_code = ifsc_code;
    if (upi_id !== undefined) updates.upi_id = upi_id;
    // The name on the bank account, which is often not the business name.
    // RazorpayX validates the payee name against the account, so sending
    // business_name (the old behaviour) fails or misroutes payouts.
    if (bank_account_holder_name !== undefined) updates.bank_account_holder_name = bank_account_holder_name;
    // The vendor app sends this at the end of onboarding (see keplix-frontend
    // services/onboardingAPI.js:98). It was destructured above but never copied
    // into `updates`, so Prisma never wrote it: the row stayed false forever and
    // resolveVendorLanding sent every already-onboarded vendor back to onboarding
    // on their next login. This also makes the role-sync check further down, which
    // reads updates.onboarding_completed, reachable for the first time.
    // Security A-020 / SYS-003: derived server-side, never taken from the client.
    // The vendor app still sends onboarding_completed:true after its uploads and
    // reads the flag back from this response; it is true only once the
    // required KYC documents exist.
    if (req.body.onboarding_completed !== undefined) {
        // Review fix: never downgrade. Vendors onboarded before this rule (whose
        // flag was client-set, possibly without a PAN row) must not be sent back
        // to onboarding just because a client re-sends the flag on a profile edit.
        const existing = await prisma.vendorProfile.findUnique({
            where: { userId: req.user.id },
            select: { onboarding_completed: true },
        });
        updates.onboarding_completed = existing?.onboarding_completed === true
            ? true
            : await hasRequiredKycDocuments(req.user.id);
    }
    // If any address components were updated, also update the combined address field
    const addressComponents = [street, area, city, state, pincode].filter(val => val !== undefined && val !== null && val !== '');
    if (addressComponents.length > 0) {
        // Get current profile to combine with existing address components
        const currentProfile = await prisma.vendorProfile.findUnique({
            where: { userId: req.user.id },
            select: { street: true, area: true, city: true, state: true, pincode: true, address: true }
        });
        
        if (currentProfile) {
            const combinedAddress = [
                updates.street !== undefined ? updates.street : currentProfile.street,
                updates.area !== undefined ? updates.area : currentProfile.area, 
                updates.city !== undefined ? updates.city : currentProfile.city,
                updates.state !== undefined ? updates.state : currentProfile.state,
                updates.pincode !== undefined ? updates.pincode : currentProfile.pincode
            ].filter(Boolean).join(', ');
            
            if (combinedAddress.trim()) {
                updates.address = combinedAddress;
            }
        }
    }

    // Handle Image uploads
    if (req.files) {
        const imageFiles = req.files.image || req.files['image'];
        if (imageFiles && imageFiles.length > 0) {
            // uploadMiddleware uses multer.memoryStorage(), so an uploaded file
            // has a `buffer` and NO `.path`; the Cloudinary result is attached
            // at file.cloudinary by the middleware. Reading `.path` here wrote
            // undefined (stored as null), so every vendor profile/cover image
            // silently vanished. Same idiom as serviceController.js:32.
            updates.image = imageFiles[0]?.cloudinary?.secure_url;
        }

        const coverFiles = req.files.cover_image || req.files['cover_image'];
        if (coverFiles && coverFiles.length > 0) {
            updates.cover_image = coverFiles[0]?.cloudinary?.secure_url;
        }
    } else if (req.file) {
        updates.image = req.file?.cloudinary?.secure_url;
    }

    try {
        // Security A-023: changing existing payout details needs the emailed
        // payout_otp. Checked before anything is written.
        let payoutChanged = false;
        if (PAYOUT_FIELDS.some((f) => updates[f] !== undefined)) {
            const current = await prisma.vendorProfile.findUnique({
                where: { userId: req.user.id },
                select: { bank_account_number: true, ifsc_code: true, bank_account_holder_name: true, upi_id: true, onboarding_completed: true },
            });
            const gate = await checkPayoutChange(req.user.id, current, updates, payout_otp);
            if (!gate.ok) return res.status(gate.status).json(gate.body);
            payoutChanged = gate.changed;
            if (payoutChanged) updates.payoutAccountChangedAt = new Date();
        }

        // Security A-020: no role change here any more. A client flag used to
        // promote any account to 'vendor'; vendors get the role at signup.
        // L-04: snapshot the material fields first so an approved vendor's edit can be flagged to admins.
        const materialBefore = await prisma.vendorProfile.findUnique({
            where: { userId: req.user.id },
            select: { status: true, business_name: true, address: true, latitude: true, longitude: true },
        });
        const vendorProfile = await prisma.vendorProfile.update({
            where: { userId: req.user.id },
            data: updates
        });
        await notifyAdminsMaterialProfileChange({ vendorId: req.user.id, before: materialBefore, after: vendorProfile });
        if (payoutChanged) await notifyPayoutAccountChanged(req.user.id);

        // Setup or update payout account if bank/UPI details were provided.
        //
        // A failure here is NOT fatal to the profile update — a RazorpayX
        // outage shouldn't discard the vendor's photos, address and documents.
        // But it must not be invisible either, which is what it used to be:
        // the error went to console.error (which never reaches logs/error.log)
        // and the response was a plain success, so the vendor believed they
        // were onboarded and nobody found out until a payout failed days
        // later. The outcome is now logged properly AND reported in the
        // response so the client can tell the vendor to fix it.
        let payoutSetup = { ok: true, configured: true };
        if ((updates.bank_account_number !== undefined && updates.ifsc_code !== undefined) ||
            updates.upi_id !== undefined) {
            try {
                await updateVendorPayoutAccount(req.user.id, vendorProfile);
            } catch (payoutError) {
                Logger.error(
                    `[VendorProfile] Payout account setup FAILED for vendor ${req.user.id}: ${payoutError.message}. ` +
                    `Profile was saved, but this vendor cannot be paid out until it is fixed.`
                );
                payoutSetup = { ok: false, configured: false, error: PAYOUT_SETUP_FAILED };
            }
        } else {
            payoutSetup = await describePayoutAccount(req.user.id);
        }

        // Return with 'user' field as ID for frontend compatibility (onboardingAPI expects .user to be ID)
        res.json({ ...vendorProfile, user: vendorProfile.userId, payoutSetup });
    } catch (error) {
        console.error(error);
        if (error.code === 'P2025') {
             // Profile doesn't exist.
             // Auto-create: Since this is likely onboarding trying to "Update" a profile that isn't made yet.
             return createVendorProfile(req, res);
        }
        res.status(500).json({ message: 'Server Error' });
    }
};

/**
 * Create a new vendor profile during onboarding. Sets user role to 'vendor' and optionally sets up payout account.
 * Returns 400 if a profile already exists for this user.
 *
 * @param {Object} req - Express request object
 * @param {string} req.user.id - Authenticated user's ID
 * @param {Object} req.body - Vendor profile fields (business_name, business_type, description, phone, address components, GST, bank details, etc.)
 * @param {Object} [req.files] - Multer file uploads ({ image: [...], cover_image: [...] })
 * @param {Object} res - Express response object
 * @returns {Object} Created vendor profile (201) with userId mapped to .user
 */
export const createVendorProfile = async (req, res) => {
     // Identical to Update but uses create
    const { 
        business_name, business_type, description,
        phone, alternate_phone, email,
        owner_name, date_of_birth,
        address, street, area, city, state, pincode, landmark,
        latitude, longitude,
        gst_number, has_gst, tax_type,
        operating_hours, breaks, holidays,
        bank_account_number, ifsc_code, upi_id, bank_account_holder_name
    } = req.body;


    const data = { 
        userId: req.user.id,
        business_name, 
        business_type, 
        description,
        phone, 
        alternate_phone, 
        email,
        owner_name, 
        date_of_birth,
        address, 
        street, 
        area, 
        city, 
        state, 
        pincode, 
        landmark,
        // Convert to float/int if they exist, otherwise undefined
        latitude: latitude ? parseFloat(latitude) : undefined, 
        longitude: longitude ? parseFloat(longitude) : undefined,
        gst_number, 
        // Boolean conversion if string "true"/"false" comes from FormData
        has_gst: has_gst === 'true' || has_gst === true, 
        tax_type,
        operating_hours, 
        breaks, 
        holidays,
        bank_account_number,
        ifsc_code,
        upi_id,
        bank_account_holder_name,
        // Security A-020 / SYS-003: derived from KYC documents below, not hardcoded true.
        onboarding_completed: false
    };

    // Handle Image uploads (fields: image, cover_image)
    if (req.files) {
        if (req.files.image && req.files.image[0]) {
            data.image = req.files.image[0]?.cloudinary?.secure_url;
        }
        if (req.files.cover_image && req.files.cover_image[0]) {
            data.cover_image = req.files.cover_image[0]?.cloudinary?.secure_url;
        }
    } else if (req.file) {
        data.image = req.file?.cloudinary?.secure_url;
    }

    try {
         const existingProfile = await prisma.vendorProfile.findUnique({
            where: { userId: req.user.id }
        });
    
        
        if (existingProfile) {
            // Forward to Update Logic if exists
            // Or return error
            return res.status(400).json({ message: 'Vendor profile already exists' });
        }

        // Security A-023: a profile row can be missing while a fund account
        // still exists (e.g. re-onboarding); then the bank details are a change.
        // No profile row yet = onboarding, so the onboarding exception applies.
        const gate = await checkPayoutChange(req.user.id, { onboarding_completed: false }, data, req.body.payout_otp);
        if (!gate.ok) return res.status(gate.status).json(gate.body);
        if (gate.changed) data.payoutAccountChangedAt = new Date();
        data.onboarding_completed = await hasRequiredKycDocuments(req.user.id);

        // Security A-020: no role promotion -- vendors get role 'vendor' at signup.
        const vendorProfile = await prisma.vendorProfile.create({
            data: data
        });
        if (gate.changed) await notifyPayoutAccountChanged(req.user.id);

        // Setup payout account if bank/UPI details were provided. Same
        // reasoning as the update path above: non-fatal, but never silent.
        let payoutSetup = { ok: true, configured: false, reason: 'no_bank_details_supplied' };
        if ((data.bank_account_number && data.ifsc_code) || data.upi_id) {
            try {
                await setupVendorPayoutAccount(req.user.id, vendorProfile);
                payoutSetup = { ok: true, configured: true };
            } catch (payoutError) {
                Logger.error(
                    `[VendorProfile] Payout account setup FAILED for vendor ${req.user.id}: ${payoutError.message}. ` +
                    `Profile was created, but this vendor cannot be paid out until it is fixed.`
                );
                payoutSetup = { ok: false, configured: false, error: PAYOUT_SETUP_FAILED };
            }
        }

        res.status(201).json({ ...vendorProfile, user: vendorProfile.userId, payoutSetup });
    } catch (error) {
        console.error("Create Vendor Profile Error:", error); // Added detailed logging
        // Security A-008: error.message (Prisma/driver/gateway internals) is logged, never returned.
        res.status(500).json({ message: 'Server Error' });
    }
};

/**
 * Toggle vendor's online/offline status. Expects a boolean is_online in the request body.
 *
 * @param {Object} req - Express request object
 * @param {string} req.user.id - Authenticated vendor's user ID
 * @param {boolean} req.body.is_online - New online status (true = online, false = offline)
 * @param {Object} res - Express response object
 * @returns {Object} { message, is_online }
 */
export const updateOnlineStatus = async (req, res) => {
    try {
        const { is_online } = req.body;

        if (typeof is_online !== 'boolean') {
            return res.status(400).json({ message: 'is_online must be a boolean' });
        }

        const updatedProfile = await prisma.vendorProfile.update({
            where: { userId: req.user.id },
            data: { is_online }
        });

        res.json({ message: 'Online status updated', is_online: updatedProfile.is_online });
    } catch (error) {
        console.error("Update Online Status Error:", error);
        res.status(500).json({ message: 'Server Error' });
    }
};




