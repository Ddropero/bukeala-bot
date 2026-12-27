import type { Env } from "./env";
import { getDoctorRecipients } from "./users";

/**
 * Bloqueo del portal al Worker (27-dic-2026).
 *
 * MEDIDO ese día: con una sesión recién enviada por la extensión (4 min de
 * edad), TODA petición del Worker a appoint.tuscitasmedicas.com devolvía 403
 * con la página genérica "403 Forbidden" del borde del portal (text/html,
 * server: cloudflare). Una sesión vencida no responde así: redirige (302) al
 * login. O sea que no es la sesión, es el portal rechazando al Worker.
 *
 * Antes ese 403 se trataba como "sesión vencida": el keepAlive la daba por
 * muerta cada 3 min, pedía renovaciones que la VM no puede resolver, la cola
 * de pacientes se reintentaba con cada captura y al Dr. se le pedía un login
 * que no arreglaba nada. Todo eso eran más peticiones contra un portal que ya
 * nos estaba rechazando.
 *
 * Ahora: se reconoce el bloqueo, se deja de insistir (cortacircuito con espera
 * creciente) y se avisa una sola vez. NO se intenta rodear el bloqueo.
 */

const BLOCK_KEY = "portal:block";
const BLOCK_TTL_SECONDS = 6 * 60 * 60;
const BASE_COOLDOWN_MS = 15 * 60_000;
const MAX_COOLDOWN_MS = 60 * 60_000;
/** Se avisa al confirmar el bloqueo en una segunda sonda, no por un 403 suelto. */
const NOTIFY_AFTER_COUNT = 2;
/**
 * El episodio no se cierra con la primera respuesta buena: se exige que el
 * portal siga contestando este tiempo (más que los 3 min del keepAlive). Si no,
 * un bloqueo parcial (una ruta responde y otra no) abría y cerraba el episodio
 * en cada sonda: el contador nunca llegaba a 2 y jamás se avisaba.
 */
const RECOVERY_CONFIRM_MS = 5 * 60_000;
/** Una sola petición hace de sonda; las demás del mismo proceso esperan. */
const PROBE_HOLD_MS = 60_000;

// Estado por isolate. Solo se toca de forma síncrona (sin await entre mirar y
// escribir), así que serializa las peticiones en paralelo de una misma corrida
// (los crons consultan 3-7 días con Promise.allSettled). KV no da exclusión
// entre procesos distintos: para eso se escribe antes de avisar.
let probeHeldUntil = 0;
const claimedNotices = new Set<string>();
function claim(kind: "block" | "end", since: number): boolean {
  const key = `${kind}:${since}`;
  if (claimedNotices.has(key)) return false;
  if (claimedNotices.size > 200) claimedNotices.clear();
  claimedNotices.add(key);
  return true;
}

/** Solo para las pruebas: olvida el estado en memoria del proceso. */
export function resetPortalBlockMemory(): void {
  probeHeldUntil = 0;
  claimedNotices.clear();
}

export type PortalBlockState = {
  /** Primer 403 de borde de este episodio. */
  since: number;
  /** Último 403 de borde visto. */
  lastAt: number;
  /** Hasta cuándo no se le pide nada al portal. */
  until: number;
  /** Sondas consecutivas que terminaron en bloqueo. */
  count: number;
  /** Cuándo se avisó al Dr. (una vez por episodio). */
  notifiedAt?: number;
  /** Primera respuesta buena tras el bloqueo; el episodio se cierra si se sostiene. */
  okAt?: number;
};

/**
 * ¿Es la página de rechazo del BORDE del portal y no una respuesta de la
 * aplicación? Solo 403 + HTML + el título genérico. Un 403 con otro cuerpo
 * (JSON de la app, por ejemplo) sigue tratándose como rechazo de la sesión.
 */
export function looksLikeEdgeBlock(status: number, contentType: string | null, body: string): boolean {
  if (status !== 403) return false;
  if (!/text\/html/i.test(contentType ?? "")) return false;
  return /<title>\s*403 Forbidden\s*<\/title>/i.test(body);
}

