'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const vm = require('node:vm');
const crypto = require('node:crypto');
const path = require('node:path');

for (const f of ['index.html', 'plantilla.html']) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'decisiones', f), 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);

  test(`decisiones/${f}: el script en línea es JS válido`, () => {
    assert.ok(scripts.length >= 1);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roomy-js-'));
    try {
      scripts.forEach((s, i) => {
        const p = path.join(dir, `s${i}.js`);
        fs.writeFileSync(p, s);
        const r = spawnSync(process.execPath, ['--check', p], { encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
      });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`decisiones/${f}: envía al servidor con URL relativa y conserva WhatsApp`, () => {
    const js = scripts.join('\n');
    assert.match(js, /fetch\('\/api\/respuestas'/);
    assert.match(js, /setTimeout\(push, 1500\)/);
    assert.match(js, /randomUUID/);
    assert.match(js, /get\('c'\)/);
    assert.match(js, /wa\.me/);
    assert.match(html, /id="saved"[^>]*hidden>Tus respuestas quedan guardadas/);
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
for (const f of ['index.html', 'plantilla.html']) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'decisiones', f), 'utf8');

  test(`decisiones/${f}: newId produce UUID válido (con y sin randomUUID)`, () => {
    const m = /const newId = (\(\) => \{[\s\S]*?\n\};)\nlet RID/.exec(html);
    assert.ok(m, 'no se encontró newId');
    for (const cr of [crypto.webcrypto, { getRandomValues: a => crypto.webcrypto.getRandomValues(a) }]) {
      const fn = vm.runInNewContext(`(${m[1].replace(/;$/, '')})`, { window: { crypto: cr }, crypto: cr, Uint8Array });
      const ids = new Set();
      for (let i = 0; i < 50; i++) { const id = fn(); assert.match(id, UUID); ids.add(id); }
      assert.equal(ids.size, 50);
    }
  });

  test(`decisiones/${f}: gsap con integrity y frase de guardado`, () => {
    assert.match(html, /<script src="https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/gsap\/3\.12\.5\/gsap\.min\.js" integrity="sha384-[A-Za-z0-9+\/=]+" crossorigin="anonymous"/);
    const frase = 'Tus respuestas se guardan automáticamente y le llegan a Dakte.';
    assert.equal(html.split(frase).length - 1, 2, 'intro y junto al nombre');
  });

  test(`decisiones/${f}: envía detalle estructurado`, () => {
    assert.match(html, /detalle:\s*detalle\(\)/);
  });
}
