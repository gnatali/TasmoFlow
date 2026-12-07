// SPDX-License-Identifier: GPL-3.0-only
// End-to-end tests: /tf loader and interface, against tools/mock_gateway.py.
// Usage: node tests/e2e.js [screenshot folder]   (builds the interface and the .tapp first; ONLY=<text> runs the tests whose name has it)
const { chromium } = require('playwright');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// fixed version: the tests must not depend on the tags of the clone (the update tests install older ones)
process.env.TF_VERSION = process.env.TF_VERSION || '9.9.9';
execFileSync('node', [path.join(ROOT, 'tools', 'build_app.js')], { stdio: 'inherit' });
const APP = fs.readFileSync(path.join(ROOT, 'dist', 'app.js'));
const VERSION = process.env.TF_VERSION;
const CDN = `https://gnatali.github.io/TasmoFlow/v${VERSION}/app.js`;
const SHOTS = process.argv[2];
const PAGES = 'https://gnatali.github.io/TasmoFlow/';
// the update fetches GitHub Pages with a timestamp in the query (update.js, fresh()): a route matches the path
const noQuery = url => u => u.href.split('?')[0] === url.split('?')[0];
const UPD = PAGES + 'latest.json';
const DEVUPD = PAGES + 'dev/latest.json';
const TAPP_URL = PAGES + `v${VERSION}/TasmoFlow.tapp`;
// pack first: the .tapp read below must be the one built with this run's version
const SRI = execFileSync('python3', [path.join(ROOT, 'tools', 'pack_tapp.py')], { encoding: 'utf8' })
  .match(/SRI: (\S+)/)[1];
const TAPP = fs.readFileSync(path.join(ROOT, 'dist', 'TasmoFlow.tapp'));
const TAPP_SHA = require('crypto').createHash('sha256').update(TAPP).digest('hex');

function mock(args) {
  const p = spawn('python3', [path.join(ROOT, 'tools', 'mock_gateway.py'), ...args], { stdio: 'ignore' });
  return p;
}
const wait = ms => new Promise(f => setTimeout(f, ms));
const jsBody = body => ({ body, contentType: 'application/javascript', headers: { 'access-control-allow-origin': '*' } });

