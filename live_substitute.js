// Pure helpers for AI-guided live supermarket search & dual-winner (closest vs best-value) selection.
const _lsParseUnit = typeof module !== 'undefined'
    ? require('./unit_pricing.js').parseUnitInfo
    : (typeof parseUnitInfo === 'function' ? parseUnitInfo : () => null);
const _lsFormatUnitPrice = typeof module !== 'undefined'
    ? require('./unit_pricing.js').formatUnitPrice
    : (typeof formatUnitPrice === 'function' ? formatUnitPrice : () => '');

const LS_STORE_MAP = {
    shufersal: 'shufersal',
    rami_levy: 'ramiLevy',
    ramiLevy: 'ramiLevy',
    victory: 'victory',
    machsanei_hashuk: 'machsaneiHashuk',
    machsaneiHashuk: 'machsaneiHashuk'
};

/**
 * Group AI-generated search queries by the target stores where each item is missing.
 */
function buildStoreSearchTasks(planQueries, items, unknown, enabledStores) {
    const tasks = { shufersal: [], ramiLevy: [], victory: [], machsaneiHashuk: [] };
    if (!planQueries || typeof planQueries !== 'object') return tasks;
    const isEnabled = k => !enabledStores || enabledStores[k] !== false;

    for (const it of (items || [])) {
        const key = String(it.barcode || '').replace(/^P_/, '');
        const queries = planQueries[key] || planQueries['P_' + key];
        if (!Array.isArray(queries) || !queries.length) continue;
        const missingKeys = (it.missingIn || []).map(s => LS_STORE_MAP[s]).filter(Boolean);
        for (const storeKey of new Set(missingKeys)) {
            if (tasks[storeKey] && isEnabled(storeKey)) {
                tasks[storeKey].push({ itemKey: key, queries: queries.slice(0, 2) });
            }
        }
    }

    (unknown || []).forEach((u, n) => {
        const key = 'u' + n;
        const queries = planQueries[key];
        if (!Array.isArray(queries) || !queries.length) return;
        const originKey = LS_STORE_MAP[u.store] || '';
        for (const storeKey of Object.keys(tasks)) {
            if (storeKey !== originKey && isEnabled(storeKey)) {
                tasks[storeKey].push({ itemKey: key, queries: queries.slice(0, 2) });
            }
        }
    });

    return tasks;
}

/**
 * Merge live search hits from multiple stores into `liveCandidates` keyed by itemKey,
 * deduplicating by (barcode, store) and enriching with parsed unit metadata.
 */
function mergeLiveSearchHits(storeHitMaps, maxPerItem = 16) {
    const byItem = {};
    for (const hitMap of (storeHitMaps || [])) {
        if (!hitMap || typeof hitMap !== 'object') continue;
        for (const [itemKey, hits] of Object.entries(hitMap)) {
            if (!Array.isArray(hits)) continue;
            if (!byItem[itemKey]) byItem[itemKey] = [];
            for (const h of hits) {
                if (!h || !h.barcode || !h.name || !(Number(h.price) > 0)) continue;
                const barcode = String(h.barcode);
                const store = String(h.store);
                const price = Number(h.price);
                const dup = byItem[itemKey].find(x => x.barcode === barcode && x.store === store);
                if (dup) {
                    if (price < dup.price) {
                        dup.price = price;
                        if (h.storeCode) dup.storeCode = String(h.storeCode);
                    }
                    continue;
                }
                const unitInfo = _lsParseUnit(h.name);
                byItem[itemKey].push({
                    barcode,
                    storeCode: h.storeCode ? String(h.storeCode) : null,
                    name: String(h.name).slice(0, 140),
                    price,
                    store,
                    ...(unitInfo ? { unit_qty: unitInfo.qty, unit_type: unitInfo.unit } : {})
                });
            }
        }
    }

    for (const key of Object.keys(byItem)) {
        if (byItem[key].length > maxPerItem) {
            byItem[key] = byItem[key].slice(0, maxPerItem);
        }
    }
    return byItem;
}

/**
 * Build up to 2 live in-stock substitute options for one item at one store:
 * option[0] = closest match (substitute_barcode_1), option[1] = best value (substitute_barcode_2 when available).
 */
function buildStoreSubOptions(substitutes, sub2Type, quantity, findLiveForBarcode, pricesData) {
    if (!Array.isArray(substitutes) || substitutes.length === 0) return [];
    const qty = Number(quantity) > 0 ? Number(quantity) : 1;
    const options = [];
    const seen = new Set();

    substitutes.forEach((rawBc, idx) => {
        if (!rawBc) return;
        const cleanSub = String(rawBc).replace(/^P_/, '');
        if (!cleanSub || seen.has(cleanSub)) return;
        const live = findLiveForBarcode(rawBc, cleanSub);
        if (!live || live.outOfStock || !(Number(live.finalTotal) > 0)) return;
        seen.add(cleanSub);

        const subItem = pricesData?.[rawBc] || pricesData?.[`P_${cleanSub}`] || pricesData?.[cleanSub] || null;
        const name = subItem?.name || live.name || '';
        const unitPrice = Number(live.finalTotal) / qty;
        const unitPriceStr = _lsFormatUnitPrice(unitPrice, name, subItem?.unit_qty, subItem?.unit_type);
        const role = idx === 0 ? 'closest' : (sub2Type === 'best_value' ? 'best_value' : 'alt');

        options.push({
            role,
            barcode: cleanSub,
            name,
            total: Number(live.finalTotal),
            unitPriceStr,
            code: live.productCode || live.retailerProductId || (live.id != null ? String(live.id) : cleanSub),
            ramiId: live.id != null ? String(live.id) : (subItem?.rami_levy_code ? String(subItem.rami_levy_code) : null)
        });
    });

    return options;
}

/**
 * Switch an item's active substitute choice for a given store ('shufersal' | 'ramiLevy' | 'victory' | 'machsaneiHashuk').
 * Mutates `item` in place and returns true if switched.
 */
function applySubstituteChoice(item, storeKey, role) {
    const opts = item?.sub_options?.[storeKey];
    if (!Array.isArray(opts) || opts.length < 2) return false;
    const chosen = opts.find(o => o.role === role);
    if (!chosen) return false;

    if (storeKey === 'shufersal') {
        item.shufersal_total = chosen.total;
        item.shufersal_code = String(chosen.code).startsWith('P_') ? String(chosen.code) : `P_${chosen.code}`;
        item.shufersal_sub_name = chosen.name;
        item.shufersal_sub_role = chosen.role;
    } else if (storeKey === 'ramiLevy') {
        item.rami_levy_total = chosen.total;
        item.targetCode = chosen.ramiId || null;
        item.rami_barcode = chosen.barcode;
        item.rami_sub_name = chosen.name;
        item.rami_sub_role = chosen.role;
    } else if (storeKey === 'victory') {
        item.victory_total = chosen.total;
        item.victory_code = chosen.code || null;
        item.victory_retailer_id = chosen.code || null;
        item.victory_sub_name = chosen.name;
        item.victory_sub_role = chosen.role;
    } else if (storeKey === 'machsaneiHashuk') {
        item.mck_total = chosen.total;
        item.mck_code = chosen.code || null;
        item.mck_retailer_id = chosen.code || null;
        item.mck_sub_name = chosen.name;
        item.mck_sub_role = chosen.role;
    } else {
        return false;
    }
    return true;
}

if (typeof module !== 'undefined') {
    module.exports = {
        buildStoreSearchTasks,
        mergeLiveSearchHits,
        buildStoreSubOptions,
        applySubstituteChoice
    };
}
