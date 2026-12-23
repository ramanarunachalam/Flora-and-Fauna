/* Tree Walk: pick a start and an end point, get a walking route and a guided
   tour of the unique tree species along it.  Depends on trees.js globals:
   window.map_osm_map, window.all_quad_tree, window.id_map, quad_tree_find,
   fetch_grid_data, get_part_image_urls, get_module_base, set_key_value_map,
   localize_measure, MEASURE_PARTS, load_module_data, get_template_data, FLORA_BASE. */

const TOUR_CORRIDOR_M = 20;     // trees within this distance of the route are candidates
const TOUR_MAX_KM     = 1.5;    // refuse longer routes (a 1 to 1.5 km walk is plenty for a tree walk)
// Which species-card parts to show in the popup (matched on the English part name).
// The console logs every available part name the first time a popup opens, so tune this.
const TOUR_FACT_RE    = /origin|native|country|distribution|season|flower/i;
const TOUR_WALK_MPS   = 8;      // auto mode: simulated walking speed in m/s (a real walk is about 1.4)
const TOUR_DWELL_MS   = 6000;   // auto mode: how long to stay at each tree
const TOUR_STOP_ZOOM   = 19;     // zoom used when stepping to a tree (never zooms out; the start keeps your current zoom)
const TOUR_SLIDE_MS    = 1800;   // auto mode: time per picture while paused at a tree
const TOUR_DWELL_MAX_MS = 14000; // auto mode: longest pause at one tree, however many pictures it has
const TOUR_ROUTE_URL  = 'https://routing.openstreetmap.de/routed-foot/route/v1/foot/';

const TOUR = { state: 'idle', map: null, layer: null, panel: null, start: null, end: null,
               stops: [], idx: 0, facts: {}, logged: false, busy: false,
               walk: null, walker: null, swiper: null, length: 0,
               auto: false, waiting: false, d: 0, next: 0, last: 0, raf: 0, timer: 0 };

/* ---------- geometry (metres, local equirectangular) ---------- */
function tour_xy(p, lat0) {
    const k = Math.PI / 180, R = 6371000;
    return [ p[1] * k * R * Math.cos(lat0 * k), p[0] * k * R ];
}

function tour_seg(p, a, b) {                       // -> [distance, t along segment]
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    let t = l2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    return [ Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy)), t ];
}

/* ---------- localization helper ---------- */
function tour_t(key, vars) {
    let s = get_lang_map_word(key);
    if (vars) {
        for (const [k, v] of Object.entries(vars)) {
            s = s.replaceAll(`{${k}}`, v);
        }
    }
    return s;
}

function tour_collect(route) {
    const lat0 = route[0][0];
    const pts = route.map(p => tour_xy(p, lat0));
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    const pad = TOUR_CORRIDOR_M / 111000 * 1.5;
    const lats = route.map(p => p[0]), lngs = route.map(p => p[1]);
    const found = quad_tree_find(window.all_quad_tree, Math.min(...lats) - pad, Math.min(...lngs) - pad,
                                 Math.max(...lats) + pad, Math.max(...lngs) + pad, 0);
    const best = {};                                // one tree per species: the one nearest the path
    for (const [lat, lng, id] of found) {
        const p = tour_xy([lat, lng], lat0);
        let d = Infinity, along = 0;
        for (let i = 1; i < pts.length; i++) {
            const [dd, t] = tour_seg(p, pts[i - 1], pts[i]);
            if (dd < d) { d = dd; along = cum[i - 1] + t * (cum[i] - cum[i - 1]); }
        }
        if (d <= TOUR_CORRIDOR_M && (best[id] === undefined || d < best[id].d)) best[id] = { lat, lng, id, d, along };
    }
    return { stops: Object.values(best).sort((a, b) => a.along - b.along), length: cum[cum.length - 1] };
}

async function tour_route(a, b) {
    try {
        const r = await d3.json(`${TOUR_ROUTE_URL}${a.lng},${a.lat};${b.lng},${b.lat}?overview=full&geometries=geojson`);
        return r.routes[0].geometry.coordinates.map(([lng, lat]) => [lat, lng]);
    } catch (e) {
        return [[a.lat, a.lng], [b.lat, b.lng]];    // fall back to a straight line
    }
}

