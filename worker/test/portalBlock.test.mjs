import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

// Un solo bundle para que los instanceof (PortalBlockedError / SessionExpiredError)
// se resuelvan contra las mismas clases que usa el código probado.
const bundle = buildSync({
  stdin: {
    contents: [
      'export * from "./portalBlock.ts";',
      'export { Bukeala, PortalBlockedError, SessionExpiredError } from "./bukeala.ts";',
      'export { checkSessionUsable, keepAliveAction, sessionCheckResponse } from "./sessionStatus.ts";',
      'export { saveSession } from "./kv.ts";',
      'export { requestRecovery, getRecoveryStatus } from "./sessionRecovery.ts";',
    ].join("\n"),
    resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    loader: "ts",
  },
  bundle: true, write: false, platform: "node", format: "esm", target: "es2022",
}).outputFiles[0].text;
const m = await import(`data:text/javascript;base64,${Buffer.from(bundle).toString("base64")}`);
const {
  looksLikeEdgeBlock, cooldownMs, breakerOpen, nextBlockState, readPortalBlock, notePortalBlock, notePortalUnblocked,
  reserveProbe, resetPortalBlockMemory, portalBlockedNow, requestRecovery, getRecoveryStatus,
  Bukeala, PortalBlockedError, SessionExpiredError, checkSessionUsable, keepAliveAction, sessionCheckResponse, saveSession,
} = m;

const MIN = 60_000;
test.beforeEach(() => resetPortalBlockMemory());
/** Vence la espera del cortacircuito (y la reserva de sonda en memoria). */
async function expire(env, patch = {}) {
  resetPortalBlockMemory();
  const s = await readPortalBlock(env);
  await env.STATE.put("portal:block", JSON.stringify({ ...s, until: Date.now() - 1, ...patch }));
}
// Cuerpo real medido el 27-dic-2026 (recortado).
const EDGE_403 = "<html>\r\n<head><title>403 Forbidden</title></head>\r\n<body>\r\n<center><h1>403 Forbidden</h1></center>\r\n</body>\r\n</html>\r\n<!-- a padding to disable MSIE and Chrome friendly error page -->";

function fakeKv() {
  const store = new Map();
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
  };
}

/** Env mínimo: sesión cifrada real en KV y un proxy DO que devuelve lo que diga `portal`. */
async function fakeEnv(portal) {
  const calls = [];
  const env = {
    STATE: fakeKv(), SESSIONS: fakeKv(),
    ENCRYPTION_KEY: "ab".repeat(32),
    BUKEALA_BASE: "https://appoint.tuscitasmedicas.com/keraltyadscritos",
    BRANCH_ID: "456", ALLOWED_CHAT_ID: "111", TELEGRAM_BOT_TOKEN: "TEST",
    BUKEALA_PROXY: {
      idFromName: () => "id",
      get: () => ({ fetch: async (req) => { calls.push(new URL(req.url).pathname); return portal(req); } }),
    },
  };
  await saveSession(env, {
    capturedAt: new Date().toISOString(),
    cookies: [{ name: "JSESSIONID", value: "x", domain: "appoint.tuscitasmedicas.com", path: "/keraltyadscritos" }],
  });
  return { env, calls };
}

/** Captura los avisos de Telegram sin salir a la red. */
function mockTelegram(t) {
  const sent = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://api.telegram.org/")) {
      sent.push(JSON.parse(init.body).text);
      return new Response("{}", { status: 200 });
    }
    throw new Error(`fetch inesperado: ${url}`);
  };
  t.after(() => { globalThis.fetch = original; });
  return sent;
}

const edge403 = () => new Response(EDGE_403, { status: 403, headers: { "content-type": "text/html", server: "cloudflare" } });
const ok200 = () => new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } });

test("looksLikeEdgeBlock: solo el 403 HTML genérico del borde", () => {
  assert.equal(looksLikeEdgeBlock(403, "text/html", EDGE_403), true);
  assert.equal(looksLikeEdgeBlock(403, "text/html; charset=UTF-8", "<HTML><TITLE> 403 Forbidden </TITLE>"), true);
  // Un 403 de la aplicación (JSON u otro HTML) sigue siendo rechazo de sesión.
  assert.equal(looksLikeEdgeBlock(403, "application/json", '{"error":"forbidden"}'), false);
  assert.equal(looksLikeEdgeBlock(403, "text/html", "<html><title>Acceso denegado</title></html>"), false);
  assert.equal(looksLikeEdgeBlock(403, null, EDGE_403), false);
  // Otros estados nunca.
  assert.equal(looksLikeEdgeBlock(401, "text/html", EDGE_403), false);
  assert.equal(looksLikeEdgeBlock(302, "text/html", EDGE_403), false);
  assert.equal(looksLikeEdgeBlock(200, "text/html", EDGE_403), false);
});

