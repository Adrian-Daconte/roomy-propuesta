'use strict';
// Servidor de la propuesta Roomy: estáticos con lista blanca + API de respuestas.
// Solo módulos nativos de Node, sin dependencias.
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 80;
const DATA_DIR = process.env.DATA_DIR || '/data';
const CLAVE_MIN = 12;
// Una clave corta se trata como no configurada: nunca se acepta una clave débil.
const CLAVE = (process.env.RESPUESTAS_CLAVE || '').length >= CLAVE_MIN ? process.env.RESPUESTAS_CLAVE : '';
const MAX_RESPUESTAS = Number(process.env.MAX_RESPUESTAS) || 2000;
const RATE_MAX = Number(process.env.RATE_MAX) || 30; // peticiones por minuto y por IP
const RATE_VENTANA = 60 * 1000;
const MAX_BODY = 96 * 1024;
const ROOT = __dirname;

const HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

// Lista blanca: ruta pública -> archivo y tipo
const ESTATICOS = {
  // La presentación (lo que entendimos de Roomy + decisiones) es la entrada principal.
  '/': ['decisiones/index.html', 'text/html; charset=utf-8'],
  '/decisiones/': ['decisiones/index.html', 'text/html; charset=utf-8'],
  // La propuesta larga queda como respaldo.
  '/propuesta/': ['index.html', 'text/html; charset=utf-8'],
  '/robots.txt': ['robots.txt', 'text/plain; charset=utf-8'],
};
const cache = new Map();
function leerEstatico(rel) {
  if (!cache.has(rel)) cache.set(rel, fs.readFileSync(path.join(ROOT, rel)));
  return cache.get(rel);
}

function enviar(res, status, tipo, cuerpo, extra = {}) {
  res.writeHead(status, { ...HEADERS, 'Content-Type': tipo, 'Cache-Control': 'no-store', ...extra });
  res.end(cuerpo);
}
const json = (res, status, obj) => enviar(res, status, 'application/json; charset=utf-8', JSON.stringify(obj));

// ---- límite de tasa en memoria ----
const golpes = new Map();
function limitado(ip, cubo) {
  const ahora = Date.now();
  const k = cubo + '|' + ip;
  let g = golpes.get(k);
  if (!g || ahora - g.t0 >= RATE_VENTANA) { g = { t0: ahora, n: 0 }; golpes.set(k, g); }
  g.n++;
  return g.n > RATE_MAX;
}
setInterval(() => {
  const ahora = Date.now();
  for (const [k, g] of golpes) if (ahora - g.t0 >= RATE_VENTANA) golpes.delete(k);
}, RATE_VENTANA).unref();

// Detrás del proxy de Coolify la IP real es la última entrada de X-Forwarded-For.
function ipDe(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) { const l = String(xff).split(',').map(s => s.trim()).filter(Boolean); if (l.length) return l[l.length - 1]; }
  return req.socket.remoteAddress || '?';
}

// ---- validación ----
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLAVE_DEC = /^[\w-]{1,40}$/;
const rec = (s, n) => s.slice(0, n);
const esObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function mapa(v, valor) {
  if (v === undefined || v === null) return {};
  if (!esObj(v)) throw new Error('mapa inválido');
  const ks = Object.keys(v);
  if (ks.length > 30) throw new Error('demasiadas claves');
  const o = {};
  for (const k of ks) {
    if (!CLAVE_DEC.test(k)) throw new Error('clave inválida');
    const r = valor(v[k]);
    if (r !== undefined) o[k] = r;
  }
  return o;
}
const texto = n => v => { if (typeof v !== 'string') throw new Error('se esperaba texto'); return rec(v, n); };
const seleccion = v => {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'string') return rec(v, 20);
  if (Array.isArray(v) && v.length <= 10 && v.every(x => typeof x === 'string')) return v.map(x => rec(x, 20));
  throw new Error('selección inválida');
};

function detalle(v) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 12) throw new Error('detalle inválido');
  return v.map(it => {
    if (!esObj(it)) throw new Error('detalle inválido');
    const n = Number(it.n);
    if (!Number.isFinite(n)) throw new Error('detalle inválido');
    for (const k of ['t', 'r']) if (typeof it[k] !== 'string') throw new Error('detalle inválido');
    for (const k of ['otro', 'com']) if (it[k] !== undefined && typeof it[k] !== 'string') throw new Error('detalle inválido');
    return { n: Math.trunc(n), t: rec(it.t, 200), r: rec(it.r, 1000), otro: rec(it.otro || '', 2000), com: rec(it.com || '', 2000) };
  });
}