/* ---------- UI ---------- */
function tour_set_panel(html) {
    if (!TOUR.panel) return;
    TOUR.panel.innerHTML = html;
}

function tour_set_status(titleKey, msgKey, vars = {}, opts = {}) {
    const {
        btnKey = 'Cancel',
        btnClass = 'btn-secondary',
        action = 'tree_tour_end()',
        stepBadge = '',
        stepLabel = ''
    } = opts;

    tour_set_panel(get_template_data('tour-status-template', {
        title: tour_t(titleKey),
        message: tour_t(msgKey, vars),
        btnText: tour_t(btnKey),
        btnClass,
        action,
        stepBadge,
        stepLabel: stepLabel ? tour_t(stepLabel) : ''
    }));
}

function tour_make_panel(map) {
    if (window.innerWidth <= 991) {
        const div = document.createElement('div');
        div.className = 'TOUR_PANEL TOUR_PANEL_MOBILE';
        div.addEventListener('click', ev => ev.stopPropagation());
        const mapEl = document.getElementById('MAPINFO');
        mapEl.parentNode.insertBefore(div, mapEl);
        TOUR.panel = div;
        TOUR.ctrl = null;
        return;
    }

    const ctrl = L.control({ position: 'topright' });
    ctrl.onAdd = () => {
        const div = L.DomUtil.create('div', 'TOUR_PANEL');
        L.DomEvent.disableClickPropagation(div);
        L.DomEvent.disableScrollPropagation(div);
        div.addEventListener('click', ev => ev.stopPropagation());
        TOUR.panel = div;
        return div;
    };
    ctrl.addTo(map);
    TOUR.ctrl = ctrl;
}

function tour_pin(n, cls) {
    return L.divIcon({
        className: '',
        iconSize: [28, 28],
        iconAnchor: [14, 14],
        html: get_template_data('tour-pin-template', { n, cls: cls || '' }).trim()
    });
}

// Ask the page to draw its own tree markers for the new view, once, after our move finishes.
// (Never hook 'moveend' permanently: the page's redraw ends with setView(), which fires 'moveend' again.)
function tour_redraw_after_move() {
    const map = TOUR.map;
    map.once('moveend', () => setTimeout(() => {
        if (TOUR.state !== 'idle' && tour_alive()) draw_map_on_move();
    }, 0));
}

function tour_alive() {                              // the app rebuilds the map on some actions
    return TOUR.map !== null && TOUR.map === window.map_osm_map;
}

