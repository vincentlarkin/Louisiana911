const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
function loadFunctions(names, globals = {}) {
  const context = vm.createContext({
    console, window: {}, AbortController, clearTimeout,
    // Pending request timeouts must not keep the test process alive.
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; },
    ...globals,
  });
  // Shared source sets the loaded functions read; defined once at script top level.
  for (const name of ['DELAYED_CLOSED_SOURCES', 'LIVE_SOURCES', 'SOURCE_GROUPS', 'SOURCE_ALIASES', 'POLL_REQUEST_TIMEOUT_MS']) {
    const line = new RegExp(`    const ${name} = .*;`).exec(html);
    assert.ok(line, `Missing ${name}`);
    vm.runInContext(line[0], context);
  }
  // Every polling request goes through this wrapper; it calls the context's fetch.
  for (const name of ['fetchWithTimeout', ...names]) loadInto(context, name);
  return context;
}
function loadInto(context, name) {
  const match = new RegExp(`    (?:async )?function ${name}\\(`).exec(html);
  assert.ok(match, `Missing function ${name}`);
  const end = html.indexOf('\n    }', match.index) + 6;
  vm.runInContext(html.slice(match.index, end), context);
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
const incident = { id: 1, source: 'caddo', latitude: 32.5, longitude: -93.7,
  description: 'TRAFFIC STOP', street: 'MAIN ST', units: 1, time: '1200' };

test('parish landing pages open the map despite saved list or mobile defaults and select the route source', () => {
  const start = html.indexOf('    const storedViewMode =');
  const end = html.indexOf('    // Initialize map', start);
  const sourceStart = html.indexOf('    const sourceFromUrl =');
  const sourceEnd = html.indexOf('    let currentKind', sourceStart);
  for (const source of ['caddo', 'batonrouge', 'lafayette', 'neworleans', null]) {
    for (const mobile of [true, false]) {
      for (const saved of ['list', 'map', null]) {
        const ctx = vm.createContext({
          preferences: { get: () => saved }, URLSearchParams, sharedIncidentView: null,
          document: { getElementById: () => source ? { dataset: { source } } : null },
          window: { matchMedia: () => ({ matches: mobile }), location: { search: '?source=lakecharles' } },
        });
        vm.runInContext(html.slice(start, end) + html.slice(sourceStart, sourceEnd), ctx);
        assert.equal(vm.runInContext('viewMode', ctx), source ? 'map' : saved || (mobile ? 'list' : 'map'));
        // Lake Charles and Sulphur links open Lake Charles and Sulphur.
        assert.equal(vm.runInContext('currentSource', ctx), source || 'calcasieu');
      }
    }
  }
});

test('coverage card dismisses and reopens with keyboard focus and accessible state', () => {
  const intro = {};
  const reopen = { focus() { this.focused = true; }, setAttribute(name, value) { this[name] = value; } };
  const close = { focus() { this.focused = true; } };
  const ctx = loadFunctions(['setCoverageIntroOpen'], {
    coverageIntro: intro, document: { getElementById: id => id === 'coverage-reopen' ? reopen : close },
  });
  ctx.setCoverageIntroOpen(false);
  assert.equal(intro.hidden, true);
  assert.equal(reopen.hidden, false);
  assert.equal(reopen['aria-expanded'], 'false');
  assert.equal(reopen.focused, true);
  ctx.setCoverageIntroOpen(true);
  assert.equal(intro.hidden, false);
  assert.equal(reopen.hidden, true);
  assert.equal(reopen['aria-expanded'], 'true');
  assert.equal(close.focused, true);
});

test('sharing reports successful native/copy outcomes without counting cancellation or failure', async () => {
  for (const outcome of ['native', 'cancel', 'copy', 'failed']) {
    const events = [];
    const ctx = loadFunctions(['shareIncident'], {
      window: { louisiana911Analytics: { track: (name, params) => events.push({name, params}) } },
      navigator: outcome === 'native' ? { share: async () => {} }
        : outcome === 'cancel' ? { share: async () => { throw { name: 'AbortError' }; } } : {},
      incidentShareUrl: () => 'https://louisiana911.com/incident/private-id',
      plainCase: text => text, areaPlainName: () => 'Shreveport',
      incidentLocationText: () => 'private location', plainLocationText: () => 'private location',
      normalizeSource: () => 'caddo', showIncidentShareNotice() {},
      copyTextToClipboard: async () => { if (outcome === 'failed') throw new Error('denied'); },
      console: { error() {} },
    });
    const result = await ctx.shareIncident(incident);
    const success = ['native', 'copy'].includes(outcome);
    assert.equal(result, success);
    assert.equal(events.length, success ? 1 : 0);
    if (success) {
      assert.equal(events[0].name, 'share');
      assert.equal(events[0].params.method, outcome === 'native' ? 'native' : 'copy_link');
      assert.equal(JSON.stringify(events).includes('private'), false);
    }
  }
});

test('share sheet text is plain words with the street and town', async () => {
  const shared = [];
  const ctx = loadFunctions(['normalizeSource', 'plainCase', 'areaPlainName', 'cleanLocationDisplayValue',
    'incidentLocationText', 'plainLocationText', 'shareIncident'], {
    navigator: { share: async data => { shared.push(data); } },
    incidentShareUrl: () => 'https://louisiana911.com/incident/abc',
    showIncidentShareNotice() {},
  });
  await ctx.shareIncident({ source: 'caddo', description: 'MEDICAL EMERGENCY', street: 'AMHERST',
    cross_streets: 'BURKE ST & QUILEN BLVD', municipality: 'SHV' });
  await ctx.shareIncident({ source: 'caddo', description: 'THEFT', street: '', cross_streets: '', municipality: 'CADD' });
  assert.deepEqual({ ...shared[0] }, {
    title: 'Medical Emergency in Shreveport',
    text: 'Medical Emergency near Amherst @ Burke St & Quilen Blvd, Shreveport',
    url: 'https://louisiana911.com/incident/abc',
  });
  assert.equal(shared[1].title, 'Theft');
  assert.equal(shared[1].text, 'Theft');
});

test('hang-up and open-line calls are blue; suicide attempts are solid red', () => {
  const ctx = loadFunctions(['_normalizeDesc', '_includesAny', '_includesWholeTerm', 'getSeverity', 'getSeverityColor']);
  const start = html.indexOf('    const FORCE_HIGH_SEVERITY_TERMS =');
  const end = html.indexOf('    function getSeverity(', start);
  vm.runInContext(html.slice(start, end), ctx);
  for (const description of ['HANG UP CALL', 'HANG-UP CALL', '911 HANGUP', 'OPEN LINE TO 911', 'OPEN 911 LINE', '911 OPEN LINE']) {
    const severity = ctx.getSeverity({ description, agency: 'LCPD' });
    assert.equal(severity, 'low', description);
    assert.equal(ctx.getSeverityColor(severity), '#3b8bff');
  }
  for (const agency of ['LCPD', 'EMS']) {
    for (const description of ['SUICIDE ATTEMPT', 'ATTEMPTED SUICIDE']) {
      const severity = ctx.getSeverity({ description, agency });
      assert.equal(severity, 'high', `${agency}: ${description}`);
      assert.equal(ctx.getSeverityColor(severity), '#ff3b3b');
    }
  }
  assert.equal(ctx.getSeverity({ description: 'HANG UP CALL - SHOTS FIRED', agency: 'LCPD' }), 'high');
});

test('delayed calls sort by original date across midnight and display Louisiana dates', () => {
  const ctx = loadFunctions(['_incidentTimeValue', '_chicagoParts', 'friendlyTimeLabel']);
  const now = new Date('2026-09-10T17:00:00Z');
  const older = { source: 'lakecharles', time: '2355', first_seen: '2026-09-03T04:55:00Z' };
  const newer = { source: 'lakecharles', time: '0010', first_seen: '2026-09-03T05:10:00Z' };
  assert.ok(ctx._incidentTimeValue(newer) > ctx._incidentTimeValue(older));
  assert.equal(ctx.friendlyTimeLabel(older, now).short, 'Sep 2, 11:55 PM');
  assert.equal(ctx.friendlyTimeLabel(newer, now).short, 'Sep 3, 12:10 AM');
});

test('places that post later are never labeled as active', () => {
  const ctx = loadFunctions(['normalizeSource', 'isHappeningNow', 'callStatusText', 'placeInfo', 'feedName', 'formatUnitCount']);
  for (const source of ['lakecharles', 'sulphur', 'neworleans']) {
    const call = { source, is_active: 1, units: 10 }; // New Orleans' newest calls keep is_active = 1
    assert.equal(ctx.normalizeSource(source), source);
    assert.equal(ctx.isHappeningNow(call), false, source);
    assert.doesNotMatch(ctx.callStatusText(call), /now|active|breaking/i, source);
    assert.match(ctx.feedName(call), /later|once a day/, source);
  }
  assert.match(ctx.placeInfo('calcasieu').delay, /24 hours later/);
  assert.match(ctx.placeInfo('neworleans').delay, /once a day/);
  assert.equal(ctx.placeInfo('caddo').delay || '', '');
  assert.equal(ctx.callStatusText({ source: 'caddo', is_active: 1 }), 'Active');
  assert.equal(ctx.callStatusText({ source: 'caddo', is_active: 0 }), 'Ended');
  assert.equal(ctx.formatUnitCount(0), 'Units not listed');
});

test('Lake Charles and Sulphur are one place', () => {
  const ctx = loadFunctions(['normalizeSource', 'sourceMembers', 'matchesSourceFilter', 'placeInfo']);
  const lake = { source: 'lakecharles' }, sulphur = { source: 'sulphur' }, caddo = { source: 'caddo' };
  assert.equal(ctx.matchesSourceFilter(lake, 'calcasieu'), true);
  assert.equal(ctx.matchesSourceFilter(sulphur, 'calcasieu'), true);
  assert.equal(ctx.matchesSourceFilter(caddo, 'calcasieu'), false);
  assert.equal(ctx.matchesSourceFilter(sulphur, 'lakecharles'), false);
  assert.equal(ctx.matchesSourceFilter(caddo, 'caddo'), true);
  assert.equal(ctx.matchesSourceFilter(caddo, 'all'), true);
  assert.equal(ctx.placeInfo('calcasieu').name, 'Lake Charles and Sulphur');
});

test('the place list starts with Caddo and ends with All Locations', () => {
  const places = [...html.matchAll(/class="source-tab[^"]*"[^>]*data-source="(\w+)"/g)].map(match => match[1]);
  assert.deepEqual(places, ['caddo', 'batonrouge', 'lafayette', 'neworleans', 'calcasieu', 'all']);
});

test('Caddo keeps the reported clock and anchored date across midnight', () => {
  const ctx = loadFunctions(['_incidentTimeValue', '_chicagoParts', 'friendlyTimeLabel']);
  const now = new Date('2026-09-10T17:00:00Z');
  const older = { source: 'caddo', time: '2350', reported_at: '2026-09-05T04:50:00+00:00',
    first_seen: '2026-09-05T05:16:47.404955+00:00', last_seen: '2026-09-06T07:00:00Z' };
  const newer = { source: 'caddo', time: '0010', reported_at: '2026-09-05T05:10:00+00:00' };
  assert.equal(ctx.friendlyTimeLabel(older, now).short, 'Sep 4, 11:50 PM');
  assert.equal(ctx.friendlyTimeLabel(newer, now).short, 'Sep 5, 12:10 AM');
  assert.ok(ctx._incidentTimeValue(newer) > ctx._incidentTimeValue(older));
  const otherSource = { source: 'batonrouge', time: '0020', first_seen: '2026-09-05T05:20:00Z' };
  assert.ok(ctx._incidentTimeValue(otherSource) > ctx._incidentTimeValue(newer));
});

test('every feed displays its reported date and keeps the source clock unchanged', () => {
  const ctx = loadFunctions(['_chicagoParts', 'friendlyTimeLabel']);
  for (const source of ['caddo', 'batonrouge', 'lafayette', 'neworleans', 'lakecharles', 'sulphur']) {
    const call = { source, time: '2350', reported_at: '2026-09-02T04:50:00Z',
      first_seen: '2026-09-05T05:10:00Z', last_seen: '2026-09-06T12:00:00Z' };
    assert.equal(ctx.friendlyTimeLabel(call, new Date('2026-09-10T17:00:00Z')).short, 'Sep 1, 11:50 PM', source);
  }
});

test('triangle preference renders one transparent shape without a nested circle', () => {
  const ctx = loadFunctions(['markerIcon'], {
    triangleMarkers: true, getSeverity: () => 'low', getSeverityColor: () => '#3b8bff',
    _markerSymbolSizePixels: () => 16, isApproximateLocation: () => false,
    _incidentSeed: () => 1, L: { divIcon: options => options },
  });
  const triangle = ctx.markerIcon(incident);
  assert.equal((triangle.html.match(/<polygon/g) || []).length, 1);
  assert.doesNotMatch(triangle.html, /<circle/);
  assert.match(triangle.html, /fill-opacity="0.28"/);
  ctx.triangleMarkers = false;
  const circle = ctx.markerIcon(incident);
  assert.equal((circle.html.match(/<circle/g) || []).length, 1);
  assert.doesNotMatch(circle.html, /<polygon/);
});

test('changes to a call redraw its marker', () => {
  const ctx = loadFunctions(['buildIncidentListSignature']);
  const before = ctx.buildIncidentListSignature([incident]);
  for (const changes of [{ description: 'FIRE' }, { street: 'OAK ST' },
    { latitude: 32.6 }, { agency: 'SFD' }, { geocode_quality: 'street-only' }]) {
    assert.notEqual(ctx.buildIncidentListSignature([{ ...incident, ...changes }]), before);
  }
  assert.equal(ctx.buildIncidentListSignature([{ ...incident }]), before);
});

test('existing markers move, restyle and keep the newest details without duplicating', () => {
  const element = { setAttribute() {} };
  const marker = {
    setLatLng(value) { this.coordinates = value; },
    setIcon(value) { this.icon = value; },
    getElement: () => element,
  };
  const ctx = loadFunctions(['buildIncidentListSignature', 'setMapMarkers'], {
    markers: new Map([[1, marker]]), mapMode: 'live',
    map: { hasLayer: () => true }, hasValidLocation: () => true,
    incidentCoordinatePair: i => [i.latitude, i.longitude],
    markerIcon: i => i.description, markerLabel: i => i.description,
    syncUnitPulseRing() {},
  });
  marker.renderSignature = ctx.buildIncidentListSignature([incident], 'live');
  const changed = { ...incident, latitude: 32.6, description: 'FIRE' };
  ctx.setMapMarkers([changed]);
  assert.deepEqual(marker.coordinates, [32.6, -93.7]);
  assert.equal(marker.icon, 'FIRE');
  assert.equal(marker.incidentData, changed);
  assert.equal(ctx.markers.size, 1);
});

test('Today only says how many calls are still happening once the live list has loaded', () => {
  const ctx = loadFunctions(['answerNote', 'isHappeningNow', 'normalizeSource'], {
    mapMode: 'history', nearMode: false, historySelectedDate: '2026-12-30', isoToday: '2026-12-30',
    liveLoadedFor: '', feedSource: () => 'caddo', isDelayedPlace: () => false,
  });
  const ended = { ...incident, id: 2, is_active: 0 };
  assert.equal(ctx.answerNote([ended]), 'Since midnight · active calls unavailable');
  ctx.liveLoadedFor = 'batonrouge';
  assert.equal(ctx.answerNote([ended]), 'Since midnight · active calls unavailable');
  ctx.liveLoadedFor = 'caddo';
  assert.equal(ctx.answerNote([ended]), 'Since midnight · 0 active');
  assert.equal(ctx.answerNote([ended, { ...incident, is_active: 1 }]), 'Since midnight · 1 active');
});

const callHtmlContext = (extra = {}, names = []) => loadFunctions(['escapeHtml', 'formatUnitCount', 'incidentUnitLabel', 'plainUnitText',
  'isMajorEvent', 'unitsHtml', 'callStateHtml', 'callFactsHtml', 'callPopupHtml', ...names], {
  UNIT_PULSE_THRESHOLD: 5, BIG_ICON: '<svg></svg>', mapMode: 'live', sharedIncidentView: null,
  hasValidLocation: () => true, isApproximateLocation: () => false, incidentCoordinatePair: i => [i.latitude, i.longitude],
  whereText: i => i.street, friendlyTimeLabel: () => ({ long: 'Today at 12:00 PM' }), agencyPlainName: i => i.agency,
  feedName: () => 'Caddo 911', plainCase: text => text, getSeverity: () => 'high', getSeverityClass: () => 'sev-high',
  severityLabel: () => 'Serious', callStatusText: () => 'Active', getIncidentShareId: () => 'abc', findCall: () => incident,
  nearbyReportUrl: (lat, lon) => `nearby:${lat},${lon}`, ...extra,
});

test('calls with 5 or more units are marked, by the same rule that makes them pulse on the map', () => {
  const ctx = callHtmlContext();
  assert.match(ctx.unitsHtml({ units: 5 }), /big-units.*5\u00a0units/);
  assert.equal(ctx.unitsHtml({ units: 4 }), '4\u00a0units');
  assert.equal(ctx.unitsHtml({ units: 0 }), '');
  const shrank = { units: 2, peak_units: 6, is_active: 0 };
  assert.doesNotMatch(ctx.unitsHtml(shrank), /big-units/);
  ctx.mapMode = 'history'; // a day's list goes by the most units a call ever had
  assert.match(ctx.unitsHtml(shrank), /big-units/);
});

test('a call opened on the map has labeled facts and every action', () => {
  const ctx = callHtmlContext();
  const call = { ...incident, agency: 'Shreveport <Police>', units: 7 };
  const popup = ctx.callPopupHtml(call);
  assert.deepEqual([...popup.matchAll(/<dt>(.*?)<\/dt>/g)].map(match => match[1]), ['Location', 'Time', 'Agency', 'Units']);
  assert.match(popup, /Shreveport &lt;Police&gt;/);
  assert.match(popup, /<dd><span class="big-units".*?>7<\/span><\/dd>/);
  assert.match(popup, /nearby:32.5,-93.7/);
  assert.match(popup, /data-popup-action="share"/);
  assert.match(popup, /data-popup-action="list"/);
  ctx.findCall = () => undefined; // it ended and left the list
  assert.doesNotMatch(ctx.callPopupHtml(call), /data-popup-action="list"/);
});

const pagerContext = (extra = {}) => loadFunctions(['pageCount', 'buildList', 'pageNumbers', 'pagerHtml'], {
  CALLS_PER_PAGE: 25, mobileQuery: { matches: false }, createCallRow: call => `<row>${call.id}</row>`, listSections: calls => [{ title: '', calls }], ...extra,
});

test('the list comes in pages, and every call is on exactly one', () => {
  const calls = Array.from({ length: 60 }, (_, id) => ({ id }));
  const sections = list => [{ title: 'Evening', calls: list.slice(0, 40) }, { title: 'Morning', calls: list.slice(40, 40) }, { title: 'Overnight', calls: list.slice(40) }];
  const ctx = pagerContext({ listSections: sections });
  assert.equal(ctx.pageCount(calls), 3);
  assert.equal(ctx.pageCount([]), 1);
  const pages = [1, 2, 3].map(page => ctx.buildList(calls, page));
  assert.deepEqual(pages.map(page => page.shown.length), [25, 25, 10]);
  assert.deepEqual(pages.flatMap(page => [...page.shown]).map(call => call.id), calls.map(call => call.id));
  // Page 2 ends one part of the day and starts the next, each with its heading.
  assert.deepEqual([...pages[1].html.matchAll(/<h3.*?>(.*?)<\/h3>/g)].map(match => match[1]), ['Evening · 40 calls', 'Overnight · 20 calls']);
  assert.doesNotMatch(html, /Show \$\{.*more/);
});

test('page buttons show the first, the last and the ones around this page', () => {
  const ctx = pagerContext();
  const numbers = (...args) => [...ctx.pageNumbers(...args)];
  assert.deepEqual(numbers(1, 2, 1), [1, 2]);
  assert.deepEqual(numbers(1, 19, 1), [1, 2, 3, 0, 19]);
  assert.deepEqual(numbers(4, 19, 1), [1, 2, 3, 4, 5, 0, 19]);
  assert.deepEqual(numbers(9, 19, 1), [1, 0, 8, 9, 10, 0, 19]);
  assert.deepEqual(numbers(19, 19, 1), [1, 0, 17, 18, 19]);
  assert.deepEqual(numbers(9, 19, 0), [1, 0, 9, 0, 19]);
  const first = ctx.pagerHtml(1, 3);
  assert.match(first, /data-page="0" aria-label="Previous page" disabled/);
  assert.match(first, /data-page="1" aria-label="Page 1 of 3" aria-current="page">1</);
  assert.match(first, /data-page="2" aria-label="Next page">/);
  assert.match(ctx.pagerHtml(3, 3), /data-page="4" aria-label="Next page" disabled/);
});

test('the count sits in the top bar as a number and what it counts', () => {
  const ctx = loadFunctions(['countParts', 'countPhrase', 'answerText'], {
    currentLevel: 'all', currentKind: 'all', mapMode: 'live', nearMode: false, nearbyRadiusMiles: 3,
    historySelectedDate: '2026-12-30', dayWords: () => ({ phrase: 'today' }),
  });
  const parts = (...args) => ({ ...ctx.countParts(...args) });
  assert.deepEqual(parts(null, 14), { number: '14', label: 'calls right now' });
  assert.deepEqual(parts(null, 0), { number: '0', label: 'calls right now' });
  ctx.mapMode = 'history';
  assert.deepEqual(parts(null, 1314), { number: '1,314', label: 'calls today' });
  assert.deepEqual(parts({ answer: 'Could not load calls' }, 0), { number: '', label: 'Could not load calls' });
  const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.match(header, /id="call-count"/);
});

test('the top bar has Map and List, and About opens the popup on this page', () => {
  const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.match(header, /data-view-mode="map".*?>Map<\/span><\/button>/s);
  assert.match(header, /data-view-mode="list".*?>List<\/span><\/button>/s);
  assert.match(header, /<button class="top-btn" id="about-btn"/);
  assert.doesNotMatch(header, /<a class="top-btn" href="\/about\/"/);
  const about = html.slice(html.indexOf('id="info-modal"'), html.indexOf('id="settings-modal"') > html.indexOf('id="info-modal"') ? html.indexOf('id="settings-modal"') : undefined);
  for (const row of ['Settings', 'Reports', 'About Louisiana911', 'Contact us', 'Source feeds']) assert.match(about, new RegExp(`>${row}<`));
});

test('the Caddo feed is called Caddo', () => {
  assert.match(html, /data-source="caddo"[^>]*><span class="place-option"><strong>Caddo<\/strong>/);
  assert.doesNotMatch(html, /Shreveport and Caddo/);
});

test('calls never offer directions to the scene', () => {
  assert.doesNotMatch(callHtmlContext().callPopupHtml(incident), /directions|maps\/dir|google/i);
  assert.doesNotMatch(html, />\s*Directions|maps\/dir/i);
});

test('a refresh updates an open popup only when the call changed', () => {
  const drawn = [];
  const call = { ...incident, units: 2 };
  const ctx = callHtmlContext({
    popupCall: call, popupHtml: '', endedCalls: new Map(), findCall: () => ctx.latest, latest: { ...call },
    callPopup: { setLatLng() { return this; }, setContent(html) { drawn.push(html); return this; } },
  }, ['refreshCallPopup']);
  ctx.popupHtml = ctx.callPopupHtml(call);
  ctx.refreshCallPopup();
  assert.equal(drawn.length, 0);
  ctx.latest = { ...call, units: 6 };
  ctx.refreshCallPopup();
  assert.equal(drawn.length, 1);
  assert.match(drawn[0], /big-units/);
  ctx.latest = undefined;
  ctx.endedCalls.set(call.id, { ...call, units: 6, is_active: 0 });
  ctx.refreshCallPopup();
  assert.equal(ctx.popupCall.is_active, 0);
});

// The feed-loading code with drawing stubbed out: `rendered` is what a redraw would show.
function liveContext(extra = {}, names = []) {
  const requests = [];
  const ctx = loadFunctions(['normalizeSource', 'sourceMembers', 'matchesSourceFilter', 'feedSource', 'sourceQueryParam',
    'isHappeningNow', 'matchesFilters', 'noteEndedCalls', 'updateIncidents', ...names], {
    liveRequestId: 0, currentSource: 'caddo', nearMode: false, currentIncidents: [], sharedIncidentView: null,
    mapMode: 'live', currentKind: 'all', currentLevel: 'all', liveLoadedFor: '', liveError: false, dayLoadedFor: '',
    endedCalls: new Map(), dayKey: () => 'day', hasValidLocation: () => true, refreshOpenCall() {},
    getIncidentShareId: i => i.share_id || String(i.id),
    fetch: () => { const r = deferred(); requests.push(r); return r.promise; },
    renderCalls: () => { ctx.rendered = ctx.currentIncidents; },
    ...extra,
  });
  return { ctx, requests };
}
const response = data => ({ ok: true, json: async () => data });

test('a removed Caddo call leaves the live map even when the response is empty', async () => {
  const { ctx, requests } = liveContext();
  const first = ctx.updateIncidents();
  requests[0].resolve(response([incident]));
  await first;
  assert.equal(ctx.rendered.length, 1);
  const next = ctx.updateIncidents();
  requests[1].resolve(response([]));
  await next;
  assert.equal(ctx.rendered.length, 0);
  assert.equal(ctx.currentIncidents.length, 0);
});

test('a slow old feed response cannot replace the newest response', async () => {
  const { ctx, requests } = liveContext();
  const first = ctx.updateIncidents();
  const second = ctx.updateIncidents();
  requests[1].resolve(response([{ ...incident, description: 'NEW' }]));
  await second;
  requests[0].resolve(response([{ ...incident, description: 'OLD' }]));
  await first;
  assert.equal(ctx.rendered[0].description, 'NEW');
});

test('feed telemetry reports displayed outcomes and ignores superseded failures', async () => {
  const { ctx, requests } = liveContext();
  const outcomes = [];
  ctx.window.louisiana911Analytics = { feedResult: result => outcomes.push(result) };
  ctx.hasValidLocation = i => i.latitude != null && i.longitude != null;
  ctx.console = { error() {} };
  const old = ctx.updateIncidents();
  const latest = ctx.updateIncidents();
  requests[1].resolve(response([incident, { ...incident, id: 2, latitude: null }]));
  await latest;
  requests[0].resolve({ ok: true, json: async () => { throw new Error('old bad data'); } });
  await old;
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].outcome, 'success');
  assert.equal(outcomes[0].count, 2);
  assert.equal(outcomes[0].mappableCount, 1);
  const empty = ctx.updateIncidents();
  requests[2].resolve(response([]));
  await empty;
  assert.equal(outcomes[1].count, 0);
  const failed = ctx.updateIncidents();
  requests[3].resolve({ ok: true, json: async () => { throw new Error('bad response'); } });
  await failed;
  assert.equal(outcomes[2].outcome, 'error');
});

test('leaving a shared call shows the full feed again, and later polls keep it', async () => {
  const shared = { ...incident, id: 9, share_id: 'abc', is_active: 0 };
  const other = { ...incident, id: 2, is_active: 1 };
  const { ctx, requests } = liveContext({
    sharedIncidentView: shared, resetList() {},
    renderSharedIncidentView() { ctx.sharedRenders = (ctx.sharedRenders || 0) + 1; },
  }, ['leaveSharedIncidentView', 'refreshFilteredView']);
  const poll = async data => {
    const pending = ctx.updateIncidents();
    requests.at(-1).resolve(response(data));
    await pending;
  };
  await poll([other]);
  assert.equal(ctx.sharedRenders, 1);
  assert.equal(ctx.rendered, undefined);

  ctx.refreshFilteredView();
  assert.deepEqual(ctx.rendered, [other]);
  assert.equal(ctx.sharedIncidentView, null);

  ctx.rendered = undefined;
  await poll([other]);
  assert.deepEqual(ctx.rendered, [other]);
  assert.equal(ctx.sharedRenders, 1);
});

test('every control that changes the list releases a shared call', () => {
  // refreshFilteredView() releases it for the filter and the sort.
  for (const [name, release] of [['refreshFilteredView', 'leaveSharedIncidentView'], ['applySourceFilter', 'leaveSharedIncidentView'],
    ['showDay', 'leaveSharedIncidentView'], ['showRightNow', 'leaveSharedIncidentView'], ['startNearMode', 'leaveSharedIncidentView'],
    ['closeCall', 'leaveSharedIncidentView'], ['applyFilter', 'refreshFilteredView'], ['setSort', 'refreshFilteredView'],
    ['clearFilters', 'refreshFilteredView']]) {
    const start = html.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `Missing ${name}`);
    const body = html.slice(start, html.indexOf('\n    }', start));
    assert.match(body, new RegExp(`${release}\\(\\)`), `${name} keeps the shared call pinned`);
  }
});

