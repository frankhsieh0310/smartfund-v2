// 2026-12-01（功能與數據完整度總盤點 第13項）: 討論區停權——管理員專用，沒有做成一個管理後台
// 頁面（user說「可以先做成管理員專用頁或指令」），這裡是指令形式：管理員身分的帳號直接呼叫這支
// API（例如用curl+自己的登入token），不是給一般使用者看到的UI。POST建立停權、DELETE提前解除。
import { prisma } from "@/lib/prisma";
import { getAccountForRequest } from "@/lib/auth/userService";
import { isForumAdmin } from "@/lib/forum/admin";

const corsHeaders = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization" };
export function OPTIONS() { return new Response(null, { status: 204, headers: corsHeaders }); }
const ok = (data: unknown, status = 200) => Response.json({ data, error: null }, { status, headers: { "Cache-Control": "no-store", ...corsHeaders } });
const fail = (message: string, status = 400) => Response.json({ data: null, error: { message } }, { status, headers: corsHeaders });

export async function POST(request: Request) {
  try {
    const account = await getAccountForRequest(request);
    if (!account) return fail("Authentication required.", 401);
    if (!(await isForumAdmin(account.id))) return fail("Forbidden.", 403);

    const input = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = typeof input.userId === "string" ? input.userId : null;
    const reason = typeof input.reason === "string" ? input.reason.trim().slice(0, 500) : "";
    const untilRaw = typeof input.suspendedUntil === "string" ? input.suspendedUntil : null; // ISO字串，不填=永久
    if (!userId || !reason) return fail("userId and reason are required.");
    let suspendedUntil: Date | null = null;
    if (untilRaw) {
      suspendedUntil = new Date(untilRaw);
      if (Number.isNaN(suspendedUntil.getTime())) return fail("suspendedUntil must be a valid ISO date.");
    }

    await prisma.$executeRawUnsafe(
      `INSERT INTO forum_suspensions (user_id, reason, suspended_until, suspended_by_admin) VALUES ($1, $2, $3, $4)`,
      userId, reason, suspendedUntil, account.id,
    );
    return ok({ suspended: true, userId, suspendedUntil: suspendedUntil?.toISOString() ?? null }, 201);
  } catch {
    return fail("Unable to suspend user.", 500);
  }
}

export async function DELETE(request: Request) {
  try {
    const account = await getAccountForRequest(request);
    if (!account) return fail("Authentication required.", 401);
    if (!(await isForumAdmin(account.id))) return fail("Forbidden.", 403);

    const input = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const userId = typeof input.userId === "string" ? input.userId : null;
    if (!userId) return fail("userId is required.");

    await prisma.$executeRawUnsafe(
      `UPDATE forum_suspensions SET lifted_at = now(), lifted_by_admin = $2
        WHERE user_id = $1 AND lifted_at IS NULL AND (suspended_until IS NULL OR suspended_until > now())`,
      userId, account.id,
    );
    return ok({ lifted: true, userId });
  } catch {
    return fail("Unable to lift suspension.", 500);
  }
}
