import bcrypt from "bcrypt";
import { createHash } from "node:crypto";
import { getClient } from "../db";
import { AppError } from "../shared/errors";
import { JWTPayload } from "../types";
import { verifyGoogleIdentity } from "./google.service";
import { redisKeyDelete } from "../redis/cache";

export interface DeleteAccountInput {
  password?: unknown;
  provider?: unknown;
  provider_token?: unknown;
  confirm?: unknown;
}

export interface DeleteAccountResult {
  deleted: true;
  deleted_at: string;
}

interface AccountRow {
  id: string;
  email: string | null;
  password_hash: string | null;
  auth_provider: string;
  role: string;
  status: string;
  token_version: number;
}

// Rate-limit counters are the only Redis state derived from a passenger identity.
const accountRateKey = (email: string) =>
  "ratelimit:auth-account:" + createHash("sha256").update(email.trim().toLowerCase()).digest("hex");

/**
 * Permanently deletes the authenticated passenger. The identity is the verified JWT subject only;
 * the request body can never name an account. Fresh proof of ownership is required:
 *  - email accounts: current password
 *  - Google accounts: a newly issued Google ID token whose subject matches the linked identity
 *  - guest accounts: explicit `confirm: true` (they hold no credential)
 * Every passenger-owned table references users(id) ON DELETE CASCADE, except
 * guest_account_transfers, which is cleared explicitly. Everything runs in one transaction.
 * Existing JWTs stop working because the middleware requires the users row to exist.
 */
export async function deleteOwnAccount(session: JWTPayload, input: DeleteAccountInput): Promise<DeleteAccountResult> {
  if (!session || session.identityType === "admin" || session.role !== "user" || typeof session.sub !== "string") {
    throw new AppError("This endpoint requires a passenger account.", 403);
  }
  const userId = session.sub;
  const body = input && typeof input === "object" ? input : {};

  // Verify third-party proof before opening a transaction (network call).
  let googleSubject: string | undefined;
  if (body.provider !== undefined || body.provider_token !== undefined) {
    if (body.provider !== "google") throw new AppError("This provider is not available.", 400);
    if (typeof body.provider_token !== "string" || !body.provider_token.trim()) throw new AppError("provider_token is required.", 400);
    googleSubject = (await verifyGoogleIdentity(body.provider_token)).subject;
  }

  const client = await getClient();
  let email: string | null = null;
  let deletedAt = "";
  try {
    await client.query("BEGIN");
    const found = await client.query<AccountRow>(
      "SELECT id,email,password_hash,auth_provider,role,status,token_version FROM users WHERE id=$1 FOR UPDATE",
      [userId],
    );
    const account = found.rows[0];
    if (!account || account.status !== "active" || account.token_version !== session.tokenVersion) {
      throw new AppError("Session expired. Sign in again.", 401);
    }
    // Driver and administrator identities are never removable through the passenger endpoint.
    if (account.role !== "user") throw new AppError("This endpoint requires a passenger account.", 403);
    email = account.email;

    if (account.auth_provider === "guest") {
      if (body.confirm !== true) throw new AppError("confirm must be true to delete a guest account.", 400);
    } else {
      const social = await client.query<{ subject: string }>(
        "SELECT subject FROM user_social_identities WHERE user_id=$1 AND provider='google'", [userId]);
      if (account.password_hash) {
        if (typeof body.password !== "string" || !body.password) throw new AppError("password is required.", 400);
        if (Buffer.byteLength(body.password, "utf8") > 72 || !(await bcrypt.compare(body.password, account.password_hash))) {
          throw new AppError("Invalid password.", 401);
        }
      } else if (social.rows.length) {
        if (!googleSubject) throw new AppError("A fresh Google sign-in is required.", 428);
        if (googleSubject !== social.rows[0].subject) throw new AppError("Invalid Google identity.", 401);
      } else {
        // Provider not currently supported (e.g. apple) and no credential on file: refuse rather than guess.
        throw new AppError("This account cannot be verified for deletion. Contact support.", 409);
      }
    }

    await client.query("DELETE FROM guest_account_transfers WHERE guest_id=$1 OR account_id=$1", [userId]);
    const removed = await client.query("DELETE FROM users WHERE id=$1 AND role='user' RETURNING now() AS deleted_at", [userId]);
    if (removed.rows.length !== 1) throw new AppError("Account could not be deleted.", 500);
    deletedAt = new Date(removed.rows[0].deleted_at as string | Date).toISOString();
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  // Best effort: the database is already authoritative, so a Redis failure must not fail the request.
  if (email) await redisKeyDelete(accountRateKey(email));
  return { deleted: true, deleted_at: deletedAt };
}
