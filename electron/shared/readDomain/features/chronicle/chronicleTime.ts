import { generateKeyBetween, cmpKeys } from "../tree/fractionalIndex.js";
import {
  type CalendarReform,
  reformDayToDate,
  reformDateToDay,
  reformDaysInYear,
  reformMonthLength,
} from "./chronicleReform.js";
export type { CalendarReform } from "./chronicleReform.js";

export interface SeasonBoundary {
  /** 季節名（例「冬」）。 */
  name: string;
  /** その季節が始まる年内通日（0-based, 0..daysPerYear-1）。 */
  startDayOfYear: number;
}

/** 暦の月定義（名前＋日数）。 */
export interface MonthDef {
  name: string;
  /** その月の日数（正整数）。 */
  days: number;
}

/**
 * 元号/年号（明治・令和 等）。暦年(startYear 基準の絶対年)で区間を切る年粒度のラベル。
 * eraYear = 対象の暦年 - startYear + 1（例: 明治 startYear=1868 → 1869 は明治2年）。
 */
export interface EraDef {
  name: string;
  /** この元号が始まる暦年（その年 = 元号1年）。 */
  startYear: number;
}

/**
 * タイムゾーン（作中時刻の表示ラベル＋UTC オフセット）。作中分時刻は壁時計のまま保持し、
 * ラベル/オフセットだけを付す。dst 期間（年内通日 start..end）はラベル/オフセットを差し替える。
 */
export interface TimeZoneDef {
  /** 標準時ラベル（例 "JST"）。 */
  label: string;
  /** UTC からのオフセット分（例 540 = UTC+9）。表示専用。 */
  offsetMinutes: number;
  /** 夏時間（任意）。startDayOfYear..endDayOfYear の期間中はこちらを使う。 */
  dst?: {
    label: string;
    offsetMinutes: number;
    startDayOfYear: number;
    endDayOfYear: number;
  };
}

/**
 * 閏年ルール。none=年長一定（既定）。gregorian=暦年（startYear 基準の絶対年）に
 * 対し 4/100/400 で閏判定し、monthIndex の月へ +1 日（既定は 2 月相当 index 1）。
 */
export type LeapRule =
  | { kind: "none" }
  | { kind: "gregorian"; monthIndex: number };

/** 年齢の数え方。full=満年齢（既定）。counting=数え年（暦年差+1）。 */
export type AgeReckoning = "full" | "counting";

export interface ChronicleCalendar {
  /**
   * 1年の「基準」日数（作中暦。グレゴリオなら 365）。閏年でも本値は基準のまま
   * （閏日は daysInYear で加算）。months がある場合は月長合計が正本
   * （calendarDaysPerYear で導出）で、この stored 値は months 未定義時のフォールバック。
   */
  daysPerYear: number;
  /** 季節境界。startDayOfYear 昇順の循環区間として解釈する。 */
  seasonBoundaries: SeasonBoundary[];
  /** 暦の開始年ラベル。day番号 0 = startYear の最初の月の1日。未指定=0。 */
  startYear?: number;
  /** 月定義。空/未指定なら月概念なし（年内通日のみ扱う）。 */
  months?: MonthDef[];
  /** 曜日名。空/未指定なら曜日概念なし。週長=配列長。 */
  weekdayNames?: string[];
  /** day番号0に対応する weekdayNames の index。未指定なら 0。 */
  weekdayStartIndex?: number;
  /** 閏年ルール。未指定=none（年長一定）。 */
  leap?: LeapRule;
  /** 年齢の数え方。未指定=full（満年齢）。 */
  ageReckoning?: AgeReckoning;
  /** 元号/年号（年粒度のラベル区間）。空/未指定なら元号なし。 */
  eras?: EraDef[];
  /** タイムゾーン（時刻表示のラベル＋オフセット、夏時間）。未指定なら無し。 */
  timezone?: TimeZoneDef;
  /**
   * 旧暦の節気判定に使う UTC オフセット分。未指定/480=中国農暦(UTC+8 既定)、
   * 540=日本(UTC+9)。**節気のみ**再ビンし、旧暦月日・六曜は中国農暦のまま
   * （lunar-typescript は朔の瞬間を公開せず正確な再導出が不可能なため）。
   */
  lunarTzMinutes?: number;
  /**
   * ユリウス→グレゴリオ改暦。指定時は date↔day/月長/年長を JDN ベースの実暦変換へ委譲し、
   * 切替前ユリウス閏・後グレゴリオ閏・切替の日飛ばしを反映する（実暦12ヶ月暦が前提）。
   */
  reform?: CalendarReform;
}

