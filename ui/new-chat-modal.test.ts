import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {newChatEntityOptions} from './new-chat-modal';

test('newChatEntityOptions displays human project names instead of UUIDs, keeps UUID values, and sorts alphabetically', () => {
  const uuidA = '11111111-1111-4111-8111-111111111111';
  const uuidB = '22222222-2222-4222-8222-222222222222';
  const uuidUnknown = '33333333-3333-4333-8333-333333333333';
  const options = newChatEntityOptions({
    projects: [
      {id: uuidA, name: 'Trading'},
      {id: uuidB, name: 'Portal'},
    ],
    entities: [
      {project: uuidA, entity: 'Core-Dev', title: 'Core-Dev'},
      {project: uuidB, entity: 'Web-Front', title: 'Web-Front'},
      {project: uuidB, entity: 'Web-Back', title: 'Web-Back'},
      {project: uuidUnknown, entity: 'Fallback', title: 'Fallback'},
    ],
  });

  assert.deepEqual(
    options.map((o) => ({value: o.value, label: o.label})),
    [
      {value: `${uuidUnknown}/Fallback`, label: `${uuidUnknown} · Fallback`},
      {value: `${uuidB}/Web-Back`, label: 'Portal · Web-Back'},
      {value: `${uuidB}/Web-Front`, label: 'Portal · Web-Front'},
      {value: `${uuidA}/Core-Dev`, label: 'Trading · Core-Dev'},
    ],
  );
  for (const opt of options) {
    if (opt.value.startsWith(uuidA) || opt.value.startsWith(uuidB)) {
      assert.doesNotMatch(opt.label, /[0-9a-f]{8}-[0-9a-f]{4}-/i);
    }
  }
});

test('projects view shows project name in create-entity modal and unifies add-entity label via i18n', () => {
  const source = fs.readFileSync(new URL('./projects.tsx', import.meta.url), 'utf8');
  assert.match(source, /t\('projects\.newEntityHeading',\s*\{\s*project:\s*project\.name \|\| project\.id\s*\}\)/);
  assert.doesNotMatch(source, /\p{Script=Cyrillic}/u);
  const matches = source.match(/t\('projects\.addEntityBtn'\)/g) || [];
  assert.equal(matches.length, 2);
});
