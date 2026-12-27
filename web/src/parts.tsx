export const Logo = () => (
  <span className="logo">
    <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M12 22V6m0 10c-5 0-7-3-7-6 4 0 7 2 7 6Zm0-5c4 0 7-2 7-6-4 0-7 2-7 6Z" /></svg>
    twiggy
  </span>
);

/** The mark on Indian food packaging: green dot for veg, brown triangle for non-veg. Egg gets its own colour. */
export function DietMark({ diet }: { diet: string }) {
  const label = diet === 'veg' ? 'Vegetarian' : diet === 'egg' ? 'Contains egg' : 'Non-vegetarian';
  return (
    <svg className={`mark ${diet}`} viewBox="0 0 16 16" width="14" height="14" role="img" aria-label={label}>
      <rect x="1" y="1" width="14" height="14" rx="2" />
      {diet === 'nonveg' ? <path d="M8 4.2 12 11.4H4Z" /> : <circle cx="8" cy="8" r="3.4" />}
    </svg>
  );
}
export const rupee = (n: number) => `₹${n.toLocaleString('en-IN')}`;

const STEPS = [['PLACED', 'Placed'], ['ACCEPTED', 'Accepted'], ['PREPARING', 'Preparing'], ['OUT_FOR_DELIVERY', 'On the way'], ['DELIVERED', 'Delivered']];
export const statusLine: Record<string, string> = {
  ACCEPTED: 'accepted your order.', PREPARING: 'started preparing your food.', OUT_FOR_DELIVERY: 'handed your order to the rider.', DELIVERED: 'order delivered. Enjoy!', CANCELLED: 'order cancelled.',
};
export function Progress({ status }: { status: string }) {
  if (status === 'CANCELLED') return <p className="muted">Cancelled</p>;
  const at = STEPS.findIndex(([s]) => s === status);
  return (
    <ol className="progress" aria-label={`Order status: ${STEPS[at]?.[1]}`}>
      {STEPS.map(([s, label], i) => <li key={s} className={i < at ? 'past' : i === at ? 'now' : ''} aria-current={i === at ? 'step' : undefined}>{label}</li>)}
    </ol>
  );
}
