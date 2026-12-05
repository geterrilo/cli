function parsePrice(input) {
  if (typeof input !== 'string') {
    throw new TypeError(`expected a string, got ${typeof input}`)
  }
  return Number.parseFloat(input.replace(',', '.'))
}

export function total(items) {
  return items.reduce((sum, item) => sum + parsePrice(item.price), 0)
}

console.log(total([{ price: '1,50' }, { price: 2 }]))