test('a source switch discards the previous source response', async () => {
  const { ctx, requests } = liveContext();
  const pending = ctx.updateIncidents();
  ctx.currentSource = 'lafayette';
  requests[0].resolve(response([incident]));
  await pending;
  assert.equal(ctx.rendered, undefined);
});

test('a failed location watch is cleared so retrying never runs two watchers', () => {
  const watches = new Map();
  let nextId = 0;
  const geolocation = {
    getCurrentPosition() {},
    watchPosition(onPosition, onError) { nextId += 1; watches.set(nextId, onError); return nextId; },
    clearWatch(id) { watches.delete(id); },
  };
  const waiterErrors = [];
  const ctx = loadFunctions(['startLocationTracking'], {
    navigator: { geolocation }, geolocationWatchId: null, followUserLocation: true,
    hasPrimedHighAccuracy: true, locationTrackingStartedAt: 0, bestAccuracyMeters: 0,
    bestLocationLatLng: null, waitingForBetterFixLogged: false, Number, Date,
    logLocationEvent() {}, setLocationButtonState: (state) => { ctx.buttonState = state; },
    userLocationWaiters: [{ reject: error => waiterErrors.push(error) }],
    updateUserLocation() {},
  });
  ctx.startLocationTracking();
  assert.equal(watches.size, 1);
  // A timeout does not stop a browser watch on its own.
  watches.get(1)({ code: 3, message: 'timeout' });
  assert.equal(watches.size, 0);
  assert.equal(vm.runInContext('geolocationWatchId', ctx), null);
  assert.equal(vm.runInContext('followUserLocation', ctx), false);
  assert.equal(ctx.buttonState, 'error');
  assert.equal(waiterErrors.length, 1);
  ctx.startLocationTracking();
  assert.equal(watches.size, 1);
  assert.equal(vm.runInContext('geolocationWatchId', ctx), 2);
});

