// The public pages: restaurants, and hotels as the second page. They are turned into plain HTML when
// the web app is built, so they load without any JavaScript. Say only what the product does today:
// every picture is the product itself, showing the demo businesses of apps/api/src/demo.ts.
import type { ReactNode } from 'react';
import { Mark } from '../ui/mark';
import { PLANS } from './plans';

const img = (name: string) => `/src/site/img/${name}.webp`;
declare const process: { env: Record<string, string | undefined> }; // this runs in Node, at build time
// Set SITE_CONTACT_EMAIL when building to offer a demo. Without it the pages only offer to sign in.
const contact = process.env.SITE_CONTACT_EMAIL;
const Ask = ({ about }: { about: string }) => (contact ? <a className="cta" href={`mailto:${contact}?subject=${encodeURIComponent(about)}`}>Ask for a demo</a> : <a className="cta" href="/">Sign in</a>);

// A computer screen keeps a readable size on a phone, where it scrolls sideways in its own box.
const Screen = ({ name, alt, phone, first, height = 750 }: { name: string; alt: string; phone?: boolean; first?: boolean; height?: number }) => {
  const picture = <img className={phone ? 'phone' : 'screen'} src={img(name)} srcSet={phone ? undefined : `${img(`${name}-1200`)} 1200w, ${img(name)} 2400w`} sizes={phone ? undefined : '(max-width: 820px) 640px, 60vw'}
    alt={alt} width={phone ? 390 : 1200} height={phone ? 800 : height} loading={first ? undefined : 'lazy'} fetchPriority={first ? 'high' : undefined} />;
  return phone ? picture : <div className="slide" tabIndex={0} role="group" aria-label="Picture, scrolls sideways on a small screen">{picture}</div>;
};

function Shell({ page, children }: { page: 'restaurants' | 'hotels'; children: ReactNode }) {
  const link = (id: string, label: string) => <a href={`/${id}`} aria-current={id === page ? 'page' : undefined}>{label}</a>;
  return <>
    <a className="skip" href="#content">Skip to content</a>
    <header className="top"><a className="brand" href="/restaurants" aria-label="DINEFLOW"><Mark /><span>DINE<b>FLOW</b></span></a><nav aria-label="Main">{link('restaurants', 'Restaurants')}{link('hotels', 'Hotels')}<a href="/restaurants#prices">Prices</a></nav><a className="signin" href="/">Sign in</a></header>
    <main id="content">{children}</main>
    <footer><p className="brand"><Mark /><span>DINE<b>FLOW</b></span></p><p>Pictures show demo businesses, not customers.</p><nav aria-label="Footer">{link('restaurants', 'Restaurants')}{link('hotels', 'Hotels')}<a href="/">Sign in</a></nav></footer>
  </>;
}

const Feature = ({ title, children, picture, flip, plan }: { title: string; children: ReactNode; picture: ReactNode; flip?: boolean; plan?: string }) =>
  <section className={flip ? 'feature flip' : 'feature'}><div><h2>{title}</h2>{children}{plan && <p className="plan">{plan}</p>}</div>{picture}</section>;
const Questions = ({ items }: { items: [string, string][] }) =>
  <section className="questions"><h2>Good to know</h2><dl>{items.map(([q, a]) => <div key={q}><dt>{q}</dt><dd>{a}</dd></div>)}</dl></section>;