test("cooldownMs: 15 → 30 → 60 min con tope", () => {
  assert.deepEqual([1, 2, 3, 4, 50].map(cooldownMs), [15 * MIN, 30 * MIN, 60 * MIN, 60 * MIN, 60 * MIN]);
  assert.equal(cooldownMs(0), 15 * MIN);
  assert.equal(cooldownMs(-3), 15 * MIN);
});

test("nextBlockState: una sonda por ventana; conserva since y el aviso", () => {
  const t0 = 1_000_000_000_000;
  const a = nextBlockState(null, t0);
  assert.deepEqual(a, { since: t0, lastAt: t0, until: t0 + 15 * MIN, count: 1 });
  assert.equal(breakerOpen(a, t0 + 14 * MIN), true);
  assert.equal(breakerOpen(a, t0 + 15 * MIN), false);
  assert.equal(breakerOpen(null, t0), false);
  // 403 concurrente con el cortacircuito abierto: no cuenta ni alarga.
  assert.equal(nextBlockState(a, t0 + 5 * MIN), a);
  // Segunda sonda bloqueada, ya vencida la espera.
  const b = nextBlockState({ ...a, notifiedAt: 7 }, t0 + 16 * MIN);
  assert.deepEqual(b, { since: t0, lastAt: t0 + 16 * MIN, until: t0 + 46 * MIN, count: 2, notifiedAt: 7 });
});

test("readPortalBlock: basura o KV roto => sin bloqueo", async () => {
  const kv = fakeKv();
  const env = { STATE: kv };
  assert.equal(await readPortalBlock(env), null);
  kv.store.set("portal:block", "no-json");
  assert.equal(await readPortalBlock(env), null);
  kv.store.set("portal:block", JSON.stringify({ since: 1, lastAt: 1, until: "x", count: 1 }));
  assert.equal(await readPortalBlock(env), null);
  assert.equal(await readPortalBlock({ STATE: { get: async () => { throw new Error("kv"); } } }), null);
});

test("Bukeala: 403 de borde => PortalBlockedError, abre el cortacircuito y deja de llamar al portal", async (t) => {
  const sent = mockTelegram(t);
  const { env, calls } = await fakeEnv(edge403);
  const b = new Bukeala(env);
  await assert.rejects(() => b.findCustomerPage(), (e) => e instanceof PortalBlockedError && e instanceof SessionExpiredError);
  assert.equal(calls.length, 1);
  const state = await readPortalBlock(env);
  assert.equal(state.count, 1);
  // Con el cortacircuito abierto las siguientes fallan sin tocar el portal.
  await assert.rejects(() => b.findCustomerPage(), PortalBlockedError);
  await assert.rejects(() => b.loadComponents(), PortalBlockedError);
  assert.equal(calls.length, 1, "no hubo más peticiones al portal");
  assert.equal(sent.length, 0, "un 403 suelto no avisa");
  // La sesión NO se borra.
  assert.ok(env.SESSIONS.store.has("session:active"));
});

test("Bukeala: el aviso sale una sola vez, al confirmarse en la segunda sonda", async (t) => {
  const sent = mockTelegram(t);
  const { env, calls } = await fakeEnv(edge403);
  const b = new Bukeala(env);
  await assert.rejects(() => b.findCustomerPage(), PortalBlockedError);
  await expire(env);
  await assert.rejects(() => b.findCustomerPage(), PortalBlockedError); // sonda 2 => aviso
  assert.equal(sent.length, 1);
  assert.match(sent[0], /HTTP 403 al bot/);
  await expire(env);
  await assert.rejects(() => b.findCustomerPage(), PortalBlockedError); // sonda 3 => sin repetir
  assert.equal(sent.length, 1);
  assert.equal(calls.length, 3);
  const s = await readPortalBlock(env);
  assert.equal(s.count, 3);
  assert.ok(s.until - s.lastAt === 60 * MIN);
});