test('follow mode survives its own recentering but stops when the visitor moves the map', () => {
  const ctx = loadFunctions(['flyToUserLocation', 'stopFollowingOnUserMove'], {
    followUserLocation: true, recenteringOnUser: false, Math,
  });
  // Leaflet's flyTo fires zoomstart synchronously, before any animation frame.
  ctx.map = { getZoom: () => 12, flyTo: (latLng, zoom) => { ctx.flown = [latLng, zoom]; ctx.stopFollowingOnUserMove(); } };
  ctx.flyToUserLocation([32.5, -93.7]);
  assert.deepEqual(ctx.flown, [[32.5, -93.7], 16]);
  assert.equal(vm.runInContext('followUserLocation', ctx), true);
  assert.equal(vm.runInContext('recenteringOnUser', ctx), false);
  ctx.stopFollowingOnUserMove();
  assert.equal(vm.runInContext('followUserLocation', ctx), false);
});

test('routine status polling leaves Today alone and reloads it at midnight', async () => {
  let centralDate = '2026-09-04';
  const selected = [];
  const ctx = loadFunctions(['updateStatus'], {
    currentSource: 'all', isoToday: centralDate, historySelectedDate: centralDate,
    fetch: async () => response({ centralDate, feedRefreshedAt: '12:00', scrapeInterval: 60000 }),
    document: { getElementById: () => ({ classList: { contains: () => false } }) },
    mapMode: 'history', nearMode: false, viewProblem: () => null, updatedLineEl: {}, syncCountNote() {}, renderCalls() {},
    setHistoryDate: (...args) => selected.push(args), renderDatePicker() {}, renderFeedNotices() {},
  });
  await ctx.updateStatus();
  assert.equal(selected.length, 0);
  centralDate = '2026-09-05';
  await ctx.updateStatus();
  assert.equal(selected.length, 1);
  assert.equal(selected[0][0], centralDate);
  assert.equal(selected[0][1].load, true);
});

