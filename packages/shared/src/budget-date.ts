const istCalendar = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata",
  calendar: "iso8601",
  numberingSystem: "latn",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The calendar date for the admission instant, independent of the host time zone. */
export function istBudgetDate(instant: Date | number): string {
  const parts = istCalendar.formatToParts(instant);
  const year = parts.find(({ type }) => type === "year")?.value;
  const month = parts.find(({ type }) => type === "month")?.value;
  const day = parts.find(({ type }) => type === "day")?.value;
  if (!year || !month || !day || !/^[0-9]{1,4}$/.test(year) || Number(year) === 0) {
    throw new RangeError("Invalid budget date");
  }
  return `${year.padStart(4, "0")}-${month}-${day}`;
}
