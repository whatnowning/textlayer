// End-to-end test: drives the real Electron app with Playwright.
// Run with: npm run test:e2e
import { _electron as electron } from 'playwright-core';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import electronPath from 'electron';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmp = join(root, 'test', '.tmp');
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });
const shots = join(tmp, 'screenshots');
mkdirSync(shots);

const copy = (name) => {
  const dest = join(tmp, name);
  cpSync(join(root, 'test', 'fixtures', name), dest);
  return dest;
};

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures++;
    console.log(`  ✗ ${name}\n    ${String(err?.stack ?? err).split('\n').slice(0, 6).join('\n    ')}`);
  }
}

async function launch(file) {
  const app = await electron.launch({ executablePath: electronPath, args: [root, file], cwd: root });
  const page = await app.firstWindow();
  await page.waitForFunction(() => window.__textlayer?.ready(), null, { timeout: 15000 });
  const frame = page.frames().find((f) => f.url().startsWith('textlayer://app/fs/'));
  assert.ok(frame, 'document frame loaded');
  const command = (cmd) => app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0].webContents.send('app:command', c), cmd);
  const save = async () => {
    await command('save');
    await page.waitForFunction(() => document.getElementById('changes').textContent === 'Saved', null, { timeout: 5000 });
  };
  return { app, page, frame, command, save };
}

/** Click a block, then put the caret at the end (or at `offset`) of the text node containing `needle`. */
async function placeCaret(frame, selector, needle, offset = null) {
  await frame.locator(selector).first().click();
  await frame.evaluate(
    ({ selector, needle, offset }) => {
      const el = document.querySelector(selector);
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode())) if (n.data.includes(needle)) break;
      const r = document.createRange();
      r.setStart(n, offset ?? n.length);
      r.collapse(true);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    },
    { selector, needle, offset },
  );
}

/** Click a block, then select from the start of `fromText` to the end of `toText` (both searched in the block's text nodes). */
async function selectText(frame, selector, fromText, toText = fromText) {
  await frame.locator(selector).first().click();
  await frame.evaluate(
    ({ selector, fromText, toText }) => {
      const el = document.querySelector(selector);
      const nodes = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode())) nodes.push(n);
      const si = nodes.findIndex((t) => t.data.includes(fromText));
      const ei = nodes.findIndex((t, i) => i >= si && t.data.includes(toText));
      const r = document.createRange();
      r.setStart(nodes[si], nodes[si].data.indexOf(fromText));
      r.setEnd(nodes[ei], nodes[ei].data.indexOf(toText) + toText.length);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    },
    { selector, fromText, toText },
  );
  await frame.page().waitForTimeout(60);
}

const html = (frame, selector) => frame.locator(selector).first().evaluate((e) => e.innerHTML);
const status = (page) => page.locator('#status').textContent();

console.log('TextLayer end-to-end tests');

