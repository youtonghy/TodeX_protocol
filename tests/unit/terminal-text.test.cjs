const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sanitizePaste, pasteNeedsConfirmation, parseOsc7, parseOsc133,
  parseTerminalNotification, findFileLinks, resolveTerminalPath,
} = require('../../dist/unit/lib/terminalText.js');

test('paste keeps text and line breaks but not control characters', () => {
  assert.equal(sanitizePaste('ls -la\n\techo ok\r\n'), 'ls -la\n\techo ok\r\n');
  assert.equal(sanitizePaste('safe\x1b[201~rm -rf /\x03\x15\x7f'), 'safe [201~rm -rf /   ');
  assert.equal(pasteNeedsConfirmation('one line', false), false);
  assert.equal(pasteNeedsConfirmation('a\nb', false), true);
  assert.equal(pasteNeedsConfirmation('a\nb', true), false);
});

test('OSC 7 accepts file and kitty-shell-cwd URLs', () => {
  assert.equal(parseOsc7('file://host/home/me/My%20Repo'), '/home/me/My Repo');
  assert.equal(parseOsc7('kitty-shell-cwd://host/home/me/My Repo'), '/home/me/My Repo');
  assert.equal(parseOsc7('file:///tmp'), '/tmp');
  assert.equal(parseOsc7('http://host/x'), null);
  assert.equal(parseOsc7('file://host/%E0%A4%A'), null);
});

test('OSC 133 marks, with options and exit status', () => {
  assert.deepEqual(parseOsc133('A;click_events=1'), { kind: 'prompt' });
  assert.deepEqual(parseOsc133('B'), { kind: 'input' });
  assert.deepEqual(parseOsc133('C'), { kind: 'command' });
  assert.deepEqual(parseOsc133('D;130'), { kind: 'finished', exitCode: 130 });
  assert.deepEqual(parseOsc133('D'), { kind: 'finished', exitCode: null });
  assert.equal(parseOsc133('Z'), null);
});

test('notifications from OSC 9 and OSC 777, not progress reports', () => {
  assert.deepEqual(parseTerminalNotification(9, 'Build done'), { title: '', body: 'Build done' });
  assert.equal(parseTerminalNotification(9, '4;1;50'), null);
  assert.deepEqual(parseTerminalNotification(777, 'notify;Claude;Waiting\x07 for you'), { title: 'Claude', body: 'Waiting for you' });
  assert.equal(parseTerminalNotification(777, 'other;x'), null);
  assert.equal(parseTerminalNotification(9, 'x'.repeat(500)).body.length, 200);
});

test('file links need a slash or a line number', () => {
  const links = findFileLinks('error in src/app.ts:12:5 and ./a/b.rs, see main.c:10, v1.2.3, https://x.io/a.js and README.md');
  assert.deepEqual(links.map((link) => [link.path, link.line, link.column]), [
    ['src/app.ts', 12, 5],
    ['./a/b.rs', undefined, undefined],
    ['main.c', 10, undefined],
  ]);
  const [link] = findFileLinks('  /abs/file.go:3');
  assert.equal(link.start, 2);
  assert.equal(link.end, 16);
});

test('linked paths resolve inside the workspace only', () => {
  assert.equal(resolveTerminalPath('src/a.ts', '/repo/pkg', '/repo'), '/repo/pkg/src/a.ts');
  assert.equal(resolveTerminalPath('../x.ts', '/repo/pkg', '/repo/'), '/repo/x.ts');
  assert.equal(resolveTerminalPath('../../etc/passwd', '/repo/pkg', '/repo'), null);
  assert.equal(resolveTerminalPath('/repository/a.ts', '/', '/repo'), null);
  assert.equal(resolveTerminalPath('~/repo/a.ts', '/', '/home/me/repo', '/home/me'), '/home/me/repo/a.ts');
  assert.equal(resolveTerminalPath('a.ts', '', '/repo'), null);
});

