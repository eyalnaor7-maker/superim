// Store price-checking agents executed in hidden tabs via chrome.scripting.executeScript({ func }).
// Every agent MUST remain completely self-contained with zero external closure dependencies.

// ===== RAMI LEVY AGENT =====
async function agentInsideCartEngine(itemsList, settingsStoreId) {
    let storeId = Number(settingsStoreId) || 331, secretToken = ''; // 331 is the store the site gives a guest
    try {
        const rlStorage = localStorage.getItem('ramilevy') || sessionStorage.getItem('ramilevy');
        if (rlStorage) {
            const parsed = JSON.parse(rlStorage);
            if (parsed.authuser?.user) {
                storeId = Number(parsed.authuser.user.store_id || storeId);
                secretToken = parsed.authuser.user.token || '';
            }
        }
    } catch (e) {}

    const normBc = v => String(v == null ? '' : v).replace(/^P_/, '').replace(/\D/g, '').replace(/^0+/, '');
    const catalogHeaders = {
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/json;charset=UTF-8',
        'locale': 'he'
    };

    // Resolve live Rami Levy internal IDs for items not in Supabase DB (by exact barcode, or searchQuery for weighed staples)
    const resolvedItems = itemsList.map(item => ({ ...item, resolvedId: item.id ? String(item.id) : null }));
    const toResolve = resolvedItems.filter(item => !item.resolvedId && (normBc(item.barcode) || item.searchQuery));
    const RESOLVE_BATCH = 5;
    for (let i = 0; i < toResolve.length; i += RESOLVE_BATCH) {
        const batch = toResolve.slice(i, i + RESOLVE_BATCH);
        await Promise.all(batch.map(async item => {
            const wantBc = normBc(item.barcode);
            const q = wantBc || String(item.searchQuery || '').trim();
            if (!q) return;
            try {
                const resp = await fetch('https://www.rami-levy.co.il/api/catalog', {
                    method: 'POST',
                    headers: catalogHeaders,
                    body: JSON.stringify({ q, store: String(storeId), size: 6 })
                });
                if (!resp.ok) return;
                const data = await resp.json();
                const hits = Array.isArray(data?.data) ? data.data : [];
                let hit = null;
                if (wantBc) {
                    hit = hits.find(p => p && normBc(p.barcode) === wantBc);
                } else if (item.searchQuery) {
                    const needle = String(item.searchQuery).trim();
                    hit = hits.find(p => p && String(p.name || '').includes(needle)) || hits[0] || null;
                }
                if (hit?.id != null) item.resolvedId = String(hit.id);
            } catch (e) {}
        }));
    }

    const itemsPayload = {};
    resolvedItems.forEach(item => {
        if (item.resolvedId) itemsPayload[item.resolvedId] = parseFloat(item.quantity).toFixed(2);
    });

    if (Object.keys(itemsPayload).length === 0) {
        return { delivery: null, results: resolvedItems.map(item => ({
            id: item.resolvedId,
            barcode: item.barcode || item.key || null,
            finalTotal: 0,
            quantity: item.quantity,
            outOfStock: true
        })) };
    }

    const headers = {
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/json;charset=UTF-8'
    };
    if (secretToken) {
        headers['ecomtoken'] = secretToken;
        headers['authorization'] = 'Bearer ' + secretToken;
    }

    try {
        const resp = await fetch('https://www.rami-levy.co.il/api/v2/cart', {
            method: 'POST',
            headers,
            body: JSON.stringify({
                store: Number(storeId), isClub: 0,
                supplyAt: new Date().toISOString(),
                items: itemsPayload,
                meta: { uid: 0 }
            })
        });
        if (resp.ok) {
            const data = await resp.json();
            const cartItemsMap = {};
            (data?.items || []).forEach(ci => {
                cartItemsMap[String(ci.id)] = ci;
            });
            const deliveryLine = (data?.items || []).find(ci => ci.is_delivery);
            return { delivery: deliveryLine ? Number(deliveryLine.FormatedTotalPrice) : null, results: resolvedItems.map(item => {
                const ci = item.resolvedId ? cartItemsMap[item.resolvedId] : null;
                const isOutOfStock = !ci;
                return {
                    id: item.resolvedId,
                    barcode: item.barcode || item.key || null,
                    finalTotal: isOutOfStock ? 0 : (ci ? ci.FormatedTotalPrice : 0),
                    quantity: ci ? ci.quantity : item.quantity,
                    outOfStock: isOutOfStock
                };
            }) };
        }
    } catch (e) {
        console.error('Cart API failed', e);
    }

    return { delivery: null, results: resolvedItems.map(item => ({
        id: item.resolvedId,
        barcode: item.barcode || item.key || null,
        finalTotal: 0,
        quantity: item.quantity,
        outOfStock: true
    })) };
}

