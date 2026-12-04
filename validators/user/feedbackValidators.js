import { z } from 'zod';

// B-05 / B-08 (audit 2026-12-03): bounded text and a closed category list.
// The customer app sends 'general'; the rest are the support topics we triage.
export const FEEDBACK_CATEGORIES = ['general', 'bug', 'suggestion', 'complaint', 'praise', 'payment', 'booking', 'account', 'other'];

export const createFeedbackSchema = z.object({
  title: z.string().trim().min(1, { message: "Title is required" }).max(120),
  message: z.string().trim().min(1, { message: "Message is required" }).max(2000),
  // Unknown strings from older app builds fold into 'other' instead of failing the submit.
  category: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? (FEEDBACK_CATEGORIES.includes(v.trim().toLowerCase()) ? v.trim().toLowerCase() : 'other') : v),
    z.enum(FEEDBACK_CATEGORIES, { message: "Category is required" }),
  ),
});
