// Time zone of a pickup or delivery, from the state or province in its city or address.
// Rate cons print appointment times in the stop's own local time: "Atlanta, GA  Dec 9, 14:00" is 2pm Eastern.
// stopZone() finds the zone; wallTimeToIso() turns the local time into the right instant, daylight saving included.

const EASTERN = 'America/New_York', CENTRAL = 'America/Chicago', MOUNTAIN = 'America/Denver', PACIFIC = 'America/Los_Angeles';

/** Most of each state or province. Cities on the other side of a zone line are in SPLIT_CITIES. */
const STATE_ZONE: Record<string, string> = {
  CT: EASTERN, DE: EASTERN, DC: EASTERN, FL: EASTERN, GA: EASTERN, IN: EASTERN, KY: EASTERN, ME: EASTERN, MD: EASTERN,
  MA: EASTERN, MI: EASTERN, NH: EASTERN, NJ: EASTERN, NY: EASTERN, NC: EASTERN, OH: EASTERN, PA: EASTERN, RI: EASTERN,
  SC: EASTERN, VT: EASTERN, VA: EASTERN, WV: EASTERN,
  AL: CENTRAL, AR: CENTRAL, IL: CENTRAL, IA: CENTRAL, KS: CENTRAL, LA: CENTRAL, MN: CENTRAL, MS: CENTRAL, MO: CENTRAL,
  NE: CENTRAL, ND: CENTRAL, OK: CENTRAL, SD: CENTRAL, TN: CENTRAL, TX: CENTRAL, WI: CENTRAL,
  CO: MOUNTAIN, MT: MOUNTAIN, NM: MOUNTAIN, UT: MOUNTAIN, WY: MOUNTAIN, ID: 'America/Boise', AZ: 'America/Phoenix',
  CA: PACIFIC, NV: PACIFIC, OR: PACIFIC, WA: PACIFIC,
  AK: 'America/Anchorage', HI: 'Pacific/Honolulu', PR: 'America/Puerto_Rico',
  ON: 'America/Toronto', QC: 'America/Toronto', NB: 'America/Halifax', NS: 'America/Halifax', PE: 'America/Halifax',
  NL: 'America/St_Johns', MB: 'America/Winnipeg', SK: 'America/Regina', AB: 'America/Edmonton', BC: 'America/Vancouver',
  YT: 'America/Whitehorse', NT: 'America/Edmonton', NU: 'America/Iqaluit',
};