// ===== SHUFERSAL AGENT =====
async function agentShufersalAgent(items) {
    const results = [];
    const debug = {};
    const BATCH = 4;

    const candidateCodes = (rawBarcode) => {
        const clean = String(rawBarcode || '').trim().replace(/^P_/, '').replace(/\D/g, '').replace(/^0+/, '');
        if (!clean) return [];
        const list = [clean];
        // Shufersal strips leading 7290+ on legacy Israeli EAN-13 barcodes (e.g. 7290000066318 -> P_66318, 7290004131074 -> P_4131074)
        if (/^7290+/.test(clean)) {
            const shortCode = clean.replace(/^7290+/, '');
            if (shortCode && shortCode !== clean) list.push(shortCode);
        } else if (clean.length >= 4 && clean.length <= 8) {
            list.push('729' + clean.padStart(10, '0'));
        }
        return list;
    };

    async function searchShufersalJson(query) {
        const response = await fetch(`/online/he/search/results?q=${encodeURIComponent(query)}:relevance&limit=6`, {
            headers: { 'Accept': 'application/json' }
        });
        if (!response.ok) return [];
        const ct = response.headers.get('content-type') || '';
        if (!ct.includes('json')) return [];
        const json = await response.json();
        return Array.isArray(json?.results) ? json.results : [];
    }

    async function fetchOne(item) {
        const rawBarcode = String(item.barcode || '').trim();
        const resultKey = rawBarcode || item.key || item.searchQuery || '';
        const candidates = candidateCodes(rawBarcode);

        try {
            let hit = null;
            if (candidates.length > 0) {
                const wantSet = new Set(candidates.flatMap(c => [c, `P_${c}`]));
                for (const term of candidates) {
                    const list = await searchShufersalJson(term);
                    hit = list.find(p => p && wantSet.has(String(p.code || '').trim())) || null;
                    if (hit) break;
                }
            } else if (item.searchQuery) {
                const needle = String(item.searchQuery).trim();
                const list = await searchShufersalJson(needle);
                hit = list.find(p => p && p.stock?.stockLevelStatus?.code !== 'outOfStock' && String(p.name || '').includes(needle))
                   || list.find(p => p && p.stock?.stockLevelStatus?.code !== 'outOfStock')
                   || list[0] || null;
            }

            if (hit) {
                const price = parseFloat(hit.effectivePrice?.value ?? hit.price?.value ?? 0) || 0;
                const stockCode = hit.stock?.stockLevelStatus?.code || '';
                const outOfStock = stockCode === 'outOfStock' || price <= 0;
                const productCode = String(hit.code || '').trim();
                return { barcode: resultKey, productCode, price, finalTotal: outOfStock ? 0 : price * item.quantity, outOfStock };
            }
            return { barcode: resultKey, outOfStock: true };
        } catch (e) {
            console.error('[Shufersal Agent] Error fetching ' + resultKey, e);
            return { barcode: resultKey, outOfStock: true };
        }
    }

    for (let i = 0; i < items.length; i += BATCH) {
        const batch = items.slice(i, i + BATCH);
        const batchResults = await Promise.all(batch.map(fetchOne));
        results.push(...batchResults);
    }

    // the header of the site's own page states the delivery charge; by now the hidden tab has had time to load it
    const fee = document.body?.textContent.match(/דמי שירות במשלוח\s*([\d.]+)/);
    if (fee) debug.deliveryFee = parseFloat(fee[1]);
    // read only: the slots for the address the shopper already saved on the site, each with its price. {} when none.
    try {
        const r = await fetch('/online/he/timeSlot/preselection/getHomeDeliverySlots?amount=1.0&prescription=false');
        const slots = r.ok ? await r.json() : {};
        debug.slotFees = Object.fromEntries(Object.entries(slots || {}).map(([day, list]) => [
            day.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'),
            (Array.isArray(list) ? list : []).filter(x => x && x.selectable !== false).map(x => x.price && x.price.value)
        ]));
    } catch (e) { }
    return { results, debug };
}

