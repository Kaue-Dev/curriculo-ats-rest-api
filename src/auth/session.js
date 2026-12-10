import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function matchesToken(provided, expected) {
  if (typeof provided !== 'string' || !expected) return false;
  const hash = (value) => createHash('sha256').update(value).digest();
  return timingSafeEqual(hash(provided), hash(expected));
}

export async function findSession(prisma, request, config) {
  const name = `${config.SESSION_COOKIE_NAME}=`;
  const cookie = request.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(name));
  const id = cookie?.slice(name.length);
  if (!id || !UUID_PATTERN.test(id)) return null;
  const session = await prisma.session.findUnique({ where: { id }, select: { id: true } });
  return session?.id ?? null;
}

export async function ensureSession(prisma, request, reply, config) {
  const existing = await findSession(prisma, request, config);
  if (existing) return existing;
  const { id } = await prisma.session.create({ data: { id: randomUUID() }, select: { id: true } });
  const cookie = `${config.SESSION_COOKIE_NAME}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`;
  reply.header('Set-Cookie', config.production ? `${cookie}; Secure` : cookie);
  return id;
}