test('the update time is a 12-hour Central clock, wherever the visitor is', async () => {
  const lastUpdate = {}, updatedLineEl = { hidden: true };
  let status = { centralDate: '2026-09-05', lastScrapeFinishedAt: '2026-09-06T02:08:15Z',
    lastUpdateDisplay: '21:08:15 CDT', lastUpdateTooltip: 'September 5, 2026 21:08 CDT' };
  const ctx = loadFunctions(['updateStatus'], {
    isoToday: '2026-09-05', historySelectedDate: '2026-09-05', mapMode: 'live', nearMode: false,
    viewProblem: () => null, updatedLineEl, fetch: async () => response(status),
    document: { getElementById: () => lastUpdate }, renderFeedNotices() {}, syncCountNote() {},
  });
  await ctx.updateStatus();
  assert.equal(lastUpdate.textContent, '9:08 PM');
  assert.equal(updatedLineEl.hidden, false);
  status = { ...status, lastScrapeFinishedAt: null };
  await ctx.updateStatus();
  assert.equal(lastUpdate.textContent, '21:08:15 CDT');
});

// Loading one day, with drawing stubbed out.
function dayContext(extra = {}) {
  const ctx = loadFunctions(['feedSource', 'dayKey', '_chicagoParts', 'centralDay', 'mergeDayCalls', 'normalizeSource', 'loadHistory'], {
    historyRequestId: 0, currentSource: 'caddo', nearMode: false, historySelectedDate: '2026-09-04',
    isoToday: '2026-09-04', historyDayCache: new Map(), historyBatchSize: 100, URLSearchParams,
    currentHistoryIncidents: [], currentIncidents: [], liveLoadedFor: 'caddo', endedCalls: new Map(),
    dayLoadedFor: '', dayError: false, renderCalls: () => { ctx.renders = (ctx.renders || 0) + 1; }, ...extra,
  });
  return ctx;
}

test('a day that fails to load clears the old day and offers to try again', async () => {
  const ctx = dayContext({ console: { error() {} }, currentHistoryIncidents: [incident],
    fetchHistoryApi: async () => ({ ok: false, status: 503 }) });
  await ctx.loadHistory('2026-09-04');
  assert.equal(ctx.currentHistoryIncidents.length, 0);
  assert.equal(ctx.dayError, true);
  assert.equal(ctx.dayLoadedFor, '');
  assert.equal(ctx.historyDayCache.size, 0);
  Object.assign(ctx, { mapMode: 'history', latestUserLatLng: null, nearProblem: '' });
  loadInto(ctx, 'viewProblem');
  assert.equal(ctx.viewProblem().label, 'Try again');
  ctx.dayError = false;
  assert.match(ctx.viewProblem().answer, /Loading/);
});

test('a day that is no longer wanted stops fetching more pages', async () => {
  const request = deferred();
  let calls = 0;
  const ctx = dayContext({ fetchHistoryApi: () => { calls++; return request.promise; } });
  const pending = ctx.loadHistory('2026-09-04');
  ctx.historySelectedDate = '2026-09-03';
  request.resolve(response({ incidents: [incident], total: 500 }));
  await pending;
  assert.equal(calls, 1);
  assert.equal(ctx.historyDayCache.size, 0);
});

test('Today counts finished calls and the ones still open, each once', async () => {
  const at = '2026-09-04T17:00:00Z';
  const ctx = dayContext({
    currentIncidents: [
      { ...incident, id: 1, is_active: 1, first_seen: at },
      { ...incident, id: 3, is_active: 1, first_seen: '2026-09-04T04:30:00Z' }, // 11:30 PM the day before
    ],
    fetchHistoryApi: async () => response({ incidents: [{ ...incident, id: 2, is_active: 0, first_seen: at }], total: 1 }),
  });
  await ctx.loadHistory('2026-09-04');
  assert.deepEqual(Array.from(ctx.currentHistoryIncidents, i => i.id).sort(), [1, 2]);
  assert.equal(ctx.dayLoadedFor, 'caddo:2026-09-04');

  // The open call ends before the server lists it as finished: still counted, no longer open.
  loadInto(ctx, 'noteEndedCalls');
  ctx.noteEndedCalls(ctx.currentIncidents, []);
  const later = ctx.mergeDayCalls(ctx.currentHistoryIncidents, [], ctx.endedCalls.values(), '2026-09-04');
  assert.deepEqual(Array.from(later, i => [i.id, i.is_active]).sort(), [[1, 0], [2, 0]]);
});

test('basemap authentication covers CARTO assets without leaking to other hosts', () => {
  const ctx = loadFunctions(['cartoRequest'], { URL, cartoKey: 'test key&value' });
  for (const host of ['basemaps.cartocdn.com', 'tiles.basemaps.cartocdn.com']) {
    const url = new URL(ctx.cartoRequest(`https://${host}/tile.pbf?existing=1`).url);
    assert.equal(url.searchParams.get('key'), 'test key&value');
    assert.equal(url.searchParams.get('existing'), '1');
  }
  for (const url of ['https://example.com/file', 'https://cartocdn.com.example.com/file',
    'https://evilcartocdn.com/file', 'http://basemaps.cartocdn.com/file']) {
    assert.equal(ctx.cartoRequest(url).url, url);
  }
});

