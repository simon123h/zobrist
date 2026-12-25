const whole = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

function thousands(count: number, unit: string) {
  return count < 1000
    ? `${count} ${unit}`
    : `${whole.format(count / 1000)} k${unit}`;
}

/** The parts that are known and wanted, in one line. */
export function searchMeasurements({
  depth,
  nodes,
  nodesPerSecond,
  threads,
}: {
  depth: number | null;
  nodes: number | null;
  nodesPerSecond: number | null;
  threads: number | null;
}) {
  const measurements = [];
  if (depth !== null) measurements.push(`depth ${depth}`);
  if (nodes !== null) measurements.push(thousands(nodes, "N"));
  if (nodesPerSecond !== null)
    measurements.push(thousands(nodesPerSecond, "N/s"));
  if (threads !== null)
    measurements.push(threads === 1 ? "1 thread" : `${threads} threads`);
  return measurements.join(" · ");
}
