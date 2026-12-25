import { Beef, Beer, CakeSlice, Coffee, Cookie, Croissant, CupSoda, Drumstick, Egg, Fish, Flame, GlassWater, IceCreamBowl, Martini, Milk, Package, Pizza, Salad, Sandwich, Shrimp, Soup, UtensilsCrossed, Wheat, type LucideIcon } from 'lucide-react';

type Tone = 'spice' | 'grain' | 'sea' | 'leaf' | 'drink' | 'brew' | 'sweet';
// The first line that fits wins, so what a dish is comes before what is in it: iced coffee is a
// coffee, prawn fried rice is a rice dish for the eye but reads as prawns.
const KINDS: [RegExp, LucideIcon, Tone][] = [
  [/coffee|espresso|latte|cappuccino|\btea\b|cocoa|chocolate drink/, Coffee, 'brew'],
  [/ice ?cream|gelato|sundae|faluda|kulfi/, IceCreamBowl, 'sweet'],
  [/watalappan|pudding|curd|treacle|custard|yoghurt|yogurt/, IceCreamBowl, 'sweet'],
  [/cake|brownie|tart|cheesecake|gateau/, CakeSlice, 'sweet'],
  [/cookie|biscuit/, Cookie, 'sweet'],
  [/(?<!ginger )beer|lager|stout|\bale\b/, Beer, 'grain'],
  [/wine|cocktail|mojito|arrack|gin\b|rum\b|whisky/, Martini, 'drink'],
  [/milk ?shake|lassi|\bmilk\b/, Milk, 'drink'],
  [/water|coconut$|thambili/, GlassWater, 'drink'],
  [/soda|cola|juice|lime|ginger|smoothie|soft drink/, CupSoda, 'drink'],
  [/burger|sandwich|\bsub\b|wrap/, Sandwich, 'grain'],
  [/pizza/, Pizza, 'spice'],
  [/prawn|shrimp|lobster|crab|cuttlefish|squid|seafood/, Shrimp, 'sea'],
  [/fish|tuna|salmon|ambul/, Fish, 'sea'],
  [/salad|vegetable|veg\b|mallum|gotu/, Salad, 'leaf'],
  [/kottu|devilled|chil?li|spicy/, Flame, 'spice'],
  [/egg|hopper|omelette/, Egg, 'grain'],
  [/roti|naan|bread|paratha|string|dosa/, Wheat, 'grain'],
  [/pastry|croissant|roll|patt(y|ies)|cutlet|samosa|bun\b/, Croissant, 'grain'],
  [/chicken|duck|wings/, Drumstick, 'spice'],
  [/beef|lamb|mutton|pork|steak|ribs/, Beef, 'spice'],
  [/soup|curry|rice|biryani|lamprais|noodle|pasta|stew|porridge/, Soup, 'grain'],
];
// A dish with a name of its own ("The Galle Special") takes the picture of its category.
const GROUPS: [RegExp, LucideIcon, Tone][] = [
  [/combo|meal|set menu/, Package, 'leaf'], [/dessert|sweet/, CakeSlice, 'sweet'], [/coffee|hot drink|tea/, Coffee, 'brew'],
  [/drink|beverage|juice/, CupSoda, 'drink'], [/salad|vegetarian|vegan/, Salad, 'leaf'], [/seafood|fish/, Fish, 'sea'], [/short eat|snack|starter|bak/, Croissant, 'grain'],
];
const find = (list: typeof KINDS, text: string) => list.find(([like]) => like.test(text.toLowerCase()));

export function DishIcon({ name, category }: { name: string; category: string }) {
  const [, Icon, tone] = (/combo|set menu/i.test(category) && find(GROUPS, category)) || find(KINDS, name) || find(GROUPS, category) || find(KINDS, category) || [null, UtensilsCrossed, 'grain'];
  return <span className={`dish ${tone}`} aria-hidden="true"><Icon /></span>;
}