// ===== VICTORY AGENT =====
async function agentVictoryAgent(items, settingsBranchId) {
    const branchId = String(settingsBranchId || '55');
    const ALGOLIA_URL = 'https://QF3L7C47QU-dsn.algolia.net/1/indexes/*/queries?x-algolia-api-key=0abb07df3782882c383198f99009782d&x-algolia-application-id=QF3L7C47QU';
    const norm = v => String(v == null ? '' : v).replace(/^P_/, '').replace(/\D/g, '').replace(/^0+/, '');
    const results = [];
    const notFound = [];
    const debug = { branchId, foundCount: 0, totalItems: items.length, notFound };

    const queryable = items.filter(i => norm(i.barcode) || i.searchQuery);
    items.filter(i => !norm(i.barcode) && !i.searchQuery).forEach(i => notFound.push(i.barcode || i.name || ''));

    for (let start = 0; start < queryable.length; start += 20) {
        const batch = queryable.slice(start, start + 20);
        let data = null;
        try {
            const resp = await fetch(ALGOLIA_URL, {
                method: 'POST',
                body: JSON.stringify({ requests: batch.map(i => ({
                    indexName: 'products',
                    query: norm(i.barcode) || String(i.searchQuery),
                    hitsPerPage: 6,
                    page: 0,
                    facetFilters: [[`inStockBranches:${branchId}`]],
                    relevancyStrictness: 0
                })) })
            });
            if (resp.status === 429) { debug.blocked = true; debug.reason = 'HTTP 429'; break; }
            if (!resp.ok) { debug.reason = 'HTTP ' + resp.status; batch.forEach(i => notFound.push(i.barcode || i.key || i.name)); continue; }
            data = await resp.json();
        } catch (e) {
            debug.reason = 'network error';
            batch.forEach(i => notFound.push(i.barcode || i.key || i.name));
            continue;
        }
        if (data && data.captchaAction) { debug.blocked = true; debug.reason = 'captchaAction'; break; }

        batch.forEach((item, idx) => {
            const hits = data?.results?.[idx]?.hits || [];
            const want = norm(item.barcode);
            let hit = null;
            if (want) {
                hit = hits.find(h => h && norm(h.sku) === want);
            } else if (item.searchQuery) {
                const needle = String(item.searchQuery).trim();
                hit = hits.find(h => h && h.isWeight && String(h.name || '').includes(needle))
                   || hits.find(h => h && String(h.name || '').includes(needle))
                   || hits[0] || null;
            }
            const resultKey = item.barcode || item.key || item.searchQuery;
            if (!hit) { notFound.push(resultKey); return; }
            const price = parseFloat(hit.price) || 0;
            const outOfStock = hit.inStock === false || price <= 0;
            const qty = Number(item.quantity) || 1;
            debug.foundCount++;
            results.push({
                barcode: resultKey,
                finalTotal: outOfStock ? 0 : price * qty,
                quantity: item.quantity,
                outOfStock,
                unitPrice: price,
                sales: hit.sales || [],
                retailerProductId: String(hit.id),
                name: hit.name,
                isWeight: !!hit.isWeight
            });
        });
    }

    return { results, debug };
}