// ------------------------------------------------------------------ minimal
{
  const file = copy('minimal-report.html');
  const original = readFileSync(file, 'utf8');
  const { app, page, frame, save } = await launch(file);

  await test('renders the document with its own CSS', async () => {
    const font = await frame.evaluate(() => getComputedStyle(document.body).fontFamily);
    assert.match(font, /Georgia/);
    await page.screenshot({ path: join(shots, 'minimal-edit-mode.png') });
  });

  await test('clicking text activates in-place editing without shifting layout', async () => {
    const before = await frame.evaluate(() => ({ h: document.documentElement.scrollHeight, r: document.querySelector('h1').getBoundingClientRect().toJSON() }));
    await frame.locator('h1').click();
    const after = await frame.evaluate(() => ({
      h: document.documentElement.scrollHeight,
      r: document.querySelector('h1').getBoundingClientRect().toJSON(),
      editable: document.querySelector('h1').isContentEditable,
    }));
    assert.equal(after.editable, true);
    assert.deepEqual(after.r, before.r);
    assert.equal(after.h, before.h);
  });

  await test('typing edits the text and marks the document dirty', async () => {
    await placeCaret(frame, 'h1', 'Quarterly');
    await page.keyboard.type(' 2026');
    assert.equal(await frame.locator('h1').textContent(), 'Quarterly Summary 2026');
    assert.equal(await page.locator('#changes').textContent(), '1 unsaved change');
    await page.screenshot({ path: join(shots, 'minimal-editing.png') });
  });

  await test('Backspace, Delete and Option+Backspace with a collapsed caret', async () => {
    await placeCaret(frame, 'h2', 'Highlights', 'High'.length);
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Delete');
    assert.equal(await frame.locator('h2').first().textContent(), 'Higights');
    await page.keyboard.press('Alt+Backspace');
    assert.equal(await frame.locator('h2').first().textContent(), 'ights');
    for (let i = 0; i < 3; i++) await page.keyboard.press('Meta+z');
    assert.equal(await frame.locator('h2').first().textContent(), 'Highlights');
  });

  await test('Backspace at the start of a block does not merge blocks', async () => {
    await placeCaret(frame, 'h2', 'Highlights', 0);
    await page.keyboard.press('Backspace');
    assert.equal(await frame.locator('h2').first().textContent(), 'Highlights');
    assert.equal(await frame.evaluate(() => document.body.children.length), 7);
  });

  await placeCaret(frame, 'h1', 'Quarterly');

  await test('Cmd+Z / Cmd+Shift+Z undo and redo', async () => {
    await page.keyboard.press('Meta+z');
    assert.equal(await frame.locator('h1').textContent(), 'Quarterly Summary');
    assert.equal(await page.locator('#changes').textContent(), 'Saved');
    await page.keyboard.press('Meta+Shift+z');
    assert.equal(await frame.locator('h1').textContent(), 'Quarterly Summary 2026');
  });

  await test('editing a list item and a second paragraph', async () => {
    await placeCaret(frame, 'li', 'Expand the sales team', 'Expand the '.length);
    await page.keyboard.press('Shift+ArrowRight');
    for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.type('design');
    assert.equal(await frame.locator('li').first().textContent(), 'Expand the design team.');
  });

  await test('Cmd+S saves only the changed text to the original file', async () => {
    await save();
    const saved = readFileSync(file, 'utf8');
    assert.equal(
      saved,
      original.replace('<h1>Quarterly Summary</h1>', '<h1>Quarterly Summary 2026</h1>').replace('Expand the sales team.', 'Expand the design team.'),
    );
  });

  await test('the edited DOM never contains editor markup in the saved file', async () => {
    const saved = readFileSync(file, 'utf8');
    assert.doesNotMatch(saved, /contenteditable|data-tl-|textlayer/);
  });

  await test('pasting rich content inserts plain text only (newline becomes <br>)', async () => {
    await app.evaluate(({ clipboard, ClipboardItem }) =>
      clipboard.write([new ClipboardItem({ 'text/plain': 'pasted\nline', 'text/html': '<b>pasted</b><p>line</p>' })]),
    );
    await placeCaret(frame, 'p.lead', 'overview', 'A short '.length);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.paste());
    await page.waitForTimeout(100);
    assert.equal(await frame.locator('p.lead').innerHTML(), "A short pasted<br>lineoverview of the quarter's results.");
  });

  await test('view mode disables editing', async () => {
    await page.locator('.mode-switch button[data-mode=view]').click();
    await frame.locator('h2').first().click();
    assert.equal(await frame.evaluate(() => document.querySelector('h2').isContentEditable), false);
    await page.locator('.mode-switch button[data-mode=edit]').click();
  });

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].destroy());
  await app.close().catch(() => {});

  await test('reopening shows the saved text', async () => {
    const { app: app2, frame: f2 } = await launch(file);
    assert.equal(await f2.locator('h1').textContent(), 'Quarterly Summary 2026');
    await app2.close();
  });
}