/** Cities in split states that keep the other zone. Keys are "CITY|ST", upper case, without periods or apostrophes. */
const SPLIT_CITIES: Record<string, string> = Object.fromEntries(
  (
    [
      [MOUNTAIN, 'TX', 'EL PASO, HORIZON CITY, SOCORRO, CANUTILLO, ANTHONY, FABENS, SAN ELIZARIO, CLINT, SIERRA BLANCA'],
      [CENTRAL, 'FL', 'PENSACOLA, PANAMA CITY, PANAMA CITY BEACH, LYNN HAVEN, CALLAWAY, FORT WALTON BEACH, DESTIN, NICEVILLE, CRESTVIEW, MILTON, PACE, NAVARRE, GULF BREEZE, CANTONMENT, MARY ESTHER, SANTA ROSA BEACH, DEFUNIAK SPRINGS, MARIANNA, CHIPLEY, BONIFAY, GRACEVILLE'],
      [EASTERN, 'TN', 'KNOXVILLE, CHATTANOOGA, EAST RIDGE, HIXSON, SODDY-DAISY, COLLEGEDALE, OOLTEWAH, JOHNSON CITY, KINGSPORT, BRISTOL, ELIZABETHTOWN, GREENEVILLE, MORRISTOWN, OAK RIDGE, CLINTON, MARYVILLE, ALCOA, LENOIR CITY, LOUDON, ATHENS, CLEVELAND, DAYTON, SEVIERVILLE, PIGEON FORGE, GATLINBURG, JEFFERSON CITY, NEWPORT, ROGERSVILLE, MADISONVILLE, SWEETWATER'],
      [CENTRAL, 'KY', 'BOWLING GREEN, OWENSBORO, PADUCAH, HOPKINSVILLE, MADISONVILLE, HENDERSON, MURRAY, MAYFIELD, GLASGOW, RUSSELLVILLE, FRANKLIN, PRINCETON, CALVERT CITY, OAK GROVE, CENTRAL CITY, GREENVILLE, SCOTTSVILLE, MORGANFIELD, BENTON'],
      [CENTRAL, 'IN', 'GARY, HAMMOND, EAST CHICAGO, WHITING, MERRILLVILLE, HOBART, PORTAGE, VALPARAISO, CHESTERTON, MICHIGAN CITY, LA PORTE, LAPORTE, CROWN POINT, SCHERERVILLE, HIGHLAND, MUNSTER, GRIFFITH, DYER, ST JOHN, CEDAR LAKE, LOWELL, LAKE STATION, EVANSVILLE, NEWBURGH, BOONVILLE, MOUNT VERNON, PRINCETON, POSEYVILLE, TELL CITY, ROCKPORT'],
      [CENTRAL, 'MI', 'IRON MOUNTAIN, KINGSFORD, MENOMINEE, IRONWOOD, IRON RIVER, NORWAY, BESSEMER, WAKEFIELD'],
      [MOUNTAIN, 'ND', 'DICKINSON, BEACH, BELFIELD, BOWMAN, HETTINGER, MOTT, NEW ENGLAND, RICHARDTON'],
      [MOUNTAIN, 'SD', 'RAPID CITY, BOX ELDER, SPEARFISH, STURGIS, BELLE FOURCHE, LEAD, DEADWOOD, CUSTER, HOT SPRINGS, WALL, PHILIP, KADOKA, LEMMON'],
      [MOUNTAIN, 'NE', 'SCOTTSBLUFF, GERING, MITCHELL, SIDNEY, KIMBALL, ALLIANCE, CHADRON, BRIDGEPORT, OGALLALA, GORDON, RUSHVILLE'],
      [MOUNTAIN, 'KS', 'GOODLAND, SHARON SPRINGS, TRIBUNE, SYRACUSE'],
      ['America/Boise', 'OR', 'ONTARIO, NYSSA, VALE'],
      [PACIFIC, 'ID', 'COEUR DALENE, POST FALLS, HAYDEN, RATHDRUM, SANDPOINT, BONNERS FERRY, KELLOGG, LEWISTON, MOSCOW, GRANGEVILLE, OROFINO'],
      [MOUNTAIN, 'AZ', 'WINDOW ROCK, TUBA CITY, KAYENTA, CHINLE, GANADO'],
      [CENTRAL, 'ON', 'KENORA, DRYDEN, FORT FRANCES, SIOUX LOOKOUT, RAINY RIVER'],
      ['America/Edmonton', 'BC', 'CRANBROOK, FERNIE, GOLDEN, INVERMERE, KIMBERLEY, SPARWOOD'],
      ['America/Dawson_Creek', 'BC', 'DAWSON CREEK, FORT ST JOHN, CHETWYND'],
      ['America/Creston', 'BC', 'CRESTON'],
      ['America/Edmonton', 'SK', 'LLOYDMINSTER'],
    ] as const
  ).flatMap(([zone, st, cities]) => cities.split(', ').map((c) => [`${c}|${st}`, zone])),
);

const NAMES: Record<string, string> = {
  ALABAMA: 'AL', ALASKA: 'AK', ARIZONA: 'AZ', ARKANSAS: 'AR', CALIFORNIA: 'CA', COLORADO: 'CO', CONNECTICUT: 'CT', DELAWARE: 'DE',
  'DISTRICT OF COLUMBIA': 'DC', FLORIDA: 'FL', GEORGIA: 'GA', HAWAII: 'HI', IDAHO: 'ID', ILLINOIS: 'IL', INDIANA: 'IN', IOWA: 'IA',
  KANSAS: 'KS', KENTUCKY: 'KY', LOUISIANA: 'LA', MAINE: 'ME', MARYLAND: 'MD', MASSACHUSETTS: 'MA', MICHIGAN: 'MI', MINNESOTA: 'MN',
  MISSISSIPPI: 'MS', MISSOURI: 'MO', MONTANA: 'MT', NEBRASKA: 'NE', NEVADA: 'NV', 'NEW HAMPSHIRE': 'NH', 'NEW JERSEY': 'NJ',
  'NEW MEXICO': 'NM', 'NEW YORK': 'NY', 'NORTH CAROLINA': 'NC', 'NORTH DAKOTA': 'ND', OHIO: 'OH', OKLAHOMA: 'OK', OREGON: 'OR',
  PENNSYLVANIA: 'PA', 'RHODE ISLAND': 'RI', 'SOUTH CAROLINA': 'SC', 'SOUTH DAKOTA': 'SD', TENNESSEE: 'TN', TEXAS: 'TX', UTAH: 'UT',
  VERMONT: 'VT', VIRGINIA: 'VA', WASHINGTON: 'WA', 'WEST VIRGINIA': 'WV', WISCONSIN: 'WI', WYOMING: 'WY', 'PUERTO RICO': 'PR',
  ONTARIO: 'ON', QUEBEC: 'QC', 'NEW BRUNSWICK': 'NB', 'NOVA SCOTIA': 'NS', 'PRINCE EDWARD ISLAND': 'PE', NEWFOUNDLAND: 'NL',
  'NEWFOUNDLAND AND LABRADOR': 'NL', MANITOBA: 'MB', SASKATCHEWAN: 'SK', ALBERTA: 'AB', 'BRITISH COLUMBIA': 'BC', YUKON: 'YT',
  'NORTHWEST TERRITORIES': 'NT', NUNAVUT: 'NU',
};
// Longest names first, so "WEST VIRGINIA" wins over "VIRGINIA".
const NAME_LIST = Object.keys(NAMES).sort((a, b) => b.length - a.length);

