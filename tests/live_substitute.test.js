const test = require('node:test');
const assert = require('node:assert');
const {
    buildStoreSearchTasks,
    mergeLiveSearchHits,
    buildStoreSubOptions,
    applySubstituteChoice
} = require('../live_substitute.js');
const {
    agentShufersalLiveSearch,
    agentRamiLevyLiveSearch,
    agentVictoryLiveSearch,
    agentMCKLiveSearch
} = require('../store_agents.js');
const { renderDetailsItem } = require('../results_view.js');

// ===== 1. buildStoreSearchTasks =====

test('buildStoreSearchTasks routes queries only to missing+enabled stores and caps at 2 queries', () => {
    const planQueries = {
        '7290000066318': ['חטיף בוטנים', 'במבה', 'חטיף שלישי מיותר'],
        'P_7290004131074': ['פתיתים אורז', 'פתיתים']
    };
    const items = [
        { barcode: 'P_7290000066318', missingIn: ['shufersal', 'rami_levy', 'victory', 'victory'] },
        { barcode: '7290004131074', missingIn: ['machsanei_hashuk'] },
        { barcode: '7290000000001', missingIn: ['shufersal'] } // no queries in plan
    ];
    const enabledStores = { shufersal: true, ramiLevy: true, victory: false, machsaneiHashuk: true };

    const tasks = buildStoreSearchTasks(planQueries, items, [], enabledStores);
    assert.deepStrictEqual(tasks.shufersal, [
        { itemKey: '7290000066318', queries: ['חטיף בוטנים', 'במבה'] }
    ]);
    assert.deepStrictEqual(tasks.ramiLevy, [
        { itemKey: '7290000066318', queries: ['חטיף בוטנים', 'במבה'] }
    ]);
    assert.deepStrictEqual(tasks.victory, []); // disabled
    assert.deepStrictEqual(tasks.machsaneiHashuk, [
        { itemKey: '7290004131074', queries: ['פתיתים אורז', 'פתיתים'] }
    ]);
});

test('buildStoreSearchTasks routes unknown items to competing enabled stores only', () => {
    const planQueries = { u0: ['גבינה לבנה 5%', 'גבינה לבנה', 'עוד אחד'] };
    const unknown = [{ store: 'shufersal', code: 'PRIV1', name: 'גבינה לבנה שופרסל 5%' }];
    const enabledStores = { shufersal: true, ramiLevy: true, victory: false, machsaneiHashuk: true };

    const tasks = buildStoreSearchTasks(planQueries, [], unknown, enabledStores);
    assert.deepStrictEqual(tasks.shufersal, []); // origin store excluded
    assert.deepStrictEqual(tasks.victory, []); // disabled
    assert.deepStrictEqual(tasks.ramiLevy, [{ itemKey: 'u0', queries: ['גבינה לבנה 5%', 'גבינה לבנה'] }]);
    assert.deepStrictEqual(tasks.machsaneiHashuk, [{ itemKey: 'u0', queries: ['גבינה לבנה 5%', 'גבינה לבנה'] }]);
});

test('buildStoreSearchTasks handles null/empty planQueries gracefully', () => {
    assert.deepStrictEqual(buildStoreSearchTasks(null, [], [], null), {
        shufersal: [], ramiLevy: [], victory: [], machsaneiHashuk: []
    });
});

// ===== 2. mergeLiveSearchHits =====