/** day番号から導出した作中日付の構成要素。 */
export interface ChronicleDate {
  /** 暦上の年（startYear 基準）。 */
  year: number;
  /** 月インデックス(0-based)。月未定義なら null。 */
  monthIndex: number | null;
  /** 月内日(1-based)。月未定義なら null。 */
  dayOfMonth: number | null;
  /** 年内通日(0-based)。 */
  dayOfYear: number;
  /** 曜日インデックス(0-based)。曜日未定義なら null。 */
  weekdayIndex: number | null;
}

/** 表示ロケール（日付整形用）。 */
export type DateLang = "ja" | "en";

const MINUTES_PER_DAY = 24 * 60;

/** 正の剰余（負の被除数でも 0..b-1 を返す）。 */
function mod(a: number, b: number): number {
  return ((a % b) + b) % b;
}

/** 暦の実効「基準1年の日数」。months があれば月長合計、無ければ stored daysPerYear（閏日は含まない）。 */
export function calendarDaysPerYear(cal: ChronicleCalendar): number {
  if (cal.months && cal.months.length > 0) {
    const sum = cal.months.reduce(
      (acc, m) => acc + Math.max(1, Math.floor(m.days)),
      0,
    );
    if (sum > 0) return sum;
  }
  return cal.daysPerYear;
}

/** グレゴリオ閏年判定（暦年 year に対する 4/100/400 ルール）。 */
function isGregorianLeap(year: number): boolean {
  const y = Math.floor(year);
  return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
}

/** 暦年 year が閏年か（leap ルール非グレゴリオなら常に false）。 */
export function isLeapYear(year: number, cal: ChronicleCalendar): boolean {
  return cal.leap?.kind === "gregorian" && isGregorianLeap(year);
}

/** 暦年 year の総日数（基準＋閏日）。改暦時は実暦の年長（切替年は短縮）。 */
export function daysInYear(year: number, cal: ChronicleCalendar): number {
  if (cal.reform) return reformDaysInYear(year, cal.reform);
  return calendarDaysPerYear(cal) + (isLeapYear(year, cal) ? 1 : 0);
}

/** 暦年 year・monthIndex の月の日数（閏月なら +1）。月未定義なら 0。 */
export function monthLength(
  year: number,
  monthIndex: number,
  cal: ChronicleCalendar,
): number {
  if (cal.reform) return reformMonthLength(year, monthIndex, cal.reform);
  const m = cal.months?.[monthIndex];
  if (!m) return 0;
  const base = Math.max(1, Math.floor(m.days));
  const leap = cal.leap;
  if (
    leap?.kind === "gregorian" &&
    monthIndex === leap.monthIndex &&
    isLeapYear(year, cal)
  ) {
    return base + 1;
  }
  return base;
}

/** 半開区間 [lo, hi) 内で m の倍数の個数（負数対応・floor 一貫）。 */
function divisibleCount(lo: number, hi: number, m: number): number {
  if (hi <= lo) return 0;
  return Math.floor((hi - 1) / m) - Math.floor((lo - 1) / m);
}

/** 半開区間 [lo, hi) 内のグレゴリオ閏年数。 */
function gregLeapsIn(lo: number, hi: number): number {
  return (
    divisibleCount(lo, hi, 4) -
    divisibleCount(lo, hi, 100) +
    divisibleCount(lo, hi, 400)
  );
}

