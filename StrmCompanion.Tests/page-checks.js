// Checks for the config page that need no browser. Run from the repo root: node StrmCompanion.Tests/page-checks.js
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'StrmCompanion', 'Configuration');
const html = fs.readFileSync(path.join(dir, 'configPage.html'), 'utf8');
const js = fs.readFileSync(path.join(dir, 'configPage.js'), 'utf8');

let failed = false;
function check(name, ok, info) {
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (info ? ' - ' + info : ''));
    if (!ok) failed = true;
}

// Every id the media stats code builds or uses must exist in the page
const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
const needed = ['mediaFailedCount', 'mediaFailedHeader', 'mediaFailedBody', 'mediaFailedList', 'btnRetryFailed',
    'statsCoverage', 'statsCoverageBar', 'statsCoverageText', 'chkAllLibraries',
    'numFirstRetryDays', 'numSecondRetryDays', 'numLaterRetryDays'];
for (const prefix of ['Movies', 'Episodes', 'All']) {
    for (const column of ['Total', 'Scanned', 'NotScanned', 'Failed', 'Queued']) {
        needed.push('stat' + prefix + column);
    }
}
const missing = needed.filter(id => !ids.has(id));
check('page has all ids', missing.length === 0, missing.join(', '));

// Polls stopped by viewhide must start again on viewshow
const viewShow = js.slice(js.indexOf("addEventListener('viewshow'"), js.indexOf("addEventListener('viewhide'"));
check('viewshow restarts media poll', /if \(mediaJobId\) startMediaPoll\(\)/.test(viewShow));
check('viewshow restarts merge poll', /if \(mergeJobId\) startMergePoll\(\)/.test(viewShow));

// "All libraries" checkbox logic, run against mock checkboxes
const match = js.match(/function applyAllLibraries\(\) \{[\s\S]*?\n        \}\n/);
check('applyAllLibraries found', !!match);
if (match) {
    const box = (value, checked) => ({ value, checked, disabled: false, dataset: {} });
    const boxes = [box('1', true), box('2', false), box('3', true)];
    const all = { checked: false };
    const list = { style: {}, querySelectorAll: () => boxes };
    const view = { querySelector: s => (s === '#chkAllLibraries' ? all : list) };
    const apply = new Function('view', match[0] + '; return applyAllLibraries;')(view);
    const saved = () => boxes.filter(c => c.disabled ? c.dataset.manualChecked === '1' : c.checked).map(c => c.value).join(',');
    const state = () => boxes.map(c => (c.checked ? 'x' : '-') + (c.disabled ? 'L' : '')).join(' ');

    apply();
    check('off leaves selection alone', state() === 'x - x' && saved() === '1,3', state());
    all.checked = true;
    apply();
    check('on ticks and locks all', state() === 'xL xL xL', state());
    check('on keeps manual selection for saving', saved() === '1,3', saved());
    apply();
    check('applying again keeps manual selection', saved() === '1,3', saved());
    all.checked = false;
    apply();
    check('off restores manual selection', state() === 'x - x' && saved() === '1,3', state());
}

process.exit(failed ? 1 : 0);
