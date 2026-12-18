// ASS script reading and the box of the lines on screen, used to dodge the bottom-right card
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAss, assLift, assBox, dodgeFor } from '../../js/player/subdodge.js';

// Text width = 0.5 em per character, so boxes can be computed by hand ("12px" is read out of the font string)
globalThis.document = {
    createElement: () => ({
        getContext: () => ({
            font: '',
            measureText(row) { return { width: row.length * parseFloat(/(\d+(?:\.\d+)?)px/.exec(this.font)[1]) * 0.5 }; },
        }),
    }),
};

const HEAD = `[Script Info]
PlayResX: 1280
PlayResY: 720

[V4+ Styles]
Format: Name, Fontname, Fontsize, Bold, Italic, ScaleX, Outline, Alignment, MarginL, MarginR, MarginV
Style: Default,Arial,40,0,0,100,2,2,10,10,30
Style: Sign,Arial,30,-1,0,100,0,8,10,10,20
Style: Left,Arial,40,0,-1,100,2,1,50,60,30

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
const dlg = (start, end, style, text, mv = 0) => `Dialogue: 0,${start},${end},${style},,0,0,${mv},,${text}\n`;

test('empty and header-only scripts have no lines; size defaults to libass 384x288', () => {
    assert.deepEqual(parseAss(''), { resX: 384, resY: 288, lines: [] });
    assert.equal(parseAss(HEAD).lines.length, 0);
});

test('missing play resolution is derived like libass', () => {
    assert.deepEqual(parseAss('[Script Info]\nPlayResX: 1280\n').resX, 1280);
    assert.equal(parseAss('[Script Info]\nPlayResX: 1280\n').resY, 1024);
    assert.equal(parseAss('[Script Info]\nPlayResX: 640\n').resY, 480);
    assert.equal(parseAss('[Script Info]\nPlayResY: 1024\n').resX, 1280);
    assert.equal(parseAss('[Script Info]\nPlayResY: 720\n').resX, 960);
});

test('dialogue: times, style values and CRLF line endings', () => {
    const { lines, resX } = parseAss((HEAD + dlg('0:00:01.50', '0:00:03.00', 'Default', 'Hello')).replace(/\n/g, '\r\n'));
    assert.equal(resX, 1280);
    assert.equal(lines.length, 1);
    const l = lines[0];
    assert.equal(l.start, 1.5);
    assert.equal(l.end, 3);
    assert.deepEqual(l.rows, ['Hello']);
    assert.equal(l.size, 40);
    assert.equal(l.font, 'Arial');
    assert.equal(l.top, false);
    assert.equal(l.mV, 30);
});

test('commas inside the text stay in the text', () => {
    const { lines } = parseAss(HEAD + dlg('0:00:00.00', '0:00:01.00', 'Default', 'Well, no, really'));
    assert.deepEqual(lines[0].rows, ['Well, no, really']);
});

test('multi-line dialogue: \\N and \\n split rows, \\h is a space, tags are dropped, empty rows vanish', () => {
    const { lines } = parseAss(HEAD + dlg('0:00:00.00', '0:00:01.00', 'Default', '{\\i1}First{\\i0}\\NSecond\\h line\\n\\N Third '));
    assert.deepEqual(lines[0].rows, ['First', 'Second  line', 'Third']);
});

test('a line with only tags has no rows and is skipped', () => {
    assert.equal(parseAss(HEAD + dlg('0:00:00.00', '0:00:01.00', 'Default', '{\\an8}')).lines.length, 0);
});

test('hand-placed signs ({\\pos}, {\\move}, drawings) are ignored, \\p0 is not a drawing', () => {
    const t = (x) => parseAss(HEAD + dlg('0:00:00.00', '0:00:01.00', 'Default', x)).lines.length;
    assert.equal(t('{\\pos(10,20)}Sign'), 0);
    assert.equal(t('{\\move (1,2,3,4)}Sign'), 0);
    assert.equal(t('{\\p1}m 0 0 l 10 10'), 0);
    assert.equal(t('{\\p0}Text'), 1);
});

test('alignment: override beats style; 7-9 is top; middle rows (4-6) are not tracked', () => {
    const one = (style, text) => parseAss(HEAD + dlg('0:00:00.00', '0:00:01.00', style, text)).lines;
    assert.equal(one('Sign', 'Top')[0].top, true);
    assert.equal(one('Default', '{\\an8}Top')[0].top, true);
    assert.equal(one('Sign', '{\\an2}Bottom')[0].top, false);
    assert.equal(one('Default', '{\\an5}Middle').length, 0);
    assert.equal(one('Sign', '{\\an4}Middle').length, 0);
    assert.equal(one('Left', 'x')[0].align, 1);
});

test('unknown style falls back to Default, "*Name" matches Name', () => {
    const one = (style) => parseAss(HEAD + dlg('0:00:00.00', '0:00:01.00', style, 'x')).lines[0];
    assert.equal(one('Nope').size, 40);
    assert.equal(one('*Sign').top, true);
});

test('MarginV: the event value wins, 0 means "use the style"', () => {
    const one = (mv) => parseAss(HEAD + dlg('0:00:00.00', '0:00:01.00', 'Default', 'x', mv)).lines[0];
    assert.equal(one(0).mV, 30);
    assert.equal(one(75).mV, 75);
});

test('fs override sets the size; bold/italic flags; missing style values use libass defaults', () => {
    const { lines } = parseAss(HEAD + dlg('0:00:00.00', '0:00:01.00', 'Sign', '{\\fs52.5}Big') + dlg('0:00:00.00', '0:00:01.00', 'Left', 'x'));
    assert.equal(lines[0].size, 52.5);
    assert.equal(lines[0].bold, true);
    assert.equal(lines[1].italic, true);
    const bare = parseAss('[Events]\nFormat: Start, End, Style, Text\nDialogue: 0:00:00.00,0:00:01.00,Default,x\n').lines[0];
    assert.equal(bare.size, 20);
    assert.equal(bare.mV, 10);
    assert.equal(bare.align, 2);
});

test('dialogue before any Format line, and garbage lines, do not throw', () => {
    assert.equal(parseAss('[Events]\nDialogue: 0:00:00.00,0:00:01.00,Default,,0,0,0,,x\nnonsense\n').lines.length, 0);
});

test('assLift: up for bottom, down for top only, empty for both, null for none; lead looks ahead', () => {
    const s = parseAss(HEAD
        + dlg('0:00:10.00', '0:00:12.00', 'Default', 'bottom')
        + dlg('0:00:20.00', '0:00:22.00', 'Sign', 'top')
        + dlg('0:00:30.00', '0:00:32.00', 'Default', 'b') + dlg('0:00:31.00', '0:00:33.00', 'Sign', 't'));
    assert.equal(assLift(s, 11), 'up');
    assert.equal(assLift(s, 21), 'down');
    assert.equal(assLift(s, 31.5), '');
    assert.equal(assLift(s, 15), null);
    assert.equal(assLift(s, 12), null, 'end is exclusive');
    assert.equal(assLift(s, 9), null);
    assert.equal(assLift(s, 9, 1.5), 'up');
});

const RECT = { left: 0, top: 0, width: 1280, height: 720 };

test('assBox: none on screen, top-only lines, or an empty canvas gives null', () => {
    const s = parseAss(HEAD + dlg('0:00:10.00', '0:00:12.00', 'Sign', 'top'));
    assert.equal(assBox(s, 11, RECT), null);
    const b = parseAss(HEAD + dlg('0:00:10.00', '0:00:12.00', 'Default', 'x'));
    assert.equal(assBox(b, 5, RECT), null);
    assert.equal(assBox(b, 11, { ...RECT, width: 0 }), null);
});

test('assBox: centred one-row line, sizes and MarginV scaled to the canvas', () => {
    const s = parseAss(HEAD + dlg('0:00:10.00', '0:00:12.00', 'Default', 'abcdefghij'));
    // font 40px, 10 chars * 20 = 200, + outline 2*2 = 204 wide, height 40*1.2 = 48, bottom = 720 - 30
    const b = assBox(s, 11, RECT);
    assert.deepEqual(b, { left: 538, right: 742, top: 642, bottom: 690 });
    // half-size canvas at an offset: everything halves, the origin moves
    const h = assBox(s, 11, { left: 100, top: 50, width: 640, height: 360 });
    assert.deepEqual(h, { left: 100 + 269, right: 100 + 371, top: 50 + 321, bottom: 50 + 345 });
});

test('assBox: MarginV of the event lifts the box', () => {
    const s = parseAss(HEAD + dlg('0:00:10.00', '0:00:12.00', 'Default', 'x', 100));
    assert.equal(assBox(s, 11, RECT).bottom, 620);
});

test('assBox: two rows double the height, the widest row sets the width', () => {
    const s = parseAss(HEAD + dlg('0:00:10.00', '0:00:12.00', 'Default', 'ab\\Nabcdefghij'));
    const b = assBox(s, 11, RECT);
    assert.equal(b.bottom - b.top, 96);
    assert.equal(b.right - b.left, 204);
});

test('assBox: a row wider than the room is clamped and counted as wrapped lines', () => {
    const s = parseAss(HEAD + dlg('0:00:10.00', '0:00:12.00', 'Default', 'x'.repeat(200)));
    // width 4004 vs room (1280-20) = 1260: 4 lines of 48
    const b = assBox(s, 11, RECT);
    assert.equal(b.right - b.left, 1260);
    assert.equal(b.bottom - b.top, 192);
});

test('assBox: left (an1) and right (an3) alignment follow the margins', () => {
    const s = parseAss(HEAD + dlg('0:00:10.00', '0:00:12.00', 'Left', 'abcdefghij') + dlg('0:00:10.00', '0:00:12.00', 'Left', '{\\an3}abcdefghij'));
    const both = assBox(s, 11, RECT);
    assert.equal(both.left, 50, 'first line decides');
    const right = assBox(parseAss(HEAD + dlg('0:00:10.00', '0:00:12.00', 'Left', '{\\an3}abcdefghij')), 11, RECT);
    assert.equal(right.right, 1280 - 60);
});

test('assBox: lead includes lines starting soon', () => {
    const s = parseAss(HEAD + dlg('0:00:10.00', '0:00:12.00', 'Default', 'x'));
    assert.equal(assBox(s, 9, RECT), null);
    assert.ok(assBox(s, 9, RECT, 1.5));
});

test('dodgeFor: clear box stays, otherwise shift left, or up when there is no room', () => {
    const card = { left: 900, right: 1200, top: 600, bottom: 700 };
    const bounds = { left: 0, right: 1280 };
    assert.deepEqual(dodgeFor(null, card, bounds), [0, 0]);
    assert.deepEqual(dodgeFor({ left: 0, right: 100, top: 600, bottom: 700 }, card, bounds), [0, 0]);
    assert.deepEqual(dodgeFor({ left: 300, right: 1000, top: 620, bottom: 690 }, card, bounds), [-116, 0]);
    assert.deepEqual(dodgeFor({ left: 10, right: 1000, top: 620, bottom: 690 }, card, bounds), [0, -106]);
    assert.deepEqual(dodgeFor({ left: 300, right: 1000, top: 620, bottom: 620 }, card, bounds), [0, 0], 'empty box');
});
