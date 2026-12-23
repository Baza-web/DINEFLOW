// What the website says about each plan. Names, prices and limits must match the plans that are
// sold (apps/api/src/seed.ts); a test in the API suite checks it. null = no limit.
export const PLANS = [
  { name: 'Street', usd: 9, outlets: 1, users: 2, for: 'Carts, stalls and food-court counters', has: ['Till for phone or tablet', 'Sizes, extras and combos', 'Guests order by QR code', 'Kitchen screen', 'Cash drawer counts', 'Sales dashboard'] },
  { name: 'Restaurant', usd: 49, outlets: 1, users: 15, for: 'One restaurant or cafe', has: ['Everything in Street', 'Table reservations and floor view', 'Stock, recipes and food cost'] },
  { name: 'Pro', usd: 199, outlets: 10, users: 50, for: 'Growing restaurant groups', has: ['Everything in Restaurant', 'Purchasing and supplier bills', 'Full accounts: profit and loss, balance sheet'] },
  { name: 'Hotel', usd: 599, outlets: 10, users: 150, for: 'Hotels and resorts', has: ['Everything in Pro', 'Room bookings and housekeeping', 'Restaurant bills signed to the room', 'Occupancy and room income'] },
  { name: 'Enterprise', usd: 1500, outlets: null, users: null, for: 'Franchise networks', has: ['Everything in Hotel', 'No limits', 'Franchise agreements and royalties'] },
] as const;
