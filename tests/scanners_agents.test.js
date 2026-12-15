const test = require('node:test');
const assert = require('node:assert');
const { detectActiveStore, scanShufersalCart, scanRamiLevyCart, scanVictoryCart, scanMCKCart } = require('../cart_scanners.js');
const { agentInsideCartEngine, agentShufersalAgent, agentVictoryAgent, agentMCKAgent } = require('../store_agents.js');

test('detectActiveStore identifies all 4 chains', () => {
    assert.strictEqual(detectActiveStore('https://www.shufersal.co.il/online/he/cart'), 'shufersal');
    assert.strictEqual(detectActiveStore('https://www.rami-levy.co.il/he'), 'ramiLevy');
    assert.strictEqual(detectActiveStore('https://www.victoryonline.co.il/'), 'victory');
    assert.strictEqual(detectActiveStore('https://www.mck.co.il/'), 'machsaneiHashuk');
    assert.strictEqual(detectActiveStore(''), 'shufersal');
});

test('scanners and agents are self-contained (zero external helper references)', () => {
    const fns = [
        scanShufersalCart, scanRamiLevyCart, scanVictoryCart, scanMCKCart,
        agentInsideCartEngine, agentShufersalAgent, agentVictoryAgent, agentMCKAgent
    ];
    for (const fn of fns) {
        const src = fn.toString();
        assert.ok(!src.includes('loadSettings'), `${fn.name} must not call loadSettings`);
        assert.ok(!src.includes('saveBranchId'), `${fn.name} must not call saveBranchId`);
        assert.ok(!src.includes('require('), `${fn.name} must not call require`);
    }
});

test('agentMCKAgent NEVER POSTs or PATCHes /carts endpoints', async () => {
    const origFetch = global.fetch;
    const origLocalStorage = global.localStorage;
    const calls = [];

    global.localStorage = {
        getItem: (k) => k === 'branch' ? JSON.stringify({ branchId: 123, userId: 456, cartId: 789 }) : null,
        key: (i) => ['branch'][i],
        get length() { return 1; }
    };
    Object.defineProperty(global.localStorage, 'branch', { value: '1', enumerable: true, configurable: true });

    global.fetch = async (url, opts = {}) => {
        calls.push({ url: String(url), method: (opts.method || 'GET').toUpperCase(), headers: opts.headers || {} });
        return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({
                suggestions: {
                    suggestProducts: {
                        products: [{
                            id: 999,
                            barcode: '7290000000012',
                            name: 'חלב 3%',
                            branch: { isOutOfStock: false, salePrice: 6.5, regularPrice: 7.2, specials: [] }
                        }]
                    }
                }
            })
        };
    };

    try {
        const res = await agentMCKAgent([{ barcode: '7290000000012', name: 'חלב 3%', quantity: 2 }], 123);
        assert.strictEqual(res.results.length, 1);
        assert.strictEqual(res.results[0].finalTotal, 13);
        assert.strictEqual(res.results[0].retailerProductId, 999);
        assert.ok(calls.length >= 1);
        for (const c of calls) {
            assert.ok(!c.url.includes('/carts'), `Unexpected /carts request: ${c.url}`);
            assert.strictEqual(c.method, 'GET', `Expected read-only GET, got ${c.method} for ${c.url}`);
            assert.strictEqual(c.headers['x-http-method-override'], undefined);
        }
    } finally {
        global.fetch = origFetch;
        global.localStorage = origLocalStorage;
    }
});

