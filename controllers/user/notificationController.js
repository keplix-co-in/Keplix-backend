import { clampLimit } from "../../util/parsePagination.js";
import prisma from "../../util/prisma.js";



// @desc    Get User Notifications
// @route   GET /interactions/api/users/:user_id/notifications/
export const getNotifications = async (req, res) => {
    try {
        const userId = parseInt(req.params.user_id);

        if (req.user.id !== userId) {
            return res.status(403).json({ message: 'Not authorized' });
        }

        const page = parseInt(req.query.page) || 1;
        const limit = clampLimit(req.query.limit, 10); // Security A-026
        const isRead = req.query.isRead;

        const where = { userId };
        if (isRead !== undefined) {
            where.is_read = isRead === 'true';
        }

        const [notifications, total] = await Promise.all([
            prisma.notification.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * limit,
                take: limit
            }),
            prisma.notification.count({ where })
        ]);

        res.json({
            notifications,
            pagination: {
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
}

// @desc    Mark Notification as read
// @route   PUT /interactions/api/notifications/:id/mark-read/
export const markRead = async (req, res) => {
    try {
        const notificationId = parseInt(req.params.id);

        const existing = await prisma.notification.findUnique({
            where: { id: notificationId }
        });

        // 404, not 403, for both "doesn't exist" and "not yours" -- matches
        // how the other read/delete/update on this resource should read and
        // avoids confirming to an attacker that a given id belongs to someone.
        if (!existing || existing.userId !== req.user.id) {
            return res.status(404).json({ message: 'Notification not found' });
        }

        const notification = await prisma.notification.update({
            where: { id: notificationId },
            data: { is_read: true }
        });
        res.json(notification);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
}

// @desc    Mark all notifications as read
// @route   PUT /service_api/user/:userId/notifications/read-all
export const markAllRead = async (req, res) => {
    try {
        const userId = parseInt(req.params.userId);
        
        if (req.user.id !== userId) {
            return res.status(403).json({ message: 'Not authorized' });
        }

        await prisma.notification.updateMany({
            where: { userId: userId, is_read: false },
            data: { is_read: true }
        });
        
        res.json({ message: 'All notifications marked as read' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
}

// @desc    Delete notification
// @route   DELETE /service_api/user/:userId/notifications/:id
export const deleteNotification = async (req, res) => {
    try {
        const notificationId = parseInt(req.params.id);
        const userId = parseInt(req.params.userId);

        const notification = await prisma.notification.findUnique({
            where: { id: notificationId }
        });

        if (!notification || notification.userId !== userId || req.user.id !== userId) {
            return res.status(403).json({ message: 'Not authorized' });
        }

        await prisma.notification.delete({
            where: { id: notificationId }
        });

        res.json({ message: 'Notification deleted' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
}

// @desc    Update FCM Token
// @route   PUT /interactions/api/users/fcm-token/
//
// C-01 (audit 2026-12-03): one push token = one user. On a shared phone the
// previous account's row kept the same token, so user A's booking pushes kept
// arriving for user B. Registering a token now clears it from every other user
// in the same transaction.
export const updateFcmToken = async (req, res) => {
    const { fcmToken } = req.body ?? {};
    const userId = req.user.id; // From authMiddleware

    if ((fcmToken !== null && fcmToken !== undefined && typeof fcmToken !== 'string') || (fcmToken && fcmToken.length > 4096)) {
        return res.status(400).json({ message: 'fcmToken must be a string or null', code: 'VALIDATION_ERROR' });
    }
    const token = typeof fcmToken === 'string' && fcmToken.trim() !== '' ? fcmToken.trim() : null;
    if (token === null) {
        // null/'' clears the caller's own token (logout)
        try {
            await prisma.user.update({ where: { id: userId }, data: { fcmToken: null } });
            return res.json({ message: 'FCM Token Updated' });
        } catch (error) {
            console.error(error);
            return res.status(500).json({ message: 'Server Error' });
        }
    }

    try {
        await prisma.$transaction([
            prisma.user.updateMany({ where: { fcmToken: token, id: { not: userId } }, data: { fcmToken: null } }),
            prisma.user.update({ where: { id: userId }, data: { fcmToken: token } }),
        ]);
        res.json({ message: 'FCM Token Updated' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
}

// @desc    Remove the caller's FCM token (call on logout / account delete)
// @route   DELETE /interactions/api/users/fcm-token/
export const removeFcmToken = async (req, res) => {
    try {
        await prisma.user.update({ where: { id: req.user.id }, data: { fcmToken: null } });
        res.json({ message: 'FCM Token Removed' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
}

// @desc    Create Notification (Internal/Admin)
// @route   POST /interactions/api/notifications/create/
export const createNotification = async (req, res) => {
    const { user_id, title, message } = req.body;
    //console.log(user_id)
    try {
        const notif = await prisma.notification.create({
            data: {
                userId: parseInt(user_id),
                title,
                message
            }
        });
        res.status(201).json(notif);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
}


