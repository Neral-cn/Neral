// Quote in CNY per million tokens. Keep six decimal places in the rate,
// round each attempted call up to one micro-CNY only after summing both sides.
export function validRate(n) {
  return typeof n === 'number' && n >= 0 && n <= 100000 && Number(n.toFixed(6)) === n;
}
const scale = 1000000n;
const units = rate => BigInt(Math.round(rate * 1e6));
export function price(input, output, rates) {
  if (!rates) return 0;
  if (![input,output].every(n => Number.isSafeInteger(n) && n >= 0) ||
      !validRate(rates.input_rate) || !validRate(rates.output_rate)) throw new RangeError('无效的用量或单价');
  const amount = BigInt(input) * units(rates.input_rate) + BigInt(output) * units(rates.output_rate);
  return Math.min(Number.MAX_SAFE_INTEGER, Number((amount + scale - 1n) / scale));
}

export function affordable(input, balance, rates) {
  if (balance <= 0 || !rates) return 0;
  const rest = BigInt(balance) * scale - BigInt(input) * units(rates.input_rate);
  if (rest < 0n) return 0;
  return rates.output_rate ? Number(rest / units(rates.output_rate)) : Infinity;
}

export function hold(root, node, input, rates) {
  const bill = root.billing ??= { legacy: root.usage.calls - 1, input: 0, held_input: 0, cost: 0, held_cost: 0, unpriced: 0, estimated: 0 };
  const cost = price(input, node.reserved_tokens, rates);
  node.billing_hold = { input, cost, rates };
  bill.held_input += input;
  bill.held_cost += cost;
}

export function settle(root, node, input, output) {
  const h = node.billing_hold;
  if (!h) return false;
  const bill = root.billing;
  const actual = input ?? h.input;
  const cost = Math.max(price(actual, output ?? node.reserved_tokens, h.rates),
    h.uncertain ? price(...h.uncertain, h.rates) : 0);
  const total = bill.cost + cost;
  if (!Number.isSafeInteger(total) || cost === Number.MAX_SAFE_INTEGER) bill.overflow = true;
  bill.held_input -= h.input;
  bill.held_cost -= h.cost;
  bill.input += actual;
  bill.cost = Math.min(Number.MAX_SAFE_INTEGER, total);
  if (!h.rates) bill.unpriced++;
  if (input === undefined || output === undefined) bill.estimated++;
  delete node.billing_hold;
  return actual > h.input || cost > h.cost || bill.overflow === true;
}