test('vector styles share a renderer and unavailable WebGL falls back', () => {
  let creates = 0;
  const styles = [];
  const renderer = { on() {}, getCanvas: () => ({ addEventListener() {} }),
    setStyle(style) { styles.push(style); } };
  const layer = { addTo() {}, getMaplibreMap: () => renderer };
  const ctx = loadFunctions(['showVectorBasemap', 'fallBackToRaster'], {
    cartoKey: 'test-key', vectorFailed: false, vectorLayer: null, vectorMode: null,
    vectorLoadTimer: null, vectorProvider: null, oldMapStyle: false,
    BASEMAP_PROVIDERS: {
      colorful: { styles: { dark: 'dark-style', light: 'light-style' }, attribution: 'credits' },
      carto: { styles: { dark: 'carto-dark', light: 'carto-light' }, attribution: 'carto credits' },
    },
    cartoRequest: url => ({ url }), basemapRequest: url => ({ url }),
    handleBasemapError() {}, handleBasemapLoadTimeout() {},
    L: { maplibreGL() { creates++; return layer; } },
    map: { hasLayer: () => true, removeLayer() {} },
    setTimeout: () => 1, clearTimeout() {}, queueMicrotask: fn => fn(),
    basemapMode: 'dark', setBasemapMode() {},
  });
  assert.equal(ctx.showVectorBasemap('dark'), true);
  assert.equal(ctx.showVectorBasemap('dark'), true);
  assert.equal(ctx.showVectorBasemap('light'), true);
  assert.equal(creates, 1);
  assert.deepEqual(styles, ['light-style']);
  ctx.fallBackToRaster();
  assert.equal(ctx.vectorLayer, null);
  assert.equal(ctx.showVectorBasemap('dark'), false);
  ctx.vectorFailed = false;
  ctx.L.maplibreGL = () => { throw new Error('WebGL unavailable'); };
  assert.equal(ctx.showVectorBasemap('dark'), false);
  assert.equal(ctx.vectorFailed, true);
});

function vectorLibraryContext() {
  const appended = [];
  const redraws = [];
  const ctx = loadFunctions(['loadVectorLibraries', 'showVectorBasemap'], {
    cartoKey: '', vectorFailed: false, oldMapStyle: false, vectorLibraryState: 'idle',
    VECTOR_LIBRARY_CSS: '/vendor/maplibre.css',
    VECTOR_LIBRARY_SCRIPTS: ['/vendor/maplibre.js', '/vendor/adapter.js'],
    L: {}, basemapMode: 'dark', Promise,
    setBasemapMode: (mode, options) => redraws.push([mode, options]),
    document: { createElement: tag => ({ tag }), head: { appendChild: el => appended.push(el) } },
  });
  return { ctx, appended, redraws };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('the map libraries load only when the basemap is first drawn, then redraw it', async () => {
  const { ctx, appended, redraws } = vectorLibraryContext();
  assert.equal(appended.length, 0);
  assert.equal(ctx.showVectorBasemap('dark'), 'pending');
  assert.equal(ctx.showVectorBasemap('dark'), 'pending');
  await settle();
  assert.deepEqual(appended.map(el => el.href || el.src), ['/vendor/maplibre.css', '/vendor/maplibre.js']);
  appended[1].onload();
  await settle();
  assert.equal(appended[2].src, '/vendor/adapter.js');
  ctx.L.maplibreGL = () => { throw new Error('stop here'); };
  appended[2].onload();
  await settle();
  assert.equal(ctx.vectorLibraryState, 'ready');
  assert.equal(JSON.stringify(redraws), JSON.stringify([['dark', { persist: false }]]));
});

test('if the map libraries fail to load the map falls back to raster tiles', async () => {
  const { ctx, appended, redraws } = vectorLibraryContext();
  assert.equal(ctx.showVectorBasemap('dark'), 'pending');
  await settle();
  appended[1].onerror();
  await settle();
  assert.equal(ctx.vectorLibraryState, 'failed');
  assert.equal(redraws.length, 1);
  assert.equal(ctx.showVectorBasemap('dark'), false);
  assert.equal(appended.length, 2);
});

test('colorful maps are the default and old map style switches providers', () => {
  const created = [];
  const removed = [];
  const makeLayer = (options) => ({ options, addTo() {},
    getMaplibreMap: () => ({ on() {}, getCanvas: () => ({ addEventListener() {} }), setStyle() {} }) });
  const ctx = loadFunctions(['showVectorBasemap'], {
    cartoKey: '', vectorFailed: false, vectorLayer: null, vectorMode: null, vectorLoadTimer: null,
    vectorProvider: null, oldMapStyle: false,
    BASEMAP_PROVIDERS: {
      colorful: { styles: { dark: 'colorful-dark', light: 'colorful' }, attribution: 'VersaTiles' },
      carto: { styles: { dark: 'carto-dark', light: 'carto-light' }, attribution: 'CARTO' },
    },
    cartoRequest: url => ({ url }), basemapRequest: url => ({ url }),
    handleBasemapError() {}, handleBasemapLoadTimeout() {},
    L: { maplibreGL(options) { const layer = makeLayer(options); created.push(layer); return layer; } },
    map: { hasLayer: () => true, removeLayer(layer) { removed.push(layer); } },
    setTimeout: () => 1, clearTimeout() {}, fallBackToRaster() {},
  });
  // Colorful needs no key.
  assert.equal(ctx.showVectorBasemap('light'), true);
  assert.equal(created[0].options.style, 'colorful');
  assert.equal(ctx.vectorProvider, 'colorful');
  // Old map style without a CARTO key can't load; it falls back to raster.
  ctx.oldMapStyle = true;
  assert.equal(ctx.showVectorBasemap('light'), false);
  ctx.cartoKey = 'test-key';
  assert.equal(ctx.showVectorBasemap('dark'), true);
  assert.equal(removed[0], created[0]);
  assert.equal(created[1].options.style, 'carto-dark');
  assert.equal(created[1].options.attributionControl.customAttribution, 'CARTO');
  assert.equal(ctx.vectorProvider, 'carto');
});

test('street labels appear at incident focus zoom with readable dark and light colors', () => {
  const zooms = {}, colors = {};
  const renderer = {
    getLayer: () => true,
    setLayerZoomRange(id, min) { zooms[id] = min; },
    setLayoutProperty() {},
    setPaintProperty(id, name, color) { colors[id] = color; },
  };
  const ctx = loadFunctions(['improveStreetLabels']);
  ctx.improveStreetLabels(renderer, 'dark');
  assert.equal(zooms.roadname_minor, 14);
  assert.equal(colors.roadname_minor, '#bdc5cf');
  ctx.improveStreetLabels(renderer, 'light');
  assert.equal(colors.roadname_minor, '#525c69');
});

test('failed WebGL initialization still removes the adapter and activates raster', () => {
  let removed = false, fallback = false;
  const layer = { getMaplibreMap: () => null, getContainer: () => ({ remove() { removed = true; } }) };
  const ctx = loadFunctions(['fallBackToRaster'], {
    vectorFailed: false, vectorLayer: layer, vectorLoadTimer: null,
    clearTimeout() {}, queueMicrotask: fn => fn(), basemapMode: 'dark',
    map: { hasLayer: () => true, removeLayer(value) { value.onRemove(); } },
    setBasemapMode() { fallback = true; },
  });
  ctx.fallBackToRaster();
  assert.equal(removed, true);
  assert.equal(fallback, true);
  assert.equal(ctx.vectorLayer, null);
});

test('new visitors get triangles and saved shape/view choices survive initialization', () => {
  const start = html.indexOf('    const preferences =');
  const end = html.indexOf('    // Initialize map', start);
  const initialize = (values, mobile = false, blocked = false) => {
    const context = vm.createContext({
      localStorage: { getItem: key => { if (blocked) throw new Error('blocked'); return values[key] ?? null; },
        setItem: (key, value) => { if (blocked) throw new Error('blocked'); values[key] = value; } },
      window: { matchMedia: () => ({ matches: mobile }) },
      document: { getElementById: () => null },
    });
    vm.runInContext(html.slice(start, end), context);
    return { context, state: vm.runInContext('({triangleMarkers, viewMode})', context) };
  };
  assert.equal(initialize({}).state.triangleMarkers, true);
  assert.equal(initialize({}, true).state.viewMode, 'list');
  assert.equal(initialize({ louisiana911ViewMode: 'map' }, true).state.viewMode, 'map');
  assert.equal(initialize({ louisiana911TriangleMarkers: 'false' }).state.triangleMarkers, false);
  const values = {};
  const first = initialize(values);
  vm.runInContext("preferences.set('louisiana911TriangleMarkers', 'false'); preferences.set('louisiana911BasemapMode', 'light'); preferences.set('showAllHistoryOnMap', 'false')", first.context);
  const second = initialize(values);
  assert.equal(second.state.triangleMarkers, false);
  assert.equal(vm.runInContext("preferences.get('louisiana911BasemapMode')", second.context), 'light');
  assert.equal(vm.runInContext("preferences.get('showAllHistoryOnMap')", second.context), 'false');
  const restricted = initialize({}, true, true);
  assert.equal(restricted.state.triangleMarkers, true);
  assert.doesNotThrow(() => vm.runInContext("preferences.set('test','value')", restricted.context));
});

test('five-unit pulse follows marker shape and preserves historical peaks', () => {
  const layers = new Set();
  const ctx = loadFunctions(['isMajorEvent', 'shouldPulseForUnits', 'unitPulseIcon', 'createUnitPulseRing', 'removeUnitPulseRing', 'syncUnitPulseRing'], {
    UNIT_PULSE_THRESHOLD: 5, triangleMarkers: true,
    incidentCoordinatePair: i => i.latitude == null ? null : [i.latitude, i.longitude],
    _markerSymbolSizePixels: () => 19, getSeverity: () => 'high', getSeverityColor: () => '#ff3b3b',
    L: { divIcon: options => options, marker: (coords, options) => ({
      coordinates: coords, options, setIcon(icon) { this.icon = icon; },
      setLatLng(coords) { this.coordinates = coords; }, addTo() { layers.add(this); },
    }) },
    map: { hasLayer: layer => layers.has(layer), removeLayer: layer => layers.delete(layer) },
  });
  const marker = {}, call = { ...incident, units: '5' };
  ctx.syncUnitPulseRing(marker, call, 'live');
  const pulse = marker._unitPulseRing;
  assert.equal(layers.size, 1);
  assert.match(pulse.icon.html, /<polygon/);
  assert.doesNotMatch(pulse.icon.html, /<circle/);
  ctx.triangleMarkers = false;
  ctx.syncUnitPulseRing(marker, { ...call, latitude: 32.6 }, 'live');
  assert.equal(marker._unitPulseRing, pulse);
  assert.equal(layers.size, 1);
  assert.match(pulse.icon.html, /<circle/);
  assert.equal(pulse.coordinates[0], 32.6);
  ctx.syncUnitPulseRing(marker, { ...call, units: 4 }, 'live');
  assert.equal(layers.size, 0);
  assert.equal(marker._unitPulseRing, null);
  ctx.syncUnitPulseRing(marker, { ...call, is_active: 0, units: 1, peak_units: 6 }, 'history');
  assert.equal(layers.size, 1);
  ctx.syncUnitPulseRing(marker, { ...call, units: 1, peak_units: 6 }, 'live');
  assert.equal(layers.size, 0);
  ctx.syncUnitPulseRing(marker, call, 'live');
  assert.equal(layers.size, 1);
  ctx.syncUnitPulseRing(marker, { ...call, latitude: null }, 'live');
  assert.equal(layers.size, 0);
});

test('filters combine kind and seriousness, and past days count a call at its busiest', () => {
  const ctx = loadFunctions(['normalizeSource', 'isMajorEvent', 'matchesFilters', 'filtersInUse', 'incidentUnitLabel', 'formatUnitCount'], {
    UNIT_PULSE_THRESHOLD: 5, mapMode: 'history', currentKind: 'all', currentLevel: 'all', currentSort: 'recent',
    callKind: i => i.kind, getSeverity: i => i.severity,
  });
  const items = [
    { id: 1, units: 1, peak_units: 6, is_active: 0, kind: 'fire', severity: 'low' },
    { id: 2, units: '5', is_active: 0, kind: 'fire', severity: 'high' },
    { id: 3, units: 8, is_active: 0, kind: 'police', severity: 'high' },
    { id: 4, units: 4, kind: 'police', severity: 'high' },
  ];
  const ids = (kind, level) => items.filter(i => ctx.matchesFilters(i, kind, level)).map(i => i.id);
  assert.deepEqual(ids('all', 'all'), [1, 2, 3, 4]);
  assert.deepEqual(ids('all', 'big'), [1, 2, 3]);
  assert.deepEqual(ids('fire', 'big'), [1, 2]);
  assert.deepEqual(ids('fire', 'serious'), [2]);
  assert.deepEqual(ids('traffic', 'all'), []);
  assert.match(ctx.incidentUnitLabel(items[0]), /1 unit · peak 6/);
  assert.equal(ctx.filtersInUse(), false);
  ctx.currentLevel = 'big';
  assert.equal(ctx.filtersInUse(), true);
  for (const units of [undefined, null, '', 'unknown', 0, 4, Infinity]) {
    assert.equal(ctx.isMajorEvent({ units }, 'history'), false);
  }
});

test('every real call wording sorts into police, fire, medical or traffic', () => {
  const start = html.indexOf('    function _normalizeDesc(');
  const end = html.indexOf('    function getSeverityClass(');
  const ctx = loadFunctions(['normalizeSource', 'getIncidentAgencyUnits']);
  vm.runInContext(html.slice(start, end).replace(/^    const /gm, '    var '), ctx);
  const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'kind_cases.json'), 'utf8'));
  for (const { source, agency, description, kind } of cases) {
    assert.equal(ctx.callKind({ source, agency, description }), kind, `${description} / ${agency} / ${source}`);
  }
});

