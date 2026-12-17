export function progressOrder(a: any, b: any) {
  const time = (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0);
  if (time) return time;
  for (let i = 0; i < 3; i++) {
    const delta = (a.order?.[i] || 0) - (b.order?.[i] || 0);
    if (delta) return delta;
  }
  return a.id.localeCompare(b.id);
}
