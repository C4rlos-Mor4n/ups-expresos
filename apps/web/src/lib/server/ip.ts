/** Direcciones privadas, locales o de enlace: no identifican a un administrador. */
const PRIVATE_IP =
  /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:|::ffff:(10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\.)/i;

/**
 * IP real del administrador a partir de X-Forwarded-For: la IP pública más a la derecha
 * (las entradas de la izquierda las puede inventar el cliente). Si no hay ninguna pública, la primera.
 */
export function pickClientIp(forwardedFor: string | null | undefined): string | null {
  const chain = (forwardedFor ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (!PRIVATE_IP.test(chain[i]!)) return chain[i]!;
  }
  return chain[0] ?? null;
}