test('history notices respect hour-long Retry-After values', () => {
  const text = {}, progress = { style: {} };
  const ctx = loadFunctions(['updateHistoryRequestNotice', 'showHistoryRequestNotice'], {
    historyRequestNoticeDeadline: 0, historyRequestNoticeDuration: 1,
    historyRequestNoticeTimer: null, historyRequestNoticeHideTimer: null,
    historyRequestNotice: { classList: { add() {} }, setAttribute() {} },
    historyRequestNoticeText: text, historyRequestNoticeProgress: progress,
    Date: { now: () => 1000000 }, setInterval: () => 1, clearInterval() {}, clearTimeout() {},
  });
  ctx.showHistoryRequestNotice(7200);
  assert.equal(ctx.historyRequestNoticeDeadline, 8200000);
  assert.match(text.textContent, /2 hours/);
});

test('map severity matches the shared cases used by report counts', () => {
  const start = html.indexOf('    function _normalizeDesc(');
  const end = html.indexOf('    function getSeverityClass(');
  const ctx = vm.createContext({});
  vm.runInContext(html.slice(start, end).replace(/^    const /gm, '    var '), ctx);
  const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'severity_cases.json'), 'utf8'));
  for (const { description, agency, severity } of cases) {
    assert.equal(ctx.getSeverity({ description, agency }), severity, `${description} / ${agency}`);
  }
});

test('plain wording: mixed case, spelled-out agencies and areas, plain severity words', () => {
  const ctx = loadFunctions(['normalizeSource', 'getIncidentAgencyUnits', 'formatAgencyDisplay', 'plainCase',
    'agencyPlainName', 'areaPlainName', 'severityLabel']);
  // Same cases as app.py _plain_case(), which writes the link-preview text.
  for (const { raw, plain } of JSON.parse(fs.readFileSync(path.join(__dirname, 'plain_text_cases.json'), 'utf8'))) {
    assert.equal(ctx.plainCase(raw), plain, raw);
  }
  assert.equal(ctx.agencyPlainName({ source: 'caddo', agency: 'SPD' }), 'Shreveport Police');
  assert.equal(ctx.agencyPlainName({ source: 'sulphur', agency: 'SPD' }), 'Sulphur Police');
  assert.equal(ctx.agencyPlainName({ source: 'caddo', agency: 'CFD3' }), 'Caddo Fire District 3');
  assert.equal(ctx.agencyPlainName({ source: 'lafayette', agency: 'POLICE FIRE' }), 'Police / Fire');
  assert.equal(ctx.agencyPlainName({ source: 'caddo', agency: 'NCMC' }), 'NCMC');
  assert.equal(ctx.areaPlainName({ source: 'caddo', municipality: 'SHV' }), 'Shreveport');
  assert.equal(ctx.areaPlainName({ source: 'caddo', municipality: 'CADD' }), '');
  assert.equal(ctx.areaPlainName({ source: 'lafayette', municipality: 'LAFAYETTE' }), 'Lafayette');
  assert.equal(ctx.severityLabel('high'), 'Serious');
  assert.equal(ctx.severityLabel('low'), 'Minor');
});

test('the list says who and where in everyday words', () => {
  const ctx = loadFunctions(['normalizeSource', 'getIncidentAgencyUnits', 'agencyShortName', 'plainCase', 'areaPlainName',
    'plainLocationText', 'whereText'], { incidentLocationText: i => i.street });
  const who = (source, agency) => ctx.agencyShortName({ source, agency });
  assert.equal(who('caddo', 'SPD'), 'Police');
  assert.equal(who('caddo', 'CSO'), 'Sheriff');
  assert.equal(who('caddo', 'SFD'), 'Fire department');
  assert.equal(who('caddo', 'CFD3'), 'Fire department');
  assert.equal(who('caddo', 'EMS'), 'Ambulance');
  assert.equal(who('neworleans', 'NOPD'), 'Police');
  assert.equal(who('lafayette', 'POLICE FIRE'), 'Police and fire department');
  assert.equal(who('caddo', 'XYZ'), '');
  const where = street => ctx.whereText({ source: 'neworleans', municipality: 'New Orleans', street });
  assert.equal(where('LINE AVE @ PIERREMONT RD'), 'Line Ave at Pierremont Rd, New Orleans');
  assert.equal(where('035XX General De Gaulle Dr'), '3500 block of General De Gaulle Dr, New Orleans');
  assert.equal(where('091XX Blk Belfast St'), '9100 block of Belfast St, New Orleans');
  assert.equal(where('000XX Canal St'), 'First block of Canal St, New Orleans');
  assert.equal(where('Approx Loc: 015XX Iberville St'), 'Near 1500 block of Iberville St, New Orleans');
});

test('days read as Today, Yesterday, a weekday, then a date', () => {
  const ctx = loadFunctions(['isoDaysBefore', 'dayWords'], {
    isoToday: '2026-12-03',
    parseISODate: iso => new Date(`${iso}T00:00:00`),
    isoFromParts: (y, m, d) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
  });
  assert.deepEqual({ ...ctx.dayWords('2026-12-03') }, { tab: 'Today', phrase: 'today', date: 'Thursday, December 3' });
  assert.equal(ctx.dayWords('2026-12-02').phrase, 'yesterday');
  assert.deepEqual({ ...ctx.dayWords('2026-11-30') }, { tab: 'Monday', phrase: 'on Monday', date: 'November 30' });
  // A week ago is the same weekday as today, so it needs its date.
  assert.equal(ctx.dayWords('2026-11-26').phrase, 'on November 26');
  assert.equal(ctx.dayWords('2025-12-31').phrase, 'on December 31, 2025');
  assert.equal(ctx.isoDaysBefore('2026-03-09', 1), '2026-03-08'); // the short day of the time change
  assert.equal(ctx.isoDaysBefore('2026-01-01', 1), '2025-12-31');
});

