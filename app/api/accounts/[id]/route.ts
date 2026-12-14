import { requireMerchant } from "@/lib/auth";
import { getAccount } from "@/lib/accounts";
import { getSql } from "@/lib/db";
import { ApiError, isForeignKeyViolation } from "@/lib/errors";
import { ok, handleError } from "@/lib/http";
export const dynamic = "force-dynamic";
// DELETE — refused if any orders exist; disable instead.
// Atomic single-statement delete (upstream 243225c): the NOT EXISTS guard
// is evaluated in the same statement as the delete, so an order created
// concurrently can never be cascade-deleted with the account. Migration
// 018 (orders.payment_account_id ON DELETE RESTRICT) is the DB backstop;
// a 23503 from it maps to the same 422.
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireMerchant();
    const { id } = await params;
    const account = await getAccount(Number(id), user.id);
    const sql = getSql();
    let deleted: unknown[];
    try {
      deleted = await sql`
        DELETE FROM payment_accounts
        WHERE id = ${account.id}
          AND NOT EXISTS (SELECT 1 FROM orders WHERE payment_account_id = ${account.id})
        RETURNING id` as unknown[];
    } catch (e) {
      if (isForeignKeyViolation(e)) {
        throw new ApiError(422, "This account has orders. Disable it instead of deleting.");
      }
      throw e;
    }
    if (deleted.length === 0) {
      throw new ApiError(422, "This account has orders. Disable it instead of deleting.");
    }
    return ok({ deleted: true });
  } catch (e) { return handleError(e); }
}