function tree_tour_begin() {
    const map = window.map_osm_map;
    if (!map) return;
    tree_tour_end();
    TOUR.map = map;
    TOUR.layer = L.layerGroup().addTo(map);
    map.getContainer().classList.add('TOUR_PICKING');   // tree markers ignore clicks so a point can be picked anywhere
    TOUR.state = 'start';
    tour_make_panel(map);
    tour_set_status(
        'Tree Walk',
        'Click <span class="TOUR_KEY">START</span> point on map',
        {},
        { stepBadge: 'A', stepLabel: 'Step 1 of 2' }
    );
    map.getContainer().style.cursor = 'crosshair';
    map.on('click', tour_on_click);

    if (window.innerWidth <= 991) {
        const target = document.getElementById('TITLE_HEADER') || TOUR.panel || document.getElementById('MAPINFO');
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

function tree_tour_end() {
    const map = TOUR.map;
    if (map) {
        try {
            map.off('click', tour_on_click);
            map.getContainer().style.cursor = '';
            map.getContainer().classList.remove('TOUR_PICKING');
            if (TOUR.layer) map.removeLayer(TOUR.layer);
            if (TOUR.ctrl) map.removeControl(TOUR.ctrl);
        } catch (e) { /* map already destroyed */ }
    }
    if (TOUR.panel && !TOUR.ctrl) TOUR.panel.remove();
    cancelAnimationFrame(TOUR.raf);
    clearTimeout(TOUR.timer);
    tour_swiper_destroy();
    Object.assign(TOUR, { state: 'idle', map: null, layer: null, ctrl: null, panel: null,
                          start: null, end: null, stops: [], idx: 0, busy: false,
                          walk: null, walker: null, swiper: null, length: 0,
                          auto: false, waiting: false, d: 0, next: 0, last: 0 });
    document.removeEventListener('keydown', tour_on_key);
}

async function tour_on_click(e) {
    if (TOUR.busy) return;
    if (TOUR.state === 'start') {
        TOUR.start = e.latlng;
        L.marker(e.latlng, { icon: tour_pin('A', 'TOUR_END') }).addTo(TOUR.layer);
        TOUR.state = 'end';
        tour_set_status(
            'Tree Walk',
            'Click <span class="TOUR_KEY">END</span> point on map',
            {},
            { stepBadge: 'B', stepLabel: 'Step 2 of 2' }
        );
    } else if (TOUR.state === 'end') {
        TOUR.end = e.latlng;
        L.marker(e.latlng, { icon: tour_pin('B', 'TOUR_END') }).addTo(TOUR.layer);
        TOUR.map.off('click', tour_on_click);
        TOUR.map.getContainer().style.cursor = '';
        TOUR.map.getContainer().classList.remove('TOUR_PICKING');
        await tour_build();
    }
}

async function tour_build() {
    TOUR.busy = true;
    tour_set_status('Tree Walk', 'Finding the trees along your walk...');
    await fetch_grid_data();
    const route = await tour_route(TOUR.start, TOUR.end);
    const { stops, length } = tour_collect(route);
    TOUR.busy = false;
    if (length > TOUR_MAX_KM * 1000) {
        tour_set_status(
            'Too long',
            '{dist} km. Pick points under {max} km apart.',
            { dist: (length / 1000).toFixed(1), max: TOUR_MAX_KM },
            { btnKey: 'Try again', btnClass: 'btn-primary', action: 'tree_tour_begin()' }
        );
        return;
    }
    if (stops.length === 0) {
        tour_set_status(
            'No trees found',
            'Within {dist} m of this route.',
            { dist: TOUR_CORRIDOR_M },
            { btnKey: 'Try again', btnClass: 'btn-primary', action: 'tree_tour_begin()' }
        );
        return;
    }
    TOUR.stops = stops;                      // every unique species along the route, no cap
    L.polyline(route, { color: '#2e7d32', weight: 5, opacity: 0.85, dashArray: '8 6' }).addTo(TOUR.layer);
    TOUR.length = length;
    TOUR.stops.forEach((s, i) => {
        s.marker = L.marker([s.lat, s.lng], { icon: tour_pin(i + 1), zIndexOffset: 1000 }).addTo(TOUR.layer);
        s.marker.bindPopup(L.popup({ minWidth: 250, maxWidth: 260, className: 'TOUR_POPUP' }));
        s.marker.on('popupclose', tour_swiper_destroy);
        s.marker.on('click', () => tour_manual(i));
    });
    tour_build_walk(route, TOUR.stops);
    TOUR.state = 'tour';
    tour_nav_panel();
    document.addEventListener('keydown', tour_on_key);
    tour_overview();                          // show the whole route first; Next / Auto starts the walk
}

function tour_nav_panel() {
    tour_set_panel(get_template_data('tour-nav-template', {
        title: tour_t('Tree Walk')
    }));
    document.getElementById('TOUR_PREV').addEventListener('click', () => tour_manual(TOUR.idx - 1));
    document.getElementById('TOUR_NEXT').addEventListener('click', () => tour_manual(TOUR.idx + 1));
    document.getElementById('TOUR_AUTO').addEventListener('click', tour_auto_toggle);
    document.getElementById('TOUR_STOP').addEventListener('click', tree_tour_end);
}

function tour_on_key(e) {
    if (TOUR.state !== 'tour') return;
    if (e.key === 'ArrowRight') tour_manual(TOUR.idx + 1);
    else if (e.key === 'ArrowLeft') tour_manual(TOUR.idx - 1);
}

/* ---------- stepping & popup ---------- */
async function tour_facts(id) {
    if (TOUR.facts[id]) return TOUR.facts[id];
    const imap = window.id_map, h = imap.handle_map[id];
    const out = [], names = [], images = [];
    try {
        const data = await d3.json(`${FLORA_BASE}/${get_module_base(h)}.json`);
        for (const g of (data.cardinfo || [])) {
            for (const cv0 of g.CV) {
                const en = imap.english_key_part[cv0.N];
                names.push(en);
                if (!TOUR_FACT_RE.test(en)) continue;
                const cv = structuredClone(cv0);
                const indexed = (cv.V[0] === 1);
                set_key_value_map(cv, 'V');
                if (!indexed && en in MEASURE_PARTS) cv.V = localize_measure(cv.V, en);
                out.push({ k: imap.lang_map['Key Part'][cv0.N], v: cv.V });
            }
        }
        const gal = data.galleryinfo && data.galleryinfo.gallery;       // same list the cube gallery uses
        for (const image_id of (gal ? String(gal).split(',') : [])) {
            const is_digit = image_id.length === 4;
            const part = is_digit ? image_id : imap.english_key_image[image_id];
            if (!part) continue;
            const [i_url, t_url] = get_part_image_urls(h, part);
            images.push({ cap: (is_digit ? image_id : imap.lang_key_image[image_id]) || '', thumb: t_url, full: i_url });
        }
    } catch (e) { /* show the popup without facts */ }
    if (!TOUR.logged) { console.log('Tree Walk: available part names:', names); TOUR.logged = true; }
    TOUR.facts[id] = { rows: out, images };
    return TOUR.facts[id];
}

function tour_popup_html(i, facts) {
    const s = TOUR.stops[i], imap = window.id_map, h = imap.handle_map[s.id];
    const [i_url, t_url] = get_part_image_urls(h, imap.english_key_image[h[H_PART]]);
    const imgs = (facts && facts.images) || [];
    const rows = (facts && facts.rows) || [];

    return get_template_data('tour-popup-template', {
        id: s.id,
        stopNum: i + 1,
        totalStops: TOUR.stops.length,
        dist: Math.round(s.d),
        name: imap.lang_name_map[s.id],
        botanical: botanical_full_name(h),
        base: FLORA_BASE,
        hasCarousel: imgs.length > 1,
        images: imgs,
        singleImg: i_url,
        singleThumb: t_url,
        rows: rows,
        isLoading: !facts
    });
}

function tour_swiper_destroy() {
    if (!TOUR.swiper) return;
    try { TOUR.swiper.destroy(true, true); } catch (e) { /* already gone */ }
    TOUR.swiper = null;
}

// (Re)draw the popup for stop i and start its picture slider. Pictures can be swiped, dragged or
// stepped with the small arrows, and move by themselves in auto mode.
function tour_render_popup(i, facts) {
    tour_swiper_destroy();
    const popup = TOUR.stops[i].marker.getPopup();
    popup.setContent(tour_popup_html(i, facts));
    const el = popup.getElement();
    if (!el) return;                                  // popup was closed meanwhile
    el.querySelectorAll('img[data-fallback]').forEach(img => img.addEventListener('error', () => {
        if (!img.dataset.tried) { img.dataset.tried = '1'; img.src = img.dataset.fallback; }   // full picture missing: try the thumbnail
    }));
    const box = el.querySelector('.TOUR_SWIPER');
    if (box && typeof Swiper !== 'undefined') {
        TOUR.swiper = new Swiper(box, {
            grabCursor: true,
            speed: 400,
            loop: true,
            pagination: { el: box.querySelector('.swiper-pagination'), clickable: true },
            navigation: { prevEl: box.querySelector('.swiper-button-prev'), nextEl: box.querySelector('.swiper-button-next') },
            autoplay: {
                delay: TOUR_SLIDE_MS,
                disableOnInteraction: false,
                pauseOnMouseEnter: true
            }
        });
    }
}

// Make the tree at this stop the page's "chosen tree": every tree of that species is highlighted
// on the map (bigger, darker icon) and the side panel shows it, exactly as if its marker was clicked.
function tour_choose(tree_id) {
    if (window.area_type === 'trees') return;         // a species map is drawn from the chosen tree; don't change it
    if (typeof area_chosen_tree !== 'function' || !window.area_marker_list) return;
    try {
        area_chosen_tree(+tree_id);
        find_area_carousel_tree(window.chosen_tree_id);   // bring it to the front of the page's tree carousel
    } catch (e) { /* the page has no carousel or markers for it right now */ }
}

async function tour_go(i, animate = false) {
    if (!tour_alive()) { tree_tour_end(); return; }
    i = Math.max(0, Math.min(TOUR.stops.length - 1, i));
    TOUR.idx = i;
    const s = TOUR.stops[i], map = TOUR.map;
    TOUR.next = i + 1;
    tour_choose(s.id);

    const last = TOUR.stops.length - 1;
    document.getElementById('TOUR_COUNT').textContent = `${i + 1}/${TOUR.stops.length}`;
    document.getElementById('TOUR_PREV').disabled = false;   // Prev from stop 1 returns to the overview
    document.getElementById('TOUR_NEXT').disabled = (i === last);
    TOUR.stops.forEach((t, j) => {                  // highlight only the current number
        t.marker.setIcon(tour_pin(j + 1, j === i ? 'TOUR_ACTIVE' : ''));
        t.marker.setZIndexOffset(j === i ? 3000 : 1000);
    });

    const openStopPopup = async () => {
        if (TOUR.idx !== i || !tour_alive()) return;
        const popup = s.marker.getPopup();
        const cached = TOUR.facts[s.id];
        popup.setContent(tour_popup_html(i, cached));
        s.marker.openPopup();
        tour_render_popup(i, cached);
        if (!cached) {
            const facts = await tour_facts(s.id);
            if (TOUR.idx === i && tour_alive()) tour_render_popup(i, facts);
        }
    };

    if (animate) {
        tour_glide_to(s.walk, [s.lat, s.lng], openStopPopup);
    } else {
        TOUR.d = s.walk;
        if (TOUR.walker) TOUR.walker.setLatLng([s.lat, s.lng]);
        tour_redraw_after_move();
        map.setView([s.lat, s.lng], Math.max(map.getZoom(), TOUR_STOP_ZOOM), { animate: true });
        await openStopPopup();
    }
}

/* ---------- auto mode: a walker walks to each tree, pauses, shows it ---------- */
// The walk path follows the route and makes a short side trip to each tree and back.
function tour_build_walk(route, stops) {
    const lat0 = route[0][0];
    const cum = [0];
    for (let i = 1; i < route.length; i++) {
        const a = tour_xy(route[i - 1], lat0), b = tour_xy(route[i], lat0);
        cum.push(cum[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]));
    }
    const at = (d) => {                               // point on the route at distance d
        let i = 1;
        while (i < cum.length - 1 && cum[i] < d) i++;
        const len = cum[i] - cum[i - 1], t = len ? (d - cum[i - 1]) / len : 0;
        return [ route[i - 1][0] + (route[i][0] - route[i - 1][0]) * t,
                 route[i - 1][1] + (route[i][1] - route[i - 1][1]) * t ];
    };
    const path = [route[0]];
    let v = 1;
    for (const s of stops) {
        while (v < route.length && cum[v] < s.along) path.push(route[v++]);
        const q = at(s.along);
        path.push(q, [s.lat, s.lng]);
        s.walkIdx = path.length - 1;
        path.push(q);
    }
    while (v < route.length) path.push(route[v++]);
    const wc = [0];
    for (let i = 1; i < path.length; i++) {
        const a = tour_xy(path[i - 1], lat0), b = tour_xy(path[i], lat0);
        wc.push(wc[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]));
    }
    stops.forEach(s => { s.walk = wc[s.walkIdx]; });
    TOUR.walk = { path, cum: wc, total: wc[wc.length - 1] };
}