const {
  TERMINAL_IMAGE_TTL_MS, isTerminalImageType, terminalImageNeedsPng, terminalImageName, isStaleTerminalImage,
} = require('../../dist/unit/lib/terminalText.js');

test('pasted images get agent-friendly names and formats', () => {
  const when = new Date(2026, 9, 22, 15, 30, 45);
  assert.equal(terminalImageName('image/png', when), 'paste-20261022-153045-1.png');
  assert.equal(terminalImageName('IMAGE/JPEG', when, 2), 'paste-20261022-153045-3.jpg');
  assert.equal(terminalImageName('image/tiff', when), 'paste-20261022-153045-1.png');
  assert.equal(isTerminalImageType('image/bmp'), true);
  assert.equal(isTerminalImageType('text/plain'), false);
  assert.equal(terminalImageNeedsPng('image/webp'), false);
  assert.equal(terminalImageNeedsPng('image/bmp'), true);
});

test('only old pasted images are cleaned up remotely', () => {
  const now = Date.now();
  assert.equal(isStaleTerminalImage('paste-20261001-101010-1.png', now - TERMINAL_IMAGE_TTL_MS - 1, now), true);
  assert.equal(isStaleTerminalImage('paste-20261001-101010-1.png', now - 1000, now), false);
  assert.equal(isStaleTerminalImage('notes.png', now - TERMINAL_IMAGE_TTL_MS - 1, now), false);
  assert.equal(isStaleTerminalImage('paste-20261001-101010-1.png', undefined, now), false);
});

const {
  stripTerminalSequences, formatTerminalReferenceMarkdown,
} = require('../../dist/unit/lib/terminalText.js');

test('stripTerminalSequences removes ANSI/OSC escapes and replays carriage returns and backspaces', () => {
  assert.equal(
    stripTerminalSequences('\x1b]0;zsh\x07\x1b[32mPASS\x1b[0m \x1b]133;D;0\x07tests\r\n'),
    'PASS tests',
  );
  assert.equal(
    stripTerminalSequences('Downloading 10%\rDownloading 100%\x1b[K\nDone\n\n'),
    'Downloading 100%\nDone',
  );
  assert.equal(
    stripTerminalSequences('long progress line\rshort\x1b[K\nabc\b\bXY'),
    'short\naXY',
  );
  assert.equal(stripTerminalSequences(''), '');
});

test('formatTerminalReferenceMarkdown renders metadata, dynamic fences, and enforces maxBytes by keeping tail', () => {
  const md = formatTerminalReferenceMarkdown('line 1\n```js\nconsole.log(1)\n```\n\n', {
    title: '终端 1',
    cwd: '/repo/app',
    shell: '/bin/zsh',
    status: 'running',
    capturedAt: '2026-12-28T06:50:00.000Z',
  });
  assert.match(md, /^# 终端 1\n\n- Source: Terminal\n- Working directory: `\/repo\/app`\n- Shell: `\/bin\/zsh`\n- Status: running\n- Captured at: 2026-12-28T06:50:00\.000Z\n\n````text\nline 1\n```js\nconsole\.log\(1\)\n```\n````\n$/);

  const sshMd = formatTerminalReferenceMarkdown('uptime\n', {
    title: 'ssh prod',
    sshHost: 'prod',
    status: 'exited',
    exitCode: 1,
  });
  assert.ok(sshMd.includes('- SSH host: `prod`'));
  assert.ok(!sshMd.includes('Working directory'));
  assert.ok(sshMd.includes('- Status: exited (exit code 1)'));

  const longOutput = Array.from({ length: 50 }, (_, index) => `line-${String(index).padStart(2, '0')}: payload`).join('\n');
  const capped = formatTerminalReferenceMarkdown(longOutput, { title: 'Terminal 1', maxBytes: 220 });
  assert.ok(Buffer.byteLength(capped, 'utf8') <= 220);
  assert.ok(capped.includes('> Earlier terminal output omitted.'));
  assert.ok(capped.includes('line-49: payload'));
  assert.ok(!capped.includes('line-00: payload'));
});
