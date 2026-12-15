// ===== RAMI LEVY MAIN HELPER =====
// Runs in the MAIN world (page context) on rami-levy.co.il.
// Commits guest cart updates directly into Nuxt's Vuex store so they appear immediately and persist across reloads.

window.addEventListener('message', async function (event) {
    if (event.source !== window || !event.data || event.data.source !== 'ramilevy-isolated') {
        return;
    }
    const { action, requestId, items } = event.data;
    if (action !== 'SET_GUEST_CART') return;

    try {
        let store = window.$nuxt && window.$nuxt.$store;
        for (let i = 0; i < 30 && !store; i++) {
            await new Promise(r => setTimeout(r, 200));
            store = window.$nuxt && window.$nuxt.$store;
        }
        if (!store) {
            window.postMessage({ source: 'ramilevy-main', ok: false, error: 'no_store', requestId }, '*');
            return;
        }
        if (store._mutations && store._mutations['cart/removeAllItems']) {
            store.commit('cart/removeAllItems');
        }
        if (store._mutations && store._mutations['cart/updateItems']) {
            store.commit('cart/updateItems', Array.isArray(items) ? items : []);
        }
        const count = (store.state && store.state.cart && Array.isArray(store.state.cart.items))
            ? store.state.cart.items.length
            : 0;
        window.postMessage({ source: 'ramilevy-main', ok: true, count, requestId }, '*');
    } catch (e) {
        window.postMessage({ source: 'ramilevy-main', ok: false, error: e.message || 'commit_failed', requestId }, '*');
    }
});