function tour_walk_pos(d) {
    const { path, cum } = TOUR.walk;
    let i = 1;
    while (i < cum.length - 1 && cum[i] < d) i++;
    const len = cum[i] - cum[i - 1], t = len ? Math.min(1, Math.max(0, (d - cum[i - 1]) / len)) : 0;
    return [ path[i - 1][0] + (path[i][0] - path[i - 1][0]) * t,
             path[i - 1][1] + (path[i][1] - path[i - 1][1]) * t ];
}

function tour_ensure_walker(ll) {
    if (!TOUR.walker) {
        TOUR.walker = L.marker(ll, {
            interactive: false,
            zIndexOffset: 5000,
            icon: L.divIcon({
                className: '',
                iconSize: [52, 52],
                iconAnchor: [26, 26],
                html: get_template_data('tour-walker-template', {}).trim()
            })
        }).addTo(TOUR.layer);
    }
    TOUR.walker.setLatLng(ll);
}

function tour_glide_to(targetD, targetLL, onArrive) {
    cancelAnimationFrame(TOUR.raf);
    const map = TOUR.map;
    const startD = TOUR.d;
    const startZoom = map.getZoom();
    const targetZoom = Math.max(startZoom, TOUR_STOP_ZOOM);
    const dist = Math.abs(targetD - startD);

    // Match Auto walk speed (TOUR_WALK_MPS)
    const duration = dist > 0 ? (dist / TOUR_WALK_MPS) * 1000 : 0;
    let t0 = 0;

    tour_ensure_walker(tour_walk_pos(startD));
    map.closePopup();

    const step = (ts) => {
        if (!tour_alive() || TOUR.state !== 'tour') return;
        if (!t0) t0 = ts;
        const raw = duration > 0 ? Math.min(1, (ts - t0) / duration) : 1;

        TOUR.d = startD + (targetD - startD) * raw;
        const ll = (raw >= 1 && targetLL) ? targetLL : tour_walk_pos(TOUR.d);
        TOUR.walker.setLatLng(ll);

        const z = startZoom + (targetZoom - startZoom) * raw;
        map.setView(ll, z, { animate: false });

        if (raw < 1) {
            TOUR.raf = requestAnimationFrame(step);
        } else {
            TOUR.raf = 0;
            draw_map_on_move();
            if (onArrive) onArrive();
        }
    };

    TOUR.raf = requestAnimationFrame(step);
}