// ===== MACHSANEI HASHUK AGENT =====
// Read-only catalog price checker: NEVER creates, POSTs, or PATCHes /carts so a signed-in shopper's cart is never modified.
async function agentMCKAgent(items, settingsBranchId) {
    const MCK_RETAILER_ID = 1107;
    const MCK_APP_ID = 4;
    const BATCH = 4;

    const MCK_SEARCH_FILTERS = encodeURIComponent(JSON.stringify({
        'must': {
            'exists': ['family.id', 'family.categoriesPaths.id', 'branch.regularPrice'],
            'term': { 'branch.isActive': true, 'branch.isVisible': true }
        },
        'mustNot': { 'term': { 'branch.regularPrice': 0, 'branch.isOutOfStock': true } }
    }));

    let token = '';
    let branchId = null;
    let userId = null;

    for (const key of Object.keys(localStorage)) {
        try {
            const raw = localStorage.getItem(key);
            if (!raw || raw.length < 4) continue;

            if (/^[0-9a-f]{60,}$/.test(raw.trim())) { token = raw.trim(); continue; }

            const p = JSON.parse(raw);
            if (typeof p !== 'object' || !p) continue;

            const t = p?.token || p?.authToken || p?.access_token || p?.user?.token || p?.accessToken || p?.auth?.token || p?.session?.token;
            if (t && typeof t === 'string' && t.length > 40) token = t;

            const uid = p?.userId || p?.user?.id || p?.id || p?.data?.userId || p?.session?.userId;
            if (uid && !userId) userId = uid;

            const bid = p?.branchId || p?.branch?.id || p?.selectedBranch?.id || p?.currentBranch?.id || p?.store?.branchId;
            if (bid && !branchId) branchId = Number(bid);
        } catch (e) {}
    }

    let authBlocked = false;
    const baseHeaders = {
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/json;charset=UTF-8'
    };
    if (token) baseHeaders['Authorization'] = token.includes('Bearer') ? token : 'Bearer ' + token;

    if (!branchId) {
        const discoveryEndpoints = [
            `/v2/retailers/${MCK_RETAILER_ID}/users/me?appId=${MCK_APP_ID}`,
            `/v2/retailers/${MCK_RETAILER_ID}/customers/me?appId=${MCK_APP_ID}`,
            `/v2/retailers/${MCK_RETAILER_ID}/users/${userId || 0}/settings?appId=${MCK_APP_ID}`,
        ];
        for (const ep of discoveryEndpoints) {
            if (branchId) break;
            try {
                const r = await fetch(ep, { headers: baseHeaders, credentials: 'include' });
                if (!r.ok) continue;
                const d = await r.json();
                const bid = d?.branchId || d?.selectedBranchId || d?.branch?.id
                          || d?.user?.branchId || d?.data?.branchId
                          || (Array.isArray(d?.branches) && d.branches[0]?.id);
                if (bid) branchId = Number(bid);
                const uid = d?.userId || d?.id || d?.user?.id;
                if (uid && !userId) userId = uid;
            } catch (e) {}
        }
    }

    if (!branchId && settingsBranchId) branchId = Number(settingsBranchId);

    if (!branchId) {
        try {
            const brResp = await fetch(`/v2/retailers/${MCK_RETAILER_ID}/branches?appId=${MCK_APP_ID}`, { headers: baseHeaders, credentials: 'include' });
            if (brResp.ok && (brResp.headers.get('content-type') || '').includes('json')) {
                const brData = await brResp.json();
                const list = Array.isArray(brData) ? brData : (brData?.branches || brData?.data || []);
                const active = list.find(b => b && b.isActive !== false && b.id) || list[0];
                if (active?.id) branchId = Number(active.id);
            }
        } catch (e) {}
    }

    const results = [];
    let foundCount = 0;

    function normBc(v) {
        return String(v == null ? '' : v).replace(/^P_/, '').replace(/^0+/, '');
    }

    function calcSpecialTotal(match, basePrice, qty) {
        let finalTotal = basePrice * qty;
        const specials = match.branch?.specials || [];
        if (specials.length > 0 && basePrice > 0) {
            for (const special of specials) {
                const reqQty = special.firstLevel?.firstPurchaseTotal;
                const promoPrice = special.firstLevel?.firstGift?.total ?? special.firstLevel?.total;
                if (reqQty && promoPrice && qty >= reqQty) {
                    const promoCount = Math.floor(qty / reqQty);
                    const remainder = qty % reqQty;
                    const calculatedPromoTotal = (promoCount * promoPrice) + (remainder * basePrice);
                    if (calculatedPromoTotal < finalTotal) {
                        finalTotal = calculatedPromoTotal;
                    }
                }
            }
        }
        return finalTotal;
    }

    async function lookupItem(item) {
        if (authBlocked) return null;
        const searchBase = `/v2/retailers/${MCK_RETAILER_ID}/branches/${branchId}/products/autocomplete`;
        const queries = item.barcode ? [item.barcode, item.name] : [item.searchQuery || item.name];
        const resultKey = item.barcode || item.key || item.searchQuery;

        for (const q of queries.filter(Boolean)) {
            if (authBlocked) break;
            try {
                const userParam = userId != null ? `&userId=${userId}` : '';
                const url = `${searchBase}?appId=${MCK_APP_ID}&filters=${MCK_SEARCH_FILTERS}&query=${encodeURIComponent(q)}&from=0&size=10&isSearch=true&languageId=1${userParam}`;
                const resp = await fetch(url, { headers: baseHeaders, credentials: 'include' });
                if ([401, 403, 429].includes(resp.status) || !(resp.headers.get('content-type') || '').includes('json')) {
                    authBlocked = true;
                    break;
                }
                if (!resp.ok) continue;
                const data = await resp.json();
                const products = data?.suggestions?.suggestProducts?.products || [];

                let match = null;
                if (item.barcode) {
                    const want = normBc(item.barcode);
                    match = products.find(p =>
                        normBc(p.barcode) === want || normBc(p.localBarcode) === want
                    );
                } else if (item.searchQuery) {
                    const needle = String(item.searchQuery).trim();
                    match = products.find(p => p && p.branch?.isOutOfStock !== true && String(p.name || '').includes(needle))
                         || products.find(p => p && p.branch?.isOutOfStock !== true)
                         || null;
                }

                if (match?.id) {
                    const outOfStock = match.branch?.isOutOfStock === true;
                    const rid = Number(match.id);
                    const basePrice = parseFloat(match.branch?.salePrice ?? match.branch?.regularPrice ?? match.branch?.price ?? 0);
                    const qty = Number(item.quantity) || 1;
                    const finalTotal = calcSpecialTotal(match, basePrice, qty);
                    foundCount++;

                    if (basePrice > 0 && !outOfStock) {
                        return {
                            barcode: resultKey,
                            finalTotal,
                            unitPrice: basePrice,
                            quantity: item.quantity,
                            outOfStock: false,
                            retailerProductId: rid
                        };
                    }
                    return {
                        barcode: resultKey,
                        finalTotal: 0,
                        quantity: item.quantity,
                        outOfStock: true,
                        retailerProductId: rid
                    };
                }
            } catch (e) {}
        }
        return null;
    }

    if (branchId) {
        for (let i = 0; i < items.length; i += BATCH) {
            if (authBlocked) break;
            const batch = items.slice(i, i + BATCH);
            const batchRes = await Promise.all(batch.map(lookupItem));
            batchRes.forEach(r => { if (r) results.push(r); });
        }
    }

    if (authBlocked && results.length === 0) return { results: [], debug: { needsLogin: true, branchId } };
    return { results, debug: { token: !!token, branchId, userId, foundCount, totalItems: items.length, needsLogin: !token && !branchId } };
}

