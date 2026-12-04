/**
 * L-04 (audit 2026-12-03): an APPROVED vendor can still edit business name,
 * address and location without any re-review. Owner decision: do NOT
 * un-approve, but tell the admins. There is no in-app admin inbox (Admin rows
 * are not Users, so createNotification cannot reach them), so the alert is an
 * email to every ACTIVE admin plus a log line. Best-effort: never throws.
 */
import prisma from '../util/prisma.js';
import Logger from '../util/logger.js';
import { sendEmail } from '../util/communication.js';

export const MATERIAL_PROFILE_FIELDS = ['business_name', 'address', 'latitude', 'longitude'];

const same = (a, b) => String(a ?? '').trim() === String(b ?? '').trim();

/** Names of the material fields whose value differs between `before` and `after`. */
export const materialChanges = (before, after) =>
  MATERIAL_PROFILE_FIELDS.filter((f) => after?.[f] !== undefined && !same(before?.[f], after?.[f]));

export const notifyAdminsMaterialProfileChange = async ({ vendorId, before, after }) => {
  try {
    if (before?.status !== 'approved') return { notified: 0, changed: [] };
    const changed = materialChanges(before, after);
    if (changed.length === 0) return { notified: 0, changed };
    Logger.warn(`[VendorProfile] approved vendor ${vendorId} changed ${changed.join(', ')} (was "${before.business_name ?? ''}")`);
    const admins = await prisma.admin.findMany({ where: { status: 'ACTIVE' }, select: { email: true } });
    const lines = changed.map((f) => `- ${f}: "${before[f] ?? ''}" -> "${after[f] ?? ''}"`).join('\n');
    const subject = `Keplix: approved vendor ${vendorId} changed profile details`;
    const body = `An approved vendor edited material profile details. They remain approved; review if needed.\n\nVendor id: ${vendorId}\n${lines}`;
    let notified = 0;
    for (const a of admins) {
      if (a.email && (await sendEmail(a.email, subject, body))) notified += 1;
    }
    return { notified, changed };
  } catch (err) {
    Logger.error(`[VendorProfile] admin alert failed for vendor ${vendorId}: ${err.message}`);
    return { notified: 0, changed: [], error: true };
  }
};