function tour_manual(i) {                             // Prev / Next / arrow keys / pin click
    tour_auto_pause();
    if (i < 0) tour_overview(true); else tour_go(i, true);
}

function tour_overview_center(map) {
    const zoom = map.getZoom();
    const size = map.getSize();
    const pts = (TOUR.walk ? TOUR.walk.path : [
        [TOUR.start.lat, TOUR.start.lng],
        [TOUR.end.lat, TOUR.end.lng]
    ]).map(ll => map.project(ll, zoom));

    const minX = Math.min(...pts.map(p => p.x));
    const maxX = Math.max(...pts.map(p => p.x));
    const minY = Math.min(...pts.map(p => p.y));
    const maxY = Math.max(...pts.map(p => p.y));

    const padLeft = 48;
    const panelW = (TOUR.panel && TOUR.panel.offsetWidth) ? TOUR.panel.offsetWidth + 24 : 240;
    const padRight = Math.min(panelW, Math.floor(size.x * 0.45));
    const availW = Math.max(80, size.x - padLeft - padRight);
    const routeW = maxX - minX;

    let centerX;
    if (routeW <= availW) {
        // Whole route fits with room to spare -> center the route in the open area
        const midX = (minX + maxX) / 2;
        centerX = midX + (padRight - padLeft) / 2;
    } else {
        // Route is wider than viewport -> pin A near the opposite edge so the path stretches across
        const pA = map.project(TOUR.start, zoom);
        const pB = map.project(TOUR.end, zoom);
        const offsetX = (pB.x < pA.x) ? (size.x / 2 - padRight) : (-size.x / 2 + padLeft);
        centerX = pA.x - offsetX;
    }

    const centerY = (minY + maxY) / 2;
    return map.unproject(L.point(centerX, centerY), zoom);
}