const people = (n: number | null) => (n === null ? 'No limit' : String(n));
const Prices = () => (
  <section className="prices" id="prices">
    <h2>Prices</h2>
    <p>By the month, for the whole business. Move up when you need more; your menu, sales and history stay where they are. Accounts start on the day you move to a plan that has them, with your stock and cash carried in.</p>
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
      <div><h1>From one cart to a whole franchise</h1><p>Take orders, run the kitchen, count the cash and see what you sold. Start with one phone for $9 a month. Keep the same system when you open the tenth outlet.</p><div className="ctas"><Ask about="DINEFLOW for my restaurant" /><a href="#prices">See prices</a></div></div>
      <div className="pair-shot"><Screen name="dashboard" first alt="Dashboard of a three-outlet restaurant group: sales today, daily sales chart and a list of what needs attention" /><Screen name="cart-till" phone first alt="The till on a phone: menu tiles for a kottu cart with three items picked, Rs 1,200" /></div>
    </section>

    <Feature plan="On every plan, from Street" title="A cart needs a phone, not a computer" picture={<Screen name="cart-home" phone alt="A kottu cart's dashboard on a phone, with today's sales and the last seven days" />}>
      <p>Tap what was ordered, take the cash, and the change is worked out for you. At closing time, count the drawer and see at once whether anything is missing.</p>
      <p>No signal? Keep selling. The till saves each sale and sends it when the connection is back.</p>
      <p>The till asks what you would ask: which size, how spicy, any extras. It adds the price, and the kitchen sees every choice.</p>
      <p>You see only what a cart needs: the till, orders, the kitchen, the cash drawer and your menu. Stock, suppliers and accounts appear when your plan includes them.</p>
    </Feature>
    <Feature plan="On every plan, from Street" flip title="Guests order from their own phone" picture={<Screen name="guest" phone alt="A guest's phone showing a kottu cart's menu, with two dishes chosen and the total" />}>
      <p>Print a code for your counter and, from the Restaurant plan, one for each table. Guests scan it, choose with all the extras, and send the order. There is no app to install.</p>
      <p>Nothing goes to the kitchen until you accept it. The guest sees when it is accepted, being prepared and ready, and pays you as usual.</p>
      <p>Prefer to take orders yourself? Let the code show only the menu.</p>
    </Feature>
    <Feature plan="Stock and recipes from the Restaurant plan. Purchasing from Pro." title="Know what every plate costs" picture={<Screen name="stock" alt="Stock list for three outlets with quantities, values and low-stock marks" />}>
      <p>Give each dish its recipe once. When the kitchen starts an order, its ingredients come off your stock, so you can see what is running low, what was wasted, and what the ingredients in each dish cost you.</p>
      <p>Orders to suppliers, deliveries and their bills are in the same place. Nobody can approve a purchase they raised themselves.</p>
    </Feature>
    <Feature plan="From the Pro plan" flip title="Accounts that keep up with you" picture={<Screen name="finance" height={900} alt="Profit and loss for the month: sales, cost of food, running costs and net profit" />}>
      <p>Each sale, refund, delivery and supplier payment goes into proper double-entry books as it happens. You add rent, wages and other costs. Profit and loss and the balance sheet are ready whenever you look.</p>
      <p>Every hour we compare your books with your sales and stock. If they disagree, our team sees it.</p>
    </Feature>
    <section className="wide"><h2>For franchise networks</h2><p>Each franchisee has its own private account and its own plan, Pro or above. You see its total sales for a finished period and the royalty due on them. We set up the rate, the bands and any minimum with you.</p><p className="plan">On the Enterprise plan</p></section>
    <section className="next"><div><h2>Rooms as well as tables?</h2><p>Hotels run bookings, housekeeping and the guest's bill in the same system as the restaurant.</p></div><a className="cta" href="/hotels">DINEFLOW for hotels</a></section>
    <Prices />
    <Questions items={[
      ['What do I need to buy?', 'Nothing special. It runs in the web browser of a phone, tablet or computer.'],
      ['What if the internet goes down?', 'Keep selling. Orders and payments are saved on the device and sent when the connection is back. The other screens need the internet.'],
      ['Can guests pay on their phone?', 'Not yet. They order on their phone and pay your staff.'],
      ['Does it take card payments?', 'It records them. Charge the card on your own terminal, then mark the payment as received.'],
      ['Does it work out tax?', 'Yes, on restaurant bills. You enter your own service charge and tax rates, and it adds them to the bill, prints them on the receipt and totals what you collected. It does not file tax returns.'],
      ['Who can see what?', 'You decide. Each person has their own sign-in, and a role that shows only the screens they need.'],
    ]} />
  </Shell>
);

const BILL: [string, string, string][] = [['Room 204', 'Friday night', '32,000'], ['Room 204', 'Saturday night', '32,000'], ['Restaurant order #803', 'Signed to the room', '7,450'], ['Airport transfer', 'Added at the front desk', '9,500']];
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

    <section className="wide shot"><h2>See every room for the next two weeks</h2><p>Tap an empty night to book it. Weekend prices and high-season prices are applied for you, and two bookings can never hold the same room on the same night.</p><Screen name="calendar" alt="Room calendar: a row for each room and a column for each day, with booked and checked-in stays" /></section>
    <Feature title="Housekeeping on their own phone" picture={<Screen name="cleaning" phone alt="Housekeeping list on a phone: rooms to clean, each with a Mark clean button" />}>
      <p>Checkout marks the room for cleaning. Housekeeping sees the list, empty rooms first, and taps when each is done. A guest cannot be checked in until the room is marked clean.</p>
      <p>List the soap, water and other supplies each room type uses, and they come off your stock with each cleaning.</p>
    </Feature>
    <Feature flip title="Tables and reservations too" picture={<Screen name="floor" alt="Restaurant floor: each table with its seats, who is sitting there and what comes next" />}>
      <p>Take a reservation and you are given the smallest table that fits and is free at that time. Seat the party, and the open orders you took for them move too if they change tables.</p>
      <p>Print a code for each table, and guests can read the menu or send their order from their own phone. Your staff accept it first.</p>
      <p>Guests who have been before are found by name, with how many bookings they have come for.</p>
    </Feature>
    <Feature title="A bill the guest can follow" picture={<Screen name="bill" phone alt="A guest's bill on a phone: each night, restaurant order and payment with its date, then the total and what is left to pay" />}>
      <p>Each night is added after it passes. Meals, laundry and transfers join it as they happen. When a guest leaves early, stays longer or moves, change the stay and the bill follows.</p>
      <p>Deposits, room income and refunds are posted to your accounts as you go.</p>
    </Feature>
    <section className="next"><div><h2>The Hotel plan is ${PLANS.find(p => p.name === 'Hotel')!.usd} a month</h2><p>It includes everything restaurants get: till, kitchen, stock, purchasing and accounts.</p></div><a className="cta" href="/restaurants#prices">Compare plans</a></section>
    <Questions items={[
      ['Can guests book on my website?', 'Not yet. Your staff enter bookings, whether they come by phone, email or a travel site.'],
      ['Does it connect to Booking.com and similar sites?', 'Not yet. Bookings from there are entered by hand and marked as from an online travel site.'],
      ['Can I run more than one hotel?', 'Yes, up to 10 hotels and restaurants together on the Hotel plan. Each hotel has its own rooms, prices and occupancy. The accounts cover them all together.'],
      ['Can staff give special prices?', 'Only those whose role allows it. The same goes for taking money off a bill or paying a guest back.'],
    ]} />
  </Shell>
);

export const PAGES: Record<string, ReactNode> = { restaurants: <Restaurants />, hotels: <Hotels /> };