test('mergeLiveSearchHits deduplicates (barcode, store), keeps lowest price, enriches units, and caps per item', () => {
    const map1 = {
        '7290000066318': [
            { barcode: '7290000000100', storeCode: '100', name: 'חטיף בוטנים 80 גרם', price: 5.9, store: 'rami_levy' },
            { barcode: '7290000000100', storeCode: '100', name: 'חטיף בוטנים 80 גרם', price: 4.5, store: 'shufersal' },
            { barcode: '7290000000999', storeCode: '999', name: 'מוצר חינם', price: 0, store: 'victory' }, // invalid price
            { barcode: '', storeCode: '0', name: 'בלי ברקוד', price: 5, store: 'victory' }
        ]
    };
    const map2 = {
        '7290000066318': [
            // numeric barcode + string price duplicate with lower price
            { barcode: 7290000000100, storeCode: '100-promo', name: 'חטיף בוטנים 80 גרם', price: '4.9', store: 'rami_levy' },
            // higher price duplicate should NOT overwrite
            { barcode: '7290000000100', storeCode: '100-hi', name: 'חטיף בוטנים 80 גרם', price: 7.5, store: 'shufersal' },
            { barcode: '7290000000200', storeCode: '200', name: 'משקה שוקו 1 ליטר', price: 9.9, store: 'victory' }
        ]
    };

    const merged = mergeLiveSearchHits([map1, map2], 2);
    assert.strictEqual(merged['7290000066318'].length, 2); // capped at 2

    const fullMerged = mergeLiveSearchHits([map1, map2], 16);
    assert.strictEqual(fullMerged['7290000066318'].length, 3);
    const rl = fullMerged['7290000066318'].find(x => x.store === 'rami_levy');
    assert.strictEqual(rl.barcode, '7290000000100');
    assert.strictEqual(rl.price, 4.9);
    assert.strictEqual(typeof rl.price, 'number');
    assert.strictEqual(rl.storeCode, '100-promo');
    assert.strictEqual(rl.unit_qty, 80);
    assert.strictEqual(rl.unit_type, 'g');

    const sh = fullMerged['7290000066318'].find(x => x.store === 'shufersal');
    assert.strictEqual(sh.price, 4.5);

    const vic = fullMerged['7290000066318'].find(x => x.store === 'victory');
    assert.strictEqual(vic.unit_qty, 1000);
    assert.strictEqual(vic.unit_type, 'ml');
});

// ===== 3. buildStoreSubOptions =====

test('buildStoreSubOptions builds [closest, best_value], ignores outOfStock/zero-price, and formats unit prices', () => {
    const pricesData = {
        P_1111111: { name: 'פתיתים אורז 500 גרם', unit_qty: 500, unit_type: 'g', rami_levy_code: '501' },
        P_2222222: { name: 'פתיתים מותג פרטי 500 גרם', unit_qty: 500, unit_type: 'g', rami_levy_code: '502' },
        P_3333333: { name: 'מוצר אזל', unit_qty: 500, unit_type: 'g' }
    };
    const liveMap = {
        '1111111': { finalTotal: 20, outOfStock: false, productCode: 'P_1111111', id: 501 },
        '2222222': { finalTotal: 14, outOfStock: false, productCode: 'P_2222222', id: 502 },
        '3333333': { finalTotal: 10, outOfStock: true },
        '4444444': { finalTotal: 0, outOfStock: false }
    };

    const opts = buildStoreSubOptions(
        ['P_1111111', 'P_2222222', 'P_3333333', 'P_4444444', 'P_1111111'],
        'best_value',
        2,
        (_raw, clean) => liveMap[clean],
        pricesData
    );

    assert.strictEqual(opts.length, 2);
    assert.strictEqual(opts[0].role, 'closest');
    assert.strictEqual(opts[0].barcode, '1111111');
    assert.strictEqual(opts[0].total, 20);
    assert.strictEqual(opts[0].code, 'P_1111111');
    assert.strictEqual(opts[0].ramiId, '501');
    assert.ok(opts[0].unitPriceStr.includes('₪2.00'), `Expected ₪2.00/100g, got ${opts[0].unitPriceStr}`);

    assert.strictEqual(opts[1].role, 'best_value');
    assert.strictEqual(opts[1].barcode, '2222222');
    assert.strictEqual(opts[1].total, 14);
    assert.ok(opts[1].unitPriceStr.includes('₪1.40'), `Expected ₪1.40/100g, got ${opts[1].unitPriceStr}`);
});

test('buildStoreSubOptions assigns role alt when sub2Type is not best_value, and keeps best_value if closest is OOS', () => {
    const liveMap = {
        '1111111': { finalTotal: 12, outOfStock: false, name: 'חלב 1 ליטר' },
        '2222222': { finalTotal: 11, outOfStock: false, name: 'חלב ב 1 ליטר' }
    };
    const altOpts = buildStoreSubOptions(['P_1111111', 'P_2222222'], 'closest', 1, (_r, c) => liveMap[c], {});
    assert.deepStrictEqual(altOpts.map(o => o.role), ['closest', 'alt']);

    const oosFirst = buildStoreSubOptions(
        ['P_9999999', 'P_2222222'],
        'best_value',
        1,
        (_r, c) => c === '9999999' ? { finalTotal: 0, outOfStock: true } : liveMap[c],
        {}
    );
    assert.strictEqual(oosFirst.length, 1);
    assert.strictEqual(oosFirst[0].role, 'best_value');
});