test('agentShufersalAgent uses JSON search API in batches of 4, resolves 729000-stripped codes, and fetches delivery slots', async () => {
    const origFetch = global.fetch;
    const origDocument = global.document;

    let inFlight = 0;
    let maxInFlight = 0;
    const fetchedUrls = [];

    global.document = { body: { textContent: 'דמי שירות במשלוח 29.90' } };

    global.fetch = async (url) => {
        const u = String(url);
        fetchedUrls.push(u);
        if (u.includes('getHomeDeliverySlots')) {
            return { ok: true, json: async () => ({ '20261127': [{ selectable: true, price: { value: 29.9 } }] }) };
        }
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(r => setTimeout(r, 15));
        inFlight--;
        const q = decodeURIComponent(u.split('q=')[1].split(':')[0]);
        // Simulate Shufersal's real behavior: 7290000066318 only matches when queried as 66318 (returns P_66318)
        if (q === '66318') {
            return {
                ok: true,
                headers: { get: () => 'application/json' },
                json: async () => ({ results: [{ code: 'P_66318', name: 'חטיף במבה', price: { value: 4.9 }, stock: { stockLevelStatus: { code: 'inStock' } } }] })
            };
        }
        if (/^729010569334\d$/.test(q)) {
            return {
                ok: true,
                headers: { get: () => 'application/json' },
                json: async () => ({ results: [{ code: `P_${q}`, name: 'במבה מארז', price: { value: 12.5 }, stock: { stockLevelStatus: { code: 'inStock' } } }] })
            };
        }
        return {
            ok: true,
            headers: { get: () => 'application/json' },
            json: async () => ({ results: [] })
        };
    };

    try {
        const items = [
            { barcode: '7290000066318', quantity: 2 },
            ...Array.from({ length: 5 }, (_, i) => ({ barcode: `729010569334${i}`, quantity: 2 }))
        ];
        const out = await agentShufersalAgent(items);
        assert.strictEqual(out.results.length, 6);
        assert.ok(maxInFlight > 1 && maxInFlight <= 4, `Expected parallel batch <= 4, saw maxInFlight=${maxInFlight}`);
        assert.strictEqual(out.results[0].productCode, 'P_66318');
        assert.strictEqual(out.results[0].finalTotal, 9.8);
        assert.strictEqual(out.results[1].productCode, 'P_7290105693340');
        assert.strictEqual(out.results[1].finalTotal, 25);
        assert.ok(fetchedUrls.some(u => u.includes('/search/results?q=66318:relevance')));
        assert.strictEqual(out.debug.deliveryFee, 29.9);
        assert.deepStrictEqual(out.debug.slotFees, { '2026-11-27': [29.9] });
    } finally {
        global.fetch = origFetch;
        global.document = origDocument;
    }
});

test('agentInsideCartEngine resolves live Rami Levy IDs via /api/catalog when id is missing', async () => {
    const origFetch = global.fetch;
    const origLocalStorage = global.localStorage;
    global.localStorage = { getItem: () => null };
    const calls = [];

    global.fetch = async (url, opts = {}) => {
        const u = String(url);
        const body = opts.body ? JSON.parse(opts.body) : {};
        calls.push({ u, body });
        if (u.includes('/api/catalog')) {
            if (body.q === '7290000066318') {
                return { ok: true, json: async () => ({ data: [{ id: 292, barcode: 7290000066318, name: 'במבה' }] }) };
            }
            return { ok: true, json: async () => ({ data: [] }) };
        }
        if (u.includes('/api/v2/cart')) {
            return {
                ok: true,
                json: async () => ({
                    items: [
                        { id: 292, FormatedTotalPrice: 8.8, quantity: 2 },
                        { id: 999999, is_delivery: true, FormatedTotalPrice: 29.9 }
                    ]
                })
            };
        }
        return { ok: false };
    };

    try {
        const res = await agentInsideCartEngine([{ id: null, barcode: '7290000066318', quantity: 2 }], 331);
        assert.strictEqual(res.delivery, 29.9);
        assert.strictEqual(res.results.length, 1);
        assert.strictEqual(res.results[0].id, '292');
        assert.strictEqual(res.results[0].barcode, '7290000066318');
        assert.strictEqual(res.results[0].finalTotal, 8.8);
        assert.strictEqual(res.results[0].outOfStock, false);
        assert.ok(calls.some(c => c.u.includes('/api/catalog') && c.body.q === '7290000066318'));
    } finally {
        global.fetch = origFetch;
        global.localStorage = origLocalStorage;
    }
});

test('scanVictoryCart recovers barcodes from sku, featuredImage, and Algolia fallback', async () => {
    const origFetch = global.fetch;
    const origLocalStorage = global.localStorage;
    global.localStorage = { getItem: (k) => k === 'cart-session-id' ? 'sess-1' : null };

    global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/api/web/cart')) {
            return {
                ok: true,
                json: async () => ({
                    status: 'success',
                    data: {
                        items: [
                            { id: '1', name: 'קוטג', featuredImage: 'https://cdn/gs1/7290000041445/img.jpg', quantity: 1, totalPrice: 6.1 },
                            { id: '2', name: 'במבה אסם', featuredImage: 'https://cdn/custom/no-barcode.jpg', quantity: 2, totalSalePrice: 8.0, isWeight: false }
                        ]
                    }
                })
            };
        }
        if (u.includes('algolia.net')) {
            return {
                ok: true,
                json: async () => ({
                    results: [{ hits: [{ id: '2', sku: '7290000066318', name: 'במבה אסם' }] }]
                })
            };
        }
        return { ok: false };
    };

    try {
        const items = await scanVictoryCart();
        assert.strictEqual(items.length, 2);
        assert.strictEqual(items[0].code, '7290000041445');
        assert.strictEqual(items[1].code, '7290000066318');
        assert.strictEqual(items[1].victory_total, 8.0);
    } finally {
        global.fetch = origFetch;
        global.localStorage = origLocalStorage;
    }
});