// ------------------------------------------------------------------ inline formatting
{
  const file = copy('inline-formatting.html');
  const original = readFileSync(file, 'utf8');
  const { app, page, frame, save } = await launch(file);

  await test('typing inside <strong> keeps the bold markup', async () => {
    await placeCaret(frame, 'p', 'bold words', 'bold'.length);
    await page.keyboard.type('est');
    assert.equal(await frame.locator('p strong').first().textContent(), 'boldest words');
  });

  await test('deleting across styled spans keeps the inline elements', async () => {
    // Select from "has " into "italic" and delete.
    await frame.evaluate(() => {
      const p = document.querySelector('p');
      const first = p.firstChild; // "This sentence has "
      const em = p.querySelector('em').firstChild; // "italic words"
      const r = document.createRange();
      r.setStart(first, 'This sentence '.length);
      r.setEnd(em, 'italic '.length);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    });
    await page.keyboard.press('Backspace');
    const html = await frame.locator('p').first().innerHTML();
    assert.equal(html, 'This sentence <strong></strong><em>words</em>, and <b><i>bold italic</i></b> text.');
  });

  await test('undo restores text across all affected spans', async () => {
    await page.keyboard.press('Meta+z');
    assert.equal(
      await frame.locator('p').first().innerHTML(),
      'This sentence has <strong>boldest words</strong>, some <em>italic words</em>, and <b><i>bold italic</i></b> text.',
    );
  });

  await test('links do not navigate while editing', async () => {
    await frame.locator('a').click();
    assert.match(frame.url(), /^textlayer:\/\/app\/fs\//);
    assert.equal(await frame.evaluate(() => document.querySelector('a').closest('p').isContentEditable), true);
  });

  await test('saved file differs only in the edited word', async () => {
    await save();
    assert.equal(readFileSync(file, 'utf8'), original.replace('<strong>bold words</strong>', '<strong>boldest words</strong>'));
  });
  await app.close();
}

// ------------------------------------------------------------------ styled report: tables + nested spans
{
  const file = copy('styled-report.html');
  const original = readFileSync(file, 'utf8');
  const { app, page, frame, save } = await launch(file);

  await test('table cells are editable individually', async () => {
    await placeCaret(frame, 'tbody tr:nth-child(2) td', 'Europe');
    await page.keyboard.type(' & UK');
    await placeCaret(frame, 'tbody tr:nth-child(3) td.num', '$1.7M', 1);
    await page.keyboard.press('Delete');
    await page.keyboard.type('2');
    assert.equal(await frame.locator('tbody tr:nth-child(2) td').first().textContent(), 'Europe & UK');
  });

  await test('nested spans keep their classes when edited', async () => {
    await placeCaret(frame, 'p', 'subject to change', 'and '.length);
    await page.keyboard.type('always ');
    assert.equal(
      await frame.locator('p').first().innerHTML(),
      'Figures are <span class="note">unaudited <span class="em">and always subject to change</span></span> until year end.',
    );
  });

  await test('button and SVG text are read-only with an explanation', async () => {
    await frame.locator('button').hover();
    assert.match(await page.locator('#status').textContent(), /Button labels/);
    await frame.locator('button').click();
    assert.equal(await frame.evaluate(() => document.querySelector('button').isContentEditable), false);
    await page.screenshot({ path: join(shots, 'styled-readonly-hover.png') });
  });

  await test('table edits save with entities escaped and markup preserved', async () => {
    await save();
    assert.equal(
      readFileSync(file, 'utf8'),
      original
        .replace('<td>Europe</td>', '<td>Europe &amp; UK</td>')
        .replace('$1.7M', '$2.7M')
        .replace('and subject to change', 'and always subject to change'),
    );
  });
  await app.close();
}

// ------------------------------------------------------------------ malicious
{
  const file = copy('malicious.html');
  const original = readFileSync(file, 'utf8');
  const { app, page, frame, save } = await launch(file);
  await page.waitForTimeout(800);

  await test('embedded scripts, handlers and javascript: URLs never execute', async () => {
    const state = await frame.evaluate(() => ({
      html: document.documentElement.getAttribute('data-pwned'),
      body: document.body.getAttribute('data-pwned'),
    }));
    assert.deepEqual(state, { html: null, body: null });
    await frame.locator('a').click();
    assert.equal(await frame.evaluate(() => document.body.getAttribute('data-pwned')), null);
    await page.locator('.mode-switch button[data-mode=view]').click();
    await frame.locator('a').click();
    assert.equal(await frame.evaluate(() => document.body.getAttribute('data-pwned')), null);
    await page.locator('.mode-switch button[data-mode=edit]').click();
  });

  await test('the app window and document frame were not navigated away', async () => {
    assert.equal(page.url(), 'textlayer://app/index.html');
    assert.match(frame.url(), /^textlayer:\/\/app\/fs\/.*malicious\.html$/);
  });

  await test('remote resources are blocked and reported', async () => {
    const chip = await page.locator('#noticeChip').textContent();
    assert.match(chip, /Scripts off/);
    assert.match(chip, /Remote content blocked/);
    const loaded = await frame.evaluate(() => [...document.images].map((i) => i.naturalWidth));
    assert.deepEqual(loaded, [0, 0]);
  });

  await test('the document cannot reach the app bridge', async () => {
    assert.equal(await frame.evaluate(() => typeof window.textlayer), 'undefined');
  });

  await test('text in an untrusted document is still editable and scripts are preserved on save', async () => {
    await placeCaret(frame, 'h1', 'Harmless');
    await page.keyboard.type(' (reviewed)');
    await save();
    assert.equal(readFileSync(file, 'utf8'), original.replace('Harmless looking report', 'Harmless looking report (reviewed)'));
  });
  await app.close();
}

// ------------------------------------------------------------------ phase 1: line breaks
{
  const file = copy('minimal-report.html');
  const original = readFileSync(file, 'utf8');
  const { app, page, frame, save } = await launch(file);

  await test('Shift+Enter and Enter insert <br> at the caret', async () => {
    await placeCaret(frame, 'p.lead', 'overview', 'A short overview'.length);
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('Second');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Third');
    assert.equal(await html(frame, 'p.lead'), "A short overview<br>Second<br>Third of the quarter's results.");
    assert.equal(await frame.evaluate(() => document.querySelectorAll('p').length), 3);
  });

  await test('undo and redo remove and restore inserted breaks', async () => {
    for (let i = 0; i < 4; i++) await page.keyboard.press('Meta+z');
    assert.equal(await html(frame, 'p.lead'), "A short overview of the quarter's results.");
    for (let i = 0; i < 4; i++) await page.keyboard.press('Meta+Shift+z');
    assert.equal(await html(frame, 'p.lead'), "A short overview<br>Second<br>Third of the quarter's results.");
  });

  await test('Backspace right after an inserted <br> removes it', async () => {
    await placeCaret(frame, 'p.lead', 'Third', 0);
    await page.keyboard.press('Backspace');
    assert.equal(await html(frame, 'p.lead'), "A short overview<br>SecondThird of the quarter's results.");
    await page.keyboard.press('Meta+z');
    assert.equal(await html(frame, 'p.lead'), "A short overview<br>Second<br>Third of the quarter's results.");
  });

  await test('pasting multi-line text turns each newline into <br>', async () => {
    await app.evaluate(({ clipboard, ClipboardItem }) => clipboard.write([new ClipboardItem({ 'text/plain': 'one\r\ntwo\nthree' })]));
    await placeCaret(frame, 'li:nth-child(2)', 'Launch', 'Launch the'.length);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.paste());
    await page.waitForTimeout(100);
    assert.equal(await html(frame, 'li:nth-child(2)'), 'Launch theone<br>two<br>three partner program.');
  });

  await test('save writes only the <br> tags and new text; reopen shows the same markup', async () => {
    await save();
    const expected = original
      .replace("A short overview of the", "A short overview<br>Second<br>Third of the")
      .replace('Launch the partner', 'Launch theone<br>two<br>three partner');
    assert.equal(readFileSync(file, 'utf8'), expected);
    await app.close();
    const again = await launch(file);
    assert.equal(await html(again.frame, 'p.lead'), "A short overview<br>Second<br>Third of the quarter's results.");
    await again.app.close();
  });
}