// ===== 4. applySubstituteChoice =====

test('applySubstituteChoice switches active substitute across all 4 chains and updates transfer codes', () => {
    const item = {
        shufersal_total: 10, shufersal_code: 'P_1001', shufersal_sub_name: 'S1', shufersal_sub_role: 'closest',
        rami_levy_total: 11, targetCode: '201', rami_barcode: '7290000002001', rami_sub_name: 'R1', rami_sub_role: 'closest',
        victory_total: 12, victory_code: '301', victory_retailer_id: '301', victory_sub_name: 'V1', victory_sub_role: 'closest',
        mck_total: 13, mck_code: '401', mck_retailer_id: '401', mck_sub_name: 'M1', mck_sub_role: 'closest',
        sub_options: {
            shufersal: [
                { role: 'closest', barcode: '1001', name: 'S1', total: 10, code: '1001' },
                { role: 'best_value', barcode: '1002', name: 'S2 זול', total: 7.5, code: '1002' }
            ],
            ramiLevy: [
                { role: 'closest', barcode: '7290000002001', name: 'R1', total: 11, code: '201', ramiId: '201' },
                { role: 'best_value', barcode: '7290000002002', name: 'R2 זול', total: 8.5, code: '202', ramiId: '202' }
            ],
            victory: [
                { role: 'closest', barcode: '7290000003001', name: 'V1', total: 12, code: '301' },
                { role: 'best_value', barcode: '7290000003002', name: 'V2 זול', total: 9.0, code: '302' }
            ],
            machsaneiHashuk: [
                { role: 'closest', barcode: '7290000004001', name: 'M1', total: 13, code: '401' },
                { role: 'best_value', barcode: '7290000004002', name: 'M2 זול', total: 9.5, code: '402' }
            ]
        }
    };

    assert.strictEqual(applySubstituteChoice(item, 'shufersal', 'best_value'), true);
    assert.strictEqual(item.shufersal_total, 7.5);
    assert.strictEqual(item.shufersal_code, 'P_1002');
    assert.strictEqual(item.shufersal_sub_name, 'S2 זול');
    assert.strictEqual(item.shufersal_sub_role, 'best_value');

    assert.strictEqual(applySubstituteChoice(item, 'ramiLevy', 'best_value'), true);
    assert.strictEqual(item.rami_levy_total, 8.5);
    assert.strictEqual(item.targetCode, '202');
    assert.strictEqual(item.rami_barcode, '7290000002002');
    assert.strictEqual(item.rami_sub_name, 'R2 זול');
    assert.strictEqual(item.rami_sub_role, 'best_value');

    assert.strictEqual(applySubstituteChoice(item, 'victory', 'best_value'), true);
    assert.strictEqual(item.victory_total, 9.0);
    assert.strictEqual(item.victory_code, '302');
    assert.strictEqual(item.victory_retailer_id, '302');
    assert.strictEqual(item.victory_sub_name, 'V2 זול');
    assert.strictEqual(item.victory_sub_role, 'best_value');

    assert.strictEqual(applySubstituteChoice(item, 'machsaneiHashuk', 'best_value'), true);
    assert.strictEqual(item.mck_total, 9.5);
    assert.strictEqual(item.mck_code, '402');
    assert.strictEqual(item.mck_retailer_id, '402');
    assert.strictEqual(item.mck_sub_name, 'M2 זול');
    assert.strictEqual(item.mck_sub_role, 'best_value');

    // Invalid calls return false
    assert.strictEqual(applySubstituteChoice(item, 'unknownStore', 'best_value'), false);
    assert.strictEqual(applySubstituteChoice(item, 'shufersal', 'nonexistent'), false);
    assert.strictEqual(applySubstituteChoice({ sub_options: { shufersal: [{ role: 'closest' }] } }, 'shufersal', 'closest'), false);
});