test('the headline answers how many, what kind, and when', () => {
  const ctx = loadFunctions(['countPhrase', 'answerText'], {
    currentKind: 'all', currentLevel: 'all', nearMode: false, mapMode: 'live', nearbyRadiusMiles: 3,
    historySelectedDate: '2026-12-02', dayWords: () => ({ phrase: 'yesterday' }),
  });
  assert.equal(ctx.answerText(12), '12 calls right now');
  assert.equal(ctx.answerText(1), '1 call right now');
  assert.equal(ctx.answerText(0), 'No calls right now');
  ctx.nearMode = true;
  assert.equal(ctx.answerText(6), '6 calls within 3 miles');
  ctx.nearbyRadiusMiles = 1;
  assert.equal(ctx.answerText(6), '6 calls within 1 mile');
  Object.assign(ctx, { nearMode: false, mapMode: 'history', currentKind: 'fire' });
  assert.equal(ctx.answerText(2), '2 fire calls yesterday');
  ctx.currentLevel = 'big';
  assert.equal(ctx.answerText(3), '3 fire calls with 5 or more units yesterday');
  Object.assign(ctx, { currentKind: 'all', currentLevel: 'serious' });
  assert.equal(ctx.answerText(1500), '1,500 serious calls yesterday');
});

test('friendly times are 12-hour Central with Today / Yesterday / date', () => {
  const ctx = loadFunctions(['_chicagoParts', 'friendlyTimeLabel']);
  const now = new Date('2026-11-05T02:40:00Z'); // 8:40 PM CST, Nov 4
  assert.deepEqual({ ...ctx.friendlyTimeLabel({ source: 'caddo', time: '2032' }, now) }, { clock: '8:32 PM', short: '8:32 PM', long: 'Today at 8:32 PM' });
  assert.equal(ctx.friendlyTimeLabel({ source: 'caddo', time: '0005' }, now).short, '12:05 AM');
  // Undated live feed showing a clock later than now happened yesterday.
  assert.equal(ctx.friendlyTimeLabel({ source: 'caddo', time: '2350' }, now).short, 'Yesterday 11:50 PM');
  assert.equal(ctx.friendlyTimeLabel({ source: 'sulphur', time: '2345', first_seen: '2026-10-31T04:45:43Z' }, now).short, 'Oct 30, 11:45 PM');
  assert.equal(ctx.friendlyTimeLabel({ source: 'neworleans', time: '0554', first_seen: '2026-11-04T11:54:00Z' }, now).long, 'Today at 5:54 AM');
});

test('near me keeps calls inside the circle, closest first', () => {
  const ctx = loadFunctions(['distanceMiles', 'incidentsNear', 'formatMiles'], {
    isUnknownLocation: incident => incident.street === 'Unknown',
    incidentCoordinatePair: incident => Number.isFinite(incident.latitude) ? [incident.latitude, incident.longitude] : null,
  });
  const center = [32.5, -93.75];
  const rows = ctx.incidentsNear([
    { id: 'far', latitude: 32.6, longitude: -93.75, street: 'A' },          // ~6.9 mi
    { id: 'near', latitude: 32.505, longitude: -93.75, street: 'B' },       // ~0.35 mi
    { id: 'mid', latitude: 32.52, longitude: -93.75, street: 'C' },         // ~1.4 mi
    { id: 'nomap', latitude: null, longitude: null, street: 'D' },
    { id: 'unknown', latitude: 32.5, longitude: -93.75, street: 'Unknown' },
  ], center, 3);
  assert.deepEqual(rows.map(row => row.incident.id), ['near', 'mid']);
  assert.ok(Math.abs(rows[1].miles - 1.38) < 0.05);
  assert.equal(ctx.incidentsNear([], [NaN, 1], 3).length, 0);
  assert.equal(ctx.formatMiles(0.05), 'Under 0.1 mi');
  assert.equal(ctx.formatMiles(2.345), '2.3 mi');
});

test('distances say which way in one plain word', () => {
  const ctx = loadFunctions(['compassWord']);
  const from = (lat, lon) => ctx.compassWord(32.5, -93.75, 32.5 + lat, -93.75 + lon);
  assert.equal(from(0.1, 0), 'north');
  assert.equal(from(-0.1, 0), 'south');
  assert.equal(from(0, 0.1), 'east');
  assert.equal(from(0, -0.1), 'west');
});

test('feed and status requests that never answer are aborted so polling continues', async () => {
  const hang = (url, options) => new Promise((_, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const timers = [];
  const fakeTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };

  const { ctx } = liveContext();
  const outcomes = [];
  Object.assign(ctx, { fetch: hang, setTimeout: fakeTimeout, console: { error() {} } });
  ctx.window.louisiana911Analytics = { feedResult: result => outcomes.push(result) };
  const feed = ctx.updateIncidents();
  assert.equal(timers.at(-1).ms, 30000);
  timers.at(-1).fn();
  await feed;
  assert.equal(outcomes.at(-1).outcome, 'error');

  const status = loadFunctions(['updateStatus'], {
    fetch: hang, setTimeout: fakeTimeout, console: { error() {}, warn() {} },
    document: { getElementById: () => ({ classList: { contains: () => false } }) },
  });
  const pending = status.updateStatus();
  timers.at(-1).fn();
  await pending;
});

test('the poll loop always reschedules and a visibility change cannot start a second loop', async () => {
  const scheduled = [];
  let release;
  let feedCalls = 0;
  const ctx = loadFunctions(['pollLoop'], {
    pollTimer: null, pollIntervalMs: 60000, lastPollAt: 0, pollInFlight: false,
    document: { hidden: false }, console: { error() {} },
    clearTimeout() {}, setTimeout: (fn, ms) => { scheduled.push(ms); return scheduled.length; },
    updateIncidents: () => { feedCalls += 1; return new Promise(done => { release = done; }); },
    updateStatus: async () => { throw new Error('status broke'); },
  });
  const first = ctx.pollLoop();
  await ctx.pollLoop();
  assert.equal(feedCalls, 1);
  assert.equal(scheduled.length, 0);
  release();
  await first;
  assert.deepEqual(scheduled, [60000]);
  assert.equal(vm.runInContext('pollInFlight', ctx), false);
});

test('parish outlines load once from the local file, never the national county data', async () => {
  const fs = require('node:fs');
  const outlines = JSON.parse(fs.readFileSync(path.join(__dirname, '../public/parish-outlines.json'), 'utf8'));
  assert.deepEqual(outlines.features.map(f => f.id).sort(), ['22017', '22019', '22033', '22055', '22071']);
  const requested = [];
  const added = [];
  const moveHandlers = [];
  const ctx = loadFunctions(['fetchOutlineGeoJson', 'loadParishOutline'], {
    parishOutlineLayer: null, parishOutlineRequest: null,
    map: { on: (name, handler) => { if (name === 'move') moveHandlers.push(handler); } },
    fetch: async url => { requested.push(url); return { ok: true, json: async () => outlines }; },
    getParishOutlineStyle: () => ({}),
    L: {
      svg: options => ({ options }),
      geoJSON: (data, options) => ({ addTo() { added.push({ data, options }); } }),
    },
  });
  // Switching to the map view twice quickly must not add the outline twice.
  await Promise.all([ctx.loadParishOutline(), ctx.loadParishOutline()]);
  assert.deepEqual(requested, ['parish-outlines.json']);
  assert.equal(added.length, 1);
  // Its own SVG layer, drawn past the screen edges, keeps up with a drag.
  assert.deepEqual({ ...added[0].options.renderer.options }, { pane: 'parish', padding: 0.5 });
  assert.equal(moveHandlers.length, 1);
  assert.doesNotMatch(html, /geojson-counties-fips|data\.nola\.gov\/resource\/tu2j-8k42/);
});

test('self-hosted tiles: requests are rewritten to our host and nothing else is touched', () => {
  const ctx = loadFunctions(['cartoRequest', 'basemapRequest'], {
    URL, VERSATILES_ORIGIN: 'https://tiles.versatiles.org', tileHost: 'https://maps.louisiana911.com',
    useTileHost: true, cartoKey: 'k',
  });
  for (const path of ['/assets/styles/colorful-dark/style.json', '/tiles/osm/11/490/828',
    '/assets/glyphs/noto_sans_regular/0-255.pbf', '/assets/sprites/base@2x.json']) {
    assert.equal(ctx.basemapRequest(`https://tiles.versatiles.org${path}`).url, `https://maps.louisiana911.com${path}`);
  }
  assert.match(ctx.basemapRequest('https://a.basemaps.cartocdn.com/x.png').url, /key=k/);
  assert.equal(ctx.basemapRequest('https://example.com/tiles.versatiles.org/x').url, 'https://example.com/tiles.versatiles.org/x');
  ctx.useTileHost = false;
  assert.equal(ctx.basemapRequest('https://tiles.versatiles.org/tiles/osm/1/0/0').url, 'https://tiles.versatiles.org/tiles/osm/1/0/0');
});

test('basemap failures step down: our copy, then the public server, then raster; single tiles never', () => {
  const steps = [];
  const make = (overrides = {}) => loadFunctions(['handleBasemapError', 'handleBasemapLoadTimeout', 'fallBackFromTileHost'], {
    useTileHost: true, vectorProvider: 'colorful', tileHostTileLoaded: false, tileHostTileErrors: 0,
    vectorLayer: {}, vectorMode: 'dark', basemapMode: 'dark', vectorLoadTimer: null,
    map: { hasLayer: () => true, removeLayer() { steps.push('remove'); } },
    queueMicrotask: fn => fn(), clearTimeout() {}, console: { warn() {} },
    setBasemapMode: () => steps.push('public'), fallBackToRaster: () => steps.push('raster'),
    ...overrides,
  });

  // Missing tiles outside the extract, once our copy has served tiles: keep going.
  let ctx = make({ tileHostTileLoaded: true });
  for (let i = 0; i < 20; i++) ctx.handleBasemapError({ sourceId: 'versatiles-shortbread', tile: {} });
  assert.deepEqual(steps, []);

  // Our copy serving no tiles at all: switch to the public server once.
  ctx = make();
  for (let i = 0; i < 10; i++) ctx.handleBasemapError({ sourceId: 'versatiles-shortbread', tile: {} });
  assert.deepEqual(steps.splice(0), ['remove', 'public']);
  assert.equal(vm.runInContext('useTileHost', ctx), false);

  // A style failure on our copy goes to the public server, then to raster.
  ctx = make();
  ctx.handleBasemapError({ error: new Error('style failed') });
  ctx.handleBasemapError({ error: new Error('style failed') });
  assert.deepEqual(steps.splice(0), ['remove', 'public', 'raster']);

  // Without our copy, tile errors are ignored and a style failure goes to raster.
  ctx = make({ useTileHost: false });
  ctx.handleBasemapError({ sourceId: 'versatiles-shortbread', tile: {} });
  ctx.handleBasemapLoadTimeout();
  assert.deepEqual(steps.splice(0), ['raster']);
});

test('opening a day keeps the map where the visitor is looking', async () => {
  // Any use of the map here would throw: there is none in this context.
  const ctx = dayContext({ fetchHistoryApi: async () => response({ incidents: [incident, { ...incident, id: 2 }], total: 2 }) });
  await ctx.loadHistory('2026-09-04');
  assert.equal(ctx.currentHistoryIncidents.length, 2);
  assert.equal(ctx.dayError, false);
  for (const name of ['renderCalls', 'setMapMarkers', 'showDay']) {
    const start = html.indexOf(`function ${name}(`);
    assert.doesNotMatch(html.slice(start, html.indexOf('\n    }', start)), /fitBounds|setView|flyTo/, `${name} must not move the map`);
  }
});

test('basemap skips tile fades and pulses pause while the map moves', () => {
  const created = [];
  const ctx = loadFunctions(['showVectorBasemap', 'setMapMoving'], {
    cartoKey: '', vectorFailed: false, vectorLayer: null, vectorMode: null, vectorLoadTimer: null,
    vectorProvider: null, oldMapStyle: false,
    BASEMAP_PROVIDERS: { colorful: { styles: { dark: 'd', light: 'l' }, attribution: 'v' } },
    basemapRequest: url => ({ url }), handleBasemapError() {}, handleBasemapLoadTimeout() {}, fallBackToRaster() {},
    L: { maplibreGL(options) { created.push(options); return { addTo() {},
      getMaplibreMap: () => ({ on() {}, getCanvas: () => ({ addEventListener() {} }) }) }; } },
    map: { getContainer: () => container }, setTimeout: () => 1, clearTimeout() {},
  });
  const classes = new Set();
  var container = { classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) } };
  ctx.map.getContainer = () => container;
  assert.equal(ctx.showVectorBasemap('dark'), true);
  assert.equal(created[0].fadeDuration, 0);
  assert.equal(created[0].renderWorldCopies, false);
  ctx.setMapMoving(true);
  assert.ok(classes.has('map-moving'));
  ctx.setMapMoving(false);
  assert.ok(!classes.has('map-moving'));
  const css = require('node:fs').readFileSync(path.join(__dirname, '../public/styles.css'), 'utf8');
  assert.match(css, /\.map-moving \.unit-count-pulse \{\s*animation-play-state: paused;/);
});

