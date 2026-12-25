/** The thinking times for each position when an engine goes through a whole game. */
export const paces = [
  [200, "Quick", "0.2 seconds"],
  [1000, "Standard", "1 second"],
  [5000, "Thorough", "5 seconds"],
] as const;

export function timeLeft(seconds: number) {
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return "less than a minute left";
  if (minutes < 60) return `about ${minutes} min left`;
  const hours = Math.floor(minutes / 60);
  return `about ${hours} h ${minutes % 60} min left`;
}