(async () => {
  const TOKEN_B = 'fedcba9876543210fedcba9876543210';
  const mocks = [mock(['--cdn', CDN, '--sri', SRI]), mock(['--web', '8081', '--api', '8385', '--cdn', CDN, '--sri', SRI, '--token', TOKEN_B, '--name', 'Passerelle B', '--no-tuya']),
    // gateways one version behind: the /tf page checks the update manifest of its channel
    mock(['--web', '8082', '--api', '8386', '--cdn', CDN, '--sri', SRI, '--version', '0.0.9', '--upd', UPD]),
    mock(['--web', '8083', '--api', '8387', '--cdn', CDN, '--sri', SRI, '--version', '0.1.0-dev.aaaaaaa', '--upd', DEVUPD]),
    // drivers: Zigbee then Tuya starting (delays counted from the first request), Tuya disabled
    mock(['--web', '8084', '--api', '8388', '--cdn', CDN, '--sri', SRI, '--zb-delay', '3', '--tuya-delay', '7']),
    mock(['--web', '8085', '--api', '8389', '--cdn', CDN, '--sri', SRI, '--tuya-disabled']),
    // restarted while a page is open (its event counter starts again at 1)
    mock(['--web', '8087', '--api', '8391', '--cdn', CDN, '--sri', SRI]),
    // renaming devices (its devices and rules change): SetOption83 on
    mock(['--web', '8088', '--api', '8392', '--cdn', CDN, '--sri', SRI, '--zb-names'])];
  await wait(1000);
  const browser = await chromium.launch();
  const results = [];
  const ctxOpts = { locale: 'fr-FR', viewport: { width: 1280, height: 800 } };
  const src = p => p.evaluate(() => window.TASMOFLOW && window.TASMOFLOW.source);
  // the rule set `n` of the Rules screen: its accordion section, opened, then the section's content
  const rule = async (p, n) => {
    const head = p.getByRole('button', { name: new RegExp('^Rule' + n) });
    if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
    return p.getByRole('region', { name: new RegExp('^Rule' + n) });
  };
  // a field of the edit dialog ("Quand", "Alors 1"...): pick an item of its list, or write it
  const choose = async (dlg, label, option) => {
    await dlg.getByRole('button', { name: new RegExp('^' + label.replace(/[()]/g, '\\$&') + ' :') }).click();
    await dlg.getByRole('option', { name: option, exact: true }).click();
  };
  const write = async (dlg, label, text) => {
    await choose(dlg, label, 'Personnalisé…');
    await dlg.getByLabel(label, { exact: true }).fill(text);
  };
  const cards = p => p.waitForSelector('article.card >> nth=2', { timeout: 6000 });

  // a small Tuya catalogue instead of GitHub Pages' (tools/build_catalogue.py's format; made-up entries)
  const CATALOGUE = {
    'index.json': { ref: 'test', files: [['quad_switch', 'Quad switch', [1, 2, 3, 4, 9, 10, 11, 12, 38, 42, 43, 44, 47, 48], ['keyGENERIC000001']],
      ['cct_bulb', 'CCT lightbulb', [20, 21, 22, 23, 25, 26], ['keyLAMP000000001']],
      ['rgb_bulb', 'RGB lightbulb', [20, 21, 22, 24, 25, 26], ['keyLAMP000000001']]] },
    'd/cct_bulb.json': { name: 'CCT lightbulb', products: [{ id: 'keyLAMP000000001', manufacturer: 'Acme', model: 'GU10 CCT' }],
      dps: { 20: { type: 'boolean', names: ['light'] }, 21: { type: 'string', names: ['light · work_mode'], values: ['white', 'scene'] },
        22: { type: 'integer', names: ['light · brightness'], min: 10, max: 1000 }, 23: { type: 'integer', names: ['light · color_temp'], min: 0, max: 1000 },
        25: { type: 'string', names: ['scene'], ro: true }, 26: { type: 'integer', names: ['timer'], min: 0, max: 86400 } } },
    'd/rgb_bulb.json': { name: 'RGB lightbulb', products: [], dps: {} }
  };
  const serveCatalogue = r => {
    const f = CATALOGUE[r.request().url().replace(/^.*\/catalogue\/v\d+\/[0-9a-f]+\//, '')];
    return f ? r.fulfill({ json: f, headers: { 'access-control-allow-origin': '*' } }) : r.fulfill({ status: 404, body: 'none' });
  };

  async function test(name, fn) {
    if (process.env.ONLY && !name.includes(process.env.ONLY)) return;     // ONLY=simple mode: run one test (it still needs the others' state: automations)
    const ctx = await browser.newContext(ctxOpts);
    await ctx.route(PAGES + 'catalogue/**', serveCatalogue);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    if (process.env.DEBUG) page.on('requestfailed', r => console.log('requestfailed', r.url().slice(0, 90), r.failure() && r.failure().errorText));
    try {
      await fn(page);
      if (errors.length) throw new Error('JS error: ' + errors.join(' | '));
      results.push([name, true]);
    } catch (e) {
      if (process.env.DEBUG) await page.screenshot({ path: path.join(SHOTS || '/tmp', 'fail-' + results.length + '.png'), fullPage: true }).catch(() => {});
      results.push([name, false, process.env.DEBUG ? e.message : e.message.split('\n')[0]]);
    }
    await ctx.close();
  }
  // the full interface, as GitHub Pages serves it, through the first simulated gateway
  async function openFull(p) {
    await p.route(CDN, r => r.fulfill(jsBody(APP)));
    await p.goto('http://localhost:8080/tf');
    await expectSource(p, 'github');
  }
  async function expectSource(p, s) {
    await cards(p);
    const got = await src(p);
    if (got !== s) throw new Error(`source ${got}, expected ${s}`);
  }

  await test('no GitHub, a local copy: the whole interface works offline (Zigbee, Tuya, every screen)', async p => {
    await fetch('http://localhost:8384/__test/reset?copy=1');
    let github = 0;
    await p.route(CDN, r => { github++; r.abort(); });
    // the copy's address carries the version: a browser cache never runs another version's
    const localReq = p.waitForRequest(r => r.url().includes('/local.js'));
    await p.goto('http://localhost:8080/tf');
    if (!(await localReq).url().endsWith('/local.js?v=' + encodeURIComponent(VERSION))) throw new Error('local.js without its version');
    await expectSource(p, 'local');
    if (github) throw new Error('GitHub asked although the local copy is there');
    for (const n of ['Règles', 'Événements', 'Console', 'Passerelles', 'Diagnostic']) await p.getByRole('button', { name: n, exact: true }).waitFor();
    await p.getByRole('button', { name: /^Appairer/ }).waitFor();
    // Zigbee: the toggle's new state comes back through the event stream
    const lamp = () => p.locator('article.card', { has: p.getByRole('heading', { name: 'Lampe salon' }) });
    const before = /Power 1/.test((await lamp().innerText()).replace(/\n/g, ' '));
    await lamp().getByRole('button', { name: 'Basculer' }).click();
    await p.waitForFunction(on => {
      const c = [...document.querySelectorAll('article.card')].find(a => a.textContent.includes('Lampe salon'));
      return /Power 1/.test(c.innerText.replace(/\n/g, ' ')) === on;
    }, !before, { timeout: 4000 });
    // a refused command is shown under its card or button, and cleared by the next one that works
    await fetch('http://localhost:8384/__test/reset?fail=ZbSend');
    await lamp().getByRole('button', { name: 'Basculer' }).click();
    await lamp().getByRole('alert').filter({ hasText: 'Unknown device' }).waitFor({ timeout: 4000 });
    await fetch('http://localhost:8384/__test/reset?fail=ZbPermitJoin');
    await p.getByRole('button', { name: /^Appairer/ }).click();
    await p.getByRole('alert').filter({ hasText: 'Unknown device' }).nth(1).waitFor({ timeout: 4000 });
    // a device that does not answer: readable message, the card says so until the device talks again
    // (a mains device: Berry's battery -1 is not shown)
    if (/batterie/.test(await lamp().innerText())) throw new Error('battery shown for a mains device');
    await fetch('http://localhost:8384/__test/reset?unreachable=0x3C4D');
    await lamp().getByRole('button', { name: 'Basculer' }).click();
    await lamp().getByRole('alert').filter({ hasText: 'ne répond pas' }).waitFor({ timeout: 4000 });
    await lamp().locator('.q', { hasText: 'injoignable' }).waitFor({ timeout: 4000 });
    await fetch('http://localhost:8384/__test/reset');
    await lamp().getByRole('button', { name: 'Basculer' }).click();
    await p.waitForFunction(() => {
      const c = [...document.querySelectorAll('article.card')].find(a => a.textContent.includes('Lampe salon'));
      return !/injoignable/.test(c.innerText);
    }, null, { timeout: 4000 });
    await p.getByRole('button', { name: /^Appairer/ }).click();
    await p.waitForFunction(() => !document.querySelector('[role=alert]'), null, { timeout: 4000 });
    // Tuya: switch and slider
    const fan = p.locator('article.card', { has: p.getByRole('heading', { name: 'Ventilateur', exact: true }) });
    await fan.getByRole('button', { name: 'Lumière ventilateur · éteint' }).click({ timeout: 6000 });
    await fan.getByRole('button', { name: 'Lumière ventilateur · allumé' }).waitFor({ timeout: 4000 });
    await fan.getByLabel('Vitesse').fill('4');
    await p.waitForFunction(async t => {
      const r = await (await fetch('http://localhost:8384/api/cmd?t=' + t + '&c=TuyaStatus%20Ventilateur')).json();
      return r.TuyaStatus.Ventilateur.Dps['62'] === 4;
    }, '0123456789abcdef0123456789abcdef', { timeout: 4000 });
    await fan.getByRole('button', { name: 'Lumière ventilateur · allumé' }).click();             // back as it was
    await fan.getByRole('button', { name: 'Lumière ventilateur · éteint' }).waitFor({ timeout: 4000 });
    // a name with a comma goes by its id; no colour picker in the light interface
    const tv = p.locator('article.card', { has: p.getByRole('heading', { name: 'Salon, TV', exact: true }) });
    await tv.getByRole('button', { name: 'TV · éteint' }).click();
    await tv.getByRole('button', { name: 'TV · allumé' }).waitFor({ timeout: 4000 });
    await tv.getByRole('button', { name: 'TV · allumé' }).click();
    await tv.getByRole('button', { name: 'TV · éteint' }).waitFor({ timeout: 4000 });
    await p.getByText(`v${VERSION} · local`).waitFor();
    await p.getByRole('button', { name: 'English' }).click();
    await p.getByRole('button', { name: 'Toggle' }).first().waitFor({ timeout: 2000 });
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'local.png') });
    await fetch('http://localhost:8384/__test/reset');
  });
  await test('valid GitHub copy', async p => {
    await p.route(CDN, r => r.fulfill(jsBody(APP)));
    await p.goto('http://localhost:8081/tf');
    await expectSource(p, 'github');
  });
  const noCopy = () => /no local copy of the interface/.test(document.body.textContent);
  await test('wrong SRI hash, no local copy: message', async p => {
    await p.route(CDN, r => r.fulfill(jsBody(Buffer.concat([APP, Buffer.from('\n//x')]))));
    await p.goto('http://localhost:8081/tf');
    await p.waitForFunction(noCopy, null, { timeout: 4000 });
  });
  await test('slow GitHub (5 s), no local copy: waited for, a single interface', async p => {
    await p.route(CDN, async r => { await wait(5000); try { await r.fulfill(jsBody(APP)); } catch (e) {} });
    await p.goto('http://localhost:8081/tf');
    await p.waitForSelector('article.card >> nth=2', { timeout: 10000 });
    if (await src(p) !== 'github') throw new Error('source ' + await src(p));
    const n = await p.locator('header').count();
    if (n !== 1) throw new Error(`${n} interfaces`);
  });
  await test('GitHub unreachable, no local copy: message', async p => {
    await p.route(CDN, r => r.abort());
    await p.goto('http://localhost:8081/tf');
    await p.waitForFunction(noCopy, null, { timeout: 4000 });
  });
  await test('local copy file gone: GitHub instead', async p => {
    await fetch('http://localhost:8384/__test/reset?copy=1');
    await p.route('http://localhost:8384/local.js?*', r => r.fulfill({ status: 404, body: 'no local copy' }));
    await openFull(p);
    await fetch('http://localhost:8384/__test/reset');
  });
  // ---- local copy, saved by the interface (Diagnostics screen)
  const GZ = fs.readFileSync(path.join(ROOT, 'dist', 'pages', `v${VERSION}`, 'app.js.gz'));
  const gzRoute = (p, body = GZ) => p.route(noQuery(CDN + '.gz'), r => r.fulfill({ body, contentType: 'application/gzip', headers: { 'access-control-allow-origin': '*' } }));
  const copyOf = async api => (await (await fetch(`http://localhost:${api}/api/status?t=0123456789abcdef0123456789abcdef`)).json()).copy;
  await test('local copy: saved from Diagnostics, then loaded first, then deleted', async p => {
    await fetch('http://localhost:8384/__test/reset');
    await gzRoute(p);
    await openFull(p);
    await p.getByRole('button', { name: 'Diagnostic', exact: true }).click();
    const panel = p.getByRole('region', { name: "Copie locale de l'interface" });
    await panel.getByText(/Aucune copie/).waitFor();
    await panel.getByRole('button', { name: 'Enregistrer une copie locale' }).click();
    await panel.getByText(/La passerelle a une copie de cette version/).waitFor({ timeout: 10000 });
    if (await copyOf(8384) !== 1) throw new Error('copy not recorded');
    // next opening: the copy, GitHub not asked
    const q = await p.context().newPage();
    let github = 0;
    await q.route(CDN, r => { github++; r.abort(); });
    await q.goto('http://localhost:8080/tf');
    await expectSource(q, 'local');
    if (github) throw new Error('GitHub asked');
    await q.close();
    await panel.getByRole('button', { name: 'Supprimer la copie' }).click();
    await panel.getByText(/Aucune copie/).waitFor({ timeout: 4000 });
    if (await copyOf(8384) !== 0) throw new Error('copy still there');
  });
  await test('local copy: a file that is not this version is refused by the gateway', async p => {
    await fetch('http://localhost:8384/__test/reset');
    await gzRoute(p, require('zlib').gzipSync(Buffer.concat([APP, Buffer.from('\n//other')])));
    await openFull(p);
    await p.getByRole('button', { name: 'Diagnostic', exact: true }).click();
    const panel = p.getByRole('region', { name: "Copie locale de l'interface" });
    await panel.getByRole('button', { name: 'Enregistrer une copie locale' }).click();
    await panel.getByRole('alert').filter({ hasText: "n'est pas celle de la version installée" }).waitFor({ timeout: 10000 });
    if (await copyOf(8384) !== 0) throw new Error('a wrong copy was kept');
  });
  await test("local copy of another version: GitHub is loaded and this version's copy is saved by itself", async p => {
    await fetch('http://localhost:8384/__test/reset?copy=2');
    await gzRoute(p);
    await openFull(p);
    for (let i = 0; i < 40 && await copyOf(8384) !== 1; i++) await wait(250);
    if (await copyOf(8384) !== 1) throw new Error('copy not saved again');
    await fetch('http://localhost:8384/__test/reset');
  });
  await test('walkthrough: toggle, events, console, diagnostics, English', async p => {
    await openFull(p);
    await p.waitForSelector('.badge.ok', { timeout: 5000 });
    const lamp = () => p.locator('article.card', { hasText: 'Lampe salon' });
    const before = /Power 1/.test((await lamp().innerText()).replace(/\n/g, ' '));
    await lamp().getByRole('button', { name: 'Basculer' }).click();
    await p.waitForFunction(on => {
      const c = [...document.querySelectorAll('article.card')].find(a => a.textContent.includes('Lampe salon'));
      return /Power 1/.test(c.innerText.replace(/\n/g, ' ')) === on;
    }, !before, { timeout: 4000 });
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'devices.png') });
    await p.getByRole('button', { name: 'Événements' }).click();
    await p.waitForSelector('ol.ev li', { timeout: 3000 });
    await p.getByRole('button', { name: 'Console' }).click();
    await p.locator('input').fill('ZbInfo');
    await p.keyboard.press('Enter');
    await p.waitForFunction(() => /Simulated/.test(document.querySelector('pre').textContent), null, { timeout: 3000 });
    await p.getByRole('button', { name: 'Diagnostic' }).click();
    await p.waitForSelector('dl');
    await p.getByRole('button', { name: 'English' }).click();
    await p.getByRole('button', { name: 'Devices' }).waitFor({ timeout: 2000 });
  });
  await test('rules: read, long text in a POST, syntax check, previous copy, restore, flags, Berry rules', async p => {
    await openFull(p);
    await p.getByRole('button', { name: 'Règles' }).click();
    const r1 = await rule(p, 1);
    const box = r1.getByRole('textbox');
    await box.waitFor({ timeout: 4000 });
    const original = await box.inputValue();
    if (!/Button1#State=3/.test(original)) throw new Error('Rule1 text not shown');
    // a text that is not a rule: advice, and no saving
    await box.fill('Power1 on');
    await r1.getByRole('alert').filter({ hasText: 'doit commencer par' }).waitFor();
    if (!(await r1.getByRole('button', { name: 'Enregistrer' }).isDisabled())) throw new Error('save allowed');
    await box.fill('on Power1#State=1 do Power2 1');
    await r1.getByRole('alert').filter({ hasText: 'endon' }).waitFor();
    // what is being typed survives the events that arrive meanwhile (they re-render the screen)
    await box.fill('on Time#Minute=5 do Power1 0 endon');
    await wait(3500);
    if ((await box.inputValue()) !== 'on Time#Minute=5 do Power1 0 endon') throw new Error('the text being edited was lost');
    // longer than a request line: sent in a POST body
    const long = Array.from({ length: 24 }, (_, i) => `on Time#Minute=${i} do Power1 0 endon`).join('\n');
    await box.fill(long);
    await r1.getByText(/Plus de 512 caractères/).waitFor();
    await r1.getByRole('button', { name: 'Enregistrer' }).click();
    await r1.getByText(/Enregistré/).waitFor({ timeout: 4000 });
    const stored = await p.evaluate(async t => (await (await fetch('http://localhost:8384/api/rules?t=' + t)).json()).rules[0].text,
      '0123456789abcdef0123456789abcdef');
    if (stored !== long.replace(/\n/g, ' ')) throw new Error('stored text differs (line breaks must not reach the gateway)');
    const shown = await box.inputValue();
    if (shown !== long) throw new Error('one block per line expected');
    // the previous version is kept, and restoring it brings it back
    await r1.getByText('Copie précédente').click();
    await r1.locator('details pre').getByText('Button1#State=3').waitFor();
    p.once('dialog', d => d.accept());
    await r1.getByRole('button', { name: 'Restaurer cette copie' }).click();
    await r1.getByText('Copie restaurée.').waitFor({ timeout: 4000 });
    if ((await box.inputValue()) !== original) throw new Error('restored text differs');
    // two interfaces saving together (T7): the second one sends its text while the first is between
    // rule_set and its first step; the first is told, writes nothing and restores nothing
    const T = '0123456789abcdef0123456789abcdef', other = 'on Time#Minute=7 do Power1 0 endon';
    await p.route('**/api/rule_apply**', async route => {
      await p.unroute('**/api/rule_apply**');
      const a = 'http://localhost:8384/api/';
      const { id } = await (await fetch(a + 'rule_set?n=1&t=' + T, { method: 'POST', body: other })).json();
      for (const s of ['bak', 'put', 'check']) await fetch(a + 'rule_apply?n=1&id=' + id + '&step=' + s + '&t=' + T);
      await route.continue();
    });
    await box.fill('on Time#Minute=6 do Power1 0 endon');
    await r1.getByRole('button', { name: 'Enregistrer' }).click();
    await r1.getByText(/Une autre interface enregistre/).waitFor({ timeout: 4000 });
    const kept = await (await fetch('http://localhost:8384/api/rules?t=' + T)).json();
    if (kept.rules[0].text !== other) throw new Error('the other interface\'s text was not kept: ' + kept.rules[0].text);
    {                                                    // Rule1 as it was, for the next tests
      const a = 'http://localhost:8384/api/';
      const { id } = await (await fetch(a + 'rule_set?n=1&t=' + T, { method: 'POST', body: original })).json();
      for (const s of ['bak', 'put', 'check']) await fetch(a + 'rule_apply?n=1&id=' + id + '&step=' + s + '&t=' + T);
    }
    // flags and Berry rules
    await (await rule(p, 2)).getByRole('checkbox', { name: 'une seule fois' }).click();
    await p.waitForFunction(async t => (await (await fetch('http://localhost:8384/api/rules?t=' + t)).json()).rules[1].once,
      '0123456789abcdef0123456789abcdef', { timeout: 4000 });
    await p.getByRole('button', { name: /Règles Berry/ }).click();
    await p.locator('ul.berry').getByText('Button1#State').waitFor();
    await p.locator('ul.berry').getByText('TuyaLocal', { exact: true }).waitFor();   // the owner of a rule registered from an object
    await p.locator('pre.code').getByText('tuya_local').first().waitFor();            // autoexec.be, read only
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'rules.png'), fullPage: true });
  });
  await test('sentence editor: tiles, edit in a dialog, add, condition, delete, raw block, save', async p => {
    await openFull(p);
    await p.getByRole('button', { name: 'Règles' }).click();
    const stored = n => p.evaluate(async ([t, n]) => (await (await fetch('http://localhost:8384/api/rules?t=' + t)).json()).rules[n - 1].text,
      ['0123456789abcdef0123456789abcdef', n]);
    const r1 = await rule(p, 1);
    await r1.getByRole('button', { name: 'Phrases' }).click();
    await r1.locator('.tile').getByText('Button1#State = 3').waitFor();          // one tile per rule
    // the edit form opens over the page, in a dialog
    await r1.getByRole('button', { name: 'Modifier' }).click();
    const dlg = p.getByRole('dialog');
    await dlg.waitFor();
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'dialog.png') });
    await dlg.getByLabel('Valeur').fill('1');
    // a condition and an else branch
    await dlg.getByRole('checkbox', { name: 'Si' }).check();
    await dlg.getByLabel('Si', { exact: true }).last().fill('Var1==1');
    await dlg.getByRole('checkbox', { name: 'Sinon' }).check();
    await write(dlg, 'Sinon 1', 'Power2 off');
    // a second command in Then
    await dlg.getByRole('button', { name: 'Ajouter une commande' }).first().click();
    await write(dlg, 'Alors 2', 'Var1 0');
    await dlg.getByRole('button', { name: 'Terminé' }).click();
    await dlg.waitFor({ state: 'hidden' });
    await r1.locator('.tile .chip', { hasText: 'Var1==1' }).waitFor();             // the tile shows the condition
    // a new rule: a tile to add one, an empty one cannot be saved
    await r1.getByRole('button', { name: /Règle libre/ }).click();
    await dlg.waitFor();
    if (!(await r1.getByRole('button', { name: 'Enregistrer' }).isDisabled())) throw new Error('an empty block can be saved');
    await write(dlg, 'Alors 1', 'Power1 on');
    // one field: closed it reads like the tile, open it lists everything with the current item highlighted
    await choose(dlg, 'Quand', 'Time#Minute');
    await dlg.getByRole('button', { name: /^Quand : Time#Minute/ }).click();
    if ((await dlg.getByRole('option', { name: 'Time#Minute', exact: true }).getAttribute('aria-selected')) !== 'true') throw new Error('current item not highlighted');
    await dlg.getByRole('option', { name: 'System#Boot', exact: true }).click();
    await p.keyboard.press('Escape');                                              // Escape closes the dialog
    await dlg.waitFor({ state: 'hidden' });
    await r1.getByRole('alert').filter({ hasText: /déclencheur est vide/ }).count();   // (the trigger is filled now: no alert)
    await r1.getByRole('button', { name: 'Enregistrer' }).click();
    await r1.getByText(/Enregistré/).waitFor({ timeout: 4000 });
    const want = 'on Button1#State=1 do if (Var1==1) Backlog Power2 toggle; Var1 0 else Power2 off endif endon on System#Boot do Power1 on endon';
    if ((await stored(1)) !== want) throw new Error('stored: ' + (await stored(1)));
    // the text view shows the same, one block per line
    await r1.getByRole('button', { name: 'Texte' }).click();
    const lines = (await r1.getByRole('textbox').inputValue()).split('\n');
    if (lines.length !== 2) throw new Error('expected 2 lines, got ' + lines.length);
    // opening a rule set in sentences never rewrites it (Rule2: two blocks, one with Backlog)
    const r2 = await rule(p, 2);
    await r2.getByRole('button', { name: 'Phrases' }).click();
    await r2.locator('.tile').getByText('System#Boot').first().waitFor();
    if (!(await r2.getByRole('button', { name: 'Enregistrer' }).isDisabled())) throw new Error('Rule2 changed without edit');
    // delete a block
    await r2.locator('.tile').first().getByRole('button', { name: 'Supprimer' }).click();
    await r2.getByRole('button', { name: 'Enregistrer' }).click();
    await r2.getByText(/Enregistré/).waitFor({ timeout: 4000 });
    if (!/^on System#Boot do Backlog/.test(await stored(2))) throw new Error('block not deleted: ' + (await stored(2)));
    // a block that does not fit a sentence stays text, as a grey tile
    const r1b = await rule(p, 1);
    await r1b.getByRole('button', { name: 'Texte' }).click();
    await r1b.getByRole('textbox').fill('on Power1#State=1 and Power2#State=1 do Power3 1 endon');
    await r1b.getByRole('button', { name: 'Phrases' }).click();
    await r1b.locator('.tile.raw').getByText(/n'entre pas dans une phrase/).waitFor();
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'sentences.png'), fullPage: true });
  });
  await test('automations: create (trigger, condition, delay that restarts), saved with its Berry, switched off, previous version', async p => {
    const auto = async () => (await (await fetch('http://localhost:8384/api/automations?t=0123456789abcdef0123456789abcdef')).json());
    await openFull(p);
    await p.getByRole('button', { name: 'Règles' }).click();
    await p.getByRole('button', { name: /^Automatisations/ }).click();
    await p.getByText('Aucune automatisation enregistrée.').waitFor({ timeout: 4000 });
    await p.getByRole('button', { name: /Nouvelle automatisation/ }).click();
    const dlg = p.getByRole('dialog');
    await dlg.getByRole('button', { name: 'Mode avancé' }).click();       // a new automation opens in the simple mode
    await dlg.getByLabel('Nom', { exact: true }).fill('Entrée');
    await choose(dlg, 'Quand', 'Click');                                   // the button's attribute (Zigbee · Bouton salon)
    await dlg.getByLabel('Comparaison Quand').selectOption('=');
    await dlg.getByLabel('Valeur Quand').fill('single');
    await dlg.getByRole('checkbox', { name: 'Si' }).check();                // a condition on the lamp's state
    await choose(dlg, 'État 1', 'Dimmer');
    await dlg.getByLabel('Comparaison État 1').selectOption('<');
    await dlg.getByLabel('Valeur État 1').fill('100');
    await choose(dlg, 'Alors 1', 'basculer');
    await dlg.getByRole('button', { name: 'Ajouter un délai' }).click();
    await dlg.getByLabel('Secondes 2').fill('300');
    await dlg.getByText('5 min').waitFor();
    await dlg.getByRole('button', { name: 'Ajouter une commande' }).click();
    await choose(dlg, 'Alors 3', 'éteindre');
    await dlg.getByText('Berry généré (lecture seule)').click();
    await dlg.locator('pre.code').getByText(/a\.later\("tfa_a1_1", 300000/).waitFor();
    await dlg.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await dlg.waitFor({ state: 'detached', timeout: 6000 });
    await p.locator('.tile .chip', { hasText: 'Bouton salon · Click = single' }).waitFor();
    await p.locator('.tile .chip', { hasText: 'attendre 5 min (relancé)' }).waitFor();
    await p.getByText(/1 automatisation\(s\) active\(s\)/).waitFor();
    let a = await auto();
    if (!a.loaded || a.autos.length !== 1 || a.autos[0].cond.items[0].attr !== 'Dimmer') throw new Error('stored: ' + JSON.stringify(a));
    // switched off: saved at once, the previous version kept
    await p.getByLabel('Active Entrée').click();                          // shown as saved: it follows the gateway's answer
    await p.getByText(/0 automatisation\(s\) active\(s\)/).waitFor({ timeout: 4000 });
    a = await auto();
    if (a.autos[0].on !== false || !a.bak) throw new Error('switch: ' + JSON.stringify(a));
    p.once('dialog', d => d.accept());
    await p.getByRole('button', { name: 'Version précédente' }).click();
    await p.getByText(/1 automatisation\(s\) active\(s\)/).waitFor({ timeout: 4000 });
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'automations.png'), fullPage: true });
  });
  await test('automations, simple mode: the three rules asked for, by lists only (a press taught by pressing), read back, moved to advanced and back', async p => {
    const get = async () => (await (await fetch('http://localhost:8384/api/automations?t=0123456789abcdef0123456789abcdef')).json());
    const send = q => fetch('http://localhost:8384/__test/' + q);
    await send('quiet?on=1');                                                // only the events this test sends
    try {
      await openFull(p);
      await p.getByRole('button', { name: 'Règles' }).click();
      await p.getByRole('button', { name: /^Automatisations/ }).click();
      const base = (await get()).autos.length;
      const dlg = p.getByRole('dialog');
      const save = async () => { await dlg.getByRole('button', { name: 'Enregistrer', exact: true }).click(); await dlg.waitFor({ state: 'detached', timeout: 6000 }); };
      const pick = async (summary, ...names) => {                            // a list of devices to tick
        await dlg.getByLabel(summary, { exact: true }).click();
        for (const n of names) await dlg.getByRole('checkbox', { name: n, exact: true }).check();
        await dlg.getByLabel(summary, { exact: true }).click();
      };
      const teach = async (what, attr, value) => {                           // the button is pressed while the interface listens
        await dlg.getByRole('button', { name: 'Apprendre ' + what }).click();
        await dlg.getByText(/À l.écoute/).waitFor();
        await send('zbevent?addr=0x1A2B&attr=' + attr + '&value=' + value);
        await dlg.getByText('appris : ' + attr + ' = ' + value).waitFor({ timeout: 6000 });
      };
      // rule 1: I press this button once, turn on these lights (a Zigbee lamp and a Tuya lamp)
      await p.getByRole('button', { name: /Nouvelle automatisation/ }).click();
      await dlg.getByLabel('Nom', { exact: true }).fill('Un appui');
      if (!(await dlg.getByRole('button', { name: 'Enregistrer', exact: true }).isDisabled())) throw new Error('an empty rule can be saved');
      await dlg.getByLabel('Appareil', { exact: true }).selectOption({ label: 'Bouton salon' });
      await teach('est appuyé 1 fois', 'Click', 'single');
      await pick('Alors Choisir les appareils 1', 'Lampe salon', 'Lampe bureau');
      await dlg.getByText(/Quand Bouton salon est appuyé 1 fois, alors allumer Lampe salon, Lampe bureau/).waitFor();
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'simple.png') });
      await save();
      // rule 2: this device reconnects and is on, turn it off (a Tuya device, and the same for a Zigbee lamp)
      await p.getByRole('button', { name: /Nouvelle automatisation/ }).click();
      await dlg.getByLabel('Nom', { exact: true }).fill('Retour');
      await dlg.getByLabel('Appareil', { exact: true }).selectOption({ label: 'Lampe bureau' });
      await dlg.getByRole('radio', { name: 'se reconnecte' }).check();
      await dlg.getByRole('checkbox', { name: 'Si', exact: true }).check();
      await dlg.getByLabel('Appareil 1', { exact: true }).selectOption({ label: 'Lampe bureau' });
      await dlg.getByLabel('Alors Action 1').selectOption({ label: 'éteindre' });
      await pick('Alors Choisir les appareils 1', 'Lampe bureau');
      await dlg.getByText(/Quand Lampe bureau se reconnecte, si Lampe bureau est allumé, alors éteindre Lampe bureau/).waitFor();
      await save();
      // rule 3: I press twice, if this lamp is on turn these off, else turn these on
      await p.getByRole('button', { name: /Nouvelle automatisation/ }).click();
      await dlg.getByLabel('Nom', { exact: true }).fill('Double');
      await dlg.getByLabel('Appareil', { exact: true }).selectOption({ label: 'Bouton salon' });
      await dlg.getByRole('radio', { name: 'est appuyé 2 fois' }).check();
      await teach('est appuyé 2 fois', 'Click', 'double');
      await dlg.getByRole('checkbox', { name: 'Si', exact: true }).check();
      await dlg.getByLabel('Appareil 1', { exact: true }).selectOption({ label: 'Lampe salon' });
      await dlg.getByLabel('Alors Action 1').selectOption({ label: 'éteindre' });
      await pick('Alors Choisir les appareils 1', 'Lampe salon', 'Lampe bureau');
      await dlg.getByRole('button', { name: 'Ajouter un « sinon »' }).click();
      if ((await dlg.getByLabel('Sinon Action 1').inputValue()) !== 'On') throw new Error('the else does the opposite by default');
      await pick('Sinon Choisir les appareils 1', 'Lampe salon', 'Lampe bureau');
      await dlg.getByText(/Quand Bouton salon est appuyé 2 fois, si Lampe salon est allumé, alors éteindre Lampe salon, Lampe bureau, sinon allumer Lampe salon, Lampe bureau/).waitFor();
      await save();
      await p.getByText(/automatisation\(s\) active\(s\)/).waitFor();
      const a = (await get()).autos.slice(base);
      const tupl = a.map(x => [x.name, x.when[0].src, x.when[0].attr || x.when[0].dev, x.when[0].value || '', !!x.cond, (x.else || []).length]);
      if (JSON.stringify(tupl) !== JSON.stringify([['Un appui', 'zigbee', 'Click', 'single', false, 0], ['Retour', 'tuyaconn', 'Lampe bureau', '', true, 0], ['Double', 'zigbee', 'Click', 'double', true, 2]]))
        throw new Error('stored: ' + JSON.stringify(tupl));
      if (a[2].then[1].cmd !== 'TuyaSend Lampe bureau,20,false' || a[2].else[0].cmd !== 'ZbSend {"device":"0x3C4D","send":{"Power":"On"}}') throw new Error('commands: ' + JSON.stringify(a[2]));
      // the tiles say it in plain language, with the else
      const tile = p.locator('.tile', { hasText: 'Double' });
      await tile.locator('.line.then').nth(1).getByText('allumer Lampe salon').waitFor();
      await tile.getByText('Bouton salon · Click = double').waitFor();
      // read back in the simple mode, then moved to the advanced editor and back: nothing changes
      await tile.getByRole('button', { name: 'Modifier' }).click();
      if (!(await dlg.getByRole('radio', { name: 'est appuyé 2 fois' }).isChecked())) throw new Error('not read back');
      await dlg.getByRole('button', { name: 'Mode avancé' }).click();
      await dlg.getByText('Berry généré (lecture seule)').click();
      await dlg.locator('pre.code').getByText(/^\s+else$/m).waitFor();
      await dlg.getByRole('button', { name: 'Mode simplifié' }).click();
      if (!(await dlg.getByRole('radio', { name: 'est appuyé 2 fois' }).isChecked())) throw new Error('back in the simple mode');
      await save();
      if (JSON.stringify((await get()).autos.slice(base)) !== JSON.stringify(a)) throw new Error('changed by a round trip');
      // an automation the simple mode cannot say (a delay) opens in the advanced editor, the button is off
      await p.getByLabel('Active Entrée').waitFor();
      await p.locator('.tile', { hasText: 'Entrée' }).first().getByRole('button', { name: 'Modifier' }).click();
      await dlg.getByText('Berry généré (lecture seule)').waitFor();
      if (!(await dlg.getByRole('button', { name: 'Mode simplifié' }).isDisabled())) throw new Error('simple mode offered for a delay');
      await p.keyboard.press('Escape');
    } finally {
      await send('quiet?on=0');
    }
  });
  await test('pickers: every writable Tuya DP from the catalogue, Zigbee Dimmer with a value (free and guided)', async p => {
    await openFull(p);
    await p.getByRole('button', { name: 'Règles' }).click();
    const r3 = await rule(p, 3);
    await r3.getByRole('button', { name: 'Phrases' }).click();
    await r3.getByRole('button', { name: /Règle libre/ }).click();
    const dlg = p.getByRole('dialog');
    await dlg.getByRole('button', { name: /^Alors 1 :/ }).click();
    const pop = dlg.getByRole('listbox');
    await pop.getByRole('option', { name: 'countdown_1 (timer) … (0-86400)', exact: true }).waitFor({ timeout: 6000 });   // a DP no Matter binding names
    if (await pop.getByRole('option', { name: /scene_data_v2/ }).count()) throw new Error('a read-only DP is offered');
    await pop.getByRole('option', { name: 'Dimmer … (0-254)', exact: true }).click();
    const box = dlg.getByLabel('Alors 1', { exact: true });
    if ((await box.inputValue()) !== 'ZbSend {"device":"0x3C4D","send":{"Dimmer":127}}') throw new Error('Dimmer default: ' + await box.inputValue());
    await dlg.getByRole('button', { name: 'Terminé' }).click();
    await dlg.waitFor({ state: 'detached' });
    // the guided mode: the same value, asked in a field
    await r3.getByRole('button', { name: /Règle guidée/ }).click();
    const g = p.getByRole('dialog');
    await g.getByLabel('Appareil déclencheur').selectOption({ label: 'Lampe salon' });
    await g.getByRole('radio', { name: "il s'allume" }).check();
    await g.getByLabel('Appareil à commander 1').selectOption({ label: 'Zigbee · Lampe salon' });
    await g.getByLabel('Action 1').selectOption({ label: 'Dimmer … (0-254)' });
    await g.getByLabel('Valeur 1').fill('200');
    await g.getByText(/alors Lampe salon · Dimmer = 200/).waitFor();                         // the value in the command
    await p.keyboard.press('Escape');
  });
  await test('device pickers: Zigbee trigger and action, Tuya action, plain-language tile', async p => {
    await openFull(p);
    await p.getByRole('button', { name: 'Règles' }).click();
    const r3 = await rule(p, 3);
    await r3.getByRole('button', { name: 'Phrases' }).click();
    await r3.getByRole('button', { name: /Règle libre/ }).click();
    const dlg = p.getByRole('dialog');
    await dlg.waitFor();
    // in a small window (the report: about 520 px high) the list floats over the dialog, whole
    await p.setViewportSize({ width: 1000, height: 520 });
    await dlg.getByRole('button', { name: /^Alors 1 :/ }).click();
    const pop = dlg.getByRole('listbox');
    await pop.waitFor();
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'list-over-dialog.png') });
    const box = await pop.boundingBox();
    const hit = await p.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return !!(e && e.closest('.pop')); }, [box.x + box.width / 2, box.y + box.height / 2]);
    if (!(box.y >= 0 && box.y + box.height <= 520 && box.height >= 120 && hit)) throw new Error('list cut off or covered: ' + JSON.stringify(box));
    await p.keyboard.press('Escape');                                    // closes the list, not the dialog
    await pop.waitFor({ state: 'hidden' });
    await dlg.waitFor();
    // a Zigbee device attribute: the lamp's Power (the button offers Power too)
    await dlg.getByRole('button', { name: /^Quand :/ }).click();
    await dlg.locator('xpath=.//div[@class="pgroup"][normalize-space()="Zigbee · Lampe salon"]/following-sibling::button[normalize-space()="Power"][1]').click();
    await dlg.getByRole('button', { name: /^Quand : Lampe salon · Power/ }).waitFor();   // closed, it reads like the tile
    await dlg.getByLabel('Comparaison').selectOption('=');
    await dlg.getByLabel('Valeur').fill('1');
    await choose(dlg, 'Alors 1', 'basculer');                           // the first Then: switch the lamp over
    await dlg.getByRole('button', { name: 'Ajouter une commande' }).click();
    await choose(dlg, 'Alors 2', 'Lumière ventilateur · basculer');     // a Tuya device
    await dlg.getByRole('button', { name: 'Terminé' }).click();
    await r3.locator('.tile .chip', { hasText: 'Lampe salon · Power = 1' }).waitFor();             // plain language
    await r3.locator('.tile .chip', { hasText: /basculer Lampe salon/ }).waitFor();
    await r3.locator('.tile .chip', { hasText: /basculer .*\(DP 20\)/ }).waitFor();
    await r3.getByRole('button', { name: 'Enregistrer' }).click();
    await r3.getByText(/Enregistré/).waitFor({ timeout: 4000 });
    const text = await p.evaluate(async t => (await (await fetch('http://localhost:8384/api/rules?t=' + t)).json()).rules[2].text,
      '0123456789abcdef0123456789abcdef');
    const want = 'on ZbReceived#0x3C4D#Power=1 do Backlog ZbSend {"device":"0x3C4D","send":{"Power":"Toggle"}}; TuyaSend Ventilateur,20,toggle endon';
    if (text !== want) throw new Error('stored: ' + text);
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'pickers.png'), fullPage: true });
  });
  await test('guided mode: learn a trigger by pressing the button, pick what to do, or pick it all by hand', async p => {
    await openFull(p);
    await p.getByRole('button', { name: 'Règles' }).click();
    const r3 = await rule(p, 3);
    await r3.getByRole('button', { name: 'Phrases' }).click();
    const stored = () => p.evaluate(async t => (await (await fetch('http://localhost:8384/api/rules?t=' + t)).json()).rules[2].text,
      '0123456789abcdef0123456789abcdef');
    const before = await stored();
    await r3.getByRole('button', { name: /Règle guidée/ }).click();
    const dlg = p.getByRole('dialog');
    await dlg.waitFor();
    if (!(await dlg.getByRole('button', { name: 'Créer la règle' }).isDisabled())) throw new Error('an empty guided rule can be created');
    // learn: the button sends its message (a click: single, double or long), the interface writes the trigger from it
    await dlg.getByLabel('Appareil déclencheur').selectOption({ label: 'Bouton salon' });
    await dlg.getByRole('button', { name: /^Apprendre/ }).click();
    await dlg.getByText(/En attente d'un message/).waitFor();
    await dlg.getByText(/^Reçu : Bouton salon · Click = \w+/).waitFor({ timeout: 25000 });
    const click = (await dlg.getByText(/^Reçu : /).textContent()).match(/Click = (\w+)/)[1];
    if (!(await dlg.getByRole('radio', { name: 'Click = ' + click }).isChecked())) throw new Error('the value heard is not selected');
    // step 2 appears once the trigger is set; the sentence follows the choices
    await dlg.getByLabel('Appareil à commander 1').selectOption({ label: 'Zigbee · Lampe salon' });
    await dlg.getByLabel('Action 1').selectOption({ label: 'basculer' });
    await dlg.getByText(new RegExp('Quand Bouton salon · Click = ' + click + ', alors basculer Lampe salon')).waitFor();
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'guided.png') });
    await dlg.getByRole('button', { name: 'Créer la règle' }).click();
    await dlg.waitFor({ state: 'hidden' });
    await r3.locator('.tile .chip', { hasText: 'Click = ' + click }).last().waitFor();
    await r3.getByRole('button', { name: 'Enregistrer' }).click();
    await r3.getByText(/Enregistré/).waitFor({ timeout: 4000 });
    const want = 'on ZbReceived#0x1A2B#Click=' + click + ' do ZbSend {"device":"0x3C4D","send":{"Power":"Toggle"}} endon';
    if (!(await stored()).endsWith(want)) throw new Error('stored: ' + (await stored()));
    // by hand: a device, what happens to it in words, two actions; the free form takes over on request
    await r3.getByRole('button', { name: /Règle guidée/ }).click();
    await dlg.waitFor();
    await dlg.getByLabel('Appareil déclencheur').selectOption({ label: 'Lampe salon' });
    await dlg.getByRole('radio', { name: "il s'allume" }).check();
    await dlg.getByLabel('Appareil à commander 1').selectOption({ label: 'Zigbee · Lampe salon' });
    await dlg.getByLabel('Action 1').selectOption({ label: 'éteindre' });
    await dlg.getByRole('button', { name: 'Ajouter une autre action' }).click();
    await dlg.getByLabel('Appareil à commander 2').selectOption({ label: 'Tuya · Ventilateur' });
    await dlg.getByLabel('Action 2').selectOption({ label: 'Lumière ventilateur · allumer' });
    await dlg.getByText(/Quand Lampe salon · Power = 1, alors éteindre Lampe salon, allumer Ventilateur \(DP 20\)/).waitFor();
    await dlg.getByRole('button', { name: 'Passer en règle libre' }).click();    // leaves the guided dialog for an empty free-form block
    await dlg.getByText('Modifier la règle').waitFor();
    await p.keyboard.press('Escape');
  });
  await test('rules: an option clicked with an unsaved text asks to save first, nothing is lost', async p => {
    await openFull(p);
    await p.getByRole('button', { name: 'Règles' }).click();
    const r3 = await rule(p, 3);
    const flags = () => p.evaluate(async t => { const r = (await (await fetch('http://localhost:8384/api/rules?t=' + t)).json()).rules[2]; return { once: r.once, text: r.text }; },
      '0123456789abcdef0123456789abcdef');
    const was = await flags();
    const draft = was.text + ' on System#Boot do Var9 1 endon';
    await r3.getByRole('textbox').fill(draft);
    // refused: the text stays in the field, the option is not applied
    let asked = '';
    p.once('dialog', d => { asked = d.message(); d.dismiss(); });
    await r3.getByRole('checkbox', { name: 'une seule fois' }).click();
    if (!/non enregistrées/.test(asked)) throw new Error('no question asked: ' + asked);
    if ((await r3.getByRole('textbox').inputValue()).indexOf('Var9 1') < 0) throw new Error('the draft was lost on refusal');
    if ((await flags()).once !== was.once) throw new Error('the option was applied on refusal');
    // accepted: saved first, then the option; the new rule is still there
    p.once('dialog', d => d.accept());
    await r3.getByRole('checkbox', { name: 'une seule fois' }).click();
    await r3.getByText(/Enregistré/).waitFor({ timeout: 4000 });
    const now = await flags();
    if (now.once === was.once || now.text.indexOf('Var9 1') < 0) throw new Error('not saved or not applied: ' + JSON.stringify(now));
    if ((await (await rule(p, 3)).getByRole('textbox').inputValue()).indexOf('Var9 1') < 0) throw new Error('the new rule vanished');
    // an invalid draft is not saved: the user is told, nothing happens
    await r3.getByRole('textbox').fill('on System#Boot do');
    await r3.getByRole('checkbox', { name: 'une seule fois' }).click();
    await r3.getByText(/modifications non enregistrées et incorrectes/).waitFor();
    // put the flag and the text back
    await r3.getByRole('button', { name: 'Annuler' }).click();
    await r3.getByRole('checkbox', { name: 'une seule fois' }).click();
    await p.waitForFunction(async ([t, once]) => (await (await fetch('http://localhost:8384/api/rules?t=' + t)).json()).rules[2].once === once,
      ['0123456789abcdef0123456789abcdef', was.once]);
  });
  await test('rules: closing a section or leaving the screen with an unsaved text asks to save it', async p => {
    await openFull(p);
    await p.getByRole('button', { name: 'Règles' }).click();
    const text = n => p.evaluate(async ([t, n]) => (await (await fetch('http://localhost:8384/api/rules?t=' + t)).json()).rules[n - 1].text,
      ['0123456789abcdef0123456789abcdef', 3]);
    const r3 = await rule(p, 3);
    const head = p.getByRole('button', { name: /^Rule3/ });
    const was = await text();
    const ask = async (click, accept) => {
      let msg = '';
      p.once('dialog', d => { msg = d.message(); accept ? d.accept() : d.dismiss(); });
      await click();
      return msg;
    };
    // closing the section: refused, it stays open with the draft
    await r3.getByRole('textbox').fill(was + ' on System#Boot do Var8 1 endon');
    let msg = await ask(() => head.click(), false);
    if (!/^Rule3 .*non enregistrées/.test(msg)) throw new Error('no question: ' + msg);
    if ((await head.getAttribute('aria-expanded')) !== 'true') throw new Error('closed on refusal');
    if ((await r3.getByRole('textbox').inputValue()).indexOf('Var8 1') < 0) throw new Error('draft lost on refusal');
    // accepted: saved, then closed; reopened it holds the new rule
    await ask(() => head.click(), true);
    await head.and(p.locator('[aria-expanded=false]')).waitFor({ timeout: 6000 });
    if ((await text()).indexOf('Var8 1') < 0) throw new Error('not saved on closing');
    await head.click();
    const r3b = p.getByRole('region', { name: /^Rule3/ });
    if ((await r3b.getByRole('textbox').inputValue()).indexOf('Var8 1') < 0) throw new Error('the rule vanished');
    // leaving for another screen: an invalid text is reported, nothing moves
    await r3b.getByRole('textbox').fill('on System#Boot do');
    await p.getByRole('navigation').getByRole('button', { name: 'Événements' }).click();
    await r3b.getByText(/incorrectes/).waitFor();
    if ((await p.getByRole('navigation').getByRole('button', { name: 'Règles' }).getAttribute('aria-current')) !== 'page') throw new Error('left with an invalid text');
    // a valid one, refused: still on Rules with the draft; accepted: saved, and on the other screen
    await r3b.getByRole('textbox').fill(was);
    await r3b.getByRole('textbox').fill(was + ' on System#Boot do Var7 1 endon');
    await ask(() => p.getByRole('navigation').getByRole('button', { name: 'Événements' }).click(), false);
    if ((await r3b.getByRole('textbox').inputValue()).indexOf('Var7 1') < 0) throw new Error('draft lost on refusal');
    await ask(() => p.getByRole('navigation').getByRole('button', { name: 'Événements' }).click(), true);
    await p.getByRole('navigation').getByRole('button', { name: 'Événements' }).and(p.locator('[aria-current=page]')).waitFor();
    if ((await text()).indexOf('Var7 1') < 0) throw new Error('not saved on leaving');
    // nothing unsaved: no question
    await p.getByRole('navigation').getByRole('button', { name: 'Règles' }).click();
    await p.getByRole('navigation').getByRole('button', { name: 'Console' }).click();
    await p.getByRole('navigation').getByRole('button', { name: 'Console' }).and(p.locator('[aria-current=page]')).waitFor();
    // put the text back
    await p.getByRole('navigation').getByRole('button', { name: 'Règles' }).click();
    const r3c = await rule(p, 3);
    await r3c.getByRole('textbox').fill(was);
    await r3c.getByRole('button', { name: 'Enregistrer' }).click();
    await r3c.getByText(/Enregistré/).waitFor({ timeout: 4000 });
  });
  await test('sentence editor: several triggers (one block each), else if, device connected (Zigbee and Tuya)', async p => {
    await openFull(p);
    await p.getByRole('button', { name: 'Règles' }).click();
    const r3 = await rule(p, 3);
    await r3.getByRole('button', { name: 'Phrases' }).click();
    const text = () => p.evaluate(async t => (await (await fetch('http://localhost:8384/api/rules?t=' + t)).json()).rules[2].text,
      '0123456789abcdef0123456789abcdef');
    const was = await text();
    await r3.getByRole('button', { name: /Règle libre/ }).click();
    const dlg = p.getByRole('dialog');
    await dlg.waitFor();
    // trigger 1: a Zigbee lamp connecting (the third device offering "connecté": Bouton, Capteur, Lampe)
    await dlg.getByRole('button', { name: /^Quand :/ }).click();
    await dlg.getByRole('option', { name: 'connecté', exact: true }).nth(2).click();
    await dlg.getByRole('button', { name: /^Quand : Lampe salon · connecté/ }).waitFor();
    if (await dlg.getByLabel('Comparaison').count()) throw new Error('a device connecting still shows its comparison');
    // trigger 2: a minute of the clock; trigger 3: a Tuya device disconnecting (the seventh: Ventilateur)
    await dlg.getByRole('button', { name: 'Ajouter un déclencheur (ou)' }).click();
    await choose(dlg, 'Ou 2', 'Time#Minute');
    await dlg.getByLabel('Comparaison 2').selectOption('=');
    await dlg.getByLabel('Valeur 2').fill('5');
    await dlg.getByRole('button', { name: 'Ajouter un déclencheur (ou)' }).click();
    await dlg.getByRole('button', { name: /^Ou 3 :/ }).click();
    await dlg.getByRole('option', { name: 'déconnecté', exact: true }).nth(6).click();
    await dlg.getByRole('button', { name: /^Ou 3 : Ventilateur · déconnecté/ }).waitFor();
    // a condition, an else if and an else
    await write(dlg, 'Alors 1', 'Power1 on');
    await dlg.getByRole('checkbox', { name: 'Si', exact: true }).check();
    await dlg.getByLabel('Si', { exact: true }).last().fill('Var1==1');
    await dlg.getByRole('button', { name: 'Ajouter un « sinon si »' }).click();
    await dlg.getByLabel('Sinon si 1', { exact: true }).fill('Var1==2');
    await write(dlg, 'Alors (Sinon si 1) 1', 'Power2 on');
    await dlg.getByRole('checkbox', { name: 'Sinon', exact: true }).check();
    await write(dlg, 'Sinon 1', 'Power2 off');
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'elseif-triggers.png') });
    await dlg.getByRole('button', { name: 'Terminé' }).click();
    await dlg.waitFor({ state: 'hidden' });
    const tile = r3.locator('.tile').filter({ hasText: 'Lampe salon · connecté' });
    await tile.locator('.chip', { hasText: 'Time#Minute = 5' }).waitFor();
    await tile.locator('.chip', { hasText: 'Ventilateur · déconnecté' }).waitFor();
    await tile.locator('.chip', { hasText: 'Var1==2' }).waitFor();
    await r3.getByRole('button', { name: 'Enregistrer' }).click();
    await r3.getByText(/Enregistré/).waitFor({ timeout: 4000 });
    const body = 'if (Var1==1) Power1 on elseif (Var1==2) Power2 on else Power2 off endif endon';
    const want = 'on ZbState#ShortAddr=0x3C4D do ' + body + ' on Time#Minute=5 do ' + body + ' on TuyaDisconnected#Name=Ventilateur do ' + body;
    if (!(await text()).endsWith(want)) throw new Error('stored: ' + (await text()));
    // read back: one sentence with three triggers, not three tiles
    await r3.getByRole('button', { name: 'Texte' }).click();
    await r3.getByRole('button', { name: 'Phrases' }).click();
    const again = r3.locator('.tile').filter({ hasText: 'Lampe salon · connecté' });
    if ((await again.count()) !== 1 || (await again.locator('.chip').filter({ hasText: /connecté|Time#Minute|déconnecté/ }).count()) !== 3) throw new Error('not one sentence');
    // the text is left as it was
    await r3.getByRole('button', { name: 'Texte' }).click();
    await r3.getByRole('textbox').fill(was);
    await r3.getByRole('button', { name: 'Enregistrer' }).click();
    await r3.getByText(/Enregistré/).waitFor({ timeout: 4000 });
  });
  await test('conflicts: two rule sets toggling the same light on the same event', async p => {
    await openFull(p);
    await p.getByRole('button', { name: 'Règles' }).click();
    const off3 = (await rule(p, 3)).getByRole('button', { name: 'éteint' });         // Rule3 starts switched off
    if (await off3.count()) { await off3.click(); await (await rule(p, 3)).getByRole('button', { name: 'allumé' }).waitFor({ timeout: 4000 }); }
    const same = 'on Button1#State=3 do Power2 toggle endon';
    for (const n of [1, 3]) {
      const r = await rule(p, n);
      await r.getByRole('textbox').fill(same);
      await r.getByRole('button', { name: 'Enregistrer' }).click();
      await r.getByText(/Enregistré/).waitFor({ timeout: 4000 });
    }
    const banner = p.locator('.conflicts');
    await banner.getByText(/Règles qui peuvent se gêner \(1\)/).waitFor({ timeout: 4000 });
    await banner.getByText(/l'effet s'annule/).waitFor();
    await banner.getByText(/Rule1 · règle 1, Rule3 · règle 1/).waitFor();
    // the sets concerned carry a warning sign, wherever the page is scrolled to
    await p.getByRole('button', { name: /^Rule1/ }).getByRole('img', { name: /Règles qui peuvent se gêner/ }).waitFor();
    await p.getByRole('button', { name: /^Rule3/ }).getByRole('img', { name: /Règles qui peuvent se gêner/ }).waitFor();
    if (await p.getByRole('button', { name: /^Rule2/ }).getByRole('img').count()) throw new Error('warning on a rule set that does not clash');
    // a rule set that is switched off does not count
    const r3 = await rule(p, 3);
    await r3.getByRole('button', { name: 'allumé' }).click();
    await banner.waitFor({ state: 'detached', timeout: 4000 });
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'conflicts.png'), fullPage: true });
  });
  // ---- update of the .tapp: gateways on 8082 (releases) and 8083 (test builds) are one version behind
  const reset = (api, version, extra = '') => fetch(`http://localhost:${api}/__test/reset?version=${encodeURIComponent(version)}${extra}`);
  const manifest = (p, url, m) => p.route(noQuery(url), r => r.fulfill({ json: m, headers: { 'access-control-allow-origin': '*' } }));
  const tappRoute = p => p.route(noQuery(TAPP_URL), r => r.fulfill({ body: TAPP, contentType: 'application/octet-stream', headers: { 'access-control-allow-origin': '*' } }));
  const latest = (extra = {}) => ({ version: VERSION, size: TAPP.length, sha256: TAPP_SHA, tapp: `v${VERSION}/TasmoFlow.tapp`, ...extra });
  await test('update: a newer version shows a banner with a button over every screen; "Later" hides it', async p => {
    await reset(8386, '0.0.9');
    await p.route(CDN, r => r.fulfill(jsBody(APP)));
    await manifest(p, UPD, latest());
    await p.goto('http://localhost:8082/tf');
    await expectSource(p, 'github');
    const banner = p.getByRole('status').filter({ hasText: `disponible : ${VERSION}` });
    await banner.waitFor();
    await p.getByRole('button', { name: 'Règles', exact: true }).click();
    await banner.getByRole('button', { name: 'Mettre à jour' }).waitFor();
    await banner.getByRole('button', { name: 'Plus tard' }).click();
    await banner.waitFor({ state: 'detached', timeout: 2000 });
  });
  await test('update: one click, download, upload, checks, restart wait, the new version loads, its local copy follows', async p => {
    await reset(8386, '0.0.9', '&restart=2&copy=1');                      // a local copy is used before the update
    let github = 0;
    await p.route(CDN, r => { github++; r.fulfill(jsBody(APP)); });
    await gzRoute(p);
    await manifest(p, UPD, latest());
    await tappRoute(p);
    let dialogs = 0;
    p.on('dialog', d => { dialogs++; d.accept(); });
    await p.goto('http://localhost:8082/tf');
    await expectSource(p, 'local');
    await p.getByRole('button', { name: 'Mettre à jour' }).click();
    await p.getByText(/Redémarrage de la passerelle/).waitFor({ timeout: 10000 });
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'update-wait.png') });
    // the gateway answers again with the new version: the page reloads, and nothing is left to update;
    // its copy is the old version's: GitHub is loaded and the new copy saved by itself
    await p.waitForFunction(v => window.TASMOFLOW && window.TASMOFLOW.source === 'github' && window.TASMOFLOW.version === v, VERSION, { timeout: 30000 });
    if (dialogs) throw new Error('a confirmation was asked');
    for (let i = 0; i < 40 && await copyOf(8386) !== 1; i++) await wait(250);
    if (await copyOf(8386) !== 1) throw new Error('the local copy did not follow the update');
    await reset(8386, '0.0.9');
  });
  await test('update: a restart that does not end stops waiting and points to the Tasmota home page', async p => {
    await reset(8386, '0.0.9', '&never=1');
    await p.addInitScript(() => { window.__TF_UPDATE_WAIT = 5000; });
    await p.route(CDN, r => r.fulfill(jsBody(APP)));
    await manifest(p, UPD, latest());
    await tappRoute(p);
    await p.goto('http://localhost:8082/tf');
    await expectSource(p, 'github');
    await p.getByRole('button', { name: 'Mettre à jour' }).click();
    await p.getByText(/prend plus de temps que prévu/).waitFor({ timeout: 25000 });
    const href = await p.getByRole('link', { name: 'Accueil de Tasmota' }).getAttribute('href');
    if (!/^http:\/\/localhost\/$/.test(href)) throw new Error('home link: ' + href);
    await reset(8386, '0.0.9');
  });
  await test('update: a file whose hash is wrong is refused and nothing changes', async p => {
    await reset(8386, '0.0.9');
    await p.route(CDN, r => r.fulfill(jsBody(APP)));
    await manifest(p, UPD, latest({ sha256: '0'.repeat(64) }));
    await tappRoute(p);
    await p.goto('http://localhost:8082/tf');
    await expectSource(p, 'github');
    await p.getByRole('button', { name: 'Mettre à jour' }).click();
    await p.getByRole('alert').filter({ hasText: /contrôle d'intégrité/ }).waitFor({ timeout: 10000 });
    const st = await (await fetch('http://localhost:8386/api/status?t=0123456789abcdef0123456789abcdef')).json();
    if (st.tasmoflow !== '0.0.9') throw new Error('version changed: ' + st.tasmoflow);
  });
  await test('update: not enough room is said before the download, with the sizes', async p => {
    await reset(8386, '0.0.9', '&free=' + 30 * 1024);                     // 30 KB free, no .bak
    await p.route(CDN, r => r.fulfill(jsBody(APP)));
    await manifest(p, UPD, latest());
    let fetched = false;
    await p.route(noQuery(TAPP_URL), r => { fetched = true; r.abort(); });
    await p.goto('http://localhost:8082/tf');
    await expectSource(p, 'github');
    await p.getByRole('button', { name: 'Mettre à jour' }).click();
    const need = Math.ceil((TAPP.length + 20 * 1024) / 1024);
    await p.getByRole('alert').filter({ hasText: `Il faut ${need} Ko` }).filter({ hasText: '30 Ko sont disponibles' }).waitFor({ timeout: 10000 });
    if (fetched) throw new Error('the .tapp was downloaded although it cannot fit');
    await reset(8386, '0.0.9');
  });
  await test('update: the old .bak makes room when free space alone is short, and the update goes through', async p => {
    await reset(8386, '0.0.9', '&restart=1&free=' + 30 * 1024 + '&bak=83069');   // 30 KB free + an 81 KB .bak
    await p.route(CDN, r => r.fulfill(jsBody(APP)));
    await manifest(p, UPD, latest());
    await tappRoute(p);
    await p.goto('http://localhost:8082/tf');
    await expectSource(p, 'github');
    await p.getByRole('button', { name: 'Mettre à jour' }).click();
    await p.waitForFunction(v => window.TASMOFLOW && window.TASMOFLOW.source === 'github' && window.TASMOFLOW.version === v, VERSION, { timeout: 30000 });
    const r = await (await fetch('http://localhost:8386/api/update_check?t=0123456789abcdef0123456789abcdef&size=1000')).json();
    if (r.bak !== 83069 || r.tapp !== TAPP.length) throw new Error('after the update: ' + JSON.stringify(r));
    await reset(8386, '0.0.9');
  });
  await test('update, test channel: another commit is offered, the same one is not', async p => {
    await p.route(CDN, r => r.fulfill(jsBody(APP)));
    await manifest(p, DEVUPD, latest({ version: '0.1.0-dev.bbbbbbb', tapp: 'TasmoFlow.tapp' }));
    await p.goto('http://localhost:8083/tf');
    await expectSource(p, 'github');
    await p.getByRole('status').filter({ hasText: 'disponible : 0.1.0-dev.bbbbbbb' }).waitFor();
    const q = await p.context().newPage();
    await q.route(CDN, r => r.fulfill(jsBody(APP)));
    await manifest(q, DEVUPD, latest({ version: '0.1.0-dev.aaaaaaa', tapp: 'TasmoFlow.tapp' }));
    await q.goto('http://localhost:8083/tf');
    await q.waitForFunction(() => window.TASMOFLOW && window.TASMOFLOW.source === 'github', null, { timeout: 8000 });
  });
  await test('Zigbee card: Dimmer slider like a Tuya light, the lamp reports the value back', async p => {
    await openFull(p);
    const lamp = p.locator('article.card', { has: p.getByRole('heading', { name: 'Lampe salon', exact: true }) });
    await lamp.waitFor({ timeout: 6000 });
    const dim = lamp.getByRole('slider', { name: 'Intensité' });
    if ((await dim.inputValue()) !== String(Math.round(180 / 254 * 100))) throw new Error('slider at ' + await dim.inputValue());
    await dim.fill('50');
    const st = async () => (await (await fetch('http://localhost:8384/api/cmd?t=0123456789abcdef0123456789abcdef&c=ZbStatus3%200x3C4D')).json()).ZbStatus3[0].Dimmer;
    for (let i = 0; i < 30 && (await st()) !== 127; i++) await wait(100);
    if ((await st()) !== 127) throw new Error('ZbSend Dimmer not sent: ' + (await st()));
    await lamp.getByRole('slider', { name: 'Température de couleur' }).count().then(n => { if (n) throw new Error('CT slider without CT'); });
  });
  await test('Zigbee details sheet: identity from ZbStatus3, link, attributes with their source, rules naming it', async p => {
    const api = c => fetch('http://localhost:8384/api/cmd?t=0123456789abcdef0123456789abcdef&c=' + encodeURIComponent(c)).then(r => r.json());
    await api('Rule3 on ZbReceived#0x3C4D#Dimmer>100 do Power1 on endon');
    await openFull(p);
    const lamp = p.locator('article.card', { has: p.getByRole('heading', { name: 'Lampe salon', exact: true }) });
    await lamp.waitFor({ timeout: 6000 });
    await lamp.getByRole('button', { name: 'Détails Lampe salon' }).click();
    const dlg = p.getByRole('dialog');
    await dlg.getByText('0x00124B003C4DAB12').waitFor({ timeout: 4000 });                     // the IEEE address, from ZbStatus3
    await dlg.getByText('TRADFRI bulb E27').first().waitFor();
    await dlg.getByText('routeur', { exact: true }).waitFor();
    await dlg.getByText('Attributs (2)').waitFor();
    const row = a => dlg.locator('table.sheet tr', { has: p.locator('td:first-child', { hasText: new RegExp('^' + a + '$') }) });
    await row('Dimmer').getByText('Rule3 (déclencheur)').waitFor();
    await row('Dimmer').getByText('passerelle').waitFor();
    await dlg.locator('.sheet-rules').getByText(/^Rule3 · 1 référence · inactive$/).waitFor({ timeout: 4000 });
    await api('ZbSend {"device":"0x3C4D","send":{"Power":"Toggle"}}');                         // the lamp answers: an event
    await row('Power').getByText(/^événement /).waitFor({ timeout: 4000 });
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'zigbee-sheet.png') });
    await dlg.getByRole('button', { name: 'Terminé' }).click();
    await dlg.waitFor({ state: 'detached' });
    // a sensor on battery: its battery in the link, its readings as rows
    const sensor = p.locator('article.card', { has: p.getByRole('heading', { name: 'Capteur bureau', exact: true }) });
    await sensor.getByRole('button', { name: 'Détails Capteur bureau' }).click();
    await dlg.getByText('64 %').waitFor({ timeout: 4000 });
    await row('Temperature').getByText(/^\d+(\.\d+)?$/).waitFor();                            // a reading (the simulator changes it)
    await dlg.getByText('Aucune règle ne le cite.').waitFor();
    await dlg.getByRole('button', { name: 'Terminé' }).click();
    await api('Rule3 "');
  });
  await test('Tuya details sheet: identity, every DP with its code, use and source, no key', async p => {
    await openFull(p);
    const lamp = p.locator('article.card', { has: p.getByRole('heading', { name: 'Lampe bureau', exact: true }) });
    await lamp.waitFor({ timeout: 6000 });
    await lamp.getByRole('button', { name: 'Détails Lampe bureau' }).click();
    const dlg = p.getByRole('dialog');
    await dlg.getByText('00000000000000lamp01').waitFor({ timeout: 4000 });                 // the id, from TuyaConfig
    await dlg.getByText('Points de données (6)').waitFor();
    const row = dp => dlg.locator('table.sheet tr', { has: p.locator('td:first-child', { hasText: new RegExp('^' + dp + '$') }) });
    await row(22).getByText('bright_value_v2').waitFor();
    await row(22).getByText('Matter · Lampe bureau (bri) · hors Matter').waitFor();          // binding disabled: still says what the DP is
    await row(22).getByText('passerelle').waitFor();                                           // from TuyaStatus
    if ((await row(26).textContent()).includes('passerelle')) throw new Error('DP 26 has a value before any event');
    await p.evaluate(t => fetch('http://localhost:8384/api/cmd?t=' + t + '&c=' + encodeURIComponent('TuyaSend Lampe bureau,26,30')), '0123456789abcdef0123456789abcdef');
    await row(26).getByText(/^événement /).waitFor({ timeout: 4000 });                          // a DP the gateway does not keep, seen in an event
    await row(26).getByText('30', { exact: true }).waitFor();
    // product: no product id yet, matched on the DPs alone; Identify runs TuyaScan and keeps the id
    await dlg.getByRole('link', { name: 'CCT lightbulb' }).waitFor({ timeout: 4000 });
    await dlg.getByText(/probable, 6\/6 DP\)/).waitFor();
    await row(22).getByText('light · brightness · integer 10-1000').waitFor();
    await dlg.getByRole('button', { name: 'Identifier (découverte de 10 s)' }).click();
    await dlg.getByText('keyLAMP000000001').waitFor({ timeout: 6000 });
    await dlg.getByText(/même identifiant produit/).first().waitFor();
    if (!(await p.evaluate(() => localStorage.getItem('tf-product-keys') || '')).includes('keyLAMP000000001')) throw new Error('product id not kept');
    if (/\*\*\*|"key"/.test(await dlg.textContent())) throw new Error('the masked key is shown');
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'tuya-sheet.png') });
    await p.setViewportSize({ width: 360, height: 740 });
    const box = await dlg.boundingBox();
    if (box.x < 0 || box.x + box.width > 361) throw new Error('sheet wider than a phone: ' + JSON.stringify(box));
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'tuya-sheet-mobile.png') });
    await dlg.getByRole('button', { name: 'Terminé' }).click();
    await dlg.waitFor({ state: 'detached' });
    // a reading, divided, with its unit
    const clamp = p.locator('article.card', { has: p.getByRole('heading', { name: 'Pince', exact: true }) });
    await clamp.getByRole('button', { name: 'Détails Pince' }).click();
    await dlg.locator('table.sheet tr', { hasText: 'Capteur · Total energie' }).getByText('12.34 kWh').waitFor({ timeout: 4000 });
    await dlg.getByText(/Aucun code connu/).waitFor();
    await dlg.getByRole('button', { name: 'Terminé' }).click();
  });
  await test('Tuya: cards, switches, slider, readings, event back, offline device', async p => {
    await openFull(p);
    const fan = p.locator('article.card', { has: p.getByRole('heading', { name: 'Ventilateur', exact: true }) });
    await fan.waitFor({ timeout: 6000 });
    // the configuration is read device by device, never the whole tuya.json
    const reads = await (await fetch('http://localhost:8384/__test/tuyaconfig')).json();
    if (reads.whole || !reads.one) throw new Error('TuyaConfig requests ' + JSON.stringify(reads));
    await fan.getByRole('button', { name: 'Lumière ventilateur · éteint' }).click();
    await fan.getByRole('button', { name: 'Lumière ventilateur · allumé' }).waitFor({ timeout: 4000 });   // state comes back through the event stream
    await fan.getByLabel('Vitesse').fill('5');
    await p.waitForFunction(async t => {
      const r = await (await fetch('http://localhost:8384/api/cmd?t=' + t + '&c=TuyaStatus%20Ventilateur')).json();
      return r.TuyaStatus.Ventilateur.Dps['62'] === 5;      // the slider's TuyaSend reached the driver
    }, '0123456789abcdef0123456789abcdef', { timeout: 4000 });
    await p.getByText(/Total puissance\s*592 W/).waitFor({ timeout: 2000 });
    const door = p.locator('article.card', { has: p.getByRole('heading', { name: 'Entrée-Porche' }) });
    await door.getByText('déconnecté').waitFor({ timeout: 2000 });
    // a device lost, then back: the card follows the driver's connection events, without Refresh
    await fetch('http://localhost:8384/__test/tuyaconn?name=Ventilateur&on=0');
    await fan.getByText(/· déconnecté$/).waitFor({ timeout: 4000 });
    if (!await fan.getByRole('button').first().isDisabled()) throw new Error('controls enabled on a disconnected device');
    await fetch('http://localhost:8384/__test/tuyaconn?name=Ventilateur&on=1');
    await fan.getByText(/· connecté$/).waitFor({ timeout: 4000 });
    // cut at the wall, not known by the driver yet: Done, then no event; the card says so after 5 s,
    // and the next command the device answers clears it
    await new Promise(r => setTimeout(r, 600));       // the slider's event (0.4 s) is in: it would count as an answer
    await fetch('http://localhost:8384/__test/tuyasilent?name=Ventilateur');
    await fan.getByRole('button', { name: /^Lumière ventilateur/ }).click();
    if (await fan.getByRole('alert').count()) throw new Error('no-reply message before the delay');
    await fan.getByRole('alert').filter({ hasText: "n'a pas répondu" }).waitFor({ timeout: 7000 });
    await fetch('http://localhost:8384/__test/tuyasilent?name=');
    await fan.getByRole('button', { name: /^Lumière ventilateur/ }).click();
    await p.waitForFunction(() => {
      const c = [...document.querySelectorAll('article.card')].find(a => a.querySelector('h3') && a.querySelector('h3').textContent === 'Ventilateur');
      return !c.querySelector('[role=alert]');
    }, null, { timeout: 4000 });
    await new Promise(r => setTimeout(r, 5500));      // answered: no message once the delay is over
    if (await fan.getByRole('alert').count()) throw new Error('no-reply message for a device that answered');
    const lamp = p.locator('article.card', { has: p.getByRole('heading', { name: 'Lampe bureau' }) });
    // light2, white only: brightness and colour temperature in one panel (no tabs, no wheel); a change
    // while the lamp is in a scene sends the white mode first
    const lampDps = () => p.evaluate(async t => {
      const r = await (await fetch('http://localhost:8384/api/cmd?t=' + t + '&c=TuyaStatus%20Lampe%20bureau')).json();
      return r.TuyaStatus['Lampe bureau'].Dps;
    }, '0123456789abcdef0123456789abcdef');
    const lampUntil = async (f, what) => { for (let i = 0; i < 40; i++) { if (f(await lampDps())) return; await p.waitForTimeout(100); } throw new Error(what + ' ' + JSON.stringify(await lampDps())); };
    await lamp.getByLabel('Luminosité').waitFor();
    const dial = lamp.getByRole('slider', { name: 'Température de couleur' });
    await dial.waitFor();
    if (await lamp.getByRole('tab').count() || await lamp.getByRole('slider', { name: 'Teinte' }).count()) throw new Error('light2 shows colour controls');
    const lb = await dial.boundingBox();
    const arc = (deg, k = 0.4) => [lb.x + lb.width / 2 + Math.sin(deg * Math.PI / 180) * lb.width * k, lb.y + lb.height / 2 - Math.cos(deg * Math.PI / 180) * lb.height * k];
    await p.mouse.click(...arc(0));                                          // top of the open ring: 50 %
    await lampUntil(d => d['23'] === 500, 'colour temperature at the top of the arc');
    await p.mouse.click(...arc(100));                                        // right side, past the middle: warm to cool
    await lampUntil(d => d['23'] > 700, 'colour temperature on the right');
    await p.mouse.click(...arc(160));                                        // in the gap, right of centre: the cool end
    await lampUntil(d => d['23'] === 1000, 'gap snaps to the cool end');
    await p.mouse.click(...arc(-160));                                       // in the gap, left of centre: the warm end
    await lampUntil(d => d['23'] === 0, 'gap snaps to the warm end');
    await lamp.locator('[role=slider][aria-valuenow="0"]').waitFor({ timeout: 4000 });   // the event came back: the card shows it
    await dial.focus();
    await p.keyboard.press('ArrowRight');                                    // +5 %
    await lampUntil(d => d['23'] === 50, 'arrow key');
    await lamp.getByLabel('Luminosité').fill('50');
    await lampUntil(d => d['22'] === 500, 'light2 brightness');
    await p.evaluate(async t => { await fetch('http://localhost:8384/api/cmd?t=' + t + '&c=' + encodeURIComponent('TuyaSend Lampe bureau,21,"scene"')); }, '0123456789abcdef0123456789abcdef');
    await lampUntil(d => d['21'] === 'scene', 'scene mode set');
    await p.waitForTimeout(800);                                             // the card learns the new mode from the event stream
    await lamp.getByLabel('Luminosité').fill('20');                          // leaves the scene for white (20 % of 1-100 = raw 200)
    await lampUntil(d => d['21'] === 'white' && d['22'] === 200, 'white mode then brightness');
    // light3, like the Tuya app: tabs White / Colour follow the device's mode; in colour, a hue wheel and
    // two sliders (colour_data_v2 = hhhhssssvvvv); in white, the brightness
    const garland = p.locator('article.card', { has: p.getByRole('heading', { name: 'Guirlande', exact: true }) });
    const dps = () => p.evaluate(async t => {
      const r = await (await fetch('http://localhost:8384/api/cmd?t=' + t + '&c=TuyaStatus%20Guirlande')).json();
      return r.TuyaStatus.Guirlande.Dps;
    }, '0123456789abcdef0123456789abcdef');
    const until = async (f, what) => { for (let i = 0; i < 40; i++) { if (f(await dps())) return; await p.waitForTimeout(100); } throw new Error(what + ' ' + JSON.stringify(await dps())); };
    const tab = n => garland.getByRole('tab', { name: n });
    if ((await tab('Couleur').getAttribute('aria-selected')) !== 'true') throw new Error('colour tab not selected in colour mode');
    const wheel = garland.getByRole('slider', { name: 'Teinte' });
    const box = await wheel.boundingBox();
    const ring = (deg) => [box.x + box.width / 2 + Math.cos(deg * Math.PI / 180) * box.width * 0.4, box.y + box.height / 2 - Math.sin(deg * Math.PI / 180) * box.height * 0.4];
    await p.mouse.click(...ring(0));                                         // right: hue 0, saturation and value kept
    await until(d => d['24'] === '000003e803e8' && d['21'] === 'colour', 'hue 0');
    await garland.locator('[role=slider][aria-valuenow="0"]').waitFor({ timeout: 4000 });
    // no flicker: the device's event comes 0.4 s after the command (simulator), the card keeps the new hue meanwhile
    await p.evaluate(() => { window.__hues = []; const w = document.querySelector('[aria-label=Teinte]');
      new MutationObserver(() => window.__hues.push(w.getAttribute('aria-valuenow') + '@' + Math.round(performance.now() % 100000))).observe(w, { attributes: true, attributeFilter: ['aria-valuenow'] }); });
    await p.mouse.click(...ring(90));                                        // top: hue 90
    await until(d => d['24'] === '005a03e803e8', 'hue 90');
    await garland.locator('[role=slider][aria-valuenow="90"]').waitFor({ timeout: 4000 });   // the event came back: the card shows it
    await p.waitForTimeout(1200);
    const hues = await p.evaluate(() => window.__hues);
    if (!hues.length || hues.some(h => !h.startsWith('90@'))) throw new Error('hue flickers: ' + hues);
    await garland.getByLabel('Saturation').fill('50');
    await until(d => d['24'] === '005a01f403e8', 'saturation 50 %');
    await garland.getByText('50 %').first().waitFor({ timeout: 4000 });
    await garland.getByLabel('Luminosité').fill('50');
    await until(d => d['24'] === '005a01f4' + (500).toString(16).padStart(4, '0'), 'value 50 %');
    await tab('Blanc').click();                                              // white: the tab follows the mode the device reports
    await until(d => d['21'] === 'white', 'white mode');
    await tab('Blanc').and(p.locator('[aria-selected=true]')).waitFor({ timeout: 4000 });
    await garland.getByLabel('Luminosité').fill('50');                       // white brightness, DP 22 (10..1000)
    await until(d => d['22'] === 500, 'white brightness');
    if (await garland.getByRole('slider', { name: 'Teinte' }).count()) throw new Error('hue wheel in the white tab');
    await tab('Couleur').click();
    await until(d => d['21'] === 'colour', 'back to colour mode');
    // lamp off: the options are hidden, the power button stays; on again: they are back
    await garland.getByRole('button', { name: 'Guirlande · allumé' }).click();
    await garland.getByRole('button', { name: 'Guirlande · éteint' }).waitFor({ timeout: 4000 });
    if (await garland.getByRole('tab').count() || await garland.getByRole('slider').count()) throw new Error('options shown while the lamp is off');
    await garland.getByRole('button', { name: 'Guirlande · éteint' }).click();
    await garland.getByRole('tab', { name: 'Couleur' }).waitFor({ timeout: 4000 });
    await lamp.getByRole('button', { name: 'Lampe bureau · allumé' }).click();
    await lamp.getByRole('button', { name: 'Lampe bureau · éteint' }).waitFor({ timeout: 4000 });
    if (await lamp.getByRole('slider').count()) throw new Error('light2 options shown while the lamp is off');
    await lamp.getByRole('button', { name: 'Lampe bureau · éteint' }).click();
    await lamp.getByRole('slider', { name: 'Température de couleur' }).waitFor({ timeout: 4000 });
    // a name with a comma: controlled by its id; without a known id: readings only, no control
    const tv = p.locator('article.card', { has: p.getByRole('heading', { name: 'Salon, TV', exact: true }) });
    await tv.getByRole('button', { name: 'TV · éteint' }).click();
    await tv.getByRole('button', { name: 'TV · allumé' }).waitFor({ timeout: 4000 });
    const kitchen = p.locator('article.card', { has: p.getByRole('heading', { name: 'Cuisine, bas', exact: true }) });
    await kitchen.waitFor();
    // (it can still be renamed: TuyaRename splits at the last comma, and its details read)
    if (await kitchen.getByRole('button', { name: /^(?!Renommer|Détails)/ }).count()) throw new Error('a device that cannot be addressed offers a control');
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'tuya.png'), fullPage: true });
  });
  await test('drivers starting (full): notes, functions off, looks again by itself, then on', async p => {
    await p.route(CDN, r => r.fulfill(jsBody(APP)));
    await p.goto('http://localhost:8084/tf');
    await p.waitForFunction(() => window.TASMOFLOW && window.TASMOFLOW.source === 'github', null, { timeout: 8000 });
    const note = n => p.getByRole('status').filter({ hasText: new RegExp(n + ' démarre') });
    await note('Zigbee').waitFor({ timeout: 4000 });
    if (!(await p.getByRole('button', { name: /^Appairer/ }).isDisabled())) throw new Error('pairing offered while Zigbee starts');
    await p.getByText('la page se met à jour toute seule').first().waitFor();
    // Zigbee comes up (3 s), the next look (every 5 s) enables it without a click; Tuya still waits (7 s)
    await p.getByRole('button', { name: /^Appairer/ }).waitFor({ state: 'visible' });
    await p.locator('article.card', { has: p.getByRole('heading', { name: 'Lampe salon' }) }).waitFor({ timeout: 9000 });
    if (await p.getByRole('button', { name: /^Appairer/ }).isDisabled()) throw new Error('pairing still off');
    await note('Zigbee').waitFor({ state: 'detached', timeout: 2000 });
    await note('Tuya').waitFor({ timeout: 2000 });
    await p.locator('article.card', { has: p.getByRole('heading', { name: 'Ventilateur', exact: true }) }).waitFor({ timeout: 12000 });
    await note('Tuya').waitFor({ state: 'detached', timeout: 2000 });
  });
  await test('Tuya disabled (full): note, no card, nothing polled', async p => {
    await p.route(CDN, r => r.fulfill(jsBody(APP)));
    await p.goto('http://localhost:8085/tf');
    await p.waitForFunction(() => window.TASMOFLOW && window.TASMOFLOW.source === 'github', null, { timeout: 8000 });
    await p.getByRole('status').filter({ hasText: 'Tuya est désactivé' }).waitFor({ timeout: 4000 });
    await wait(1500);
    let polled = 0;
    p.on('request', r => { if (/TuyaEnable|api\/status/.test(decodeURIComponent(r.url()) + (r.postData() || ''))) polled++; });
    await wait(6500);
    if (polled) throw new Error('driver state read again while nothing starts');
    if (await p.getByRole('heading', { name: 'Ventilateur' }).count()) throw new Error('Tuya device shown');
    if (await p.getByRole('button', { name: /^Appairer/ }).isDisabled()) throw new Error('Zigbee is up, pairing must be on');
  });
  await test('several gateways: bad link, add, test, use, still there after reload, remove', async p => {
    await openFull(p);
    await p.getByRole('heading', { name: 'Tuya' }).waitFor({ timeout: 6000 });
    await p.getByRole('button', { name: 'Passerelles' }).click();
    const link = p.getByLabel('Lien de connexion').last();
    await link.fill('pas un lien');
    await p.locator('form button[type=submit]').click();
    await p.getByRole('alert').waitFor({ timeout: 2000 });
    await p.getByLabel('Nom', { exact: true }).fill('Chambre');
    await link.fill('localhost:8385#' + TOKEN_B);
    await p.locator('form button[type=submit]').click();
    await p.getByRole('button', { name: 'Tester' }).click();
    await p.getByText(/joignable · Passerelle B/).waitFor({ timeout: 6000 });
    await p.getByRole('button', { name: 'Utiliser' }).click();
    await p.getByRole('combobox', { name: 'Passerelle' }).waitFor();
    await p.locator('header .gw', { hasText: 'Passerelle B' }).waitFor({ timeout: 6000 });
    await p.getByRole('button', { name: 'Appareils' }).click();
    await cards(p);
    await wait(800);
    if (await p.getByRole('heading', { name: 'Tuya' }).count()) throw new Error('Tuya shown on a gateway without the driver');
    await p.reload();
    await p.getByRole('combobox', { name: 'Passerelle' }).waitFor({ timeout: 6000 });
    await p.getByRole('button', { name: 'Passerelles' }).click();
    p.once('dialog', d => d.accept());
    await p.getByRole('button', { name: 'Supprimer' }).click();
    await p.getByText('Aucune autre passerelle').waitFor({ timeout: 2000 });
  });
  {
    const ctx = await browser.newContext({ locale: 'fr-FR', viewport: { width: 360, height: 760 }, colorScheme: 'dark' });
    const p = await ctx.newPage();
    await openFull(p);
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    results.push(['mobile 360 px without overflow', !overflow]);
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'mobile-dark.png'), fullPage: true });
    // the Rules screen on a phone: tabs, tiles, and the dialog stay inside the screen
    try {
      await p.getByRole('button', { name: 'Règles' }).click();
      const panel = await rule(p, 1);
      await panel.getByRole('button', { name: 'Phrases' }).click();
      await panel.locator('.tile').first().waitFor();
      const tilesOverflow = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'mobile-rules.png'), fullPage: true });
      await panel.getByRole('button', { name: 'Modifier' }).first().click();
      await p.getByRole('dialog').waitFor();
      const box = await p.getByRole('dialog').boundingBox();
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'mobile-dialog.png') });
      results.push(['mobile 360 px: rules tiles and dialog inside the screen', !tilesOverflow && box.x >= 0 && box.x + box.width <= 360]);
      // the guided dialog, filled as far as it goes (device, what happens, two actions), also fits
      await p.keyboard.press('Escape');
      await panel.getByRole('button', { name: /Règle guidée/ }).click();
      const g = p.getByRole('dialog');
      await g.waitFor();
      await g.getByLabel('Appareil déclencheur').selectOption({ label: 'Lampe salon' });
      await g.getByRole('radio', { name: "il change d'état (allumé ou éteint)" }).check();
      await g.getByLabel('Appareil à commander 1').selectOption({ label: 'Tuya · Ventilateur' });
      await g.getByLabel('Action 1').selectOption({ label: 'Lumière ventilateur · allumer' });
      await g.getByRole('button', { name: 'Ajouter une autre action' }).click();
      const gbox = await g.boundingBox();
      const gover = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'mobile-guided.png') });
      results.push(['mobile 360 px: guided dialog inside the screen', !gover && gbox.x >= 0 && gbox.x + gbox.width <= 360]);
      // the simple mode of the automations, with a condition and an else (the longest form), also fits
      await p.keyboard.press('Escape');
      await p.getByRole('button', { name: /^Automatisations/ }).click();
      await p.getByRole('button', { name: /Nouvelle automatisation/ }).click();
      const sm = p.getByRole('dialog');
      await sm.getByLabel('Appareil', { exact: true }).selectOption({ label: 'Bouton salon' });
      await sm.getByRole('checkbox', { name: 'Si', exact: true }).check();
      await sm.getByLabel('Appareil 1', { exact: true }).selectOption({ label: 'Lampe salon' });
      await sm.getByRole('button', { name: 'Ajouter un « sinon »' }).click();
      const sbox = await sm.boundingBox();
      const sover = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      const inner = await sm.evaluate(d => d.scrollWidth > d.clientWidth);
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'mobile-simple.png') });
      results.push(['mobile 360 px: simple mode dialog inside the screen', !sover && !inner && sbox.x >= 0 && sbox.x + sbox.width <= 360]);
    } catch (e) { results.push(['mobile 360 px: rules tiles and dialog inside the screen', false, e.message.split('\n')[0]]); }
    await ctx.close();
  }

  await test('gateway restart while a page is open: the events that follow are shown, not dropped as repeats', async p => {
    await p.route(CDN, r => r.fulfill(jsBody(APP)));
    await p.goto('http://localhost:8087/tf');
    await cards(p);
    await fetch('http://localhost:8391/__test/restart?n=30');             // 30 events seen before the restart
    await wait(1500);
    await fetch('http://localhost:8391/__test/restart?go=1');            // counter back to 0, 2 s without answer
    await p.getByText('reconnexion…').waitFor({ timeout: 5000 });
    await p.getByText('en direct').waitFor({ timeout: 15000 });
    const lamp = () => p.locator('article.card', { has: p.getByRole('heading', { name: 'Lampe salon' }) });
    const before = /Power 1/.test((await lamp().innerText()).replace(/\n/g, ' '));
    await lamp().getByRole('button', { name: 'Basculer' }).click();      // its new state comes back as event 1, 2 or 3
    await p.waitForFunction(on => {
      const c = [...document.querySelectorAll('article.card')].find(a => a.textContent.includes('Lampe salon'));
      return /Power 1/.test(c.innerText.replace(/\n/g, ' ')) === on;
    }, !before, { timeout: 4000 });
  });

  await test('a fourth interface: the oldest one stops, says why, and resumes on request (no endless turns)', async p => {
    await fetch('http://localhost:8384/__test/reset?feeds=1');
    const open = async q => { await q.route(CDN, r => r.fulfill(jsBody(APP))); await q.goto('http://localhost:8080/tf'); await cards(q); await q.getByText('en direct').waitFor({ timeout: 5000 }); };
    await open(p);
    const others = [];
    for (let i = 0; i < 3; i++) { const q = await p.context().newPage(); await open(q); others.push(q); }
    await p.getByText(/ne reçoit plus les changements en direct/).waitFor({ timeout: 5000 });
    await p.getByText('en pause').waitFor();
    await wait(4000);                                    // no automatic reconnection: the others keep their stream
    for (const q of others) if (!(await q.getByText('en direct').isVisible())) throw new Error('another page lost its stream');
    if (!(await p.getByText('en pause').isVisible())) throw new Error('the stopped page reconnected by itself');
    await p.getByRole('button', { name: 'Reprendre' }).click();
    await p.getByText('en direct').waitFor({ timeout: 5000 });
    await others[0].getByText('en pause').waitFor({ timeout: 5000 });       // now the oldest
    for (const q of others.slice(1)) if (!(await q.getByText('en direct').isVisible())) throw new Error('a newer page was stopped');
  });

  // renaming, on its own simulated gateway (SetOption83 on): the rules that name the device follow
  const RN = 'http://localhost:8392';
  const rnCmd = c => fetch(RN + '/api/cmd?t=0123456789abcdef0123456789abcdef&c=' + encodeURIComponent(c)).then(r => r.json());
  const rnRule = async n => (await (await fetch(RN + '/api/rules?t=0123456789abcdef0123456789abcdef')).json()).rules[n - 1].text;
  const openRn = async p => { await p.route(CDN, r => r.fulfill(jsBody(APP))); await p.goto('http://localhost:8088/tf'); await cards(p); };
  const rename = async (p, card, to, ruleLabel) => {
    await p.getByRole('button', { name: 'Renommer ' + card, exact: true }).click();
    const dlg = p.getByRole('dialog');
    await dlg.getByLabel('Nouveau nom').fill(to);
    if (ruleLabel) await dlg.getByText(ruleLabel).waitFor({ timeout: 4000 });
    await dlg.getByRole('button', { name: 'Renommer', exact: true }).click();
    await dlg.waitFor({ state: 'detached', timeout: 6000 });
  };

  await test('SetOption83 on: a name with a space is offered, a trigger by address is flagged and fixed', async p => {
    await rnCmd('Rule3 on ZbReceived#0x5E6F#Temperature>25 do Power1 on endon');
    await openRn(p);
    await p.getByRole('button', { name: 'Règles' }).click();
    const r3 = await rule(p, 3);
    await r3.getByRole('button', { name: 'Phrases' }).click();
    await r3.locator('.tile').getByText(/désigne Capteur bureau par son nom/).waitFor({ timeout: 4000 });
    await r3.getByRole('button', { name: 'Modifier' }).click();
    const dlg = p.getByRole('dialog');
    await dlg.getByRole('button', { name: 'Corriger le déclencheur' }).click();
    if (await dlg.getByText(/désigne Capteur bureau par son nom/).count()) throw new Error('warning still shown after the fix');
    await dlg.getByRole('button', { name: 'Terminé' }).click();
    await r3.getByRole('button', { name: 'Enregistrer' }).click();
    for (let i = 0; i < 40 && !(await rnRule(3)).includes('#Capteur bureau#'); i++) await wait(100);
    const text = await rnRule(3);
    if (text !== 'on ZbReceived#Capteur bureau#Temperature>25 do Power1 on endon') throw new Error('Rule3: ' + text);
    await rnCmd('Rule3 "');
  });

  await test('rename a Zigbee device: ZbName, then its triggers (SetOption83 on) and ZbSend in the rules', async p => {
    await rnCmd('Rule3 on ZbReceived#Capteur_bureau#Temperature>25 do ZbSend {"device":"Capteur bureau","send":{"Power":1}} endon');
    await openRn(p);
    await p.getByRole('button', { name: 'Renommer Capteur bureau', exact: true }).click();
    const dlg = p.getByRole('dialog');
    await dlg.getByLabel('Nouveau nom').fill('lampe SALON');
    await dlg.getByRole('alert').filter({ hasText: 'déjà pris' }).waitFor();
    if (await dlg.getByRole('button', { name: 'Renommer', exact: true }).isEnabled()) throw new Error('a used name can be saved');
    await dlg.getByLabel('Nouveau nom').fill('Capteur, bureau');
    await dlg.getByRole('alert').filter({ hasText: 'virgule' }).waitFor();
    await dlg.getByLabel('Nouveau nom').fill('Capteur #2');
    await dlg.getByText(/ne pourront plus|ne seront plus utilisables/).waitFor();     // a #, SetOption83 on
    await dlg.getByRole('button', { name: 'Fermer' }).click();
    await rename(p, 'Capteur bureau', 'Capteur_bureau', 'Rule3 (1)');                 // ZbSend by name
    await p.getByRole('heading', { name: 'Capteur_bureau' }).waitFor({ timeout: 4000 });
    await rename(p, 'Capteur_bureau', 'Bureau', 'Rule3 (2)');                         // trigger and ZbSend
    await p.getByRole('heading', { name: 'Bureau', exact: true }).waitFor({ timeout: 4000 });
    const text = await rnRule(3);
    if (text !== 'on ZbReceived#Bureau#Temperature>25 do ZbSend {"device":"Bureau","send":{"Power":1}} endon') throw new Error('Rule3: ' + text);
    const d = await (await fetch(RN + '/api/devices?t=0123456789abcdef0123456789abcdef')).json();
    if (d.find(x => x.addr === '0x5E6F').name !== 'Bureau') throw new Error('ZbName not sent');
  });

  await test('rename a Tuya device: TuyaRename, Matter endpoint kept, TuyaSend and TuyaConnected in the rules', async p => {
    await rnCmd('Rule2 on TuyaConnected#Name=Pince do TuyaSend Pince,1,true endon');
    await openRn(p);
    const card = p.locator('article.card', { has: p.getByRole('heading', { name: 'Pince', exact: true }) });
    await card.waitFor({ timeout: 6000 });
    await p.getByRole('button', { name: 'Renommer Pince', exact: true }).click();
    const dlg = p.getByRole('dialog');
    await dlg.getByLabel('Nouveau nom').fill('ventilateur');
    await dlg.getByRole('alert').filter({ hasText: 'déjà pris' }).waitFor();
    await dlg.getByLabel('Nouveau nom').fill('Pince garage');
    await dlg.getByText('Google Home ne perd pas').waitFor();
    await dlg.getByRole('button', { name: 'Fermer' }).click();
    await rename(p, 'Pince', 'Pince garage', 'Rule2 (2)');
    const moved = p.locator('article.card', { has: p.getByRole('heading', { name: 'Pince garage', exact: true }) });
    await moved.getByText('Total puissance').waitFor({ timeout: 6000 });         // its configuration read again
    const text = await rnRule(2);
    if (text !== 'on TuyaConnected#Name=Pince garage do TuyaSend Pince garage,1,true endon') throw new Error('Rule2: ' + text);
    const st = (await rnCmd('TuyaStatus')).TuyaStatus;
    if (!st['Pince garage'] || st.Pince) throw new Error('TuyaRename not sent');
    // a binding without "ep" keeps the old name (Ventilateur's are explicit: unchanged)
    await rename(p, 'Entrée-Porche', 'Porche');
    const c = (await rnCmd('TuyaConfig Porche')).TuyaConfig;
    if (c.name !== 'Porche') throw new Error('Entrée-Porche not renamed');
  });

  await browser.close();
  mocks.forEach(m => m.kill());
  let failed = 0;
  for (const [name, ok, why] of results) {
    console.log(`${ok ? 'ok    ' : 'FAIL  '} ${name}${why ? ' : ' + why : ''}`);
    if (!ok) failed++;
  }
  process.exit(failed ? 1 : 0);
})();