test('applySubstituteChoice clears stale Rami Levy targetCode when switched option has no ramiId', () => {
    const item = {
        rami_levy_total: 11, targetCode: '201', rami_barcode: '7290000002001',
        sub_options: {
            ramiLevy: [
                { role: 'closest', barcode: '7290000002001', name: 'R1', total: 11, ramiId: '201' },
                { role: 'best_value', barcode: '7290000002002', name: 'R2', total: 8.5, ramiId: null }
            ]
        }
    };
    assert.strictEqual(applySubstituteChoice(item, 'ramiLevy', 'best_value'), true);
    assert.strictEqual(item.targetCode, null);
    assert.strictEqual(item.rami_barcode, '7290000002002');
});

// ===== 5. Live-Search Agents in store_agents.js =====

test('all 4 live-search agents are self-contained (zero external helper references)', () => {
    const fns = [
        agentShufersalLiveSearch,
        agentRamiLevyLiveSearch,
        agentVictoryLiveSearch,
        agentMCKLiveSearch
    ];
    for (const fn of fns) {
        const src = fn.toString();
        assert.ok(!src.includes('loadSettings'), `${fn.name} must not call loadSettings`);
        assert.ok(!src.includes('saveBranchId'), `${fn.name} must not call saveBranchId`);
        assert.ok(!src.includes('require('), `${fn.name} must not call require`);
        assert.ok(!src.includes('buildStoreSearchTasks'), `${fn.name} must not call buildStoreSearchTasks`);
        assert.ok(!src.includes('mergeLiveSearchHits'), `${fn.name} must not call mergeLiveSearchHits`);
    }
});

test('agentShufersalLiveSearch deduplicates queries, filters OOS, and expands short codes to EAN-13', async () => {
    const origFetch = global.fetch;
    const fetchedQueries = [];

    global.fetch = async (url) => {
        const q = decodeURIComponent(String(url).split('q=')[1].split(':')[0]);
        fetchedQueries.push(q);
        return {
            ok: true,
            headers: { get: () => 'application/json' },
            json: async () => ({
                results: [
                    { code: 'P_66318', name: 'במבה אסם 80 גרם', effectivePrice: { value: 4.9 }, stock: { stockLevelStatus: { code: 'inStock' } } },
                    { code: 'P_7290105693340', name: 'במבה מארז', price: { value: 12.9 }, stock: { stockLevelStatus: { code: 'inStock' } } },
                    { code: 'P_99999', name: 'אזל במלאי', price: { value: 3.5 }, stock: { stockLevelStatus: { code: 'outOfStock' } } },
                    { code: 'P_88888', name: 'מחיר אפס', price: { value: 0 }, stock: { stockLevelStatus: { code: 'inStock' } } }
                ]
            })
        };
    };

    try {
        const { hitsByItem } = await agentShufersalLiveSearch([
            { itemKey: 'item1', queries: ['במבה', 'חטיף בוטנים'] },
            { itemKey: 'item2', queries: ['במבה'] } // duplicate query across items
        ]);
        assert.deepStrictEqual(fetchedQueries.sort(), ['במבה', 'חטיף בוטנים'].sort());
        assert.strictEqual(hitsByItem.item1.length, 2);
        assert.strictEqual(hitsByItem.item1[0].barcode, '7290000066318');
        assert.strictEqual(hitsByItem.item1[0].storeCode, 'P_66318');
        assert.strictEqual(hitsByItem.item1[0].store, 'shufersal');
        assert.strictEqual(hitsByItem.item1[1].barcode, '7290105693340');
        assert.strictEqual(hitsByItem.item2.length, 2);
    } finally {
        global.fetch = origFetch;
    }
});