/** 15 → 30 → 60 min (tope). `count` es el número de sondas bloqueadas seguidas. */
export function cooldownMs(count: number): number {
  const n = Math.max(1, Math.floor(count));
  return Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS * 2 ** Math.min(n - 1, 8));
}

/** Cortacircuito abierto = todavía no toca volver a probar el portal. */
export function breakerOpen(state: PortalBlockState | null, now: number): boolean {
  return !!state && Number.isFinite(state.until) && now < state.until;
}

/**
 * Estado tras ver un 403 de borde. Si el cortacircuito ya estaba abierto (otra
 * petición concurrente lo registró) NO se alarga ni se cuenta de nuevo: varias
 * peticiones simultáneas son una sola sonda.
 */
export function nextBlockState(prev: PortalBlockState | null, now: number): PortalBlockState {
  if (prev && breakerOpen(prev, now)) return prev;
  const count = (prev?.count ?? 0) + 1;
  return {
    since: prev?.since ?? now,
    lastAt: now,
    until: now + cooldownMs(count),
    count,
    ...(prev?.notifiedAt ? { notifiedAt: prev.notifiedAt } : {}),
  };
}

function validState(value: unknown): PortalBlockState | null {
  if (!value || typeof value !== "object") return null;
  const s = value as Record<string, unknown>;
  for (const k of ["since", "lastAt", "until", "count"]) {
    if (typeof s[k] !== "number" || !Number.isFinite(s[k] as number)) return null;
  }
  return value as PortalBlockState;
}

/**
 * Con el cortacircuito ya vencido, ¿le toca a ESTA petición probar el portal?
 * true = es la sonda (o el portal ya está contestando y no hace falta sonda);
 * false = otra petición de este proceso ya salió a probar: no ir al portal.
 */
export function reserveProbe(state: PortalBlockState | null, now: number): boolean {
  if (!state || state.okAt) return true;
  if (now < probeHeldUntil) return false;
  probeHeldUntil = now + PROBE_HOLD_MS;
  return true;
}

/** Nunca lanza: si KV falla se asume "sin bloqueo" y la petición sigue normal. */
export async function readPortalBlock(env: Env): Promise<PortalBlockState | null> {
  try {
    const raw = await env.STATE.get(BLOCK_KEY);
    return raw ? validState(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

async function sendDoctors(env: Env, html: string): Promise<boolean> {
  let delivered = false;
  for (const chat of await getDoctorRecipients(env)) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chat, text: html, parse_mode: "HTML" }),
      });
      if (res.ok) delivered = true;
    } catch { /* se reintenta en la siguiente sonda */ }
  }
  return delivered;
}

/** ¿Está abierto el cortacircuito ahora mismo? Para llamadores que no ven la excepción. */
export async function portalBlockedNow(env: Env, now = Date.now()): Promise<boolean> {
  return breakerOpen(await readPortalBlock(env), now);
}

/** Texto para quien pide algo mientras el portal rechaza al bot. */
export const PORTAL_BLOCKED_REPLY =
  "⛔ El portal de Bukeala está respondiendo HTTP 403 a las consultas del bot. " +
  "Mientras dure no puedo consultar ni comprobar la sesión, y volver a iniciar sesión probablemente no lo arregla. " +
  "Dejé de insistir y vuelvo a probar cada 15–60 min.";

/**
 * Registra un 403 de borde: abre/prolonga el cortacircuito y, al confirmarse
 * en una segunda sonda, avisa UNA vez. Nunca lanza.
 *
 * Orden deliberado: primero se escribe el estado (con el aviso ya reclamado) y
 * solo después se envía. Así otra petición concurrente encuentra el
 * cortacircuito abierto y no vuelve a contar ni a avisar.
 */