function validar(b) {
  if (!esObj(b)) throw new Error('cuerpo inválido');
  if (typeof b.id !== 'string' || !UUID.test(b.id)) throw new Error('id inválido');
  if (b.nombre !== undefined && typeof b.nombre !== 'string') throw new Error('nombre inválido');
  if (b.resumen !== undefined && typeof b.resumen !== 'string') throw new Error('resumen inválido');
  return {
    id: b.id.toLowerCase(),
    nombre: rec(b.nombre || '', 200),
    sel: mapa(b.sel, seleccion),
    otro: mapa(b.otro, texto(2000)),
    com: mapa(b.com, texto(2000)),
    resumen: rec(b.resumen || '', 8000),
    detalle: detalle(b.detalle),
  };
}

// ---- almacenamiento: un JSON por respuesta, escritura atómica ----
const ruta = id => path.join(DATA_DIR, id + '.json');
function guardar(r, ua, ip) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(ruta(r.id))) {
    const n = fs.readdirSync(DATA_DIR).filter(f => f.endsWith('.json')).length;
    if (n >= MAX_RESPUESTAS) { const e = new Error('tope de respuestas'); e.tope = true; throw e; }
  }
  const ahora = new Date().toISOString();
  let creado = ahora;
  try { creado = JSON.parse(fs.readFileSync(ruta(r.id), 'utf8')).creado || ahora; } catch (_) {}
  const reg = { ...r, creado, actualizado: ahora, ua: rec(ua || '', 200), ip: rec(ip || '', 100) };
  const tmp = ruta(r.id) + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(reg));
  fs.renameSync(tmp, ruta(r.id));
}
async function listar() {
  let fs_;
  try { fs_ = await fsp.readdir(DATA_DIR); } catch (_) { return []; }
  const out = [];
  for (const f of fs_) {
    if (!/\.json$/.test(f) || !UUID.test(f.slice(0, -5))) continue;
    try { out.push(JSON.parse(await fsp.readFile(path.join(DATA_DIR, f), 'utf8'))); } catch (_) {}
  }
  return out.sort((a, b) => (b.actualizado || '').localeCompare(a.actualizado || ''));
}

// ---- autenticación Basic ----
function claveOk(req) {
  const h = req.headers.authorization || '';
  if (!/^Basic /i.test(h)) return false;
  let pass;
  try { const d = Buffer.from(h.slice(6), 'base64').toString('utf8'); pass = d.slice(d.indexOf(':') + 1); } catch (_) { return false; }
  // Se comparan hashes para igualar longitudes y mantener tiempo constante.
  const a = crypto.createHash('sha256').update(pass).digest();
  const b = crypto.createHash('sha256').update(CLAVE).digest();
  return crypto.timingSafeEqual(a, b);
}
function protegido(req, res) {
  if (!CLAVE) { enviar(res, 503, 'text/plain; charset=utf-8', 'Respuestas no configuradas'); return false; }
  if (limitado(ipDe(req), 'auth')) { enviar(res, 429, 'text/plain; charset=utf-8', 'Demasiados intentos'); return false; }
  if (!claveOk(req)) {
    enviar(res, 401, 'text/plain; charset=utf-8', 'Se requiere clave', { 'WWW-Authenticate': 'Basic realm="Respuestas Roomy", charset="UTF-8"' });
    return false;
  }
  return true;
}

