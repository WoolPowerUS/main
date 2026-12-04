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
 */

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

async function fetchCart() {
  /** @type {any} */
  const items = document.querySelector('cart-items-component');
  if (items) {
    await customElements.whenDefined('cart-items-component');
    if (typeof items.fetchCartData === 'function') return items.fetchCartData();
  }
  const res = await fetch(`${window.Theme?.routes?.cart_url || '/cart'}.js`, {
    headers: { Accept: 'application/json' },
    credentials: 'same-origin',
  });
  return res.json();
}

/**
 * Adds lines to the cart.
 *
 * @param {Array<{ id: number | string, quantity?: number, properties?: Record<string, string> }>} lines
 * @param {Element} source - The element the event is dispatched from (bubbles to document).
 * @returns {Promise<any>} The /cart/add.js response; rejects with an Error carrying the shop's message.
 */
export async function addToCart(lines, source = document.body) {
  const items = lines.map((line) => ({
    id: Number(line.id),
    quantity: line.quantity || 1,
    ...(line.properties ? { properties: line.properties } : {}),
  }));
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

  let data;
  try {
    const res = await fetch(window.Theme?.routes?.cart_add_url || '/cart/add.js', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ items, ...(sections.length ? { sections: sections.join(',') } : {}) }),
    });
    data = await res.json();
    if (!res.ok || data.status) {
      const message = data.description || data.message || 'Could not add to cart';
      source.dispatchEvent(
        new CartErrorEvent({
          error: data.message || 'Add to cart failed',
          code: 'INVALID',
          detail: { description: data.description, errors: data.errors },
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
  } catch (error) {
    if (!data) {
      deferred.reject(error);
      source.dispatchEvent(
        new CartErrorEvent({ error: error?.message || 'Network error during add to cart', code: 'SERVICE_UNAVAILABLE' })
      );
    }
    throw error;
  }

  const cart = await fetchCart();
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
