import bcrypt from "bcryptjs";
import { z } from "zod";

const BCRYPT_ROUNDS = 12;

// bcrypt only reads the first 72 bytes.
export const MAX_PASSWORD_BYTES = 72;

/** A password someone is choosing. Measured in bytes: 72 accented characters are more than 72 bytes. */
export const NewPassword = z
  .string()
  .min(8)
  .refine((p) => Buffer.byteLength(p, "utf8") <= MAX_PASSWORD_BYTES, `Must be at most ${MAX_PASSWORD_BYTES} bytes`);

export async function hashPassword(password: string): Promise<string> {
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) {
    throw new Error("Password must be at most 72 bytes.");
  }
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

/** False on any malformed input: a bad hash or an over-long password is a failed login, not a 500. */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) return false;
  try {
    return await bcrypt.compare(password, hash);
  } catch {
    return false;
  }
}
