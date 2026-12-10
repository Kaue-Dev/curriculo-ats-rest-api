import { withSessionLock } from '../db/prisma.js';

export async function getCreditsBalance(db, sessionId) {
  const [row] = await db.$queryRaw`
    SELECT
      COALESCE((SELECT SUM(credits) FROM "CreditGrant" WHERE "sessionId" = ${sessionId}), 0)
      - COALESCE((SELECT SUM(credits) FROM "CreditUsage" WHERE "sessionId" = ${sessionId}), 0)
      AS balance
  `;
  return Math.max(0, Number(row.balance));
}

export function hasUnlocked(db, sessionId, analysisId) {
  return db.creditUsage.findUnique({
    where: { sessionId_analysisId: { sessionId, analysisId } },
    select: { id: true },
  });
}

export async function unlockWithCredit(tx, sessionId, analysisId) {
  const balance = await getCreditsBalance(tx, sessionId);
  if (await hasUnlocked(tx, sessionId, analysisId)) return { unlocked: true, balance };
  if (balance === 0) return { unlocked: false, balance };
  await tx.creditUsage.create({ data: { sessionId, analysisId, credits: 1, reason: 'analysis' } });
  return { unlocked: true, balance: balance - 1 };
}

export function grantAdminCredits(prisma, sessionId, credits) {
  return withSessionLock(prisma, sessionId, async (tx) => {
    await tx.creditGrant.create({ data: { sessionId, credits, reason: 'admin_grant' } });
    return getCreditsBalance(tx, sessionId);
  });
}

export function resetAdminCredits(prisma, sessionId) {
  return withSessionLock(prisma, sessionId, async (tx) => {
    const balance = await getCreditsBalance(tx, sessionId);
    if (balance > 0) await tx.creditUsage.create({ data: { sessionId, credits: balance, reason: 'admin_reset' } });
    return 0;
  });
}