function tour_overview(animate = false) {             // at point A, current zoom kept, nothing highlighted
    if (!tour_alive()) { tree_tour_end(); return; }
    const map = TOUR.map;
    map.closePopup();
    TOUR.idx = -1; TOUR.next = 0;
    TOUR.stops.forEach((t, j) => { t.marker.setIcon(tour_pin(j + 1, '')); t.marker.setZIndexOffset(1000); });
    document.getElementById('TOUR_COUNT').textContent =
        `${TOUR.stops.length} trees \u00b7 ${(TOUR.length / 1000).toFixed(2)} km`;
    document.getElementById('TOUR_PREV').disabled = true;
    document.getElementById('TOUR_NEXT').disabled = false;

    const overviewLatLng = tour_overview_center(map);

    if (animate && TOUR.walk) {
        tour_glide_to(0, overviewLatLng);
    } else {
        TOUR.d = 0;
        if (TOUR.walker) TOUR.walker.setLatLng(tour_walk_pos(0));
        tour_redraw_after_move();
        map.setView(overviewLatLng, map.getZoom(), { animate: true });
    }
}

function tour_auto_toggle() {
    if (TOUR.auto) tour_auto_pause(); else tour_auto_start();
}

function tour_auto_label(running) {
    const b = document.getElementById('TOUR_AUTO');
    if (!b) return;
    const label = running ? 'Pause auto walk' : 'Auto walk';
    b.innerHTML = `<i class="bi ${running ? 'bi-pause-fill' : 'bi-play-fill'}"></i>`;
    b.dataset.tip = label;
    b.setAttribute('aria-label', label);
}

