import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {COMPOSER_RESIZED_EVENT, computeVisibleViewportInsets, isGeckoEngine} from '../ui/viewport.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

test('computeVisibleViewportInsets keeps pure inset:0 in normal desktop/mobile state', () => {
  assert.deepEqual(
    computeVisibleViewportInsets({fixedHeight: 840, visualHeight: 840, visualOffsetTop: 0}),
    {top: 0, bottom: 0, height: 840},
  );
});

test('computeVisibleViewportInsets clamps oversized GeckoView visualViewport.height to fixedHeight (no bottom clip)', () => {
  // Firefox Android (GeckoView) can report visualViewport.height > fixed inset:0 while the dynamic toolbar is shown.
  assert.deepEqual(
    computeVisibleViewportInsets({fixedHeight: 726, visualHeight: 746, visualOffsetTop: 0}),
    {top: 0, bottom: 0, height: 726},
  );
});

test('computeVisibleViewportInsets lifts bottom inset when fixedHeight exceeds visualHeight', () => {
  // If fixed ICB extends past visualViewport (e.g. dynamic toolbar or virtual keyboard), lift bottom >= 0.
  assert.deepEqual(
    computeVisibleViewportInsets({fixedHeight: 746, visualHeight: 726, visualOffsetTop: 0}),
    {top: 0, bottom: 20, height: 726},
  );
});

test('computeVisibleViewportInsets handles Android resizes-content keyboard shrink cleanly', () => {
  assert.deepEqual(
    computeVisibleViewportInsets({fixedHeight: 420, visualHeight: 420, visualOffsetTop: 0}),
    {top: 0, bottom: 0, height: 420},
  );
});

test('computeVisibleViewportInsets handles iOS Safari visual-only keyboard shrink with offsetTop', () => {
  assert.deepEqual(
    computeVisibleViewportInsets({fixedHeight: 844, visualHeight: 444, visualOffsetTop: 120}),
    {top: 120, bottom: 280, height: 444},
  );
  // Excessive offsetTop must never push bottom below 0 (bottom >= 0 invariant).
  const clamped = computeVisibleViewportInsets({fixedHeight: 844, visualHeight: 444, visualOffsetTop: 500});
  assert.equal(clamped.top, 400);
  assert.equal(clamped.bottom, 0);
  assert.equal(clamped.height, 444);
});

test('computeVisibleViewportInsets handles toolbar-hidden expansion with zero dead bottom gap', () => {
  assert.deepEqual(
    computeVisibleViewportInsets({fixedHeight: 780, visualHeight: 780, visualOffsetTop: 0}),
    {top: 0, bottom: 0, height: 780},
  );
});

