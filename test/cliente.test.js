'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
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
