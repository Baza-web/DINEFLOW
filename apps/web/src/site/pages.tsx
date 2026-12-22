// The public pages: restaurants, and hotels as the second page. They are turned into plain HTML when
// the web app is built, so they load without any JavaScript. Say only what the product does today:
// every picture is the product itself, showing the demo businesses of apps/api/src/demo.ts.
import type { ReactNode } from 'react';
import { PLANS } from './plans';

const img = (name: string) => `/src/site/img/${name}.webp`;
declare const process: { env: Record<string, string | undefined> }; // this runs in Node, at build time
// Set SITE_CONTACT_EMAIL when building to offer a demo. Without it the pages only offer to sign in.
const contact = process.env.SITE_CONTACT_EMAIL;
const Ask = ({ about }: { about: string }) => (contact ? <a className="cta" href={`mailto:${contact}?subject=${encodeURIComponent(about)}`}>Ask for a demo</a> : <a className="cta" href="/">Sign in</a>);

const Screen = ({ name, alt, phone, first }: { name: string; alt: string; phone?: boolean; first?: boolean }) =>
  <img className={phone ? 'phone' : 'screen'} src={img(name)} alt={alt} width={phone ? 390 : 1200} height={phone ? 800 : 750} loading={first ? undefined : 'lazy'} fetchPriority={first ? 'high' : undefined} />;

function Shell({ page, children }: { page: 'restaurants' | 'hotels'; children: ReactNode }) {
  const link = (id: string, label: string) => <a href={`/${id}`} aria-current={id === page ? 'page' : undefined}>{label}</a>;
  return <>
    <a className="skip" href="#content">Skip to content</a>
    <header className="top"><a className="brand" href="/restaurants" aria-label="DINEFLOW">DINE<span>FLOW</span></a><nav aria-label="Main">{link('restaurants', 'Restaurants')}{link('hotels', 'Hotels')}<a href="/restaurants#prices">Prices</a></nav><a className="signin" href="/">Sign in</a></header>
    <main id="content">{children}</main>
    <footer><p className="brand">DINE<span>FLOW</span></p><p>Pictures show demo businesses, not customers.</p><nav aria-label="Footer">{link('restaurants', 'Restaurants')}{link('hotels', 'Hotels')}<a href="/">Sign in</a></nav></footer>
  </>;
}

const Feature = ({ title, children, picture, flip }: { title: string; children: ReactNode; picture: ReactNode; flip?: boolean }) =>
  <section className={flip ? 'feature flip' : 'feature'}><div><h2>{title}</h2>{children}</div>{picture}</section>;
const Questions = ({ items }: { items: [string, string][] }) =>
  <section className="questions"><h2>Good to know</h2><dl>{items.map(([q, a]) => <div key={q}><dt>{q}</dt><dd>{a}</dd></div>)}</dl></section>;

const people = (n: number | null) => (n === null ? 'No limit' : String(n));
const Prices = () => (
  <section className="prices" id="prices">
    <h2>Prices</h2>
    <p>By the month, for the whole business. Move up when you need more; your menu, sales and history stay where they are.</p>
    <div className="plans">{PLANS.map(p => (
      <article key={p.name}>
        <h3>{p.name}</h3><p className="for">{p.for}</p>
        <p className="price"><strong>${p.usd.toLocaleString('en-US')}</strong> a month</p>
        <dl><dt>Outlets</dt><dd>{people(p.outlets)}</dd><dt>People</dt><dd>{people(p.users)}</dd></dl>
        <ul>{p.has.map(h => <li key={h}>{h}</li>)}</ul>
      </article>
    ))}</div>
  </section>
);

const Restaurants = () => (
  <Shell page="restaurants">
    <section className="hero">
      <div><h1>From one cart to a whole franchise</h1><p>Take orders, run the kitchen, count the cash and see what you earned. Start with one phone for $9 a month. Keep the same system when you open the tenth outlet.</p><div className="ctas"><Ask about="DINEFLOW for my restaurant" /><a href="#prices">See prices</a></div></div>
      <div className="pair-shot"><Screen name="dashboard" first alt="Dashboard of a three-outlet restaurant group: sales today, daily sales chart and a list of what needs attention" /><Screen name="cart-till" phone first alt="The till on a phone: menu tiles for a kottu cart with three items picked, Rs 1,200" /></div>
    </section>

    <Feature title="A cart needs a phone, not a computer" picture={<Screen name="cart-home" phone alt="A kottu cart's dashboard on a phone, with today's sales and the last seven days" />}>
      <p>Tap what was ordered, take the cash, and the change is worked out for you. At closing time, count the drawer and see at once whether anything is missing.</p>
      <p>Nothing else is on the screen. Stock, suppliers and accounts appear only when your plan includes them.</p>
    </Feature>
    <Feature flip title="Know what every plate costs" picture={<Screen name="stock" alt="Stock list for three outlets with quantities, values and low-stock marks" />}>
      <p>Give each dish its recipe once. Every sale then takes the ingredients off your stock, so you can see what is running low, what was wasted, and what each dish really earns.</p>
      <p>Orders to suppliers, deliveries and their bills are in the same place. Nobody can approve a purchase they raised themselves.</p>
    </Feature>
    <Feature title="Accounts that write themselves" picture={<Screen name="finance" alt="Profit and loss for the month, from sales down to net profit" />}>
      <p>Each sale, refund, delivery and supplier payment goes into proper double-entry books as it happens. Profit and loss and the balance sheet are ready whenever you look.</p>
      <p>Every hour, DINEFLOW compares the books with the sales and the stock, and flags it if they ever disagree.</p>
    </Feature>
    <section className="wide"><h2>For franchise networks</h2><p>Each franchisee runs its own private account. You see only what your agreement covers: sales for the period and the royalty due on them, at one rate or in bands, with a minimum if you set one.</p></section>
    <section className="next"><div><h2>Rooms as well as tables?</h2><p>Hotels run bookings, housekeeping and the guest's bill in the same system as the restaurant.</p></div><a className="cta" href="/hotels">DINEFLOW for hotels</a></section>
    <Prices />
    <Questions items={[
      ['What do I need to buy?', 'Nothing special. It runs in the web browser of a phone, tablet or computer, and needs an internet connection.'],
      ['Does it take card payments?', 'It records them. Charge the card on your own terminal, then mark the payment as received.'],
      ['Does it work out tax?', 'Not yet. Prices are entered as the customer pays them.'],
      ['Who can see what?', 'You decide. Each person has their own sign-in, and a role that shows only the screens they need.'],
    ]} />
  </Shell>
);

