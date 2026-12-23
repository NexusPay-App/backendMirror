import { createHash, randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import type { Request, Response } from "express";
import { VerifiedSession } from "../models/verifiedSession";
import { User } from "../models/models";
import { queueSecurityNotice } from "./securityAlerts";
import { createVerifiedSmartWallet } from "./walletProvisioning";

/**
 * Provisions a brand-new wallet only when an account has none yet. Existing
 * wallets are never replaced: rotating a key on authentication changes the
 * smart-account address across every chain and strands funds at the old
 * address, so a present walletAddress is always preserved.
 */
async function provisionWallet(user: any): Promise<void> {
  const fresh = await createVerifiedSmartWallet("arbitrum");
  const doc = await User.findById(user._id).select("+privateKey");
  if (!doc) return;
  // Race safety: a concurrent login may have provisioned first.
  if (doc.walletAddress) {
    console.info("[walletAuth] wallet already present; preserving existing address", {
      userId: String(user._id),
      walletAddress: doc.walletAddress,
    });
    user.walletAddress = doc.walletAddress;
    user.walletRecreateRequired = false;
    return;
  }
  doc.privateKey = fresh.privateKey; // schema setter encrypts at rest
  doc.walletAddress = fresh.walletAddress;
  doc.walletStatus = "ready";
  doc.walletRecreateRequired = false;
  await doc.save();
  user.walletAddress = fresh.walletAddress;
  user.walletRecreateRequired = false;
  console.info("[walletAuth] wallet provisioned on authentication", {
    userId: String(user._id),
    walletAddress: fresh.walletAddress,
  });
}

export async function ensureWalletForAuth(user: any): Promise<void> {
  if (!user) return;
  try {
    // Only accounts with no wallet at all get a new one. An existing wallet
    // address is never rotated, even when its key is unreadable, so funds and
    // the address stay stable across every chain.
    if (!user.walletAddress) return await provisionWallet(user);

    // Confirm the stored key is readable, but never replace the wallet.
    try {
      const doc = await User.findById(user._id).select("+privateKey");
      if (!doc) return;
      let unreadable = false;
      try { unreadable = !doc.privateKey; } catch { unreadable = true; }
      if (unreadable) {
        console.warn("[walletAuth] stored wallet key unreadable; preserving existing wallet address", {
          userId: String(user._id),
          walletAddress: user.walletAddress,
        });
      } else {
        console.info("[walletAuth] using existing wallet", {
          userId: String(user._id),
          walletAddress: user.walletAddress,
        });
      }
    } catch (error) {
      console.error("[walletAuth] key check failed; continuing sign-in", {
        userId: String(user._id),
        error: String((error as Error)?.message || error),
      });
    }
  } catch (error) {
    console.error("[walletAuth] provisioning failed; retrying on next authentication", {
      userId: String(user._id),
      error: String((error as Error)?.message || error),
    });
  }
}

export const sessionKey = (token: string) =>
  createHash("sha256").update(token).digest("hex");
export const sessionCookie = () =>
  process.env.NODE_ENV === "production"
    ? "__Host-nexuspay_session"
    : "nexuspay_session";
export function requestToken(req: Request): string | undefined {
  return cookieToken(req, sessionCookie());
}
function cookieToken(req: Request, name: string): string | undefined {
  const cookies = (req.headers.cookie || "")
    .split(";")
    .map((part) => part.trim());
  const cookie = cookies.find((part) => part.startsWith(`${name}=`));
  if (!cookie) return undefined;
  try {
    return decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1));
  } catch {
    return undefined;
  }
}
export function requestLogoutTokens(req: Request): string[] {
  const legacyToken =
    sessionCookie() === "nexuspay_session"
      ? undefined
      : cookieToken(req, "nexuspay_session");
  return [
    ...new Set([requestToken(req), legacyToken].filter((token): token is string => !!token)),
  ];
}
export function clearSessionCookie(res: Response) {
  const options = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict" as const,
    path: "/",
  };
  res.clearCookie(sessionCookie(), options);
  if (sessionCookie() !== "nexuspay_session") {
    res.clearCookie("nexuspay_session", { ...options, secure: true });
  }
}
export async function issueSession(
  req: Request,
  res: Response,
  user: any,
  authenticationMethod?: "password" | "google" | "registration" | "telegram",
) {
  if (user.status && user.status !== "active")
    throw new Error("Account unavailable");
  await ensureWalletForAuth(user);
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32)
    throw new Error("Session secret is not configured securely");
  const now = new Date();
  const token = jwt.sign(
    { id: String(user._id), sv: user.securityVersion || 0 },
    secret,
    {
      algorithm: "HS256",
      issuer: "nexuspay",
      audience: "nexuspay-customer",
      expiresIn: "4h",
      jwtid: randomUUID(),
    },
  );
  await VerifiedSession.create({
    _id: sessionKey(token),
    userId: String(user._id),
    verified: true,
    createdAt: now,
    authenticatedAt: now,
    authenticationMethod,
    verifiedAt: now,
    securityVersion: user.securityVersion || 0,
    expiresAt: new Date(now.getTime() + 4 * 3600_000),
    userAgent: (req.get("user-agent") || "").slice(0, 200),
  });
  const previous = requestToken(req);
  if (previous)
    await VerifiedSession.updateOne(
      { _id: sessionKey(previous) },
      { $set: { revokedAt: now } },
    );
  await queueSecurityNotice(user, "login", sessionKey(token));
  res.cookie(sessionCookie(), token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: 4 * 3600_000,
  });
  return token;
}
export async function revokeUserSessions(userId: string) {
  await User.updateOne({ _id: userId }, { $inc: { securityVersion: 1 } });
  await VerifiedSession.updateMany(
    { userId, revokedAt: null },
    { $set: { revokedAt: new Date() } },
  );
}
