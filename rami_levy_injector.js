function initRamiLevy() {
    chrome.storage.local.get(['savedCart'], function(result) {
        if (result.savedCart && result.savedCart.length > 0) {
            transferCartInstantly(result.savedCart);
        }
    });
}

if (document.readyState === 'complete' || document.readyState === 'interactive') {
    initRamiLevy();
} else {
    window.addEventListener('load', initRamiLevy);
}

async function transferCartInstantly(cartItems) {
    createStatusWindow();
    updateStatus("🚀 מכין את חבילת הנתונים לעגלה...");

    let secretToken = "";
    let storeId = "1";
    let userId = 0;

    let ramiLevyStorage = localStorage.getItem('ramilevy') || sessionStorage.getItem('ramilevy');
    if (ramiLevyStorage) {
        try {
            let parsedData = JSON.parse(ramiLevyStorage);
            let userObj = parsedData.authuser.user;

            secretToken = userObj.token;
            storeId = String(userObj.store_id || 1);
            userId = userObj.id || 0;
        } catch (error) {
            console.error("Failed to parse user data:", error);
        }
    }

    if (!secretToken) {
        await transferGuestCart(cartItems, ramiLevyStorage);
        return;
    }

    let requestHeaders = {
        "accept": "application/json, text/plain, */*",
        "content-type": "application/json;charset=UTF-8",
        "locale": "he"
    };

    if (secretToken) {
        requestHeaders["ecomtoken"] = secretToken;
        requestHeaders["authorization"] = "Bearer " + secretToken;
    }

    // Fetch current cart items to delete anything not in our savedCart
    let currentCartIds = new Set();
    try {
        console.log("Rami Levy Injector: Fetching current cart via GET...");
        const getCartResponse = await fetch("https://www.rami-levy.co.il/api/v2/cart", {
            method: "GET",
            headers: {
                "accept": "application/json, text/plain, */*",
                "locale": "he",
                "ecomtoken": secretToken || "",
                "authorization": secretToken ? "Bearer " + secretToken : ""
            },
            credentials: "include"
        });
        console.log("Rami Levy Injector: GET cart response status:", getCartResponse.status);
        if (getCartResponse.ok) {
            const cartData = await getCartResponse.json();
            console.log("Rami Levy Injector: Cart data received:", cartData);
            if (cartData && cartData.items) {
                cartData.items.forEach(ci => {
                    if (ci && ci.id) {
                        currentCartIds.add(String(ci.id));
                    }
                });
            }
        } else {
            console.warn("Rami Levy Injector: GET cart request failed with status", getCartResponse.status);
        }
    } catch (error) {
        console.error("Failed to fetch current cart for deletion:", error);
    }

    let itemsPayload = {};
    const activeCodes = new Set();
    for (let i = 0; i < cartItems.length; i++) {
        let finalId = cartItems[i].targetCode ? String(cartItems[i].targetCode) : '';
        if (!finalId && cartItems[i].barcode) {
            try {
                const bc = String(cartItems[i].barcode).replace(/\D/g, '').replace(/^0+/, '');
                const cr = await fetch("https://www.rami-levy.co.il/api/catalog", {
                    method: "POST",
                    headers: { "accept": "application/json, text/plain, */*", "content-type": "application/json;charset=UTF-8", "locale": "he" },
                    body: JSON.stringify({ q: bc, store: String(storeId), size: 6 })
                });
                if (cr.ok) {
                    const cd = await cr.json();
                    const hit = (cd?.data || []).find(p => p && String(p.barcode || '').replace(/\D/g, '').replace(/^0+/, '') === bc);
                    if (hit?.id != null) finalId = String(hit.id);
                }
            } catch (e) {}
        }
        if (!finalId) continue;
        let qty = cartItems[i].quantity !== undefined ? cartItems[i].quantity : 1;
        activeCodes.add(finalId);

        // התיקון הקריטי: אם הכמות היא 0 (מחיקה), שולחים מספר 0 ולא "0.00"; אם שני מוצרים מתמפים לאותו תחליף — מסכמים כמות
        if (qty === 0) {
            itemsPayload[finalId] = 0;
        } else {
            const prev = parseFloat(itemsPayload[finalId]) || 0;
            itemsPayload[finalId] = (prev + parseFloat(qty)).toFixed(2);
        }
    }

    // Delete any items currently in the cart that are not in our savedCart
    currentCartIds.forEach(id => {
        if (!activeCodes.has(id)) {
            itemsPayload[id] = 0;
        }
    });

    console.log("Rami Levy Injector: Desired cart items:", cartItems);
    console.log("Rami Levy Injector: Active codes:", Array.from(activeCodes));
    console.log("Rami Levy Injector: Current cart IDs from server:", Array.from(currentCartIds));
    console.log("Rami Levy Injector: Final items payload to send:", itemsPayload);

    let requestBody = {
        store: Number(storeId),
        isClub: 0,
        supplyAt: new Date().toISOString(),
        items: itemsPayload,
        meta: {
            uid: userId
        }
    };

    updateStatus("⚡ משגר עגלה ומנקה מוצרים חסרים...");

    try {
        const response = await fetch("https://www.rami-levy.co.il/api/v2/cart", {
            method: "POST",
            headers: requestHeaders,
            credentials: "include",
            body: JSON.stringify(requestBody)
        });

        if (response.ok) {
            chrome.storage.local.remove(['savedCart']);
            updateStatus("🎉 עבר בהצלחה! מרענן את העמוד...");
            setTimeout(() => {
                window.location.reload();
            }, 1500);
        } else {
            updateStatus(`❌ שגיאה ${response.status}. השרת מסרב לקבל.`);
        }

    } catch (error) {
        updateStatus("❌ שגיאת רשת מול השרת.");
        console.error(error);
    }
}