/**
 * 暦年 year の「年内通日 0」が載る day 番号（startYear の年初=day0 基準）。
 * 閏なしは線形。グレゴリオは基準年長×年差＋区間内閏日数で O(1) 算出。
 */
function yearStartDay(year: number, cal: ChronicleCalendar): number {
  const startYear = cal.startYear ?? 0;
  const base = calendarDaysPerYear(cal);
  const y = Math.floor(year);
  let extra = 0;
  if (cal.leap?.kind === "gregorian") {
    extra =
      y >= startYear ? gregLeapsIn(startYear, y) : -gregLeapsIn(y, startYear);
  }
  return (y - startYear) * base + extra;
}

/** day番号 → 曜日インデックス。weekdayNames 未定義なら null。 */
export function weekdayOf(
  dayNumber: number,
  cal: ChronicleCalendar,
): number | null {
  const wl = cal.weekdayNames?.length ?? 0;
  if (wl <= 0) return null;
  return mod(Math.floor(dayNumber) + (cal.weekdayStartIndex ?? 0), wl);
}

/**
 * day番号（紀元からの通日）→ 作中日付の構成要素。
 * day 0 = startYear の最初の月の1日。負の day も floor 除算で前年へ循環。
 * 決定性: 乱数/時刻なし。
 */
export function dayNumberToDate(
  dayNumber: number,
  cal: ChronicleCalendar,
): ChronicleDate {
  const d = Math.floor(dayNumber);
  const dpy = calendarDaysPerYear(cal);
  const startYear = cal.startYear ?? 0;
  const weekdayIndex = weekdayOf(d, cal);
  if (cal.reform) {
    const r = reformDayToDate(d, startYear, cal.reform);
    const yearStart = reformDateToDay(r.year, 0, 1, startYear, cal.reform);
    return {
      year: r.year,
      monthIndex: r.monthIndex,
      dayOfMonth: r.dayOfMonth,
      dayOfYear: d - yearStart,
      weekdayIndex,
    };
  }
  if (dpy <= 0) {
    return {
      year: startYear,
      monthIndex: null,
      dayOfMonth: null,
      dayOfYear: 0,
      weekdayIndex,
    };
  }
  let year: number;
  let dayOfYear: number;
  if (cal.leap?.kind === "gregorian") {
    // 平均年長より基準年長は短いので推定 year は真値以上。while で前後補正（数回）。
    year = startYear + Math.floor(d / dpy);
    while (yearStartDay(year, cal) > d) year--;
    while (yearStartDay(year + 1, cal) <= d) year++;
    dayOfYear = d - yearStartDay(year, cal);
  } else {
    year = startYear + Math.floor(d / dpy);
    dayOfYear = mod(d, dpy);
  }
  let monthIndex: number | null = null;
  let dayOfMonth: number | null = null;
  if (cal.months && cal.months.length > 0) {
    let rem = dayOfYear;
    for (let i = 0; i < cal.months.length; i++) {
      const len = monthLength(year, i, cal);
      if (rem < len) {
        monthIndex = i;
        dayOfMonth = rem + 1;
        break;
      }
      rem -= len;
    }
    // months 合計 < dayOfYear（stored daysPerYear が月長合計を超える場合の防御）。
    if (monthIndex === null) {
      monthIndex = cal.months.length - 1;
      dayOfMonth = monthLength(year, monthIndex, cal);
    }
  }
  return { year, monthIndex, dayOfMonth, dayOfYear, weekdayIndex };
}

/**
 * 作中日付 → day番号。dayNumberToDate の逆。
 * monthIndex/dayOfMonth が無い（年だけ・年月だけ）場合は当該期間の先頭日を返す。
 */