const BILL: [string, string, string][] = [['Room 204', 'Friday night', '32,000'], ['Room 204', 'Saturday night', '32,000'], ['Rooftop Grill', 'Dinner for two, signed to the room', '7,450'], ['Airport transfer', 'Added at the front desk', '9,500']];
const Hotels = () => (
  <Shell page="hotels">
    <section className="hero">
      <div><h1>The room, the table and the bill, together</h1><p>A guest eats at your restaurant, signs it to their room, and pays once when they leave. Bookings, housekeeping, dining and accounts in one system.</p><div className="ctas"><Ask about="DINEFLOW for my hotel" /><a href="/restaurants#prices">See prices</a></div></div>
      <figure className="bill">
        <figcaption>One guest, one bill</figcaption>
        <ul>{BILL.map(([what, note, amount]) => <li key={note}><span>{what}<small>{note}</small></span><b>{amount}</b></li>)}<li className="paid"><span>Deposit<small>Paid when booking</small></span><b>−32,000</b></li></ul>
        <p><span>To pay at checkout</span><strong>Rs 48,950</strong></p>
      </figure>
    </section>

    <section className="wide shot"><h2>See every room for the next two weeks</h2><p>Tap an empty night to book it. Weekend prices and high-season prices are applied for you, and a room can never be sold twice for the same night.</p><Screen name="calendar" alt="Room calendar: sixteen rooms in rows, two weeks in columns, with booked and checked-in stays" /></section>
    <Feature title="Housekeeping on their own phone" picture={<Screen name="cleaning" phone alt="Housekeeping list on a phone: rooms to clean, each with a Mark clean button" />}>
      <p>Checkout marks the room for cleaning. Housekeeping sees the list, empty rooms first, and taps when each is done. The front desk cannot check a guest in to a room that is not ready.</p>
      <p>Soap, water and other supplies come off your stock with each cleaning, so you see what looking after the rooms costs.</p>
    </Feature>
    <Feature flip title="Tables and reservations too" picture={<Screen name="floor" alt="Restaurant floor: each table with its seats, who is sitting there and what comes next" />}>
      <p>Take a reservation and the best-fitting free table is chosen for you. Seat the party, and their orders follow them if they change tables.</p>
      <p>Guests who have been before are found by name, with how many times they have visited.</p>
    </Feature>
    <Feature title="A bill the guest can follow" picture={<Screen name="bill" phone alt="A guest's bill: deposit, nights, restaurant orders and an airport transfer, each with its date" />}>
      <p>Each night is added after it passes. Meals, laundry and transfers join it as they happen. Leave early, stay longer or move to another room, and the bill is put right.</p>
      <p>Deposits, room income and refunds are posted to your accounts as you go, and checked against the guest bills every hour.</p>
    </Feature>
    <section className="next"><div><h2>The Hotel plan is ${PLANS.find(p => p.name === 'Hotel')!.usd} a month</h2><p>It includes everything restaurants get: till, kitchen, stock, purchasing and accounts.</p></div><a className="cta" href="/restaurants#prices">Compare plans</a></section>
    <Questions items={[
      ['Can guests book on my website?', 'Not yet. Your staff enter bookings, whether they come by phone, email or a travel site.'],
      ['Does it connect to Booking.com and similar sites?', 'Not yet. Bookings from there are entered by hand and marked with where they came from.'],
      ['Can I run more than one hotel?', 'Yes. Each has its own rooms, prices and reports, and the accounts cover them all.'],
      ['Can staff give special prices?', 'Only those whose role allows it. The same goes for taking money off a bill or paying a guest back.'],
    ]} />
  </Shell>
);

export const PAGES: Record<string, ReactNode> = { restaurants: <Restaurants />, hotels: <Hotels /> };