// ===== LIVE AI SUBSTITUTE SEARCH AGENTS (self-contained, read-only) =====

async function agentShufersalLiveSearch(queryTasks) {
    const hitsByItem = {};
    const queryCache = {};
    const uniqueQueries = [];
    for (const task of (queryTasks || [])) {
        for (const q of (task.queries || [])) {
            const clean = String(q || '').trim();
            if (clean && !(clean in queryCache)) {
                queryCache[clean] = [];
                uniqueQueries.push(clean);
            }
        }
    }

    const BATCH = 4;
    for (let i = 0; i < uniqueQueries.length; i += BATCH) {
        const batch = uniqueQueries.slice(i, i + BATCH);
        await Promise.all(batch.map(async q => {
            try {
                const resp = await fetch(`/online/he/search/results?q=${encodeURIComponent(q)}:relevance&limit=8`, {
                    headers: { 'Accept': 'application/json' }
                });
                if (!resp.ok || !(resp.headers.get('content-type') || '').includes('json')) return;
                const json = await resp.json();
                const list = Array.isArray(json?.results) ? json.results : [];
                const parsed = [];
                for (const p of list) {
                    if (!p) continue;
                    if (p.stock?.stockLevelStatus?.code === 'outOfStock') continue;
                    const price = parseFloat(p.effectivePrice?.value ?? p.price?.value ?? 0) || 0;
                    const name = String(p.name || '').trim();
                    const storeCode = String(p.code || '').trim();
                    const digits = storeCode.replace(/^P_/, '').replace(/\D/g, '').replace(/^0+/, '');
                    if (!(price > 0) || !name || !/^\d{4,14}$/.test(digits)) continue;
                    const barcode = (digits.length >= 4 && digits.length <= 8) ? ('729' + digits.padStart(10, '0')) : digits;
                    parsed.push({ barcode, storeCode, name, price, store: 'shufersal' });
                }
                queryCache[q] = parsed;
            } catch (e) {}
        }));
    }

    for (const task of (queryTasks || [])) {
        const seen = new Set();
        const merged = [];
        for (const q of (task.queries || [])) {
            for (const h of (queryCache[String(q || '').trim()] || [])) {
                if (seen.has(h.barcode)) continue;
                seen.add(h.barcode);
                merged.push(h);
                if (merged.length >= 10) break;
            }
            if (merged.length >= 10) break;
        }
        hitsByItem[task.itemKey] = merged;
    }
    return { hitsByItem };
}