{
  const file = copy('inline-formatting.html');
  const { app, page, frame } = await launch(file);
  await test('line breaks from the original file are protected', async () => {
    await placeCaret(frame, 'p:nth-of-type(3)', 'Line two', 0);
    await page.keyboard.press('Backspace');
    assert.equal(await html(frame, 'p:nth-of-type(3)'), 'Line one<br>Line two after a break.');
    assert.match(await status(page), /protected/);
  });
  await app.close();
}

// ------------------------------------------------------------------ phase 2: formatting
{
  const file = copy('inline-formatting.html');
  const original = readFileSync(file, 'utf8');
  const { app, page, frame, save } = await launch(file);
  const p1 = 'p:nth-of-type(1)';

  await test('⌘B on a word wraps it in the document’s preferred bold tag', async () => {
    await selectText(frame, p1, 'sentence');
    await page.keyboard.press('Meta+b');
    assert.match(await html(frame, p1), /^This <b>sentence<\/b> has <strong>bold words<\/strong>/);
    await page.waitForFunction(() => document.querySelector('.fmt[data-format=bold]').getAttribute('aria-pressed') === 'true', null, { timeout: 2000 });
  });

  await test('⌘B on a selection crossing <strong> wraps only the non-bold pieces', async () => {
    await selectText(frame, p1, 'has', 'bold');
    await page.keyboard.press('Meta+b');
    assert.match(await html(frame, p1), /^This <b>sentence<\/b> <b>has <\/b><strong>bold words<\/strong>/);
  });

  await test('⌘B again toggles bold off, splitting the original <strong> cleanly', async () => {
    await selectText(frame, p1, 'has', 'bold');
    await page.keyboard.press('Meta+b');
    assert.match(await html(frame, p1), /^This <b>sentence<\/b> has bold<strong> words<\/strong>/);
  });

  await test('undo/redo step through each formatting change', async () => {
    await page.keyboard.press('Meta+z');
    assert.match(await html(frame, p1), /^This <b>sentence<\/b> <b>has <\/b><strong>bold words<\/strong>/);
    await page.keyboard.press('Meta+z');
    assert.match(await html(frame, p1), /^This <b>sentence<\/b> has <strong>bold words<\/strong>/);
    await page.keyboard.press('Meta+Shift+z');
    await page.keyboard.press('Meta+Shift+z');
    assert.match(await html(frame, p1), /^This <b>sentence<\/b> has bold<strong> words<\/strong>/);
  });

  await test('⌘I (preferred <em>) across tags wraps each piece separately (no misnesting)', async () => {
    await selectText(frame, 'p:nth-of-type(2)', 'link', 'inline');
    await page.keyboard.press('Meta+i');
    assert.equal(
      await html(frame, 'p:nth-of-type(2)'),
      'A <a href="https://example.com/docs"><em>link to the docs</em></a><em> and </em><code><em>inline</em> code</code> appear here.',
    );
  });

  await test('⌘U underlines and the toolbar U button toggles it back off', async () => {
    await selectText(frame, 'blockquote p', 'Quoted');
    await page.keyboard.press('Meta+u');
    assert.equal(await html(frame, 'blockquote p'), '<u>Quoted</u> text with <mark>highlighted</mark> words.');
    await selectText(frame, 'blockquote p', 'Quoted');
    await page.waitForFunction(() => document.querySelector('.fmt[data-format=underline]').getAttribute('aria-pressed') === 'true', null, { timeout: 2000 });
    await page.locator('.fmt[data-format=underline]').click();
    assert.equal(await html(frame, 'blockquote p'), 'Quoted text with <mark>highlighted</mark> words.');
  });

  await test('toolbar B and I buttons apply formatting', async () => {
    await selectText(frame, 'blockquote p', 'words');
    await page.locator('.fmt[data-format=bold]').click();
    await page.locator('.fmt[data-format=italic]').click();
    assert.equal(await html(frame, 'blockquote p'), 'Quoted text with <mark>highlighted</mark> <b><em>words</em></b>.');
    await page.keyboard.press('Meta+z');
    assert.equal(await html(frame, 'blockquote p'), 'Quoted text with <mark>highlighted</mark> <b>words</b>.');
    await page.keyboard.press('Meta+Shift+z');
  });

  await test('typing inside a created bold run continues the formatting', async () => {
    await placeCaret(frame, 'blockquote p b', 'words');
    await page.keyboard.type('mith');
    assert.equal(await html(frame, 'blockquote p'), 'Quoted text with <mark>highlighted</mark> <b><em>wordsmith</em></b>.');
  });

  await test('adjacent tags created by TextLayer merge into one', async () => {
    await selectText(frame, 'h2', 'tes');
    await page.keyboard.press('Meta+u');
    assert.equal(await html(frame, 'h2'), 'Inline <em>formatting</em> <u>tes</u>t');
    await frame.evaluate(() => {
      const h2 = document.querySelector('h2');
      const t = h2.lastChild; // the remaining "t"
      const r = document.createRange();
      r.selectNodeContents(t);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    });
    await page.keyboard.press('Meta+u');
    assert.equal(await html(frame, 'h2'), 'Inline <em>formatting</em> <u>test</u>');
  });

  await test('emptied tags created by TextLayer are removed', async () => {
    await selectText(frame, 'h2', 'test');
    await page.keyboard.press('Backspace');
    assert.equal(await html(frame, 'h2'), 'Inline <em>formatting</em> ');
    await page.keyboard.press('Meta+z');
    assert.equal(await html(frame, 'h2'), 'Inline <em>formatting</em> <u>test</u>');
  });

  await test('CSS bold (a heading) cannot be removed, with an explanation', async () => {
    await selectText(frame, 'h2', 'Inline');
    await page.keyboard.press('Meta+b');
    assert.match(await status(page), /because of the document’s styling/);
    assert.equal(await html(frame, 'h2'), 'Inline <em>formatting</em> <u>test</u>');
  });

  await test('save → reopen: markup is exactly as expected', async () => {
    await save();
    const expected = original
      .replace('This sentence has <strong>bold words</strong>', 'This <b>sentence</b> has bold<strong> words</strong>')
      .replace(
        'A <a href="https://example.com/docs">link to the docs</a> and <code>inline code</code>',
        'A <a href="https://example.com/docs"><em>link to the docs</em></a><em> and </em><code><em>inline</em> code</code>',
      )
      .replace('<mark>highlighted</mark> words.', '<mark>highlighted</mark> <b><em>wordsmith</em></b>.')
      .replace('<em>formatting</em> test</h2>', '<em>formatting</em> <u>test</u></h2>');
    assert.equal(readFileSync(file, 'utf8'), expected);
    await app.close();
    const again = await launch(file);
    assert.equal(await html(again.frame, 'blockquote p'), 'Quoted text with <mark>highlighted</mark> <b><em>wordsmith</em></b>.');
    await again.app.close();
  });
}

