'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');

const ROOT = path.join(__dirname, '..');
const CLAVE = 'clave-de-prueba';
const procs = [];
const dirs = [];

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
    s.on('error', rej);
  });
}

async function start(env = {}) {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roomy-test-'));
  dirs.push(dir);
  const e = { ...process.env, PORT: String(port), DATA_DIR: dir, ...env };
  if (env.RESPUESTAS_CLAVE === undefined) delete e.RESPUESTAS_CLAVE;
  const p = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env: e, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(p);
  await new Promise((res, rej) => {
    let fin = false;
    const t = setTimeout(() => { fin = true; rej(new Error('servidor no arrancó')); }, 5000);
    p.once('exit', c => { fin = true; clearTimeout(t); rej(new Error('servidor salió ' + c)); });
    (async function poll() {
      if (fin) return;
      try { const r = await fetch(`http://127.0.0.1:${port}/salud`); if (r.status === 200) { clearTimeout(t); return res(); } } catch (_) {}
      setTimeout(poll, 50);
    })();
  });
  return { base: `http://127.0.0.1:${port}`, dir };
}

after(() => { procs.forEach(p => p.kill()); dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true })); });

const auth = (u = 'dako', c = CLAVE) => ({ Authorization: 'Basic ' + Buffer.from(`${u}:${c}`).toString('base64') });
const post = (base, body, raw) => fetch(base + '/api/respuestas', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw ?? JSON.stringify(body),
});
// Petición con request-target crudo (fetch lo normaliza).
function cruda(base, pathCrudo, headers = {}) {
  const u = new URL(base);
  return new Promise((res, rej) => {
    const r = http.request({ host: u.hostname, port: u.port, path: pathCrudo, method: 'GET', headers, agent: false }, resp => {
      const t = []; resp.on('data', c => t.push(c));
      resp.on('end', () => res({ status: resp.statusCode, body: Buffer.concat(t).toString('utf8'), headers: resp.headers }));
    });
    r.on('error', rej); r.end();
  });
}
const valida = (o = {}) => ({
  id: crypto.randomUUID(), nombre: 'Ana', sel: { d1: 'A', d2: ['B', 'C'] }, otro: { d3: 'algo' }, com: { d1: 'ok' },
  resumen: 'Decisiones de Roomy\n1. Algo: A) Opción', ...o,
});

let S;
before(async () => { S = await start({ RESPUESTAS_CLAVE: CLAVE }); });