async function agentRamiLevyLiveSearch(queryTasks, settingsStoreId) {
    let storeId = Number(settingsStoreId) || 331;
    try {
        const rlStorage = localStorage.getItem('ramilevy') || sessionStorage.getItem('ramilevy');
        if (rlStorage) {
            const parsed = JSON.parse(rlStorage);
            if (parsed.authuser?.user?.store_id) storeId = Number(parsed.authuser.user.store_id);
        }
    } catch (e) {}

    const hitsByItem = {};
    const queryCache = {};
    const uniqueQueries = [];
    for (const task of (queryTasks || [])) {
        for (const q of (task.queries || [])) {
            const clean = String(q || '').trim();
            if (clean && !(clean in queryCache)) {
                queryCache[clean] = [];
                uniqueQueries.push(clean);
            }
        }
    }

    const headers = {
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/json;charset=UTF-8',
        'locale': 'he'
    };
    const BATCH = 5;
    for (let i = 0; i < uniqueQueries.length; i += BATCH) {
        const batch = uniqueQueries.slice(i, i + BATCH);
        await Promise.all(batch.map(async q => {
            try {
                const resp = await fetch('https://www.rami-levy.co.il/api/catalog', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ q, store: String(storeId), size: 8 })
                });
                if (!resp.ok) return;
                const data = await resp.json();
                const list = Array.isArray(data?.data) ? data.data : [];
                const parsed = [];
                for (const p of list) {
                    if (!p || p.isOutOfStock === true || p.stock === 0) continue;
                    const price = parseFloat(p.price?.price ?? p.price ?? 0) || 0;
                    const name = String(p.name || '').trim();
                    const barcode = String(p.barcode || '').replace(/\D/g, '').replace(/^0+/, '');
                    if (!(price > 0) || !name || !/^\d{4,14}$/.test(barcode) || p.id == null) continue;
                    parsed.push({ barcode, storeCode: String(p.id), name, price, store: 'rami_levy' });
                }
                queryCache[q] = parsed;
            } catch (e) {}
        }));
    }

    for (const task of (queryTasks || [])) {
        const seen = new Set();
        const merged = [];
        for (const q of (task.queries || [])) {
            for (const h of (queryCache[String(q || '').trim()] || [])) {
                if (seen.has(h.barcode)) continue;
                seen.add(h.barcode);
                merged.push(h);
                if (merged.length >= 10) break;
            }
            if (merged.length >= 10) break;
        }
        hitsByItem[task.itemKey] = merged;
    }
    return { hitsByItem };
}