export function dateToDayNumber(
  date: {
    year: number;
    monthIndex?: number | null;
    dayOfMonth?: number | null;
  },
  cal: ChronicleCalendar,
): number {
  if (cal.reform) {
    return reformDateToDay(
      date.year,
      date.monthIndex ?? 0,
      date.dayOfMonth ?? 1,
      cal.startYear ?? 0,
      cal.reform,
    );
  }
  // yearStartDay は閏なしなら (year-startYear)*dpy と一致（従来挙動を保存）。
  const base = yearStartDay(date.year, cal);
  let dayOfYear = 0;
  if (cal.months && cal.months.length > 0 && date.monthIndex != null) {
    const mi = Math.max(0, Math.min(cal.months.length - 1, date.monthIndex));
    for (let i = 0; i < mi; i++) {
      dayOfYear += monthLength(date.year, i, cal);
    }
    const len = monthLength(date.year, mi, cal);
    const dom = Math.max(1, Math.min(len, date.dayOfMonth ?? 1));
    dayOfYear += dom - 1;
  } else if (date.dayOfMonth != null) {
    dayOfYear = Math.max(0, date.dayOfMonth - 1);
  }
  return base + dayOfYear;
}

/** 分(0..1439) → "HH:MM"（24h・ゼロ詰め）。null は null。 */
export function formatTimeOfDay(minute: number | null): string | null {
  if (minute == null) return null;
  const m = mod(Math.floor(minute), MINUTES_PER_DAY);
  const hh = Math.floor(m / 60);
  const mm = m % 60;
  const p2 = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return `${p2(hh)}:${p2(mm)}`;
}

/**
 * day に有効なタイムゾーン（DST 期間中は DST 側、それ以外は標準時）。未設定なら null。
 * DST 期間は年内通日の閉区間 [start, end]（start>end は年跨ぎ＝南半球型）。決定性: 純関数。
 */
export function activeTimeZone(
  day: number,
  cal: ChronicleCalendar,
): { label: string; offsetMinutes: number } | null {
  const tz = cal.timezone;
  if (!tz) return null;
  if (tz.dst) {
    const doy = dayNumberToDate(day, cal).dayOfYear;
    const { startDayOfYear: s, endDayOfYear: e } = tz.dst;
    const inDst = s <= e ? doy >= s && doy <= e : doy >= s || doy <= e;
    if (inDst)
      return { label: tz.dst.label, offsetMinutes: tz.dst.offsetMinutes };
  }
  return { label: tz.label, offsetMinutes: tz.offsetMinutes };
}

/**
 * 暦年に該当する元号と元号年（明治N年のN）。該当が無ければ null。
 * 同年に複数該当するときは startYear 最大（=直近に始まった元号）を採用。決定性: 純関数。
 */
export function eraOf(
  year: number,
  cal: ChronicleCalendar,
): { name: string; year: number } | null {
  const eras = cal.eras;
  if (!eras || eras.length === 0) return null;
  let best: EraDef | null = null;
  for (const e of eras) {
    if (year >= e.startYear && (!best || e.startYear > best.startYear))
      best = e;
  }
  return best ? { name: best.name, year: year - best.startYear + 1 } : null;
}

/**
 * day番号＋分＋粒度 → 表示文字列。粒度に応じて段階的に省略する。
 * none/null は空文字。season は seasonOf を用いる。time は HH:MM を付す。
 * 元号(eras)が暦年を覆う場合は西暦年の代わりに「明治N年」等で表示する。
 */