test('estáticos: / y /decisiones/ sirven la presentación, /propuesta/ la propuesta larga, y robots', async () => {
  const r = await fetch(S.base + '/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  const pres = fs.readFileSync(path.join(ROOT, 'decisiones/index.html'), 'utf8');
  assert.equal(await r.text(), pres);

  for (const p of ['/propuesta/', '/propuesta']) {
    const pr = await fetch(S.base + p);
    assert.equal(pr.status, 200, p);
    assert.equal(await pr.text(), fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'), p);
  }

  const d = await fetch(S.base + '/decisiones/');
  assert.equal(d.status, 200);
  assert.equal(await d.text(), fs.readFileSync(path.join(ROOT, 'decisiones/index.html'), 'utf8'));
  assert.equal((await fetch(S.base + '/decisiones')).status, 200);

  const rb = await fetch(S.base + '/robots.txt');
  assert.equal(rb.status, 200);
  assert.match(rb.headers.get('content-type'), /text\/plain/);
});

test('lista blanca: plantilla, server.js, Dockerfile y traversal caen a la presentación', async () => {
  const idx = fs.readFileSync(path.join(ROOT, 'decisiones/index.html'), 'utf8');
  for (const p of ['/decisiones/plantilla.html', '/server.js', '/Dockerfile', '/package.json', '/test/server.test.js',
    '/%2e%2e/server.js', '/decisiones/../server.js', '/.git/config']) {
    const r = await fetch(S.base + p);
    const t = await r.text();
    assert.equal(r.status, 200, p);
    assert.equal(t, idx, p);
    assert.ok(!t.includes('createServer'), p);
  }
});

test('salud responde 200', async () => {
  const r = await fetch(S.base + '/salud');
  assert.equal(r.status, 200);
});

test('POST guarda y hace upsert por id conservando creado', async () => {
  const b = valida();
  const r1 = await post(S.base, b);
  assert.equal(r1.status, 200);
  assert.equal((await r1.json()).ok, true);
  await new Promise(r => setTimeout(r, 15));
  const r2 = await post(S.base, { ...b, nombre: 'Ana B', sel: { d1: 'B' } });
  assert.equal(r2.status, 200);
  const lista = await (await fetch(S.base + '/respuestas.json', { headers: auth() })).json();
  const mias = lista.filter(x => x.id === b.id);
  assert.equal(mias.length, 1);
  assert.equal(mias[0].nombre, 'Ana B');
  assert.deepEqual(mias[0].sel, { d1: 'B' });
  assert.ok(mias[0].creado && mias[0].actualizado);
  assert.ok(mias[0].actualizado > mias[0].creado);
  assert.ok(fs.existsSync(path.join(S.dir, b.id + '.json')));
});

test('validación: body grande, id inválido, tipos, JSON roto', async () => {
  const grande = await post(S.base, null, JSON.stringify(valida({ resumen: 'x'.repeat(120 * 1024) })));
  assert.equal(grande.status, 413);
  assert.equal((await post(S.base, valida({ id: '../../etc/passwd' }))).status, 400);
  assert.equal((await post(S.base, valida({ id: 'abc' }))).status, 400);
  assert.equal((await post(S.base, valida({ sel: 'A' }))).status, 400);
  assert.equal((await post(S.base, valida({ nombre: 5 }))).status, 400);
  assert.equal((await post(S.base, valida({ sel: { d1: { x: 1 } } }))).status, 400);
  assert.equal((await post(S.base, null, '{no es json')).status, 400);
  assert.equal((await post(S.base, null, '[]')).status, 400);
  assert.deepEqual(fs.readdirSync(S.dir).filter(f => f.includes('passwd')), []);
});

test('strings largos se recortan', async () => {
  const b = valida({ nombre: 'n'.repeat(1000), com: { d1: 'c'.repeat(5000) } });
  assert.equal((await post(S.base, b)).status, 200);
  const l = await (await fetch(S.base + '/respuestas.json', { headers: auth() })).json();
  const x = l.find(y => y.id === b.id);
  assert.ok(x.nombre.length <= 200);
  assert.ok(x.com.d1.length <= 2000);
});

test('/respuestas sin clave -> 401, clave mala -> 401, con clave -> 200', async () => {
  const sin = await fetch(S.base + '/respuestas');
  assert.equal(sin.status, 401);
  assert.match(sin.headers.get('www-authenticate'), /^Basic/);
  assert.equal((await fetch(S.base + '/respuestas', { headers: auth('dako', 'mala') })).status, 401);
  assert.equal((await fetch(S.base + '/respuestas.json')).status, 401);
  const ok = await fetch(S.base + '/respuestas', { headers: auth('cualquiera') });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-type'), /text\/html/);
  assert.equal(ok.headers.get('x-robots-tag'), 'noindex, nofollow');
});

test('/respuestas escapa HTML', async () => {
  const b = valida({
    nombre: '<script>alert(1)</script>', com: { d1: '<img src=x onerror=alert(2)>' },
    resumen: '1. Algo: <b>negrita</b> & "comillas"',
  });
  assert.equal((await post(S.base, b)).status, 200);
  const html = await (await fetch(S.base + '/respuestas', { headers: auth() })).text();
  assert.ok(!html.includes('<script>alert(1)'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('<b>negrita'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;b&gt;negrita&lt;/b&gt;'));
});

test('sin RESPUESTAS_CLAVE -> 503 aunque se mande credencial', async () => {
  const s = await start({});
  assert.equal((await fetch(s.base + '/respuestas')).status, 503);
  assert.equal((await fetch(s.base + '/respuestas', { headers: auth('dako', '') })).status, 503);
  assert.equal((await fetch(s.base + '/respuestas.json', { headers: auth() })).status, 503);
  assert.equal((await post(s.base, valida())).status, 200);
});

test('rate limit por IP en POST', async () => {
  const s = await start({ RESPUESTAS_CLAVE: CLAVE });
  const codes = [];
  for (let i = 0; i < 32; i++) codes.push((await post(s.base, valida())).status);
  assert.equal(codes.filter(c => c === 200).length, 30);
  assert.deepEqual(codes.slice(30), [429, 429]);
});

const DETALLE = [
  { n: 1, t: 'Zona del piloto', r: 'A) Chicó', otro: '', com: 'primer párrafo\n\nsegundo párrafo' },
  { n: 2, t: 'Público', r: 'Sin responder', otro: '<b>otra</b>', com: '3. falsa: x' },
  { n: 3, t: 'Cobro', r: 'B) Algo', otro: '', com: '<img src=x onerror=alert(3)>' },
];

test('B1: request-target raro no tumba el proceso', async () => {
  const s = await start({ RESPUESTAS_CLAVE: CLAVE });
  for (const p of ['//', '/\\', '//[', 'http://[', '///', '/%', '/%zz']) {
    const r = await cruda(s.base, p).catch(e => ({ status: 'err ' + e.code }));
    assert.ok([200, 400, 404].includes(r.status), `${p} -> ${r.status}`);
    assert.equal((await fetch(s.base + '/salud')).status, 200, 'vivo tras ' + p);
  }
  assert.equal((await cruda(s.base, '//')).status, 400);
  assert.equal((await cruda(s.base, 'http://[')).status, 400);
});

test('I1: /respuestas dibuja desde detalle, completo y escapado', async () => {
  const s = await start({ RESPUESTAS_CLAVE: CLAVE });
  const b = valida({ nombre: 'Zoe', resumen: 'basura del resumen 9. fila falsa: y', detalle: DETALLE });
  assert.equal((await post(s.base, b)).status, 200);
  const html = await (await fetch(s.base + '/respuestas', { headers: auth() })).text();
  assert.equal((html.match(/class="fila"/g) || []).length, 3);
  assert.ok(html.includes('primer párrafo\n\nsegundo párrafo'));
  assert.ok(html.includes('3. falsa: x'));
  assert.ok(!html.includes('fila falsa'));
  assert.ok(html.includes('&lt;b&gt;otra&lt;/b&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(3)&gt;'));
  assert.ok(!html.includes('<img src=x') && !html.includes('<b>otra'));
  assert.match(html, /white-space:\s*pre-wrap/);
  const j = await (await fetch(s.base + '/respuestas.json', { headers: auth() })).json();
  assert.equal(j[0].detalle.length, 3);
});

test('I1: detalle se valida (máx 12 items, tipos, recorte)', async () => {
  const s = await start({ RESPUESTAS_CLAVE: CLAVE });
  const item = i => ({ n: i, t: 't', r: 'r', otro: '', com: '' });
  assert.equal((await post(s.base, valida({ detalle: Array.from({ length: 13 }, (_, i) => item(i)) }))).status, 400);
  assert.equal((await post(s.base, valida({ detalle: 'x' }))).status, 400);
  assert.equal((await post(s.base, valida({ detalle: [{ n: 1, t: 5 }] }))).status, 400);
  const largo = valida({ detalle: [{ n: 1, t: 't'.repeat(900), r: 'r'.repeat(5000), otro: '', com: 'c'.repeat(5000) }] });
  assert.equal((await post(s.base, largo)).status, 200);
  const j = await (await fetch(s.base + '/respuestas.json', { headers: auth() })).json();
  assert.ok(j[0].detalle[0].t.length <= 200 && j[0].detalle[0].r.length <= 1000 && j[0].detalle[0].com.length <= 2000);
});

test('I3: tope de respuestas; upsert de existentes sigue; guarda IP', async () => {
  const s = await start({ RESPUESTAS_CLAVE: CLAVE, MAX_RESPUESTAS: '3' });
  const bs = [valida(), valida(), valida()];
  for (const b of bs) assert.equal((await post(s.base, b)).status, 200);
  const r = await post(s.base, valida());
  assert.equal(r.status, 507);
  assert.equal((await post(s.base, { ...bs[0], nombre: 'cambio' })).status, 200);
  const j = await (await fetch(s.base + '/respuestas.json', { headers: auth() })).json();
  assert.equal(j.length, 3);
  assert.ok(j.every(x => typeof x.ip === 'string' && x.ip));
});

test('I4: el límite cuenta la ÚLTIMA entrada de X-Forwarded-For', async () => {
  const s = await start({ RESPUESTAS_CLAVE: CLAVE });
  const envia = (xff) => fetch(s.base + '/api/respuestas', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': xff }, body: JSON.stringify(valida()),
  }).then(r => r.status);
  const codes = [];
  for (let i = 0; i < 31; i++) codes.push(await envia(`falsa-${i}, real-1`));
  assert.equal(codes.filter(c => c === 200).length, 30);
  assert.equal(codes[30], 429);
  assert.equal(await envia('falsa-0, real-2'), 200);
  const j = await (await fetch(s.base + '/respuestas.json', { headers: auth() })).json();
  assert.ok(j.some(x => x.ip === 'real-2'));
});

test('I4: path traversal con request-target crudo cae a la presentación', async () => {
  const idx = fs.readFileSync(path.join(ROOT, 'decisiones/index.html'), 'utf8');
  for (const p of ['/%2e%2e/server.js', '/decisiones/../server.js', '/plantilla.html', '/decisiones/plantilla.html', '/..%2fserver.js', '/decisiones/..%2f..%2fserver.js']) {
    const r = await cruda(S.base, p);
    assert.equal(r.status, 200, p);
    assert.equal(r.body, idx, p);
  }
});

test('I4: más de 30 claves en sel -> 400', async () => {
  const sel = {}; for (let i = 0; i < 31; i++) sel['k' + i] = 'A';
  assert.equal((await post(S.base, valida({ sel }))).status, 400);
  const ok = {}; for (let i = 0; i < 30; i++) ok['k' + i] = 'A';
  assert.equal((await post(S.base, valida({ sel: ok }))).status, 200);
});

test('clave menor de 12 caracteres se trata como no configurada (503)', async () => {
  const s = await start({ RESPUESTAS_CLAVE: 'corta' });
  assert.equal((await fetch(s.base + '/respuestas', { headers: auth('dako', 'corta') })).status, 503);
});

test('rutas /respuestas/ y /api/* desconocidas -> 404', async () => {
  assert.equal((await fetch(S.base + '/respuestas/', { headers: auth() })).status, 404);
  assert.equal((await fetch(S.base + '/api/otra')).status, 404);
  assert.equal((await fetch(S.base + '/api/')).status, 404);
  assert.equal((await fetch(S.base + '/api/respuestas')).status, 405);
});

test('SIGTERM cierra en menos de 2 s aunque haya una conexión abierta', async () => {
  const s = await start({ RESPUESTAS_CLAVE: CLAVE });
  const p = procs[procs.length - 1];
  const sock = net.connect(Number(new URL(s.base).port), '127.0.0.1');
  await new Promise(r => sock.on('connect', r));
  sock.write('GET /salud HTTP/1.1\r\nHost: x\r\n'); // petición incompleta: conexión activa
  sock.on('error', () => {});
  const t0 = Date.now();
  const code = await new Promise(r => { p.once('exit', r); p.kill('SIGTERM'); setTimeout(() => r('timeout'), 4000); });
  sock.destroy();
  assert.notEqual(code, 'timeout');
  assert.ok(Date.now() - t0 < 2000);
});
