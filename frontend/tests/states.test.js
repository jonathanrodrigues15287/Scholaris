const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

function loadStates() {
  const context = {
    window: { addEventListener() {} },
    document: {},
    console
  };
  for (const file of ['frontend/js/utils.js', 'frontend/js/states.js']) {
    vm.runInNewContext(
      fs.readFileSync(file, 'utf8'),
      context,
      { filename: file }
    );
  }
  return context.window.Scholaris.utils.states;
}

test('shared state templates encode dynamic values for their HTML context', () => {
  const states = loadStates();
  const payload = '<img src=x onerror=alert(1)>';

  const output = [
    states.empty('ph ph-info', payload, payload, payload, 'state-action'),
    states.loading(payload),
    states.error(payload, payload)
  ].join('');

  assert.doesNotMatch(output, /<img src=x/);
  assert.match(output, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(output, /id="state-action"/);
});