const POSTAL = String.raw`(?:\d{5}(?:-\d{4})?|[A-Z]\d[A-Z] ?\d[A-Z]\d)`;
const COUNTRY = String.raw`(?:,? *(?:USA|US|UNITED STATES|CANADA))?`;
const CODE_AT_END = new RegExp(String.raw`^(.*?)[, ]+([A-Z]{2})(?: +${POSTAL})?${COUNTRY} *$`);

/** "Dallas, TX 75201", "123 Main St, El Paso, Texas", "Kenora ON P9N 1A1" -> { state: 'TX', city: 'DALLAS' }. */
export function placeOf(text: string | undefined | null): { state: string; city: string } | null {
  const t = (text ?? '').toUpperCase().replace(/[.'’]/g, '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const lastPart = (s: string) => (s.split(',').pop() ?? '').trim();
  const m = CODE_AT_END.exec(t);
  if (m && STATE_ZONE[m[2]]) return { state: m[2], city: lastPart(m[1]) };
  const bare = t.replace(new RegExp(String.raw`(?: +${POSTAL})?${COUNTRY} *$`), '');
  for (const name of NAME_LIST) {
    if (bare === name || bare.endsWith(` ${name}`) || bare.endsWith(`,${name}`)) {
      return { state: NAMES[name], city: lastPart(bare.slice(0, bare.length - name.length).replace(/[, ]+$/, '')) };
    }
  }
  return null;
}

const validZone = (tz: string | undefined | null) => {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** The stop's time zone from its city ("Atlanta, GA") or, failing that, its address. Unknown: the company's zone. */
export function stopZone(city?: string | null, address?: string | null, fallback = CENTRAL): string {
  const fromCity = placeOf(city);
  const fromAddress = placeOf(address);
  const place = fromCity ?? fromAddress;
  const base = validZone(fallback) ? fallback : CENTRAL;
  if (!place) return base;
  // The city field can be just "Pensacola, FL"; the address may name the city when the city field has none.
  const cityName = fromCity?.city || (fromAddress?.state === place.state ? fromAddress.city : '') || '';
  return SPLIT_CITIES[`${cityName}|${place.state}`] ?? STATE_ZONE[place.state] ?? base;
}

/** How far the zone's clock is ahead of UTC at this instant, in milliseconds (negative in the Americas). */
function zoneOffset(timeZone: string, utcMs: number) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second')) - utcMs;
}

/**
 * "2026-12-09T14:00" (a clock time with no zone) in this zone -> ISO instant. A date alone means 08:00.
 * Strings that already carry a zone ("Z" or "+05:00") are kept as they are. Bad input -> ''.
 */
export function wallTimeToIso(s: string, timeZone: string): string {
  if (!s) return '';
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString();
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s.trim());
  if (!m) return '';
  const [y, mo, d, h = '08', mi = '00', sec = '00'] = m.slice(1);
  const wall = Date.UTC(+y, +mo - 1, +d, +h, +mi, +sec);
  const check = new Date(wall);
  if (check.getUTCFullYear() !== +y || check.getUTCMonth() !== +mo - 1 || check.getUTCDate() !== +d || +h > 23 || +mi > 59 || +sec > 59) return '';
  const tz = validZone(timeZone) ? timeZone : CENTRAL;
  // Two passes, so a time just after a daylight saving change uses the offset in force at that moment.
  let utc = wall - zoneOffset(tz, wall);
  utc = wall - zoneOffset(tz, utc);
  return new Date(utc).toISOString();
}