test("Bukeala: el bloqueo se cierra solo si el portal sigue contestando 5 min; avisa del fin una vez", async (t) => {
  const sent = mockTelegram(t);
  let reply = edge403;
  const { env } = await fakeEnv(() => reply());
  const b = new Bukeala(env);
  await assert.rejects(() => b.findCustomerPage(), PortalBlockedError);
  await expire(env, { notifiedAt: Date.now() - 30 * MIN });
  reply = ok200;
  assert.equal((await b.findCustomerPage()).status, 200);
  // Primera respuesta buena: solo se anota, el episodio sigue abierto.
  let s = await readPortalBlock(env);
  assert.ok(s && s.okAt, "queda okAt");
  assert.equal(sent.length, 0);
  assert.equal((await b.findCustomerPage()).status, 200);
  assert.ok(await readPortalBlock(env), "antes de 5 min no se cierra");
  // Pasados 5 min con respuestas buenas: se cierra y se avisa.
  s = await readPortalBlock(env);
  await env.STATE.put("portal:block", JSON.stringify({ ...s, okAt: Date.now() - 6 * MIN }));
  await Promise.all([b.findCustomerPage(), b.findCustomerPage(), b.findCustomerPage()]);
  assert.equal(await readPortalBlock(env), null);
  assert.equal(sent.length, 1, "un solo aviso de fin aunque lleguen 3 respuestas juntas");
  assert.match(sent[0], /volvió a aceptar/);
});

test("Bukeala: bloqueo parcial (una ruta responde, otra no) conserva el episodio y llega a avisar", async (t) => {
  const sent = mockTelegram(t);
  // /findCustomer responde, /findAvailability/loadComponents sigue con 403.
  const { env } = await fakeEnv((req) => new URL(req.url).pathname.endsWith("/findCustomer") ? ok200() : edge403());
  const b = new Bukeala(env);
  await assert.rejects(() => b.loadComponents(), PortalBlockedError); // count 1
  await expire(env);
  assert.equal((await b.findCustomerPage()).status, 200);             // okAt, no cierra
  await assert.rejects(() => b.loadComponents(), PortalBlockedError); // count 2 => aviso
  const s = await readPortalBlock(env);
  assert.equal(s.count, 2);
  assert.equal(s.okAt, undefined);
  assert.equal(sent.length, 1);
});

test("Bukeala: tras un bloqueo, un 302 al login es sesión vencida normal y empieza a cerrar el bloqueo", async (t) => {
  mockTelegram(t);
  let reply = edge403;
  const { env } = await fakeEnv(() => reply());
  const b = new Bukeala(env);
  await assert.rejects(() => b.findCustomerPage(), PortalBlockedError);
  await expire(env);
  reply = () => new Response(null, { status: 302, headers: { location: "https://app01.colsanitas.com/cas/login?service=x" } });
  await assert.rejects(() => b.findCustomerPage(), (e) => e instanceof SessionExpiredError && !(e instanceof PortalBlockedError));
  assert.ok((await readPortalBlock(env)).okAt);
});

test("Bukeala: con la espera vencida, varias peticiones en paralelo son UNA sonda y UN aviso", async (t) => {
  const sent = mockTelegram(t);
  const { env, calls } = await fakeEnv(edge403);
  const b = new Bukeala(env);
  await assert.rejects(() => b.findCustomerPage(), PortalBlockedError);
  await expire(env);
  const results = await Promise.allSettled([b.findCustomerPage(), b.loadComponents(), b.findCustomerPage(), b.loadComponents()]);
  assert.ok(results.every((r) => r.status === "rejected" && r.reason instanceof PortalBlockedError));
  assert.equal(calls.length, 2, "1 del primer 403 + 1 sola sonda");
  assert.equal(sent.length, 1);
  assert.equal((await readPortalBlock(env)).count, 2);
});

test("notePortalBlock: dos procesos que confirman a la vez no duplican el aviso; si no se entrega, se reintenta", async (t) => {
  const sent = mockTelegram(t);
  const env = { STATE: fakeKv(), ALLOWED_CHAT_ID: "111", TELEGRAM_BOT_TOKEN: "TEST" };
  const t0 = Date.now() - 20 * MIN;
  await env.STATE.put("portal:block", JSON.stringify({ since: t0, lastAt: t0, until: t0 + 15 * MIN, count: 1 }));
  await Promise.all([notePortalBlock(env), notePortalBlock(env), notePortalBlock(env)]);
  assert.equal(sent.length, 1);
  assert.ok((await readPortalBlock(env)).notifiedAt);
  // Entrega fallida: no queda marcado como avisado.
  resetPortalBlockMemory();
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response("{}", { status: 500 });
  await env.STATE.put("portal:block", JSON.stringify({ since: t0, lastAt: t0, until: t0 + 15 * MIN, count: 1 }));
  await notePortalBlock(env);
  globalThis.fetch = original;
  const s = await readPortalBlock(env);
  assert.equal(s.count, 2);
  assert.equal(s.notifiedAt, undefined);
});