test('agentRamiLevyLiveSearch uses localStorage store_id, deduplicates queries, and filters OOS', async () => {
    const origFetch = global.fetch;
    const origLocalStorage = global.localStorage;
    const origSessionStorage = global.sessionStorage;
    const calls = [];

    global.localStorage = {
        getItem: (k) => k === 'ramilevy' ? JSON.stringify({ authuser: { user: { store_id: 412 } } }) : null
    };
    global.sessionStorage = { getItem: () => null };

    global.fetch = async (url, opts = {}) => {
        const body = JSON.parse(opts.body);
        calls.push({ url: String(url), body });
        return {
            ok: true,
            json: async () => ({
                data: [
                    { id: 101, barcode: '7290000066318', name: 'חטיף בוטנים 80 גרם', price: { price: 4.4 } },
                    { id: 102, barcode: '7290000066319', name: 'אזל', price: { price: 3.9 }, isOutOfStock: true },
                    { id: 103, barcode: '7290000066320', name: 'מלאי אפס', price: 3.9, stock: 0 },
                    { id: 104, barcode: 7290000066321, name: 'במבה מותג פרטי', price: 3.2 }
                ]
            })
        };
    };

    try {
        const { hitsByItem } = await agentRamiLevyLiveSearch([
            { itemKey: 'k1', queries: ['חטיף בוטנים', 'חטיף בוטנים'] }
        ], 331);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].body.store, '412');
        assert.strictEqual(hitsByItem.k1.length, 2);
        assert.strictEqual(hitsByItem.k1[0].storeCode, '101');
        assert.strictEqual(hitsByItem.k1[0].price, 4.4);
        assert.strictEqual(hitsByItem.k1[0].store, 'rami_levy');
        assert.strictEqual(hitsByItem.k1[1].barcode, '7290000066321');
        assert.strictEqual(hitsByItem.k1[1].price, 3.2);
    } finally {
        global.fetch = origFetch;
        global.localStorage = origLocalStorage;
        global.sessionStorage = origSessionStorage;
    }
});

test('agentVictoryLiveSearch batches unique queries into one Algolia POST and filters OOS', async () => {
    const origFetch = global.fetch;
    const calls = [];

    global.fetch = async (url, opts = {}) => {
        const body = JSON.parse(opts.body);
        calls.push({ url: String(url), body });
        return {
            ok: true,
            json: async () => ({
                results: body.requests.map(() => ({
                    hits: [
                        { id: 'v1', sku: '07290000066318', name: 'חטיף בוטנים', price: 4.8, inStock: true },
                        { id: 'v2', sku: '7290000066319', name: 'אזל', price: 4.1, inStock: false }
                    ]
                }))
            })
        };
    };

    try {
        const { hitsByItem } = await agentVictoryLiveSearch([
            { itemKey: 'a', queries: ['חטיף בוטנים', 'במבה'] },
            { itemKey: 'b', queries: ['במבה'] }
        ], '77');
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].body.requests.length, 2);
        assert.deepStrictEqual(calls[0].body.requests[0].facetFilters, [['inStockBranches:77']]);
        assert.strictEqual(hitsByItem.a.length, 1);
        assert.strictEqual(hitsByItem.a[0].barcode, '7290000066318');
        assert.strictEqual(hitsByItem.a[0].storeCode, 'v1');
        assert.strictEqual(hitsByItem.a[0].store, 'victory');
        assert.strictEqual(hitsByItem.b.length, 1);
    } finally {
        global.fetch = origFetch;
    }
});

test('agentMCKLiveSearch is strictly read-only GET and NEVER touches /carts', async () => {
    const origFetch = global.fetch;
    const origLocalStorage = global.localStorage;
    const calls = [];

    global.localStorage = {
        getItem: (k) => k === 'mck' ? JSON.stringify({ branchId: 55, userId: 12 }) : null,
        key: (i) => ['mck'][i],
        get length() { return 1; }
    };
    Object.defineProperty(global.localStorage, 'mck', { value: '1', enumerable: true, configurable: true });

    global.fetch = async (url, opts = {}) => {
        calls.push({ url: String(url), method: (opts.method || 'GET').toUpperCase(), headers: opts.headers || {} });
        return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({
                suggestions: {
                    suggestProducts: {
                        products: [
                            { id: 701, barcode: '7290000066318', name: 'חטיף בוטנים', branch: { isOutOfStock: false, salePrice: 4.2, regularPrice: 5.0 } },
                            { id: 702, barcode: '7290000066319', name: 'אזל', branch: { isOutOfStock: true, regularPrice: 4.0 } }
                        ]
                    }
                }
            })
        };
    };

    try {
        const { hitsByItem } = await agentMCKLiveSearch([
            { itemKey: 'm1', queries: ['חטיף בוטנים', 'חטיף בוטנים'] }
        ], null);
        assert.strictEqual(calls.length, 1);
        for (const c of calls) {
            assert.ok(!c.url.includes('/carts'), `Unexpected /carts request: ${c.url}`);
            assert.strictEqual(c.method, 'GET', `Expected GET, got ${c.method}`);
            assert.strictEqual(c.headers['x-http-method-override'], undefined);
        }
        assert.strictEqual(hitsByItem.m1.length, 1);
        assert.strictEqual(hitsByItem.m1[0].storeCode, '701');
        assert.strictEqual(hitsByItem.m1[0].price, 4.2);
        assert.strictEqual(hitsByItem.m1[0].store, 'machsanei_hashuk');
    } finally {
        global.fetch = origFetch;
        global.localStorage = origLocalStorage;
    }
});