export function formatChronicleDate(
  dayNumber: number | null,
  minute: number | null,
  granularity: string,
  cal: ChronicleCalendar,
  lang: DateLang = "ja",
): string {
  if (granularity === "none" || dayNumber == null) return "";
  const ja = lang === "ja";
  const date = dayNumberToDate(dayNumber, cal);
  const monthName =
    date.monthIndex != null && cal.months?.[date.monthIndex]
      ? cal.months[date.monthIndex].name
      : date.monthIndex != null
        ? `${date.monthIndex + 1}`
        : null;

  // 元号があれば西暦年トークンを元号年トークンへ置換。
  const era = eraOf(date.year, cal);
  const yJa = era ? `${era.name}${era.year}年` : `${date.year}年`;
  const yEn = era ? `${era.name} ${era.year}` : `${date.year}`;

  if (granularity === "year") return ja ? yJa : era ? yEn : `Year ${date.year}`;
  if (granularity === "season") {
    const s = seasonOf(dayNumber, cal) ?? "?";
    return ja ? `${yJa}・${s}` : `${s} ${yEn}`;
  }
  if (granularity === "month") {
    return ja ? `${yJa}${monthName ?? ""}` : `${monthName ?? ""} ${yEn}`.trim();
  }

  // day / time
  const dayPart =
    date.dayOfMonth != null
      ? ja
        ? `${date.dayOfMonth}日`
        : `${date.dayOfMonth}`
      : ja
        ? `第${date.dayOfYear + 1}日`
        : `${date.dayOfYear + 1}`;
  const dayStr = ja
    ? `${yJa}${monthName ?? ""}${dayPart}`
    : `${monthName ?? ""} ${dayPart}, ${yEn}`.trim();
  if (granularity === "time") {
    const tod = formatTimeOfDay(minute);
    const base = tod ? `${dayStr} ${tod}` : dayStr;
    const tz = activeTimeZone(dayNumber, cal);
    return tz ? `${base} ${tz.label}` : base;
  }
  return dayStr;
}

/**
 * 暦の DB 行（生 JSON 文字列を持つ）の構造的型。api の CalendarRow はこれに
 * projectId/createdAt/updatedAt を足した上位互換なので、そのまま calendarFromRow に
 * 渡せる。純粋モジュール（chronicleTime）に置くことで、api（drizzle 依存）を import
 * せずに暦復元を共有できる（テストのモジュールモック回避・重複パース集約）。
 */
export interface CalendarRowData {
  daysPerYear: number;
  seasonBoundaries: string;
  startYear: number;
  months: string;
  weekdayNames: string;
  weekdayStartIndex: number;
  leapRule: string;
  ageReckoning: string;
  eras: string;
  reform: string;
  timezone: string;
  lunarTzMinutes: number;
}

/**
 * CalendarRowData（生 JSON 文字列を持つ DB 行）を UI/注入が使う ChronicleCalendar へ復元する。
 * months/seasonBoundaries/weekdayNames/eras/reform/timezone を JSON parse し、不正なら
 * フォールバック。useSeasonConflicts / useProjectCalendar / AI 注入（push/pull）の重複
 * パースをここへ集約し、eras/timezone/reform/lunarTzMinutes の取りこぼしを防ぐ。
 */
