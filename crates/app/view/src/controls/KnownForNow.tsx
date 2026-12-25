/** Nothing is left to train until this time, in seconds since 1970. */
export function KnownForNow({
  count,
  kind,
  due,
  from = "",
}: {
  count: number;
  kind: "position" | "puzzle";
  due: number;
  /** Which of them were looked at, if not all. */
  from?: string;
}) {
  const day = new Date(due * 1000).toLocaleString("en", {
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return (
    <p role="status">
      {count === 1
        ? `You know the only ${kind}`
        : `You know all ${count.toLocaleString("en")} ${kind}s`}
      {from && ` ${from}`} for now. The next one comes back on {day}.
    </p>
  );
}