// Guest: the cart is kept only in localStorage["ramilevy"], so write it there.
async function transferGuestCart(cartItems, rawState) {
    try {
        // Wait for Rami Levy's SPA to hydrate its initial localStorage["ramilevy"] Vuex state before merging
        if (!rawState) {
            for (let w = 0; w < 20 && !rawState; w++) {
                await new Promise(r => setTimeout(r, 200));
                rawState = localStorage.getItem('ramilevy') || sessionStorage.getItem('ramilevy');
            }
        }
        let state = {};
        try { state = JSON.parse(rawState) || {}; } catch (e) { /* no usable state */ }
        const savedBranchId = await new Promise(resolve => chrome.storage.sync.get(['userSettings'], r => resolve(r?.userSettings?.ramiLevy?.branchId || null)));
        const store = String(savedBranchId || (state.cart && state.cart.storeId) || 331);
        const quantities = {};
        const barcodes = {};
        cartItems.forEach(i => {
            const bc = i.barcode ? String(i.barcode).replace(/\D/g, '').replace(/^0+/, '') : '';
            const id = String(i.targetCode || bc || '');
            if (!id) return;
            const qty = i.quantity !== undefined ? Number(i.quantity) : 1;
            if (qty > 0) quantities[id] = (quantities[id] || 0) + qty;
            if (bc) barcodes[id] = bc;
        });

        updateStatus("⚡ מביא פרטי מוצרים מהקטלוג...");
        const products = [];
        let missing = 0;
        for (const id of Object.keys(quantities)) {
            const normBc = v => String(v == null ? '' : v).replace(/\D/g, '').replace(/^0+/, '');
            const bc = normBc(barcodes[id]);
            const fullBc = (bc && bc.length >= 4 && bc.length <= 8) ? ('729' + bc.padStart(10, '0')) : bc;
            const queries = Array.from(new Set([fullBc, bc, id].filter(Boolean)));
            let hit = null;
            for (const q of queries) {
                const resp = await fetch("https://www.rami-levy.co.il/api/catalog", {
                    method: "POST",
                    headers: { "accept": "application/json, text/plain, */*", "content-type": "application/json;charset=UTF-8", "locale": "he" },
                    body: JSON.stringify({ q, store: store, size: 10 })
                });
                if (!resp.ok) { updateStatus(`❌ שגיאה ${resp.status} בקטלוג.`); return; }
                const data = await resp.json();
                hit = ((data && data.data) || []).find(p =>
                    String(p.id) === id || (fullBc && normBc(p.barcode) === fullBc) || (bc && normBc(p.barcode) === bc)
                );
                if (hit) break;
            }
            if (hit) {
                quantities[String(hit.id)] = quantities[id]; // a barcode match may carry a newer id than the saved one
                products.push(hit);
            } else missing++;
        }
        if (missing > 0) {
            updateStatus("⚠️ חלק מהמוצרים לא נמצאו בקטלוג ולא נוספו.");
        }

        // Prefer direct Vuex store commit via rami_levy_main_helper.js (appears immediately and persists across reloads)
        const itemsWithAmount = products.map(p => ({ ...p, amount: Number(quantities[String(p.id)]) || 1 }));
        const vuexRes = await new Promise(resolve => {
            const requestId = Math.random().toString(36).slice(2, 10);
            const onMsg = ev => {
                if (ev.source !== window || !ev.data || ev.data.source !== 'ramilevy-main' || ev.data.requestId !== requestId) return;
                window.removeEventListener('message', onMsg);
                resolve(ev.data);
            };
            window.addEventListener('message', onMsg);
            window.postMessage({ source: 'ramilevy-isolated', action: 'SET_GUEST_CART', items: itemsWithAmount, requestId }, '*');
            setTimeout(() => { window.removeEventListener('message', onMsg); resolve({ ok: false }); }, 7000);
        });

        if (vuexRes && vuexRes.ok) {
            chrome.storage.local.remove(['savedCart']);
            updateStatus(`🎉 ${itemsWithAmount.length} מוצרים הועברו לעגלה שלך!`);
            setTimeout(() => { const el = document.getElementById('supermarket-status'); if (el) el.remove(); }, 3500);
            return;
        }

        // Fallback if Vuex store was unavailable: merge into localStorage and reload
        if (state.cart && Array.isArray(state.cart.items)) state.cart.items = state.cart.items.filter(i => i && i.is_delivery);
        state = mergeGuestCart(state, products, quantities);
        if (!state.cart.storeId) state.cart.storeId = Number(store);
        const json = JSON.stringify(state);
        localStorage.setItem('ramilevy', json);
        chrome.storage.local.remove(['savedCart']);
        updateStatus("🎉 עבר בהצלחה! מרענן את העמוד...");
        const pin = () => { if (localStorage.getItem('ramilevy') !== json) localStorage.setItem('ramilevy', json); };
        const keep = setInterval(pin, 100);
        window.addEventListener('beforeunload', pin);
        window.addEventListener('pagehide', pin);
        setTimeout(() => { pin(); clearInterval(keep); window.location.reload(); }, 1500);
    } catch (error) {
        updateStatus("❌ שגיאת רשת מול השרת.");
        console.error(error);
    }
}

function createStatusWindow() {
    const container = document.createElement('div');
    container.id = 'supermarket-status';
    container.style.cssText = `
        position: fixed; bottom: 20px; right: 20px; width: 300px;
        background: white; border: 3px solid #2e7d32; border-radius: 15px;
        box-shadow: 0 10px 25px rgba(0,0,0,0.3); z-index: 999999;
        padding: 20px; direction: rtl; font-family: Arial, sans-serif; text-align: center;
    `;
    container.innerHTML = `
        <h3 style="margin:0 0 10px 0; color:#2e7d32; font-size:18px;">🛒 פרויקט סופרים</h3>
        <p id="statusMessage" style="font-size: 14px; font-weight: bold; color: #333;">מתחיל פעולה...</p>
    `;
    document.body.appendChild(container);
    return container;
}

function updateStatus(message) {
    const statusEl = document.getElementById('statusMessage');
    if (statusEl) {
        statusEl.innerText = message;
    }
}