export function calendarFromRow(row: CalendarRowData): ChronicleCalendar {
  const parse = <T>(raw: string, fallback: T): T => {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  const leap = parse<LeapRule>(row.leapRule, { kind: "none" });
  const ageReckoning: AgeReckoning =
    row.ageReckoning === "counting" ? "counting" : "full";
  return {
    daysPerYear: row.daysPerYear,
    seasonBoundaries: parse<SeasonBoundary[]>(row.seasonBoundaries, []),
    startYear: row.startYear,
    months: parse<MonthDef[]>(row.months, []),
    weekdayNames: parse<string[]>(row.weekdayNames, []),
    weekdayStartIndex: row.weekdayStartIndex,
    leap: leap && leap.kind === "gregorian" ? leap : { kind: "none" },
    ageReckoning,
    eras: parse<EraDef[]>(row.eras, []),
    reform: parse<CalendarReform | null>(row.reform, null) ?? undefined,
    timezone: parse<TimeZoneDef | null>(row.timezone, null) ?? undefined,
    lunarTzMinutes: row.lunarTzMinutes,
  };
}

/**
 * アンカー（現在シーンの作中時刻）から見た出来事の「相対時間」ラベル。
 * AI コンテキスト注入で各出来事に時間距離を与える（絶対日付は独自暦の演算を
 * モデルに強いるため使わない）。過去方向のみ（recent/offpage はアンカー以前）。
 *
 * 規則（**整数演算のみ** — Rust パリティで float 丸め差を出さない）:
 *  - cal/eventDay/anchorDay いずれか null、または未来（delta<0）→ null（省略）
 *  - delta==0 → 同日
 *  - delta>=dpy → 約N年前（N=round(delta/dpy)）
 *  - months 定義あり && 概算月数>=2 → 約Nヶ月前（N=round(delta·月数/dpy)）
 *  - それ以外 → N日前（approx 時のみ「約N日前」）
 * 年/月は本質的に丸めた概算なので常に「約」。日は approx のときだけ「約」。
 */
export function formatRelativeDays(
  eventDay: number | null,
  anchorDay: number | null,
  approx: boolean,
  cal: ChronicleCalendar | null,
  lang: DateLang = "ja",
): string | null {
  if (cal == null || eventDay == null || anchorDay == null) return null;
  const delta = anchorDay - eventDay;
  if (delta < 0) return null;
  const ja = lang === "ja";
  if (delta === 0) return ja ? "同日" : "same day";

  // round(a/b) を整数で（正の値の round-half-up）: floor((2a+b)/(2b))。
  const roundDiv = (a: number, b: number): number =>
    Math.floor((2 * a + b) / (2 * b));

  const dpy = calendarDaysPerYear(cal);
  const monthCount = cal.months?.length ?? 0;

  if (dpy > 0 && delta >= dpy) {
    const n = roundDiv(delta, dpy);
    return ja ? `約${n}年前` : `about ${n} year${n === 1 ? "" : "s"} earlier`;
  }
  if (dpy > 0 && monthCount > 0) {
    const months = roundDiv(delta * monthCount, dpy);
    if (months >= 2) {
      return ja
        ? `約${months}ヶ月前`
        : `about ${months} month${months === 1 ? "" : "s"} earlier`;
    }
  }
  const suffix = ja ? "日前" : ` day${delta === 1 ? "" : "s"} earlier`;
  return ja
    ? `${approx ? "約" : ""}${delta}${suffix}`
    : `${approx ? "about " : ""}${delta}${suffix}`;
}

/** 既定の 360日・春夏秋冬 4季暦（新規作成/エディタの初期値）。 */
export const DEFAULT_SEASON_BOUNDARIES: SeasonBoundary[] = [
  { name: "春", startDayOfYear: 0 },
  { name: "夏", startDayOfYear: 90 },
  { name: "秋", startDayOfYear: 180 },
  { name: "冬", startDayOfYear: 270 },
];

// seasonOf は矛盾チェックでイベント毎に呼ばれるため、境界の昇順ソートを
// 配列 identity でキャッシュする（境界配列は JSON parse / 新規リテラル由来で
// immutable 扱い。呼び出しごとの再ソートを避ける）。
const sortedBoundariesCache = new WeakMap<SeasonBoundary[], SeasonBoundary[]>();
function sortedSeasonBoundaries(
  boundaries: SeasonBoundary[],
): SeasonBoundary[] {
  const cached = sortedBoundariesCache.get(boundaries);
  if (cached) return cached;
  const sorted = [...boundaries].sort(
    (a, b) => a.startDayOfYear - b.startDayOfYear,
  );
  sortedBoundariesCache.set(boundaries, sorted);
  return sorted;
}

/**
 * 数値時刻（紀元からの日数）→ その日の作中季節名。
 * 境界は startDayOfYear 昇順に並べた循環区間。最初の境界より前の通日は
 * 「最後の季節が年末から巻き込んでいる」とみなして最後の境界へ巻き戻す。
 * 決定性: 乱数/時刻なし。
 */
export function seasonOf(
  time: number,
  calendar: ChronicleCalendar,
): string | null {
  const { seasonBoundaries } = calendar;
  if (calendarDaysPerYear(calendar) <= 0 || seasonBoundaries.length === 0) {
    return null;
  }
  const dayOfYear = dayNumberToDate(time, calendar).dayOfYear;
  const sorted = sortedSeasonBoundaries(seasonBoundaries);
  let current = sorted[sorted.length - 1]; // 巻き戻し既定値（年末→年初の循環）
  for (const b of sorted) {
    if (dayOfYear >= b.startDayOfYear) current = b;
    else break;
  }
  return current.name;
}

/**
 * 出生日→出来事日の年齢。reckoning 既定は cal.ageReckoning（未指定=満年齢）。
 * full=満年齢（誕生日の記念日を過ぎた回数）。counting=数え年（暦年差+1）。
 * 出生前（負）はそのまま負を返す（呼び元で対象外判定）。決定性: 純関数。
 */
export function computeAge(
  birthDay: number,
  eventDay: number,
  cal: ChronicleCalendar,
  reckoning: AgeReckoning = cal.ageReckoning ?? "full",
): number {
  const b = dayNumberToDate(birthDay, cal);
  const e = dayNumberToDate(eventDay, cal);
  if (reckoning === "counting") return e.year - b.year + 1;
  let age = e.year - b.year;
  const beforeAnniversary =
    e.monthIndex != null && b.monthIndex != null
      ? e.monthIndex < b.monthIndex ||
        (e.monthIndex === b.monthIndex &&
          (e.dayOfMonth ?? 0) < (b.dayOfMonth ?? 0))
      : e.dayOfYear < b.dayOfYear;
  if (beforeAnniversary) age -= 1;
  return age;
}

/** 現実準拠グレゴリオ暦の月長（1〜12月、2月は平年28）。閏は GREGORIAN_LEAP が +1。 */
export const GREGORIAN_MONTH_DAYS: readonly number[] = [
  31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31,
];
/** グレゴリオ閏ルール（2月=index 1 に +1 日）。 */
export const GREGORIAN_LEAP: LeapRule = { kind: "gregorian", monthIndex: 1 };

/**
 * 先発（proleptic）グレゴリオ暦で year年1月1日の曜日（0=日曜..6=土曜）。
 * 全整数年（0・負含む天文学的年番号）に対応。JDN 経由で算出する純関数。
 * 用途: グレゴリオ暦プリセット（day番号0 = startYear-01-01・週=日曜始まり）の
 * weekdayStartIndex を実暦に合わせて自動算出し、「○年○月○日=何曜日」を一致させる。
 * 注: 1582年以前は実史のユリウス暦日付とはずれる（改暦=#1 で別途対応）。
 */
export function gregorianWeekdayIndex(year: number): number {
  const y = Math.floor(year);
  // (year,1月,1日) の通算日(JDN)。month=1 なので a=1, m=10 固定。
  const yy = y + 4800 - 1;
  const jdn =
    1 +
    Math.floor((153 * 10 + 2) / 5) +
    365 * yy +
    Math.floor(yy / 4) -
    Math.floor(yy / 100) +
    Math.floor(yy / 400) -
    32045;
  // JDN 0 = 月曜。0=日曜へ正規化: (jdn + 1) mod 7。
  return mod(jdn + 1, 7);
}

/**
 * 既存の ordinal 群の「最後」に挿す新しい fractional-index を返す。
 * storyTimeOrder と同 idiom（base62・cmpKeys 辞書順）。
 */
export function nextEventOrdinal(existing: string[]): string {
  if (existing.length === 0) return generateKeyBetween(null, null);
  let max = existing[0];
  for (const k of existing) if (cmpKeys(k, max) > 0) max = k;
  try {
    return generateKeyBetween(max, null);
  } catch {
    // 旧 Scan の印（`a` ＋ 12 桁で末尾が 0）は検査が拒む。0 でない桁を 1 つ足した値は
    // 正しい形で後ろに並ぶので、それを境にする。保存済みの印は書き換えない。
    return generateKeyBetween(`${max}1`, null);
  }
}