async function agentVictoryLiveSearch(queryTasks, settingsBranchId) {
    const branchId = String(settingsBranchId || '55');
    const ALGOLIA_URL = 'https://QF3L7C47QU-dsn.algolia.net/1/indexes/*/queries?x-algolia-api-key=0abb07df3782882c383198f99009782d&x-algolia-application-id=QF3L7C47QU';
    const hitsByItem = {};
    const queryCache = {};
    const uniqueQueries = [];
    for (const task of (queryTasks || [])) {
        for (const q of (task.queries || [])) {
            const clean = String(q || '').trim();
            if (clean && !(clean in queryCache)) {
                queryCache[clean] = [];
                uniqueQueries.push(clean);
            }
        }
    }

    for (let start = 0; start < uniqueQueries.length; start += 20) {
        const batch = uniqueQueries.slice(start, start + 20);
        try {
            const resp = await fetch(ALGOLIA_URL, {
                method: 'POST',
                body: JSON.stringify({
                    requests: batch.map(q => ({
                        indexName: 'products',
                        query: q,
                        hitsPerPage: 8,
                        page: 0,
                        facetFilters: [[`inStockBranches:${branchId}`]],
                        relevancyStrictness: 0
                    }))
                })
            });
            if (!resp.ok) continue;
            const data = await resp.json();
            if (data?.captchaAction) break;
            batch.forEach((q, idx) => {
                const hits = data?.results?.[idx]?.hits || [];
                const parsed = [];
                for (const h of hits) {
                    if (!h || h.inStock === false) continue;
                    const price = parseFloat(h.price) || 0;
                    const name = String(h.name || '').trim();
                    const barcode = String(h.sku || '').replace(/^P_/, '').replace(/\D/g, '').replace(/^0+/, '');
                    if (!(price > 0) || !name || !/^\d{4,14}$/.test(barcode) || h.id == null) continue;
                    parsed.push({ barcode, storeCode: String(h.id), name, price, store: 'victory' });
                }
                queryCache[q] = parsed;
            });
        } catch (e) {}
    }

    for (const task of (queryTasks || [])) {
        const seen = new Set();
        const merged = [];
        for (const q of (task.queries || [])) {
            for (const h of (queryCache[String(q || '').trim()] || [])) {
                if (seen.has(h.barcode)) continue;
                seen.add(h.barcode);
                merged.push(h);
                if (merged.length >= 10) break;
            }
            if (merged.length >= 10) break;
        }
        hitsByItem[task.itemKey] = merged;
    }
    return { hitsByItem };
}