test("notePortalUnblocked: una respuesta buena que llega tarde no borra un bloqueo registrado después", async (t) => {
  mockTelegram(t);
  const env = { STATE: fakeKv(), ALLOWED_CHAT_ID: "111", TELEGRAM_BOT_TOKEN: "TEST" };
  const now = Date.now();
  const state = { since: now - 40 * MIN, lastAt: now - 1000, until: now + 29 * MIN, count: 2, notifiedAt: now - 1000 };
  await env.STATE.put("portal:block", JSON.stringify(state));
  await notePortalUnblocked(env, now - 5000); // la petición salió ANTES del último 403
  assert.deepEqual(await readPortalBlock(env), state);
  // Sin bloqueo registrado no hace nada.
  await env.STATE.delete("portal:block");
  await notePortalUnblocked(env, now);
  assert.equal(await readPortalBlock(env), null);
});

test("reserveProbe: una sonda por proceso; sin bloqueo o ya recuperándose, pasa", () => {
  const now = Date.now();
  const st = { since: now - 20 * MIN, lastAt: now - 20 * MIN, until: now - 1, count: 1 };
  assert.equal(reserveProbe(null, now), true);
  assert.equal(reserveProbe({ ...st, okAt: now - 1000 }, now), true);
  assert.equal(reserveProbe(st, now), true);
  assert.equal(reserveProbe(st, now + 1000), false);
  assert.equal(reserveProbe(st, now + 61_000), true);
});

test("requestRecovery: con el portal bloqueando no se abre recuperación automática; una orden manual sí", async () => {
  const env = { STATE: fakeKv(), ALLOWED_CHAT_ID: "111", TELEGRAM_BOT_TOKEN: "TEST" };
  const now = Date.now();
  await env.STATE.put("portal:block", JSON.stringify({ since: now, lastAt: now, until: now + 15 * MIN, count: 1 }));
  assert.equal(await portalBlockedNow(env), true);
  const auto = await requestRecovery(env, "auto-keepalive-24-7");
  assert.equal(auto.esperaHasta, now + 15 * MIN);
  assert.equal((await getRecoveryStatus(env)).pending, false);
  await requestRecovery(env, "123456");
  assert.equal((await getRecoveryStatus(env)).pending, true);
});

test("Bukeala: un 403 que no es del borde sigue siendo sesión vencida y no abre el cortacircuito", async (t) => {
  mockTelegram(t);
  const { env, calls } = await fakeEnv(() => new Response('{"error":"forbidden"}', { status: 403, headers: { "content-type": "application/json" } }));
  const b = new Bukeala(env);
  await assert.rejects(() => b.findCustomerPage(), (e) => e instanceof SessionExpiredError && !(e instanceof PortalBlockedError));
  await assert.rejects(() => b.findCustomerPage(), SessionExpiredError);
  assert.equal(calls.length, 2);
  assert.equal(await readPortalBlock(env), null);
});

test("Bukeala: un 5xx tras el bloqueo no lo cierra", async (t) => {
  mockTelegram(t);
  let reply = edge403;
  const { env } = await fakeEnv(() => reply());
  const b = new Bukeala(env);
  await assert.rejects(() => b.findCustomerPage(), PortalBlockedError);
  await expire(env);
  reply = () => new Response("bad gateway", { status: 502 });
  const res = await b.findCustomerPage();
  assert.equal(res.status, 502);
  assert.equal((await readPortalBlock(env)).okAt, undefined);
});

test("regla de sesión: bloqueado => sin veredicto, keepAlive 'blocked', la VM recibe 503", async () => {
  const blocked = async () => { throw new PortalBlockedError(); };
  const agenda = async () => new Response("{}", { status: 200 });
  const check = await checkSessionUsable(blocked, agenda);
  assert.equal(check.alive, false);
  assert.equal(check.blocked, true);
  assert.equal(check.inconclusive, true);
  assert.match(check.note, /rechazando al bot/);
  assert.equal(keepAliveAction(check), "blocked");
  // Una sesión vencida de verdad sigue siendo "expired".
  assert.equal(keepAliveAction(await checkSessionUsable(async () => { throw new SessionExpiredError(); }, agenda)), "expired");
  const r = await sessionCheckResponse("tok", "tok", blocked, agenda);
  assert.equal(r.status, 503);
  assert.deepEqual(r.body, { alive: false, inconclusive: true, blocked: true, note: check.note });
  // Bloqueo en la segunda llamada (agenda) también.
  const empty = async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  assert.equal(keepAliveAction(await checkSessionUsable(empty, blocked)), "blocked");
});

test("notePortalBlock / notePortalUnblocked nunca lanzan aunque KV falle", async () => {
  const env = { STATE: { get: async () => { throw new Error("kv"); }, put: async () => { throw new Error("kv"); }, delete: async () => { throw new Error("kv"); } } };
  assert.equal(await notePortalBlock(env), null);
  await notePortalUnblocked(env, Date.now());
});
