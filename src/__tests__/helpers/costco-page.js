// A miniature of Costco's US savings page: same visible-text structure, none of
// its content.
const price = (p) => p.replace(/([,.])/g, '</span><span>$1</span><span>');

export function savingsPage({ valid, products }) {
  const cards = products.map(({ name, code, price: final, off, channel = 'Both', limit = 10 }) => {
    const tag = channel === 'Both' ? '<b>Warehouse</b><i>&amp;</i><b>Online</b>' : `<b>${channel}</b>`;
    const cost = final
      ? `<span>$</span><span>${price(final)}</span>${off ? `<p>After $${off} OFF</p>` : ''}`
      : `<span>Save</span><span>$</span><span>${price(off)}</span>`;
    const safe = name.replace(/&/g, '&amp;');
    return `<div><h3>${safe}</h3>${tag}<h4>${safe}</h4><p>${code ? `Item ${code}` : 'Item numbers vary.'}</p>${limit ? `<p>Limit ${limit}.</p>` : ''}${cost}<a>Buy Online</a></div>`;
  });
  return `<html><script>var x = "Item 9999999";</script><body><p>Pricing shown is warehouse pricing</p><p>Valid ${valid}</p>${cards.join('')}</body></html>`;
}
