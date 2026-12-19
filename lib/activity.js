const USER = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;
export const CACHE_SECONDS = 5 * 60;
const TTL_OK = CACHE_SECONDS * 1000;
const TTL_MISS = 10 * 60 * 1000;
const TIME_ZONE = process.env.BADGE_TIME_ZONE || "Europe/Moscow";
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const cache = new Map();

const zonedDate = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
  hourCycle: "h23",
});

export function validUser(login) {
  return USER.test(login);
}

function zonedParts(now = new Date()) {
  const parts = {};
  for (const { type, value } of zonedDate.formatToParts(now)) {
    if (type !== "literal") parts[type] = Number(value);
  }
  return parts;
}

export function currentMonth(now = new Date()) {
  const { year, month, day: today } = zonedParts(now);
  const prefix = `${year}-${String(month).padStart(2, "0")}`;
  const days = [];
  for (let day = 1; day <= today; day += 1) {
    days.push(`${prefix}-${String(day).padStart(2, "0")}`);
  }
  return { month: MONTHS[month - 1], from: days[0], today: days[days.length - 1], days };
}

export function secondsUntilLocalMidnight(now = new Date()) {
  const { hour, minute, second } = zonedParts(now);
  const elapsed = hour * 3600 + minute * 60 + second + now.getMilliseconds() / 1000;
  return Math.max(1, Math.ceil(86400 - elapsed));
}

export async function loadActivity(login) {
  const clock = currentMonth();
  const key = `${login.toLowerCase()}:${clock.today}`;
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) {
    if (hit.error) throw hit.error;
    return hit.activity;
  }

  try {
    const activity = await fetchActivity(login, clock);
    cache.set(key, { until: Date.now() + TTL_OK, activity });
    return activity;
  } catch (error) {
    if (error.code === "NOT_FOUND") {
      cache.set(key, { until: Date.now() + TTL_MISS, error });
    }
    throw error;
  }
}

async function fetchActivity(login, clock) {
  const token = process.env.GITHUB_TOKEN;
  let byDate;
  if (token) {
    try {
      byDate = await fromGraphql(login, token, clock);
    } catch (error) {
      if (error.code === "NOT_FOUND") throw error;
    }
  }
  if (!byDate) byDate = await fromCalendar(login, clock);
  return pack(login, byDate, clock);
}

async function fromGraphql(login, token, clock) {
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "gh-badges",
    },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      query: `query($login:String!, $from:DateTime!, $to:DateTime!){
        user(login:$login){
          contributionsCollection(from:$from, to:$to) {
            contributionCalendar {
              weeks { contributionDays { date contributionCount } }
            }
          }
        }
      }`,
      variables: {
        login,
        from: `${shiftDate(clock.from, -1)}T00:00:00Z`,
        to: `${shiftDate(clock.today, 1)}T23:59:59Z`,
      },
    }),
  });
  if (!response.ok) throw new Error(`GitHub GraphQL ${response.status}`);
  const payload = await response.json();
  if (!payload.data?.user) {
    const error = new Error("GitHub user not found");
    error.code = "NOT_FOUND";
    throw error;
  }
  const byDate = new Map();
  for (const week of payload.data.user.contributionsCollection.contributionCalendar.weeks) {
    for (const day of week.contributionDays) {
      byDate.set(day.date, day.contributionCount);
    }
  }
  return byDate;
}

function shiftDate(date, days) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

async function fromCalendar(login, clock) {
  // Without an explicit range, GitHub truncates the calendar at its own
  // (UTC) "today" and misses contributions from the current local day.
  const endpoint = new URL(`https://github.com/users/${login}/contributions`);
  endpoint.searchParams.set("from", clock.from);
  endpoint.searchParams.set("to", clock.today);
  const response = await fetch(endpoint, {
    headers: {
      "User-Agent": "gh-badges",
      Accept: "text/html",
    },
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 404) {
    const error = new Error("GitHub user not found");
    error.code = "NOT_FOUND";
    throw error;
  }
  if (!response.ok) throw new Error(`GitHub contributions ${response.status}`);
  const html = await response.text();
  const dates = new Map();
  for (const match of html.matchAll(/data-date="(\d{4}-\d{2}-\d{2})" id="(contribution-day-component-\d+-\d+)"/g)) {
    dates.set(match[2], match[1]);
  }
  if (dates.size < 7) {
    const error = new Error("GitHub user not found");
    error.code = "NOT_FOUND";
    throw error;
  }
  const counts = new Map();
  for (const match of html.matchAll(/for="(contribution-day-component-\d+-\d+)"[^>]*>([^<]*)</g)) {
    const text = match[2].trim();
    counts.set(match[1], text.startsWith("No ") ? 0 : Number.parseInt(text, 10) || 0);
  }
  const byDate = new Map();
  for (const [id, date] of dates) {
    byDate.set(date, (byDate.get(date) || 0) + (counts.get(id) || 0));
  }
  return byDate;
}

function pack(login, byDate, clock) {
  const days = clock.days.map((date) => ({ date, count: byDate.get(date) || 0 }));
  const total = days.reduce((sum, day) => sum + day.count, 0);
  return { login, days, total, month: clock.month, from: clock.from };
}