// ===== 6. renderDetailsItem dual-winner switcher & XSS escaping =====

test('renderDetailsItem renders dual-winner switcher pills when 2 options exist and omits when only 1 exists', () => {
    const dualItem = {
        name: 'פתיתים אסם 500 גרם',
        quantity: 1,
        original_barcode: 'P_7290004131074',
        shufersal_total: 8.9,
        rami_levy_total: 6.5,
        rami_price_source: 'live-substitute',
        rami_sub_name: 'פתיתים שופרסל 500 גרם',
        rami_sub_role: 'best_value',
        sub_options: {
            ramiLevy: [
                { role: 'closest', barcode: '111', name: 'פתיתים סוגת 500 גרם', total: 8.5, unitPriceStr: '₪1.70 ל-100 גרם' },
                { role: 'best_value', barcode: '222', name: 'פתיתים מותג פרטי 500 גרם', total: 6.5, unitPriceStr: '₪1.30 ל-100 גרם' }
            ]
        }
    };

    const html = renderDetailsItem(dualItem, { showShufersal: true, showRami: true, showVictory: false, showMCK: false, isReplaced: true });
    assert.ok(html.includes('data-sub-switch="1"'));
    assert.ok(html.includes('🎯 הכי דומה'));
    assert.ok(html.includes('💰 הכי משתלם'));
    assert.ok(html.includes('data-sub-store="ramiLevy"'));
    assert.ok(html.includes('data-sub-item="P_7290004131074"'));
    assert.ok(html.includes('class="sub-pill value active"'));
    assert.ok(html.includes('₪8.50') && html.includes('₪6.50'));

    // Single option -> no switcher pills
    const singleItem = {
        ...dualItem,
        sub_options: {
            ramiLevy: [{ role: 'closest', barcode: '111', name: 'פתיתים סוגת', total: 8.5, unitPriceStr: '' }]
        }
    };
    const singleHtml = renderDetailsItem(singleItem, { showShufersal: true, showRami: true, showVictory: false, showMCK: false, isReplaced: true });
    assert.ok(!singleHtml.includes('data-sub-switch'));
});

test('renderDetailsItem escapes malicious names, IDs, and roles in dual-winner switcher against XSS', () => {
    const xssItem = {
        name: '<img src=x onerror=alert(1)>',
        quantity: 1,
        original_barcode: 'P_" onclick="alert(2)',
        rami_levy_total: 5,
        rami_price_source: 'live-substitute',
        rami_sub_name: '<script>evil()</script>',
        rami_sub_role: 'closest',
        sub_options: {
            ramiLevy: [
                { role: 'closest', barcode: '1', name: 'A" onmouseover="x()', total: 6, unitPriceStr: '<svg/onload=1>' },
                { role: 'best_value', barcode: '2', name: '<b>Cheap</b>', total: 5, unitPriceStr: '₪1.00' }
            ]
        }
    };

    const html = renderDetailsItem(xssItem, { showShufersal: false, showRami: true, showVictory: false, showMCK: false, isReplaced: true });
    assert.ok(!html.includes('<script>evil()</script>'));
    assert.ok(!html.includes('<img src=x onerror=alert(1)>'));
    assert.ok(!html.includes('onclick="alert(2)"'));
    assert.ok(!html.includes('onmouseover="x()"'));
    assert.ok(!html.includes('<svg/onload=1>'));
    assert.ok(html.includes('&lt;script&gt;evil()&lt;/script&gt;'));
    assert.ok(html.includes('P_&quot; onclick=&quot;alert(2)'));
});
