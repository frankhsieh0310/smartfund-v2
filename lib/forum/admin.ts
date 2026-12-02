import { prisma } from "@/lib/prisma";

export async function isForumAdmin(userId: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<Array<{ user_id: string }>>(
    `SELECT user_id FROM forum_admins WHERE user_id = $1`,
    userId,
  );
  return rows.length > 0;
}

// 2026-12-01（功能與數據完整度總盤點 第13項）: 停權——只檢查「現在是否生效中」的停權紀錄
// （suspended_until為NULL代表永久停權；有值的話要還沒到期），不是「曾經被停權過」。一個使用者
// 同時有多筆歷史紀錄是正常的（例如解除後又被停一次），只看目前生效的那一筆。
export async function activeForumSuspension(userId: string): Promise<{ reason: string; suspendedUntil: string | null } | null> {
  const rows = await prisma.$queryRawUnsafe<Array<{ reason: string; suspended_until: Date | null }>>(
    `SELECT reason, suspended_until FROM forum_suspensions
      WHERE user_id = $1 AND lifted_at IS NULL AND (suspended_until IS NULL OR suspended_until > now())
      ORDER BY created_at DESC LIMIT 1`,
    userId,
  );
  if (!rows.length) return null;
  return { reason: rows[0].reason, suspendedUntil: rows[0].suspended_until ? rows[0].suspended_until.toISOString() : null };
}