function tour_auto_start() {
    if (TOUR.state !== 'tour' || !tour_alive()) return;
    const map = TOUR.map;
    TOUR.auto = true;
    TOUR.waiting = false;
    TOUR.last = 0;
    tour_auto_label(true);
    map.closePopup();
    const ll = tour_walk_pos(TOUR.d);
    if (!TOUR.walker) {
        TOUR.walker = L.marker(ll, { interactive: false, zIndexOffset: 5000,
            icon: L.divIcon({
                className: '',
                iconSize: [52, 52],
                iconAnchor: [26, 26],
                html: get_template_data('tour-walker-template', {}).trim()
            })
        }).addTo(TOUR.layer);
    }
    TOUR.walker.setLatLng(ll);
    tour_redraw_after_move();
    map.setView(ll, Math.max(map.getZoom(), TOUR_STOP_ZOOM), { animate: false });
    TOUR.raf = requestAnimationFrame(tour_frame);
}

function tour_auto_pause() {
    TOUR.auto = false;
    TOUR.waiting = false;
    cancelAnimationFrame(TOUR.raf);
    clearTimeout(TOUR.timer);
    tour_auto_label(false);
}

function tour_frame(ts) {
    if (!TOUR.auto) return;
    if (!tour_alive()) { tree_tour_end(); return; }
    const dt = TOUR.last ? Math.min(0.1, (ts - TOUR.last) / 1000) : 0;
    TOUR.last = ts;
    const n = TOUR.stops.length;
    const target = (TOUR.next < n) ? TOUR.stops[TOUR.next].walk : TOUR.walk.total;
    TOUR.d = Math.min(target, TOUR.d + dt * TOUR_WALK_MPS);
    const ll = tour_walk_pos(TOUR.d);
    TOUR.walker.setLatLng(ll);
    TOUR.map.panTo(ll, { animate: false });
    if (TOUR.d < target) { TOUR.raf = requestAnimationFrame(tour_frame); return; }

    if (TOUR.next < n) {                              // reached a tree: show it, wait, move on
        const i = TOUR.next;
        TOUR.waiting = true;
        const resume = () => {
            if (!TOUR.auto) return;
            TOUR.waiting = false;
            TOUR.last = 0;
            TOUR.map.closePopup();
            TOUR.raf = requestAnimationFrame(tour_frame);
        };
        tour_go(i).catch(() => {}).then(() => {       // tour_go also sets TOUR.next to the following stop
            if (!TOUR.auto || TOUR.idx !== i) return;
            const facts = TOUR.facts[TOUR.stops[i].id];
            const shown = facts ? facts.images.length : 0;
            TOUR.timer = setTimeout(resume, Math.min(TOUR_DWELL_MAX_MS, Math.max(TOUR_DWELL_MS, shown * TOUR_SLIDE_MS)));
        });
    } else {                                          // reached point B
        tour_auto_pause();
        tour_set_panel_done();
    }
}

function tour_set_panel_done() {
    const b = document.getElementById('TOUR_COUNT');
    if (b) b.textContent = 'arrived at B';
}
