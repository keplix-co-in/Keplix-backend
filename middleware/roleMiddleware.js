import prisma from "../util/prisma.js";
import { getOrCreateSubscription, subscriptionStatus } from "../util/subscription.js";
// @desc    Role-based permissions
// @access  Protected

// Check if user is a Vendor
export const vendorOnly = (req, res, next) => {
    if (req.user && req.user.role === 'vendor') {
        next();
    } else {
        res.status(403);
        throw new Error('Not authorized as a vendor');
    }
};

// Check if user is an Admin
export const adminOnly = (req, res, next) => {
    if (req.user && req.user.role === 'admin') {
        next();
    } else {
        res.status(403);
        throw new Error('Not authorized as an admin');
    }
};


// Security A-020 / SYS-003: money and job actions (accepting/updating
// bookings, walk-in jobs, health sheets, vendor payments) need an
// admin-APPROVED vendor. Onboarding, profile, documents, services and all
// read routes stay open to pending vendors so they can finish signing up.
// Must run after protect + vendorOnly.
export const requireApprovedVendor = async (req, res, next) => {
    try {
        const vp = await prisma.vendorProfile.findUnique({
            where: { userId: req.user.id },
            select: { status: true },
        });
        if (vp?.status === 'approved') return next();
        return res.status(403).json({
            success: false,
            code: 'VENDOR_NOT_APPROVED',
            message: 'Your vendor account is awaiting approval.',
        });
    } catch (err) {
        return next(err);
    }
};

// M-01 / L-16 (audit 2026-12-03, owner decision): a vendor whose subscription
// has EXPIRED (past the 7-day grace) is fully blocked from job and money
// actions. trial / active / grace pass. Subscription pay/renew/status routes,
// profile and plain reads deliberately do NOT use this so the vendor can renew.
// Must run after protect + vendorOnly.
export const requireActiveSubscription = async (req, res, next) => {
    try {
        const sub = await getOrCreateSubscription(req.user.id);
        if (subscriptionStatus(sub) !== 'expired') return next();
        return res.status(403).json({
            success: false,
            code: 'SUBSCRIPTION_EXPIRED',
            message: 'Your subscription has expired. Renew to continue.',
        });
    } catch (err) {
        return next(err);
    }
};
