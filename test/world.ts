// The invented world every test draws on (SPEC.md, Layers): a household, the people, companies and places around it,
// and the readings its devices take. None of it is anyone's life. The privacy check (ci/pii.ts) refuses a test that
// names a person, company or place, or gives a reading, that is not here: add it here first, invented.

/** The household the tests are about: its owner and the people closest to them. */
export const HOUSEHOLD = { owner: 'Rowan Vale', partner: 'Juniper Vale', child: 'Ollie Example' };

export const PEOPLE = [
  'Rowan Vale',
  'Juniper Vale',
  'Ollie Example',
  'Oliver Example',
  'Rowan Ashby',
  'Ada Quill',
  'Léa Quill', // accented, for the plain-letter ids
  'Ann Example',
  'Ann Lee',
  'Avery Quinn',
  'Bo Fenn',
  'Bob Sample',
  'Carol Test',
  'Cy Marsh',
  'Di Holt',
  'Kit Lane',
  'Lee Park',
  'Lena Park',
  'Max Fennel',
  'Otto Berg',
  'Sam Okoro',
  'Tess Okoro',
  'Wren Ito',
  'Owner Person',
  'Other Person',
  'Friend Person',
  'First Last',
];

export const COMPANIES = [
  'Heron Labs',
  'Heron Kiln',
  'Fuller Labs',
  'Fernlight Technologies',
  'Kwill Group',
  'Quill Group',
  'Koll Data',
  'Northwind Group',
  'Atomix Data',
  'Acme',
  'Globex',
  'Initech',
  'Umbrella',
  'Foo',
  'Bar',
  'Baz',
  'Demo',
];

export const PLACES = ['Orchard Hall', 'Lantern House', 'Hollowbrook'];

/** Capitalized pairs that name no one: products, headings, greetings and sentence starts in the tests' text. */
export const PHRASES = [
  'Action Items',
  'And Rowan',
  'Big Search',
  'Claude Code',
  'Dojo Google',
  'Falcon Board',
  'Hello Alex',
  'Hi Ann',
  'Hi Carl',
  'Hi Rowan',
  'Juniper Birthday',
  'Kiln Day',
  'Clay Run',
  'More Bob',
  'One Granola',
  'Price Falcon',
  'Kiln Watch',
  'Settle Falcon',
];