test('mobile CSS, HTML, and viewport.ts prevent GeckoView blank composer, root scrollbars, and layout traps', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const baseCss = fs.readFileSync(path.join(ROOT, 'ui/base.css'), 'utf8');
  const themeCss = fs.readFileSync(path.join(ROOT, 'ui/theme.css'), 'utf8');
  const sysCss = fs.readFileSync(path.join(ROOT, 'ui/system-message.css'), 'utf8');
  const tasksCss = fs.readFileSync(path.join(ROOT, 'ui/tasks-drawer.css'), 'utf8');
  const viewportTs = fs.readFileSync(path.join(ROOT, 'ui/viewport.ts'), 'utf8');

  // 1. Android 15/16 edge-to-edge: do not force viewport-fit=cover without guaranteed inset reporting.
  assert.match(html, /interactive-widget=resizes-content/);
  assert.doesNotMatch(html, /viewport-fit=cover/);

  // 2. Absolute `.system-message-readable` must be anchored inside `.system-message` and `.messages`,
  //    never escaping to `main > .workspace-stage` and inflating its scrollHeight.
  assert.match(sysCss, /\.system-message\s*\{[^}]*position\s*:\s*relative/);
  assert.match(sysCss, /\.system-message-readable\s*\{[^}]*top\s*:\s*0/);
  assert.match(baseCss, /\.messages\s*\{[^}]*position\s*:\s*relative/);

  // 3. Never use `overflow: clip` on root html/body/#root/.workspace/workspace-stage
  //    (breaks GeckoView viewport scroll-lock and triggers dynamic toolbar + WebRender regressions),
  //    and never use `overflow-y: visible` on workspace-stage.
  assert.doesNotMatch(baseCss, /(?<![a-z-])overflow\s*:\s*clip/);
  assert.doesNotMatch(themeCss, /(?<![a-z-])overflow\s*:\s*clip/);
  assert.doesNotMatch(themeCss, /workspace-stage\s*\{[^}]*overflow-y\s*:\s*visible/);
  assert.match(themeCss, /main\s*>\s*\.workspace-stage\s*\{[^}]*overflow\s*:\s*hidden/);

  // 4. Never force 3D compositor layer promotion or translate3d thrash on mobile `.composer`
  //    (causes GeckoView WebRender to paint a blank empty composer box on resize).
  assert.doesNotMatch(themeCss, /translateZ\(0\)/);
  assert.doesNotMatch(themeCss, /backface-visibility\s*:\s*hidden/);
  assert.doesNotMatch(viewportTs, /translate3d\(/);
  assert.doesNotMatch(viewportTs, /probeDvh|height:\s*100dvh/);

  // 5. Root html/body/#root use native height: 100% + overflow: hidden; .workspace anchors top & bottom.
  assert.match(baseCss, /html,\s*body,\s*#root\s*\{[^}]*height\s*:\s*100%[^}]*overflow\s*:\s*hidden/);
  assert.match(baseCss, /\.workspace\s*\{[^}]*bottom\s*:\s*var\(--visible-bottom,\s*0px\)/);
  assert.doesNotMatch(baseCss, /\.workspace\s*\{[^}]*height\s*:\s*var\(--visible-height/);

  // 6. Overview (`.home-workspace`) and TasksDrawer (`.result-drawer`) must be bounded flex columns with internal scrolling.
  assert.match(themeCss, /main\s*>\s*\.workspace-stage\s*>\s*\.home-workspace\s*\{[^}]*min-height\s*:\s*0/);
  assert.match(tasksCss, /\.task-workspace-panel\.result-drawer\s*\{[^}]*display\s*:\s*flex[^}]*flex-direction\s*:\s*column/);
  assert.match(tasksCss, /\.task-workspace-panel\s+\.result-drawer-body\s*\{[^}]*overflow-y\s*:\s*auto/);
  assert.match(tasksCss, /@media\s*\(max-width:\s*1100px\)[\s\S]*?\.task-workspace-panel\.result-drawer\.docked[\s\S]*?position\s*:\s*fixed/);

  // 7. Mobile header prevents overflow at 360px by moving split-toggle to overflow menu at <=480px.
  assert.match(themeCss, /@media\s*\(max-width:\s*480px\)[\s\S]*?\.split-toggle\s*\{\s*display\s*:\s*none;\s*\}/);
  assert.match(baseCss, /@media\s*\(max-width:\s*780px\),\s*\(pointer:\s*coarse\)[\s\S]*?scrollbar-gutter\s*:\s*auto/);

  // 8. Fennec / GeckoView WebRender mobile composer clipping resilience:
  //    - ResizeObserver tracks probeFixed resizes independently of visualViewport events
  //    - focusin + focusout + composer height growth trigger viewport settle and non-3D Gecko clip flush
  //    - capture scroll guard resets non-scrollable shell containers without affecting .messages
  //    - mobile <=780px collapses dual .workspace/main paint layers into a single --field-paint layer
  const workbenchTsx = fs.readFileSync(path.join(ROOT, 'ui/workbench.tsx'), 'utf8');
  const publishWebPs1 = fs.readFileSync(path.join(ROOT, 'scripts/Publish-WebOnly.ps1'), 'utf8');
  assert.match(viewportTs, /new ResizeObserver\(/);
  assert.match(viewportTs, /addEventListener\('focusin'/);
  assert.match(viewportTs, /addEventListener\(COMPOSER_RESIZED_EVENT/);
  assert.match(viewportTs, /addEventListener\('scroll',\s*onShellScroll,\s*\{capture:\s*true,\s*passive:\s*true\}/);
  assert.match(viewportTs, /paddingBottom\s*=\s*'0\.05px'/);
  assert.match(workbenchTsx, new RegExp(COMPOSER_RESIZED_EVENT));
  assert.match(themeCss, /@media\s*\(max-width:\s*780px\)[\s\S]*?\.workspace\s*\{\s*background:\s*var\(--field-paint\);\s*\}[\s\S]*?main\s*\{\s*background:\s*transparent;\s*box-shadow:\s*none;\s*\}/);
  assert.match(publishWebPs1, /\/internal\/shutdown.*-ContentType\s+'application\/json'/);
});

test('isGeckoEngine accurately identifies Fennec / Firefox Gecko without matching Chromium or WebKit', () => {
  assert.equal(isGeckoEngine('Mozilla/5.0 (Android 15; Mobile; rv:136.0) Gecko/136.0 Firefox/136.0'), true);
  assert.equal(isGeckoEngine('Mozilla/5.0 (Android 15; Mobile; rv:135.0) Gecko/20100101 Fennec/135.0'), true);
  assert.equal(
    isGeckoEngine(
      'Mozilla/5.0 (Linux; Android 15; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36',
    ),
    false,
  );
  assert.equal(
    isGeckoEngine(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
    ),
    false,
  );
});