async function agentMCKLiveSearch(queryTasks, settingsBranchId) {
    const MCK_RETAILER_ID = 1107;
    const MCK_APP_ID = 4;
    const MCK_SEARCH_FILTERS = encodeURIComponent(JSON.stringify({
        'must': {
            'exists': ['family.id', 'family.categoriesPaths.id', 'branch.regularPrice'],
            'term': { 'branch.isActive': true, 'branch.isVisible': true }
        },
        'mustNot': { 'term': { 'branch.regularPrice': 0, 'branch.isOutOfStock': true } }
    }));

    let token = '', branchId = null, userId = null;
    for (const key of Object.keys(localStorage)) {
        try {
            const raw = localStorage.getItem(key);
            if (!raw || raw.length < 4) continue;
            if (/^[0-9a-f]{60,}$/.test(raw.trim())) { token = raw.trim(); continue; }
            const p = JSON.parse(raw);
            if (typeof p !== 'object' || !p) continue;
            const t = p?.token || p?.authToken || p?.access_token || p?.user?.token || p?.accessToken || p?.auth?.token || p?.session?.token;
            if (t && typeof t === 'string' && t.length > 40) token = t;
            const uid = p?.userId || p?.user?.id || p?.id || p?.data?.userId || p?.session?.userId;
            if (uid && !userId) userId = uid;
            const bid = p?.branchId || p?.branch?.id || p?.selectedBranch?.id || p?.currentBranch?.id || p?.store?.branchId;
            if (bid && !branchId) branchId = Number(bid);
        } catch (e) {}
    }

    const baseHeaders = { 'Accept': 'application/json, text/plain, */*', 'Content-Type': 'application/json;charset=UTF-8' };
    if (token) baseHeaders['Authorization'] = token.includes('Bearer') ? token : 'Bearer ' + token;
    if (!branchId && settingsBranchId) branchId = Number(settingsBranchId);
    if (!branchId) {
        try {
            const brResp = await fetch(`/v2/retailers/${MCK_RETAILER_ID}/branches?appId=${MCK_APP_ID}`, { headers: baseHeaders, credentials: 'include' });
            if (brResp.ok && (brResp.headers.get('content-type') || '').includes('json')) {
                const brData = await brResp.json();
                const list = Array.isArray(brData) ? brData : (brData?.branches || brData?.data || []);
                const active = list.find(b => b && b.isActive !== false && b.id) || list[0];
                if (active?.id) branchId = Number(active.id);
            }
        } catch (e) {}
    }

    const hitsByItem = {};
    if (!branchId) return { hitsByItem };

    const queryCache = {};
    const uniqueQueries = [];
    for (const task of (queryTasks || [])) {
        for (const q of (task.queries || [])) {
            const clean = String(q || '').trim();
            if (clean && !(clean in queryCache)) {
                queryCache[clean] = [];
                uniqueQueries.push(clean);
            }
        }
    }

    let blocked = false;
    const searchBase = `/v2/retailers/${MCK_RETAILER_ID}/branches/${branchId}/products/autocomplete`;
    const userParam = userId != null ? `&userId=${userId}` : '';
    const BATCH = 4;
    for (let i = 0; i < uniqueQueries.length; i += BATCH) {
        if (blocked) break;
        const batch = uniqueQueries.slice(i, i + BATCH);
        await Promise.all(batch.map(async q => {
            if (blocked) return;
            try {
                const url = `${searchBase}?appId=${MCK_APP_ID}&filters=${MCK_SEARCH_FILTERS}&query=${encodeURIComponent(q)}&from=0&size=8&isSearch=true&languageId=1${userParam}`;
                const resp = await fetch(url, { headers: baseHeaders, credentials: 'include' });
                if ([401, 403, 429].includes(resp.status) || !(resp.headers.get('content-type') || '').includes('json')) {
                    blocked = true;
                    return;
                }
                if (!resp.ok) return;
                const data = await resp.json();
                const products = data?.suggestions?.suggestProducts?.products || [];
                const parsed = [];
                for (const p of products) {
                    if (!p || p.branch?.isOutOfStock === true) continue;
                    const price = parseFloat(p.branch?.salePrice ?? p.branch?.regularPrice ?? p.branch?.price ?? 0) || 0;
                    const name = String(p.name || '').trim();
                    const barcode = String(p.barcode || p.localBarcode || '').replace(/^P_/, '').replace(/\D/g, '').replace(/^0+/, '');
                    if (!(price > 0) || !name || !/^\d{4,14}$/.test(barcode) || p.id == null) continue;
                    parsed.push({ barcode, storeCode: String(p.id), name, price, store: 'machsanei_hashuk' });
                }
                queryCache[q] = parsed;
            } catch (e) {}
        }));
    }

    for (const task of (queryTasks || [])) {
        const seen = new Set();
        const merged = [];
        for (const q of (task.queries || [])) {
            for (const h of (queryCache[String(q || '').trim()] || [])) {
                if (seen.has(h.barcode)) continue;
                seen.add(h.barcode);
                merged.push(h);
                if (merged.length >= 10) break;
            }
            if (merged.length >= 10) break;
        }
        hitsByItem[task.itemKey] = merged;
    }
    return { hitsByItem };
}

if (typeof module !== 'undefined') {
    module.exports = {
        agentInsideCartEngine, agentShufersalAgent, agentVictoryAgent, agentMCKAgent,
        agentShufersalLiveSearch, agentRamiLevyLiveSearch, agentVictoryLiveSearch, agentMCKLiveSearch
    };
}