export async function notePortalBlock(env: Env, now = Date.now()): Promise<PortalBlockState | null> {
  try {
    const prev = await readPortalBlock(env);
    const next = nextBlockState(prev, now);
    if (next === prev) return prev;
    const put = (state: PortalBlockState) =>
      env.STATE.put(BLOCK_KEY, JSON.stringify(state), { expirationTtl: BLOCK_TTL_SECONDS });
    const mustNotify = next.count >= NOTIFY_AFTER_COUNT && !next.notifiedAt && claim("block", next.since);
    // Si otra petición de este proceso ya reclamó el aviso de este episodio,
    // se conserva la marca: sin esto, su escritura posterior la borraría.
    if (mustNotify || (next.count >= NOTIFY_AFTER_COUNT && claimedNotices.has(`block:${next.since}`))) {
      next.notifiedAt ??= now;
    }
    await put(next);
    console.log(`[portal-block] 403 de borde #${next.count}; sin peticiones al portal hasta ${new Date(next.until).toISOString()}`);
    if (mustNotify) {
      const delivered = await sendDoctors(env,
        "⛔ <b>El portal de Bukeala está respondiendo HTTP 403 al bot</b>\n" +
        "Es el rechazo genérico del portal, no el redireccionamiento al login de una sesión vencida, " +
        "y lo he visto con sesiones recién enviadas: volver a iniciar sesión probablemente no lo arregla.\n" +
        "Mientras dure no puedo comprobar la sesión; /agenda y el agendamiento por WhatsApp no funcionan. " +
        "Dejo de insistir y vuelvo a probar cada 15–60 min; te aviso cuando vuelva.");
      if (!delivered) {
        // No llegó: se libera para reintentarlo en la próxima sonda bloqueada.
        claimedNotices.delete(`block:${next.since}`);
        delete next.notifiedAt;
        await put(next).catch(() => {});
      }
    }
    return next;
  } catch (e) {
    console.log("[portal-block] no se pudo registrar el bloqueo:", (e as Error).message);
    return null;
  }
}

/**
 * El portal le contestó al Worker algo que no es el 403 de borde. La primera
 * vez solo se anota (okAt); el episodio se cierra, y se avisa del fin si se
 * había avisado del bloqueo, cuando las respuestas buenas se sostienen
 * RECOVERY_CONFIRM_MS. Nunca lanza.
 *
 * Se decide con el estado RELEÍDO, no con la copia que la petición tomó antes
 * de salir: una respuesta buena que llega tarde no debe borrar un bloqueo que
 * otra petición registró mientras tanto (`startedAt` = cuándo salió esta).
 */
export async function notePortalUnblocked(env: Env, startedAt: number, now = Date.now()): Promise<void> {
  try {
    const current = await readPortalBlock(env);
    if (!current) return;
    if (current.lastAt > startedAt) return;
    if (!current.okAt) {
      probeHeldUntil = 0; // el portal contesta: que las demás peticiones pasen
      await env.STATE.put(BLOCK_KEY, JSON.stringify({ ...current, okAt: now }), { expirationTtl: BLOCK_TTL_SECONDS });
      console.log("[portal-block] el portal volvió a contestar; se confirma antes de cerrar el bloqueo");
      return;
    }
    if (now - current.okAt < RECOVERY_CONFIRM_MS) return;
    const first = claim("end", current.since);
    await env.STATE.delete(BLOCK_KEY);
    if (!first) return;
    const minutes = Math.max(0, Math.round((current.okAt - current.since) / 60_000));
    console.log(`[portal-block] bloqueo cerrado: el portal responde de nuevo (duró ${minutes} min)`);
    if (current.notifiedAt) {
      await sendDoctors(env,
        `✅ El portal de Bukeala volvió a aceptar al bot (estuvo rechazándolo ${minutes} min). ` +
        "Si la sesión ya venció, te pediré iniciar sesión como siempre.");
    }
  } catch (e) {
    console.log("[portal-block] no se pudo cerrar el bloqueo:", (e as Error).message);
  }
}
