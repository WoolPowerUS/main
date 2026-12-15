import { CartLinesUpdateEvent, CartErrorEvent } from '@shopify/events';

/**
 * Shared add-to-cart for the Woolpower (wp-*) sections.
 *
 * Mirrors the batch add in `product-form.js`: it announces a standard
 * `shopify:cart:lines-update` event, asks for the cart sections in the same
 * request, and resolves the event with the fresh cart. The cart drawer, the cart
 * icon bubble and the cart items all listen for that event, so the drawer
 * re-renders and opens (when "Open cart drawer on add" is on in the theme editor)
 * exactly as it does for the built-in product form.
 *
 * Hardened against: slow or dropped connections (requests time out), responses
 * that are not JSON (an HTML error page, a rate limit), bad line input, and a
 * cart refresh that fails after the add itself succeeded.
 */

const REQUEST_TIMEOUT_MS = 15000;

const MESSAGES = {
  network: 'Could not reach the store. Check your connection and try again.',
  timeout: 'The store took too long to answer. Please try again.',
  throttled: 'Too many requests at once. Please wait a moment and try again.',
  generic: 'Could not add to cart. Please try again.',
  noLines: 'Please choose an option before adding to cart.',
};

/** @returns {boolean} Whether the cart drawer is on this page. */
export function hasCartDrawer() {
  return Boolean(document.getElementById('cart-drawer'));
}

/** @returns {string[]} */
function cartSectionIds() {
  const ids = new Set();
  document.querySelectorAll('cart-items-component').forEach((el) => {
    if (el instanceof HTMLElement && el.dataset.sectionId) ids.add(el.dataset.sectionId);
  });
  return [...ids];
}

/**
 * fetch with a timeout and a readable error when the network fails.
 * @param {string} url
 * @param {RequestInit} [init]
 */
async function request(url, init = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : 0;
  try {
    return await fetch(url, { credentials: 'same-origin', ...init, ...(controller ? { signal: controller.signal } : {}) });
  } catch (error) {
    const aborted = error && /** @type {any} */ (error).name === 'AbortError';
    throw new Error(aborted ? MESSAGES.timeout : MESSAGES.network);
  } finally {
    if (timer) window.clearTimeout(timer);
  }
}

/** @param {Response} res @returns {Promise<any>} The parsed body, or null when it is not JSON. */
async function readJson(res) {
  try {
    return await res.json();
  } catch (error) {
    return null;
  }
}

async function fetchCart() {
  /** @type {any} */
  const items = document.querySelector('cart-items-component');
  if (items) {
    await customElements.whenDefined('cart-items-component');
    if (typeof items.fetchCartData === 'function') return items.fetchCartData();
  }
  const res = await request(`${window.Theme?.routes?.cart_url || '/cart'}.js`, {
    headers: { Accept: 'application/json' },
  });
  const cart = res.ok ? await readJson(res) : null;
  if (!cart || !Array.isArray(cart.items)) throw new Error(MESSAGES.network);
  return cart;
}

/**
 * Adds lines to the cart.
 *
 * @param {Array<{ id: number | string, quantity?: number, properties?: Record<string, string> }>} lines
 * @param {Element} source - The element the event is dispatched from (bubbles to document).
 * @returns {Promise<any>} The /cart/add.js response; rejects with an Error carrying the shop's message.
 */
export async function addToCart(lines, source = document.body) {
  const items = (Array.isArray(lines) ? lines : [])
    .map((line) => ({
      id: Number(line && line.id),
      quantity: Math.max(1, Math.floor(Number(line && line.quantity) || 1)),
      ...(line && line.properties ? { properties: line.properties } : {}),
    }))
    .filter((item) => Number.isFinite(item.id) && item.id > 0);
  if (!items.length) throw new Error(MESSAGES.noLines);

  const deferred = CartLinesUpdateEvent.createPromise();

  source.dispatchEvent(
    new CartLinesUpdateEvent({
      action: 'add',
      context: 'product',
      lines: items.map((item) => ({ merchandiseId: String(item.id), quantity: item.quantity })),
      promise: deferred.promise,
    })
  );

  const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
  const sections = cartSectionIds();

  let res;
  try {
    res = await request(window.Theme?.routes?.cart_add_url || '/cart/add.js', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ items, ...(sections.length ? { sections: sections.join(',') } : {}) }),
    });
  } catch (error) {
    deferred.reject(error);
    source.dispatchEvent(new CartErrorEvent({ error: error.message, code: 'SERVICE_UNAVAILABLE' }));
    throw error;
  }

  const data = await readJson(res);
  if (!res.ok || !data || data.status) {
    let message = (data && (data.description || data.message)) || MESSAGES.generic;
    if (res.status === 429) message = MESSAGES.throttled;
    source.dispatchEvent(
      new CartErrorEvent({
        error: (data && data.message) || message,
        code: res.status >= 500 || !data ? 'SERVICE_UNAVAILABLE' : 'INVALID',
        detail: { description: data && data.description, errors: data && data.errors },
      })
    );
    fetchCart()
      .then((cart) =>
        deferred.resolve({
          cart: CartLinesUpdateEvent.createCartFromAjaxResponse(cart),
          detail: { didError: true, items: cart.items, source: 'wp-cart', itemCount: totalQuantity },
        })
      )
      .catch(deferred.reject);
    throw new Error(message);
  }

  // The add worked. If the cart refresh fails, still report success so the
  // shopper is not told to add the item again; the drawer catches up on next load.
  let cart;
  try {
    cart = await fetchCart();
  } catch (error) {
    deferred.reject(error);
    return data;
  }
  deferred.resolve({
    cart: CartLinesUpdateEvent.createCartFromAjaxResponse(cart),
    detail: {
      items: cart.items,
      source: 'wp-cart',
      itemCount: totalQuantity,
      sections: data.sections,
      didError: false,
    },
  });
  document.dispatchEvent(new CustomEvent('wp:cart-updated', { detail: { cart } }));
  return data;
}