{
  const src = join(tmp, 'attr-bold.html');
  writeFileSync(src, '<!doctype html><html><body><p>A <b class="hl">key</b> point and <span class="x" style="font-weight:700">styled</span>.</p></body></html>');
  const { app, page, frame } = await launch(src);
  await test('formatting from a tag with attributes cannot be removed', async () => {
    await selectText(frame, 'p', 'key');
    await page.keyboard.press('Meta+b');
    assert.match(await status(page), /attributes/);
    await selectText(frame, 'p', 'styled');
    await page.keyboard.press('Meta+b');
    assert.match(await status(page), /styling/);
    assert.equal(await html(frame, 'p'), 'A <b class="hl">key</b> point and <span class="x" style="font-weight:700">styled</span>.');
  });
  await app.close();
}

// ------------------------------------------------------------------ the (fictional) board report
{
  const file = copy('board-report.html');
  const original = readFileSync(file, 'utf8');
  const { app, page, frame, save } = await launch(file);

  await test('board report renders with its sidebar layout', async () => {
    const cols = await frame.evaluate(() => getComputedStyle(document.querySelector('.shell')).gridTemplateColumns);
    assert.match(cols, /^252px /);
    await page.screenshot({ path: join(shots, 'board-report.png') });
  });

  await test('editing the cover title and a nested-strong paragraph saves minimal changes', async () => {
    await placeCaret(frame, '.report-cover h1', 'US Expansion');
    await page.keyboard.type(' Review');
    await placeCaret(frame, '#recommendation .bodycopy p', 'technical feasibility', 'technical'.length);
    await page.keyboard.type(' and operational');
    await page.screenshot({ path: join(shots, 'board-report-editing.png') });
    await save();
    assert.equal(
      readFileSync(file, 'utf8'),
      original
        .replace('<h1>US Expansion</h1>', '<h1>US Expansion Review</h1>')
        .replace('<strong>technical feasibility</strong>', '<strong>technical and operational feasibility</strong>'),
    );
  });

  await test('appendix tables inside <details> are editable once expanded', async () => {
    await frame.locator('#app-a summary').click();
    const cell = frame.locator('#app-a td', { hasText: 'Kestrel Rides' });
    await cell.click();
    await placeCaret(frame, '#app-a tbody tr td', 'Kestrel Rides');
    await page.keyboard.type(' (US)');
    await save();
    assert.match(readFileSync(file, 'utf8'), /<tr><td>Kestrel Rides \(US\)<\/td>/);
  });
  await test('board report: ⌘B, ⌘I, Shift+Enter, then save writes only those tags', async () => {
    const before = readFileSync(file, 'utf8');
    await selectText(frame, '#verdict .deck', 'market demand');
    await page.keyboard.press('Meta+b');
    await selectText(frame, '#ifproceed h2', 'win the customers');
    await page.keyboard.press('Meta+i');
    await placeCaret(frame, '#ifproceed h2', 'If the board proceeds:', 'If the board proceeds:'.length);
    await page.keyboard.press('Shift+Enter');
    await save();
    const after = readFileSync(file, 'utf8');
    assert.equal(
      after,
      before
        .replace('Technical feasibility and market demand are', 'Technical feasibility and <strong>market demand</strong> are')
        .replace('If the board proceeds: win the customers', 'If the board proceeds:<br> <em>win the customers</em>'),
    );
  });

  await test('board report: CSS-bold labels refuse un-bolding', async () => {
    await selectText(frame, '#economics .focus .label', 'Board diligence');
    await page.keyboard.press('Meta+b');
    assert.match(await status(page), /styling/);
  });

  await test('board report: reopen shows the saved markup', async () => {
    await app.close();
    const again = await launch(file);
    assert.match(await html(again.frame, '#ifproceed h2'), /If the board proceeds:<br> <em>win the customers<\/em>/);
    await again.app.close();
  });
}

console.log(failures ? `\n${failures} test(s) failed` : '\nAll end-to-end tests passed');
console.log(`Screenshots: ${shots}`);
process.exit(failures ? 1 : 0);