test('self-hosted tiles can live under a path on this site', () => {
  const ctx = loadFunctions(['cartoRequest', 'basemapRequest'], {
    URL, VERSATILES_ORIGIN: 'https://tiles.versatiles.org', tileHost: 'https://louisiana911.com/basemap',
    useTileHost: true, cartoKey: '',
  });
  assert.equal(ctx.basemapRequest('https://tiles.versatiles.org/tiles/osm/11/490/828').url,
    'https://louisiana911.com/basemap/tiles/osm/11/490/828');
  assert.equal(ctx.basemapRequest('https://tiles.versatiles.org/assets/glyphs/noto_sans_regular/0-255.pbf').url,
    'https://louisiana911.com/basemap/assets/glyphs/noto_sans_regular/0-255.pbf');
  const check = /const tileHost = (\/.*\/i)\.test/.exec(html);
  const pattern = eval(check[1]);
  assert.ok(pattern.test('https://louisiana911.com/basemap'));
  assert.ok(!pattern.test('https://louisiana911.com/basemap?x=1'));
  assert.ok(!pattern.test('https://louisiana911.com/base map'));
});

test('the site opens on a linked place, else the visitor\'s last place, else Caddo', () => {
  const start = html.indexOf('    const supportedSources =');
  const end = html.indexOf('\n', html.indexOf('    let currentSource =', start));
  const pick = (sourceFromUrl, { shared = null, remembered = null } = {}) => {
    const ctx = vm.createContext({
      sourceFromUrl, sharedIncidentView: shared, preferences: { get: () => remembered },
    });
    vm.runInContext(html.slice(start, end), ctx);
    return vm.runInContext('currentSource', ctx);
  };
  assert.equal(pick(null), 'caddo');
  assert.equal(pick('nowhere'), 'caddo');
  assert.equal(pick('all'), 'all');
  assert.equal(pick('sulphur'), 'calcasieu');
  assert.equal(pick(null, { shared: { id: 5 } }), 'all');
  assert.equal(pick(null, { remembered: 'batonrouge' }), 'batonrouge');
  assert.equal(pick(null, { remembered: 'all' }), 'all');
  // A stale or tampered saved value is ignored.
  assert.equal(pick(null, { remembered: 'sulphur' }), 'caddo');
  assert.equal(pick(null, { remembered: 'constructor' }), 'caddo');
  // A link and a shared call both win over the saved place.
  assert.equal(pick('lafayette', { remembered: 'batonrouge' }), 'lafayette');
  assert.equal(pick(null, { shared: { id: 5 }, remembered: 'batonrouge' }), 'all');
  assert.match(html, /class="source-tab active"[^>]*data-source="caddo"/);
});

test('picking a place saves it, including the one a link already opened', () => {
  const saved = [];
  const ctx = loadFunctions(['applySourceFilter'], {
    supportedSources: new Set(['all', 'caddo', 'batonrouge', 'lafayette', 'neworleans', 'calcasieu']),
    LAST_SOURCE_KEY: 'louisiana911Source', currentSource: 'caddo',
    preferences: { set: (key, value) => saved.push([key, value]) },
    nearMode: false, isDelayedPlace: () => false, coverageIntro: null, historyCountsByMonth: new Map(),
    closePlaceMenu() {}, leaveSharedIncidentView() {}, focusMapOnSourceSelection() {}, updateStatus() {}, loadView() {},
  });
  ctx.applySourceFilter('batonrouge');
  ctx.applySourceFilter('sulphur');
  ctx.applySourceFilter('calcasieu');
  ctx.applySourceFilter('nowhere');
  assert.deepEqual(saved.map(([, value]) => value), ['batonrouge', 'calcasieu', 'calcasieu']);
  assert.ok(saved.every(([key]) => key === 'louisiana911Source'));
  assert.equal(ctx.currentSource, 'calcasieu');
});

test('feed notices follow the open place and clear when the feed recovers', async () => {
  const node = () => ({ children: [], append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; } });
  const el = Object.assign(node(), { hidden: true });
  let resized = 0;
  const ctx = loadFunctions(['sourceMembers', 'feedSource', 'renderFeedNotices'], {
    currentSource: 'caddo', nearMode: false, feedNoticeKey: '', normalizeSource: source => source,
    document: { getElementById: () => el, createElement: node },
    updateHeaderHeight() { resized += 1; },
  });
  const caddo = { source: 'caddo', title: 'Caddo 911 updates are down.', text: 'x', contact: 'webmaster@vincentlarkin.com' };
  const nola = { source: 'neworleans', title: 'Portal down.', text: 'y', contact: null };
  const sulphur = { source: 'sulphur', title: 'Sulphur updates are down.', text: 'z', contact: null };
  const titles = () => el.children.map(row => row.children[0].textContent);

  ctx.renderFeedNotices([caddo, nola, sulphur]);
  assert.deepEqual(titles(), [caddo.title]);
  assert.equal(el.hidden, false);
  assert.equal(el.children[0].children.at(-1).href, 'mailto:webmaster@vincentlarkin.com');
  ctx.renderFeedNotices([caddo, nola, sulphur]);
  assert.equal(resized, 1, 'an unchanged notice is not rendered again');

  ctx.currentSource = 'calcasieu';
  ctx.renderFeedNotices([caddo, nola, sulphur]);
  assert.deepEqual(titles(), [sulphur.title]);
  ctx.currentSource = 'all';
  ctx.renderFeedNotices([caddo, nola]);
  assert.deepEqual(titles(), [caddo.title, nola.title]);
  ctx.renderFeedNotices([]);
  assert.equal(el.hidden, true);
  assert.equal(el.children.length, 0);
});