// ---- página /respuestas ----
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fecha = iso => {
  if (!iso) return '';
  try { return new Date(iso).toLocaleString('es-CO', { timeZone: 'America/Bogota', dateStyle: 'medium', timeStyle: 'short' }) + ' (Bogotá)'; }
  catch (_) { return iso; }
};
function tarjeta(r) {
  const det = Array.isArray(r.detalle) ? r.detalle : [];
  // Se dibuja desde `detalle` (estructurado); `resumen` solo se usa en registros viejos sin detalle.
  const cuerpo = det.length
    ? det.map(f => `<div class="fila"><span class="d">${esc(f.n)}. ${esc(f.t)}</span><span class="a${f.r === 'Sin responder' ? ' no' : ''}">${esc(f.r)}${f.otro ? `<small>Otra: ${esc(f.otro)}</small>` : ''}${f.com ? `<small>Comentario: ${esc(f.com)}</small>` : ''}</span></div>`).join('')
    : `<pre>${esc(r.resumen || '(sin resumen)')}</pre>`;
  return `<article><header><h2>${esc(r.nombre || 'Sin nombre')}</h2><p>Creado: ${esc(fecha(r.creado))}<br>Actualizado: ${esc(fecha(r.actualizado))}</p></header>${cuerpo}</article>`;
}
function paginaRespuestas(l) {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>Respuestas de Roomy</title><style>
:root{--navy:#0B2942;--blue:#006EB6;--aqua:#D6E9F7;--b50:#F0F7FC;--terra:#A85434;--muted:#5b6b7a}
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--b50);color:var(--navy)}
main{max-width:860px;margin:0 auto;padding:32px 20px 64px}h1{margin:0 0 4px;font-size:28px}.sub{color:var(--muted);margin:0 0 24px}
article{background:#fff;border:1px solid var(--aqua);border-radius:12px;padding:20px;margin-bottom:18px}
header{border-bottom:2px solid var(--aqua);margin-bottom:10px;padding-bottom:10px}h2{margin:0;font-size:20px;color:var(--blue)}header p{margin:4px 0 0;font-size:13px;color:var(--muted)}
.fila{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,2fr);gap:12px;padding:8px 0;border-bottom:1px solid var(--aqua)}.fila:last-child{border:0}
.d{font-weight:600}.a.no{color:var(--terra)}small{display:block;color:var(--muted);margin-top:2px}.a,small{white-space:pre-wrap;overflow-wrap:anywhere}pre{white-space:pre-wrap;font:inherit}
@media(max-width:600px){.fila{grid-template-columns:1fr;gap:2px}}
</style></head><body><main><h1>Respuestas de Roomy</h1><p class="sub">${l.length} ${l.length === 1 ? 'respuesta' : 'respuestas'}, la más reciente primero</p>${l.map(tarjeta).join('') || '<p>Aún no hay respuestas.</p>'}</main></body></html>`;
}

// ---- servidor ----
function recibirCuerpo(req, res, cb) {
  let n = 0; const trozos = []; let cortado = false;
  req.on('data', c => {
    if (cortado) return;
    n += c.length;
    if (n > MAX_BODY) { cortado = true; json(res, 413, { ok: false, error: 'demasiado grande' }); req.resume(); return; }
    trozos.push(c);
  });
  req.on('end', () => {
    if (cortado) return;
    try { cb(Buffer.concat(trozos).toString('utf8')); }
    catch (e) { console.error('error en handler', e && e.message); try { if (!res.headersSent) json(res, 500, { ok: false }); } catch (_) {} }
  });
  req.on('error', () => {});
}

async function manejar(req, res) {
  let p;
  try { p = new URL(req.url, 'http://x').pathname; } catch (_) { return enviar(res, 400, 'text/plain; charset=utf-8', 'Petición inválida'); }

  if (p === '/salud') return enviar(res, 200, 'text/plain; charset=utf-8', 'ok');

  if (p === '/api/respuestas') {
    if (req.method !== 'POST') return json(res, 405, { ok: false });
    const ip = ipDe(req);
    if (limitado(ip, 'post')) return json(res, 429, { ok: false, error: 'demasiadas peticiones' });
    return recibirCuerpo(req, res, txt => {
      let r;
      try { r = validar(JSON.parse(txt)); } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      try { guardar(r, req.headers['user-agent'], ip); } catch (e) {
        if (e.tope) return json(res, 507, { ok: false, error: 'tope de respuestas alcanzado' });
        console.error('error guardando', e.message); return json(res, 500, { ok: false });
      }
      json(res, 200, { ok: true });
    });
  }
  if (p.startsWith('/api/') || p === '/api' || p.startsWith('/respuestas')) {
    if (p !== '/respuestas' && p !== '/respuestas.json') return enviar(res, 404, 'text/plain; charset=utf-8', 'No encontrado');
    if (req.method !== 'GET' && req.method !== 'HEAD') return enviar(res, 405, 'text/plain; charset=utf-8', 'Método no permitido');
    if (!protegido(req, res)) return;
    const l = await listar();
    return p === '/respuestas.json' ? json(res, 200, l) : enviar(res, 200, 'text/html; charset=utf-8', paginaRespuestas(l));
  }

  const clave = p === '/decisiones' ? '/decisiones/' : p === '/propuesta' ? '/propuesta/' : p;
  const e = ESTATICOS[Object.prototype.hasOwnProperty.call(ESTATICOS, clave) ? clave : '/'];
  res.writeHead(200, { ...HEADERS, 'Content-Type': e[1], 'Cache-Control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : leerEstatico(e[0]));
}

const server = http.createServer((req, res) => {
  Promise.resolve().then(() => manejar(req, res)).catch(e => {
    console.error('error en handler', e && e.message);
    try { if (!res.headersSent) enviar(res, 500, 'text/plain; charset=utf-8', 'Error interno'); else res.end(); } catch (_) {}
  });
});
server.on('clientError', (_e, sock) => { try { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (_) {} });

if (require.main === module) {
  server.listen(PORT, () => console.log(`Roomy escuchando en ${PORT}`));
  const cerrar = () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGTERM', cerrar);
  process.on('SIGINT', cerrar);
}
module.exports = server;
